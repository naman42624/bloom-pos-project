#!/usr/bin/env node
/**
 * Live verification of bills on request (PR 1): sales stop getting a bill
 * number automatically; a bill is made on request in its own fresh series.
 * Local dev only. Organised by task section; later tasks append below.
 *
 * Usage: API_BASE_URL=http://localhost:3105/api DATABASE_URL=<local> \
 *   VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node scripts/verify-bills-on-request.js
 */
require('./lib/alert-cleanup');
const h = require('./lib/verify-harness');
const { getDb: getAsyncDb, withMoneyTx } = require('../config/database-async');
const inv = require('../utils/invoice-number');
const { allPaidRefunded } = require('../utils/bill-day');

const { check, api, loginOwner, assert, getDb, TEST_LOCATION_ID, openRegister, ensureClosed } = h;
const LOC = TEST_LOCATION_ID; // 4

// Runs fn inside withMoneyTx and rolls back by throwing a sentinel, so no
// counter moves for real.
const ROLLBACK = new Error('rollback-sentinel');
async function rolledBack(fn) {
  let out;
  try {
    await withMoneyTx(async (tx) => { out = await fn(tx); throw ROLLBACK; });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  return out;
}

async function counter(db, key, fy) {
  const r = await db.prepare('SELECT last_no FROM invoice_counters WHERE series_key = ? AND fy = ?').get(key, fy);
  return r ? Number(r.last_no) : 0;
}

// ─── Task 1: new series numbering and the bill prefix ────────────────

check('bill series starts at 0001 with the B prefix for shop 4', async () => {
  await saveOriginals();
  const db = await getDb();
  const { fy } = inv.financialYear();
  const before = await counter(db, 'bill:loc:4', fy);
  const prefix = await inv.billPrefixFor(db, LOC, 'invoice');
  assert(savedLocPrefix ? prefix === savedLocPrefix : prefix.startsWith('B4'), `prefix: ${prefix}`);
  const r = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice', undefined, { series: 'bill' }));
  assert(r.number.startsWith(`${prefix}/`), `number: ${r.number}`);
  assert(r.number.endsWith(`/${String(before + 1).padStart(4, '0')}`), `number: ${r.number}, counter before ${before}`);
  assert(r.seriesKey === 'bill:loc:4', `seriesKey: ${r.seriesKey}`);
  assert(await counter(db, 'bill:loc:4', fy) === before, 'bill counter moved for real');
});

check('old series untouched', async () => {
  const db = await getDb();
  const { fy } = inv.financialYear();
  const before = await counter(db, 'invoice:loc:4', fy);
  await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice', undefined, { series: 'bill' }));
  assert(await counter(db, 'invoice:loc:4', fy) === before, 'old invoice counter moved');
  // default call still uses the old series
  const old = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice'));
  assert(old.seriesKey === 'invoice:loc:4' && /^INV4\//.test(old.number), `old call: ${JSON.stringify(old)}`);
});

check('credit note bill series', async () => {
  const r = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'credit_note', undefined, { series: 'bill' }));
  assert(r.seriesKey === 'credit_bill:loc:4', `seriesKey: ${r.seriesKey}`);
  assert(r.number.startsWith('B4CN/'), `number: ${r.number}`);
});

check('string date picks the right financial year', async () => {
  assert(inv.financialYear('2027-03-31').fy === '2026-27', 'march');
  assert(inv.financialYear('2027-04-01').fy === '2027-28', 'april');
  const r = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice', '2027-04-01', { series: 'bill' }));
  assert(r.fy === '2027-28' && /\/2728\/0001$/.test(r.number), `number: ${r.number}`);
});

check('shop id 10 does not merge', async () => {
  assert(inv.defaultBillPrefix(10, 'INV') === 'B10IN', inv.defaultBillPrefix(10, 'INV'));
  assert(inv.defaultBillPrefix(1, 'INV') === 'B1INV', inv.defaultBillPrefix(1, 'INV'));
  assert(inv.defaultBillPrefix(10, 'INV') !== inv.defaultBillPrefix(1, 'INV'), 'merged');
});

check('assertBillPrefixFree refuses another shop prefix and allows a fresh one', async () => {
  const db = await getAsyncDb();
  let err = null;
  try { await inv.assertBillPrefixFree(db, 'B1INV', { locationId: LOC }); } catch (e) { err = e; }
  assert(err && err.statusCode === 400 && err.message === inv.CLASH_MESSAGE, `err: ${err && err.message}`);
  err = null;
  try { await inv.assertBillPrefixFree(db, 'INV', { locationId: LOC }); } catch (e) { err = e; }
  assert(err && err.statusCode === 400, 'old global prefix should clash');
  await inv.assertBillPrefixFree(db, 'ZQ4', { locationId: LOC });
});

async function putLocation(token, id, body) {
  return api('PUT', `/locations/${id}`, token, body);
}

check('PUT /locations/4 refuses a bill_prefix used by another shop', async () => {
  const owner = await loginOwner();
  const r = await putLocation(owner.token, LOC, { bill_prefix: 'B1INV' });
  assert(r.status === 400, `status ${r.status}: ${JSON.stringify(r.body)}`);
  assert(r.body.message === inv.CLASH_MESSAGE, `message: ${r.body.message}`);
});

// Moves this year's bill:loc:4 counter row aside for fn and puts it back
// exactly as it was, so a check does not depend on bills already made (M2).
async function withoutBillCounter(fn) {
  const db = await getDb();
  const { fy } = inv.financialYear();
  const row = await db.prepare("SELECT last_no FROM invoice_counters WHERE series_key = 'bill:loc:4' AND fy = ?").get(fy);
  if (row) await db.prepare("DELETE FROM invoice_counters WHERE series_key = 'bill:loc:4' AND fy = ?").run(fy);
  try { return await fn(); } finally {
    await db.prepare("DELETE FROM invoice_counters WHERE series_key = 'bill:loc:4' AND fy = ?").run(fy);
    if (row) await db.prepare("INSERT INTO invoice_counters (series_key, fy, last_no) VALUES ('bill:loc:4', ?, ?) RETURNING 1 AS ok").run(fy, row.last_no);
  }
}

check('PUT /locations/4 saves a free bill_prefix and a blank clears it', () => withoutBillCounter(async () => {
  const owner = await loginOwner();
  const db = await getDb();
  try {
    const r = await putLocation(owner.token, LOC, { bill_prefix: 'zq4' });
    assert(r.status === 200, `status ${r.status}: ${JSON.stringify(r.body)}`);
    const row = await db.prepare('SELECT bill_prefix FROM locations WHERE id = ?').get(LOC);
    assert(row.bill_prefix === 'ZQ4', `stored: ${row.bill_prefix}`);
    assert(await inv.billPrefixFor(db, LOC, 'invoice') === 'ZQ4', 'billPrefixFor does not use the custom prefix');
  } finally {
    await db.prepare('UPDATE locations SET bill_prefix = ? WHERE id = ?').run(savedLocPrefix == null ? null : savedLocPrefix, LOC);
  }
}));

check('PUT /locations/4 refuses a bill_prefix change once the bill series has a number this year', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const { fy } = inv.financialYear();
  const had = await db.prepare('SELECT last_no FROM invoice_counters WHERE series_key = ? AND fy = ?').get('bill:loc:4', fy);
  if (!had) await db.prepare("INSERT INTO invoice_counters (series_key, fy, last_no) VALUES ('bill:loc:4', ?, 1) RETURNING 1 AS ok").run(fy);
  else if (Number(had.last_no) < 1) await db.prepare("UPDATE invoice_counters SET last_no = 1 WHERE series_key = 'bill:loc:4' AND fy = ?").run(fy);
  try {
    const r = await putLocation(owner.token, LOC, { bill_prefix: 'ZQ4' });
    assert(r.status === 400, `status ${r.status}: ${JSON.stringify(r.body)}`);
    assert(r.body.message === inv.TOO_LATE_MESSAGE, `message: ${r.body.message}`);
    // blank is always allowed
    const blank = await putLocation(owner.token, LOC, { bill_prefix: '' });
    assert(blank.status === 200, `blank status ${blank.status}: ${JSON.stringify(blank.body)}`);
  } finally {
    if (!had) await db.prepare("DELETE FROM invoice_counters WHERE series_key = 'bill:loc:4' AND fy = ?").run(fy);
    else await db.prepare("UPDATE invoice_counters SET last_no = ? WHERE series_key = 'bill:loc:4' AND fy = ?").run(had.last_no, fy);
  }
});

check('PUT /settings refuses a clashing bill_prefix setting', async () => {
  const owner = await loginOwner();
  const r = await api('PUT', '/settings', owner.token, { settings: { bill_prefix: 'B1INV' } });
  assert(r.status === 400, `status ${r.status}: ${JSON.stringify(r.body)}`);
  assert(r.body.message === inv.CLASH_MESSAGE, `message: ${r.body.message}`);
});

check('PUT /settings saves a free bill_prefix and blank clears it', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  try {
    const r = await api('PUT', '/settings', owner.token, { settings: { bill_prefix: 'zq9' } });
    assert(r.status === 200, `status ${r.status}: ${JSON.stringify(r.body)}`);
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'bill_prefix'").get();
    assert(row.value === 'ZQ9', `stored: ${row.value}`);
  } finally {
    await db.prepare("UPDATE settings SET value = ? WHERE key = 'bill_prefix'").run(savedSetting == null ? '' : savedSetting);
  }
});

// ─── Task 2: no automatic numbers, bill day, receipt view, credit notes ───

const createdSaleIds = [];
const createdRecurringIds = [];
const createdUserIds = [];
let savedCounters = null;

async function saveCounters() {
  if (savedCounters) return;
  const db = await getDb();
  savedCounters = await db.prepare("SELECT series_key, fy, last_no FROM invoice_counters WHERE series_key IN ('bill:loc:4', 'credit_bill:loc:4')").all();
}

async function newSale(token, body) {
  await saveCounters();
  const res = await api('POST', '/sales', token, {
    location_id: LOC, order_type: 'walk_in', channel: 'walk_in', skip_assignment: true,
    items: [{ product_name: 'Bills test roses', quantity: 1, unit_price: 100, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 100 }],
    ...body,
  });
  if (res.body && res.body.data && res.body.data.id) createdSaleIds.push(res.body.data.id);
  return res;
}

async function getSale(token, id) {
  const r = await api('GET', `/sales/${id}`, token);
  assert(r.status === 200, `GET sale ${r.status}`);
  return r.body.data;
}

let billedSaleId = null;

check('a counter sale has no bill number', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  assert(r.status === 201, `${r.status} ${JSON.stringify(r.body)}`);
  const s = await getSale(owner.token, r.body.data.id);
  assert(s.invoice_number === null, `invoice_number ${s.invoice_number}`);
  assert(s.has_bill === false, `has_bill ${s.has_bill}`);
  assert(s.billed_at == null && s.bill_date == null, 'billed fields set');
  assert(typeof s.bill_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.bill_day), `bill_day ${s.bill_day}`);
});

check('a sale with a buyer GSTIN is billed at creation', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await newSale(owner.token, { buyer_gstin: '27AAPFU0939F1ZV' });
  assert(r.status === 201, `${r.status} ${JSON.stringify(r.body)}`);
  billedSaleId = r.body.data.id;
  const s = await getSale(owner.token, billedSaleId);
  const prefix = await inv.billPrefixFor(db, LOC, 'invoice');
  assert(s.invoice_number && s.invoice_number.startsWith(`${prefix}/`), `invoice_number ${s.invoice_number}`);
  const today = require('../utils/time').todayStr();
  assert(String(s.bill_date).slice(0, 10) === today, `bill_date ${s.bill_date}`);
  assert(s.billed_at, 'billed_at empty');
  assert(s.has_bill === true, 'has_bill');
  assert(Number(s.billed_by) === owner.id, `billed_by ${s.billed_by}`);
  const list = await api('GET', `/sales?location_id=${LOC}&limit=50`, owner.token);
  const row = list.body.data.sales.find((x) => x.id === billedSaleId);
  assert(row && row.has_bill === true && row.billed_at, `list row ${JSON.stringify(row && { h: row.has_bill, b: row.billed_at })}`);
});

check('buyer GSTIN takes no number when the shop has no GSTIN (R2)', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const loc = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(LOC);
  try {
    await db.prepare("UPDATE locations SET gst_number = '' WHERE id = ?").run(LOC);
    const r = await newSale(owner.token, { buyer_gstin: '27AAPFU0939F1ZV' });
    assert(r.status === 201, `${r.status} ${JSON.stringify(r.body)}`);
    const row = await db.prepare('SELECT invoice_number, buyer_gstin, billed_at FROM sales WHERE id = ?').get(r.body.data.id);
    assert(row.invoice_number === null && row.billed_at === null, `numbered: ${JSON.stringify(row)}`);
    assert(row.buyer_gstin === '27AAPFU0939F1ZV', 'buyer GSTIN not saved');
  } finally {
    await db.prepare('UPDATE locations SET gst_number = ? WHERE id = ?').run(loc.gst_number, LOC);
  }
});

check('unbilled invoice view is a receipt', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  const v = (await api('GET', `/sales/${r.body.data.id}/invoice`, owner.token)).body.data;
  assert(v.kind === 'receipt' && v.title === 'RECEIPT', `${v.kind} ${v.title}`);
  assert(v.invoice_number === '', `invoice_number ${v.invoice_number}`);
  assert(Array.isArray(v.tax_by_rate) && v.tax_by_rate.length === 0, 'tax table shown');
  assert(v.show && v.show.gst_table === false, `show ${JSON.stringify(v.show)}`);
  assert(v.for_sale_on === '', `for_sale_on ${v.for_sale_on}`);
});

check('billed invoice view carries bill_date and is not a receipt', async () => {
  const owner = await loginOwner();
  const v = (await api('GET', `/sales/${billedSaleId}/invoice`, owner.token)).body.data;
  assert(v.kind !== 'receipt' && v.title !== 'RECEIPT', `${v.kind}`);
  assert(v.invoice_number, 'no number');
  assert(String(v.bill_date).slice(0, 10) === require('../utils/time').todayStr(), `bill_date ${v.bill_date}`);
  assert(v.for_sale_on === '', `for_sale_on ${v.for_sale_on}`);
});

check('bill day is the day it was fully paid', async () => {
  const { billDayFromRows } = require('../utils/bill-day');
  const sale = { created_at: '2026-11-23T05:00:00.000Z', grand_total: 1000 };
  const p300 = { id: 1, amount: 300, method: 'cash', created_at: '2026-11-23T05:00:00Z' };
  const p700 = { id: 2, amount: 700, method: 'upi', created_at: '2026-11-25T06:00:00Z' };
  assert(billDayFromRows(sale, [p300, p700]) === '2026-11-25', 'fully paid on the 25th');
  assert(billDayFromRows(sale, [p300]) === '2026-11-23', 'part paid');
  assert(billDayFromRows(sale, [p300, { ...p700, method: 'write_off' }]) === '2026-11-23', 'write off ignored');
  assert(billDayFromRows(sale, [p700, p300]) === '2026-11-25', 'order of rows does not matter');
});

check('refund on unbilled sale has no credit note number', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  const rf = await api('POST', `/sales/${r.body.data.id}/refund`, owner.token, { amount: 50, reason: 'Bills test refund', refund_method: 'upi' });
  assert(rf.status === 201, `${rf.status} ${JSON.stringify(rf.body)}`);
  assert(!rf.body.data.credit_note_number, `credit note ${rf.body.data.credit_note_number}`);
});

check('refund on billed sale takes a credit_bill number', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const rf = await api('POST', `/sales/${billedSaleId}/refund`, owner.token, { amount: 50, reason: 'Bills test refund', refund_method: 'upi' });
  assert(rf.status === 201, `${rf.status} ${JSON.stringify(rf.body)}`);
  const prefix = await inv.billPrefixFor(db, LOC, 'credit_note');
  assert(String(rf.body.data.credit_note_number || '').startsWith(`${prefix}/`), `credit note ${rf.body.data.credit_note_number}, want ${prefix}`);
});

check('recurring order sale has no number (R3)', async () => {
  const db = await getDb();
  const owner = await loginOwner();
  const phone = '7' + String(Date.now()).slice(-9);
  const u = await db.prepare("INSERT INTO users (name, phone, password, role, is_active) VALUES ('Bills test buyer', ?, 'x', 'customer', 1)").run(phone);
  createdUserIds.push(u.lastInsertRowid);
  const today = require('../utils/time').todayStr();
  const items = JSON.stringify([{ product_name: 'Bills recurring roses', quantity: 1, unit_price: 100, tax_rate: 0 }]);
  const ro = await db.prepare("INSERT INTO recurring_orders (customer_id, location_id, order_type, frequency, items, is_active, next_run_date, created_by) VALUES (?, ?, 'pickup', 'weekly', ?, 1, ?, ?)")
    .run(u.lastInsertRowid, LOC, items, today, owner.id);
  createdRecurringIds.push(ro.lastInsertRowid);
  require('../config/database').getDb();
  // Only this check's own recurring order is processed (M3): never the
  // other due orders in the database.
  const { createSaleForRecurring } = require('../routes/recurring-orders');
  assert(typeof createSaleForRecurring === 'function', 'createSaleForRecurring is not exported');
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const made = await createSaleForRecurring(ro.lastInsertRowid, require('../utils/time').todayStr(tomorrow), today);
  assert(made && made.saleId, `no sale made: ${JSON.stringify(made)}`);
  const sales = await db.prepare("SELECT id, invoice_number, invoice_fy, billed_at FROM sales WHERE customer_id = ? AND source = 'recurring'").all(u.lastInsertRowid);
  sales.forEach((x) => createdSaleIds.push(x.id));
  assert(sales.length === 1, `sales ${sales.length}`);
  assert(sales[0].invoice_number === null && sales[0].invoice_fy === null, `numbered: ${JSON.stringify(sales[0])}`);
});

// ─── Task 3: Generate bill route ─────────────────────────────────────

const jwt = require('jsonwebtoken');
const mint = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
const COUNTER_ID = 7778; const FLORIST_ID = 8447;
const MSG_EARLIER = 'Only the owner can make a bill for an earlier day.';
const MSG_CANCELLED = "This sale was cancelled, so it can't get a bill.";
const MSG_GSTIN = "That GSTIN doesn't look right. Check it with the customer, or leave it blank.";
const MSG_NO_SHOP_GSTIN = 'Add the shop GSTIN in Settings → Bill first';
const hoursAgoIso = (hrs) => new Date(Date.now() - hrs * 3600 * 1000).toISOString();
const billCounter = async () => counter(await getDb(), 'bill:loc:4', inv.financialYear().fy);
const postBill = (token, id, body) => api('POST', `/sales/${id}/bill`, token, body || {});

let t3Sale = null; let t3Number = null; let yesterdaySale = null;

check('counter staff bills a sale from today', async () => {
  const counterTok = mint(COUNTER_ID);
  const owner = await loginOwner();
  const db = await getDb();
  const r = await newSale(owner.token, {});
  assert(r.status === 201, `create ${r.status}`);
  t3Sale = r.body.data.id;
  const before = await billCounter();
  const b = await postBill(counterTok, t3Sale);
  assert(b.status === 200, `${b.status} ${JSON.stringify(b.body)}`);
  const prefix = await inv.billPrefixFor(db, LOC, 'invoice');
  assert(b.body.data.invoice_number.startsWith(`${prefix}/`), `number ${b.body.data.invoice_number}`);
  assert(String(b.body.data.bill_date).slice(0, 10) === require('../utils/time').todayStr(), `bill_date ${b.body.data.bill_date}`);
  assert(b.body.data.already === false, 'already');
  t3Number = b.body.data.invoice_number;
  assert(await billCounter() === before + 1, 'counter did not go up by 1');
  const row = await db.prepare('SELECT billed_by, billed_at, invoice_fy FROM sales WHERE id = ?').get(t3Sale);
  assert(Number(row.billed_by) === COUNTER_ID && row.billed_at && row.invoice_fy, `row ${JSON.stringify(row)}`);
  const v = (await api('GET', `/sales/${t3Sale}/invoice`, owner.token)).body.data;
  assert(v.kind !== 'receipt', `kind ${v.kind}`);
  const aud = await db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE entity_type = 'sale' AND entity_id = ? AND action = 'bill_generated'").get(t3Sale);
  assert(Number(aud.c) === 1, 'no audit row');
});

check('second call returns the same number', async () => {
  assert(t3Sale && t3Number, 'guard: needs the sale from the previous check');
  const before = await billCounter();
  const b = await postBill(mint(COUNTER_ID), t3Sale);
  assert(b.status === 200, `${b.status} ${JSON.stringify(b.body)}`);
  assert(b.body.data.invoice_number === t3Number && b.body.data.already === true, JSON.stringify(b.body.data));
  assert(await billCounter() === before, 'counter moved on a repeat call');
});

check('two calls at once use one number', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  const id = r.body.data.id;
  const before = await billCounter();
  const [a, b] = await Promise.all([postBill(mint(COUNTER_ID), id), postBill(owner.token, id)]);
  assert(a.status === 200 && b.status === 200, `${a.status} ${b.status}`);
  assert(a.body.data.invoice_number === b.body.data.invoice_number, `${a.body.data.invoice_number} vs ${b.body.data.invoice_number}`);
  assert([a, b].filter((x) => x.body.data.already).length === 1, 'exactly one should be already');
  assert(await billCounter() === before + 1, 'counter did not go up by exactly 1');
});

check('counter staff refused on a sale whose bill day is yesterday', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await newSale(owner.token, {});
  yesterdaySale = r.body.data.id;
  const y = hoursAgoIso(24);
  await db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(y, yesterdaySale);
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(y, yesterdaySale);
  const before = await billCounter();
  const b = await postBill(mint(COUNTER_ID), yesterdaySale);
  assert(b.status === 403 && b.body.message === MSG_EARLIER, `${b.status} ${JSON.stringify(b.body)}`);
  assert(await billCounter() === before, 'counter moved');
});

check('owner bills an earlier-day sale with today as bill date', async () => {
  assert(yesterdaySale, 'guard: needs the sale from the previous check');
  const owner = await loginOwner();
  const b = await postBill(owner.token, yesterdaySale);
  assert(b.status === 200, `${b.status} ${JSON.stringify(b.body)}`);
  const { todayStr, parseServerDate } = require('../utils/time');
  assert(String(b.body.data.bill_date).slice(0, 10) === todayStr(), `bill_date ${b.body.data.bill_date}`);
  const v = (await api('GET', `/sales/${yesterdaySale}/invoice`, owner.token)).body.data;
  assert(v.for_sale_on && v.for_sale_on !== todayStr() && String(v.for_sale_on).length > 0, `for_sale_on ${v.for_sale_on}`);
  assert(v.kind !== 'receipt', 'still a receipt');
  // F3: the printed date is the day the bill was made, not the sale day
  assert(todayStr(parseServerDate(v.date)) === todayStr(), `printed date ${v.date} is not the bill date`);
});

check('pre-order paid off today can be billed by counter staff', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await newSale(owner.token, { payments: [{ method: 'upi', amount: 40 }] });
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  const y = hoursAgoIso(24);
  await db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(y, id);
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(y, id);
  const pay = await api('POST', `/sales/${id}/payments`, owner.token, { method: 'upi', amount: 60 });
  assert(pay.status === 200 || pay.status === 201, `pay ${pay.status} ${JSON.stringify(pay.body)}`);
  const b = await postBill(mint(COUNTER_ID), id);
  assert(b.status === 200, `${b.status} ${JSON.stringify(b.body)}`);
});

check('cancelled sale refused', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await newSale(owner.token, {});
  const id = r.body.data.id;
  await db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(id);
  const before = await billCounter();
  const b = await postBill(owner.token, id);
  assert(b.status === 409 && b.body.message === MSG_CANCELLED, `${b.status} ${JSON.stringify(b.body)}`);
  assert(await billCounter() === before, 'counter moved');
});

check('bad GSTIN refused and uses no number', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  const before = await billCounter();
  const b = await postBill(owner.token, r.body.data.id, { buyer_gstin: 'NOT-A-GSTIN' });
  assert(b.status === 400 && b.body.message === MSG_GSTIN, `${b.status} ${JSON.stringify(b.body)}`);
  assert(await billCounter() === before, 'counter moved');
  const good = await postBill(owner.token, r.body.data.id, { buyer_gstin: '27aapfu0939f1zv', buyer_legal_name: 'Bills Co', buyer_address: '1 Test Road' });
  assert(good.status === 200, `${good.status} ${JSON.stringify(good.body)}`);
  const db = await getDb();
  const row = await db.prepare('SELECT buyer_gstin, buyer_legal_name, buyer_address FROM sales WHERE id = ?').get(r.body.data.id);
  assert(row.buyer_gstin === '27AAPFU0939F1ZV' && row.buyer_legal_name === 'Bills Co' && row.buyer_address === '1 Test Road', JSON.stringify(row));
});

check('shop without GSTIN refused', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const loc = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(LOC);
  const r = await newSale(owner.token, {});
  const before = await billCounter();
  try {
    await db.prepare("UPDATE locations SET gst_number = '' WHERE id = ?").run(LOC);
    const b = await postBill(owner.token, r.body.data.id);
    assert(b.status === 409 && b.body.message === MSG_NO_SHOP_GSTIN, `${b.status} ${JSON.stringify(b.body)}`);
  } finally {
    await db.prepare('UPDATE locations SET gst_number = ? WHERE id = ?').run(loc.gst_number, LOC);
  }
  assert(await billCounter() === before, 'counter moved');
});

check('florist refused', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  const b = await postBill(mint(FLORIST_ID), r.body.data.id);
  assert(b.status === 403, `${b.status} ${JSON.stringify(b.body)}`);
});

check('unknown sale gives 404', async () => {
  const owner = await loginOwner();
  const b = await postBill(owner.token, 999999999);
  assert(b.status === 404, `${b.status}`);
});

// ─── Task 4: a billed sale is fixed ──────────────────────────────────

const MSG_BILLED = "This sale has a bill, so its items can't change. Refund it instead.";
let t4Sale = null;

async function billedSale(owner, body) {
  const r = await newSale(owner.token, body || {});
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  const b = await postBill(owner.token, id);
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  return id;
}

check('payment method change still allowed on a billed sale', async () => {
  const owner = await loginOwner();
  await ensureClosed(owner.token, LOC);
  await openRegister(owner.token, LOC, 100);
  t4Sale = await billedSale(owner);
  const r = await api('PUT', `/sales/${t4Sale}`, owner.token, { payments: [{ method: 'card', amount: 100 }] });
  assert(r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
});

check('item change refused on a billed sale', async () => {
  assert(t4Sale, 'needs the billed sale from the check above');
  const owner = await loginOwner();
  const items = [{ product_name: 'Other', quantity: 2, unit_price: 50, tax_rate: 0 }];
  const r = await api('PUT', `/sales/${t4Sale}`, owner.token, { items });
  assert(r.status === 409 && r.body.message === MSG_BILLED, `${r.status} ${JSON.stringify(r.body)}`);
  for (const extra of [{ discount_amount: 10 }, { delivery_charges: 20 }, { discount_value: 5 }]) {
    const x = await api('PUT', `/sales/${t4Sale}`, owner.token, extra);
    assert(x.status === 409 && x.body.message === MSG_BILLED, `${JSON.stringify(extra)} ${x.status} ${JSON.stringify(x.body)}`);
  }
  const ok = await api('PUT', `/sales/${t4Sale}`, owner.token, { customer_notes: 'still fine' });
  assert(ok.status === 200, `notes ${ok.status} ${JSON.stringify(ok.body)}`);
});

check('cancel refused on a billed sale', async () => {
  assert(t4Sale, 'needs the billed sale');
  const owner = await loginOwner();
  const r = await api('PUT', `/sales/${t4Sale}/cancel`, owner.token, {});
  assert(r.status === 409 && r.body.message === MSG_BILLED, `${r.status} ${JSON.stringify(r.body)}`);
});

check('quick sale undo refused once billed', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, { entry_mode: 'quick', items: [{ product_name: 'Quick', quantity: 1, unit_price: 80, tax_rate: 0 }], payments: [{ method: 'upi', amount: 80 }] });
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  const b = await postBill(owner.token, id);
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  const u = await api('POST', `/quick-sale/${id}/undo`, owner.token, {});
  assert(u.status === 409 && u.body.message === MSG_BILLED, `${u.status} ${JSON.stringify(u.body)}`);
});

check('cancel allowed after full refund', async () => {
  const owner = await loginOwner();
  const id = await billedSale(owner);
  const ref = await api('POST', `/sales/${id}/refund`, owner.token, { amount: 100, reason: 'verify', refund_method: 'upi' });
  assert(ref.status === 200 || ref.status === 201, `refund ${ref.status} ${JSON.stringify(ref.body)}`);
  const r = await api('PUT', `/sales/${id}/cancel`, owner.token, {});
  assert(r.body.message !== MSG_BILLED, `still refused as billed: ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  assert(await allPaidRefunded(db, { id }), 'allPaidRefunded false');
  assert(!(await allPaidRefunded(db, { id: t4Sale })), 'allPaidRefunded true for unrefunded');
});

check('unbilled sale edits unchanged', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  assert(r.status === 201, `create ${r.status}`);
  const items = [{ product_name: 'Other', quantity: 2, unit_price: 50, tax_rate: 0 }];
  const e = await api('PUT', `/sales/${r.body.data.id}`, owner.token, { items });
  assert(e.status === 200, `${e.status} ${JSON.stringify(e.body)}`);
});

// ─── Final review fix wave ───────────────────────────────────────────

const MSG_REFUNDED_NO_BILL = "This sale was refunded, so it can't get a bill.";
const oldSeriesNo = () => `ZZOLD/2627/${String(Date.now()).slice(-4)}`;
const unpaidSale = (token, extra) => newSale(token, { payments: [], ...(extra || {}) });
const tomorrowStr = () => require('../utils/time').todayStr(new Date(Date.now() + 86400000));
const pickupSale = (token, paid) => newSale(token, {
  order_type: 'pickup', scheduled_date: tomorrowStr(),
  payments: paid ? [{ method: 'upi', amount: paid }] : [],
});

check('F1 old-series sale (number, no billed_at) can still be item-edited and cancelled', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await unpaidSale(owner.token);
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  await db.prepare("UPDATE sales SET invoice_number = ?, status = 'pending', billed_at = NULL WHERE id = ?").run(oldSeriesNo(), id);
  const s = await getSale(owner.token, id);
  assert(s.bill_locked === false, `bill_locked ${s.bill_locked}`);
  const items = [{ product_name: 'Other', quantity: 2, unit_price: 50, tax_rate: 0 }];
  const e = await api('PUT', `/sales/${id}`, owner.token, { items });
  assert(e.status === 200, `edit ${e.status} ${JSON.stringify(e.body)}`);
  const c = await api('PUT', `/sales/${id}/cancel`, owner.token, {});
  assert(c.status === 200, `cancel ${c.status} ${JSON.stringify(c.body)}`);
});

check('F1 old-series quick sale can still be undone', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await newSale(owner.token, { entry_mode: 'quick', items: [{ product_name: 'Quick', quantity: 1, unit_price: 80, tax_rate: 0 }], payments: [{ method: 'upi', amount: 80 }] });
  assert(r.status === 201, `create ${r.status}`);
  await db.prepare('UPDATE sales SET invoice_number = ?, billed_at = NULL WHERE id = ?').run(oldSeriesNo(), r.body.data.id);
  const u = await api('POST', `/quick-sale/${r.body.data.id}/undo`, owner.token, {});
  assert(u.status === 200, `undo ${u.status} ${JSON.stringify(u.body)}`);
});

check('F1 old-series pickup can still change type', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await pickupSale(owner.token, 0);
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  await db.prepare('UPDATE sales SET invoice_number = ?, billed_at = NULL WHERE id = ?').run(oldSeriesNo(), r.body.data.id);
  const c = await api('PUT', `/sales/${r.body.data.id}/convert-type`, owner.token, { new_order_type: 'delivery', delivery_address: '1 Test Road', delivery_charges: 0 });
  assert(c.status === 200, `convert ${c.status} ${JSON.stringify(c.body)}`);
});

check('F2 billed unpaid sale can be cancelled (nothing paid)', async () => {
  const owner = await loginOwner();
  const r = await unpaidSale(owner.token);
  assert(r.status === 201, `create ${r.status}`);
  const b = await postBill(owner.token, r.body.data.id);
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  const s = await getSale(owner.token, r.body.data.id);
  assert(s.bill_locked === false, `bill_locked ${s.bill_locked}`);
  const c = await api('PUT', `/sales/${r.body.data.id}/cancel`, owner.token, {});
  assert(c.status === 200, `cancel ${c.status} ${JSON.stringify(c.body)}`);
});

check('F2 billed part-paid sale: refused until what was paid is refunded, then allowed', async () => {
  const owner = await loginOwner();
  const r = await pickupSale(owner.token, 40);
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  const b = await postBill(owner.token, id);
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  const s = await getSale(owner.token, id);
  assert(s.bill_locked === true, `bill_locked ${s.bill_locked}`);
  const c1 = await api('PUT', `/sales/${id}/cancel`, owner.token, {});
  assert(c1.status === 409 && c1.body.message === MSG_BILLED, `cancel before refund ${c1.status} ${JSON.stringify(c1.body)}`);
  const rf = await api('POST', `/sales/${id}/refund`, owner.token, { amount: 40, reason: 'verify', refund_method: 'upi' });
  assert(rf.status === 201, `refund ${rf.status} ${JSON.stringify(rf.body)}`);
  const s2 = await getSale(owner.token, id);
  assert(s2.bill_locked === false, `bill_locked after refund ${s2.bill_locked}`);
  const c2 = await api('PUT', `/sales/${id}/cancel`, owner.token, {});
  assert(c2.status === 200, `cancel after refund ${c2.status} ${JSON.stringify(c2.body)}`);
});

check('F4 no "For sale on" when the bill was made before the sale was paid off', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const r = await unpaidSale(owner.token);
  const id = r.body.data.id;
  const b = await postBill(owner.token, id);
  assert(b.status === 200, `bill ${b.status}`);
  const pay = await api('POST', `/sales/${id}/payments`, owner.token, { method: 'upi', amount: 100 });
  assert(pay.status === 200 || pay.status === 201, `pay ${pay.status} ${JSON.stringify(pay.body)}`);
  // The bill was made yesterday, before the money came in today
  const y = hoursAgoIso(24);
  await db.prepare('UPDATE sales SET bill_date = ?, billed_at = ?, created_at = ? WHERE id = ?').run(require('../utils/time').todayStr(new Date(y)), y, y, id);
  const v = (await api('GET', `/sales/${id}/invoice`, owner.token)).body.data;
  assert(v.for_sale_on === '', `for_sale_on ${v.for_sale_on} (bill_date ${v.bill_date})`);
});

check('F5 can_bill on GET /sales/:id for each case', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const ctr = mint(COUNTER_ID);
  const r = await newSale(owner.token, {});
  const id = r.body.data.id;
  let s = await getSale(ctr, id);
  assert(JSON.stringify(s.can_bill) === JSON.stringify({ show: true, reason: '' }), `today counter ${JSON.stringify(s.can_bill)}`);
  assert(s.bill_locked === false, `bill_locked ${s.bill_locked}`);
  const loc = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(LOC);
  try {
    await db.prepare("UPDATE locations SET gst_number = '' WHERE id = ?").run(LOC);
    s = await getSale(ctr, id);
    assert(s.can_bill.show === false && s.can_bill.reason === 'no_gstin', `no gstin counter ${JSON.stringify(s.can_bill)}`);
    s = await getSale(owner.token, id);
    assert(s.can_bill.show === false && s.can_bill.reason === 'no_gstin', `no gstin owner ${JSON.stringify(s.can_bill)}`);
  } finally {
    await db.prepare('UPDATE locations SET gst_number = ? WHERE id = ?').run(loc.gst_number, LOC);
  }
  const y = hoursAgoIso(24);
  await db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(y, id);
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(y, id);
  s = await getSale(ctr, id);
  assert(s.can_bill.show === false && s.can_bill.reason === 'earlier_day', `yesterday counter ${JSON.stringify(s.can_bill)}`);
  s = await getSale(owner.token, id);
  assert(s.can_bill.show === true, `yesterday owner ${JSON.stringify(s.can_bill)}`);
  s = await getSale(mint(FLORIST_ID), id);
  assert(s.can_bill.show === false, `florist ${JSON.stringify(s.can_bill)}`);
  assert((await postBill(owner.token, id)).status === 200, 'bill');
  s = await getSale(ctr, id);
  assert(s.can_bill.show === false && s.can_bill.reason === 'billed' && s.bill_locked === true, `billed ${JSON.stringify(s.can_bill)} ${s.bill_locked}`);
  const r2 = await newSale(owner.token, {});
  await db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(r2.body.data.id);
  s = await getSale(owner.token, r2.body.data.id);
  assert(s.can_bill.reason === 'cancelled', `cancelled ${JSON.stringify(s.can_bill)}`);
});

check('F5 quick-sale roll rows carry can_bill and bill_locked', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, { entry_mode: 'quick', items: [{ product_name: 'Quick', quantity: 1, unit_price: 80, tax_rate: 0 }], payments: [{ method: 'upi', amount: 80 }] });
  const id = r.body.data.id;
  const ctr = mint(COUNTER_ID);
  let roll = await api('GET', `/quick-sale/roll?location_id=${LOC}`, ctr);
  let row = roll.body.data.entries.find((e) => e.id === id);
  assert(row && row.can_bill && row.can_bill.show === true && row.bill_locked === false, `unbilled row ${JSON.stringify(row)}`);
  assert(roll.body.data.new_sale_can_bill && roll.body.data.new_sale_can_bill.show === true, `new_sale_can_bill ${JSON.stringify(roll.body.data.new_sale_can_bill)}`);
  assert((await postBill(owner.token, id)).status === 200, 'bill');
  roll = await api('GET', `/quick-sale/roll?location_id=${LOC}`, ctr);
  row = roll.body.data.entries.find((e) => e.id === id);
  assert(row && row.can_bill.show === false && row.can_bill.reason === 'billed' && row.bill_locked === true, `billed row ${JSON.stringify(row)}`);
});

check('F6 a refunded sale cannot get a bill and uses no number', async () => {
  const owner = await loginOwner();
  const r = await newSale(owner.token, {});
  const id = r.body.data.id;
  const rf = await api('POST', `/sales/${id}/refund`, owner.token, { amount: 30, reason: 'verify', refund_method: 'upi' });
  assert(rf.status === 201, `refund ${rf.status} ${JSON.stringify(rf.body)}`);
  const s = await getSale(owner.token, id);
  assert(s.can_bill.show === false && s.can_bill.reason === 'refunded', `can_bill ${JSON.stringify(s.can_bill)}`);
  const before = await billCounter();
  const b = await postBill(owner.token, id);
  assert(b.status === 409 && b.body.message === MSG_REFUNDED_NO_BILL, `${b.status} ${JSON.stringify(b.body)}`);
  assert(await billCounter() === before, 'counter moved');
});

check('F7 a billed pickup cannot change type until what was paid is refunded', async () => {
  const owner = await loginOwner();
  const r = await pickupSale(owner.token, 40);
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  assert((await postBill(owner.token, id)).status === 200, 'bill');
  const body = { new_order_type: 'delivery', delivery_address: '1 Test Road', delivery_charges: 50 };
  const c = await api('PUT', `/sales/${id}/convert-type`, owner.token, body);
  assert(c.status === 409 && c.body.message === MSG_BILLED, `convert ${c.status} ${JSON.stringify(c.body)}`);
  const db = await getDb();
  const row = await db.prepare('SELECT order_type, grand_total FROM sales WHERE id = ?').get(id);
  assert(row.order_type === 'pickup' && Number(row.grand_total) === 100, `changed: ${JSON.stringify(row)}`);
});

check('already-billed sale: a malformed buyer GSTIN is refused, not ignored', async () => {
  const owner = await loginOwner();
  const id = await billedSale(owner);
  const b = await postBill(owner.token, id, { buyer_gstin: 'NOT-A-GSTIN' });
  assert(b.status === 400 && b.body.message === MSG_GSTIN, `${b.status} ${JSON.stringify(b.body)}`);
});

// Restore what was there before this run (saved at first use below)
let savedLocPrefix; let savedSetting; let savedSparesFrom = null; let saved = false;
async function saveOriginals() {
  if (saved) return;
  const db = await getDb();
  savedLocPrefix = (await db.prepare('SELECT bill_prefix FROM locations WHERE id = ?').get(LOC)).bill_prefix;
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'bill_prefix'").get();
  savedSetting = row ? row.value : '';
  // A real bill now sets bill_spares_from the first time (bills PR 2)
  const from = await db.prepare("SELECT value FROM settings WHERE key = 'bill_spares_from'").get();
  savedSparesFrom = from ? from.value : null;
  saved = true;
}
async function cleanup() {
  const db = await getDb();
  for (const id of createdSaleIds) {
    try {
      await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM deliveries WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM refunds WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(id);
      await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'sale' AND entity_id = ?").run(id);
      // New-order notices a pickup sends to staff inboxes
      await db.prepare("DELETE FROM notifications WHERE data LIKE ? OR data LIKE ?").run(`%"saleId":${id},%`, `%"saleId":${id}}%`);
      await db.prepare('DELETE FROM sales WHERE id = ?').run(id);
    } catch (e) { console.error(`   (cleanup warning: sale ${id}: ${e.message})`); }
  }
  for (const id of createdRecurringIds) {
    try { await db.prepare('DELETE FROM recurring_orders WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: recurring ${id}: ${e.message})`); }
  }
  for (const id of createdUserIds) {
    try { await db.prepare('DELETE FROM users WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: user ${id}: ${e.message})`); }
  }
  if (savedCounters) {
    for (const key of ['bill:loc:4', 'credit_bill:loc:4']) {
      await db.prepare('DELETE FROM invoice_counters WHERE series_key = ?').run(key);
      for (const c of savedCounters.filter((x) => x.series_key === key)) {
        await db.prepare('INSERT INTO invoice_counters (series_key, fy, last_no) VALUES (?, ?, ?) RETURNING 1 AS ok').run(c.series_key, c.fy, c.last_no);
      }
    }
  }
  await db.prepare('UPDATE locations SET bill_prefix = ? WHERE id = ?').run(savedLocPrefix == null ? null : savedLocPrefix, LOC);
  await db.prepare("UPDATE settings SET value = ? WHERE key = 'bill_prefix'").run(savedSetting == null ? '' : savedSetting);
  if (savedSparesFrom != null) await db.prepare("UPDATE settings SET value = ? WHERE key = 'bill_spares_from'").run(savedSparesFrom);
}

h.run({ cleanup });
