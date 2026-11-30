#!/usr/bin/env node
/**
 * Live verification of the accounting figures (bills PR 3, Task 1).
 * Local dev only.
 *
 * Usage (the server must run with DISABLE_BILL_SPARES_SCHEDULER=1):
 *   API_BASE_URL=http://localhost:3108/api DATABASE_URL=<local> \
 *   VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node scripts/verify-accounting.js
 *
 * Every row it makes lives at two test shops it creates (one with a GSTIN,
 * one without), on fixed days in September and October 2026. Cleanup
 * deletes everything at those shops (sales, payments, refunds, spares,
 * registers, expenses, counters) and the shops, and puts back the two spare
 * settings it changes, even after a failed check. An interrupted run is
 * cleaned up by the next one (journal file below).
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const h = require('./lib/verify-harness');
const { withMoneyTx } = require('../config/database-async');
const { todayStr, getTimezone, localMidnightUtc } = require('../utils/time');

const { check, api, loginOwner, assert, getDb } = h;

const COUNTER_ID = 7778;
const mint = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
const SHOP_GSTIN = '29ABCDE1234F1Z5';
const BUYER_GSTIN = '27AAPFU0939F1ZV';
const RANGE_MSG = 'Pick a range of a year or less.';
const NO_GSTIN_HEADING = 'No GSTIN — not in any return';

let accounting = null;
function acc() {
  // Loaded lazily so a missing module fails the checks, not the whole run
  if (!accounting) accounting = require('../utils/accounting');
  return accounting;
}

// ─── Journal: an interrupted run is cleaned up by the next one ───────
const JOURNAL = path.join(__dirname, '.verify-accounting.state.json');
const state = { pid: process.pid, locationIds: [], savedSettings: null };
function writeJournal() {
  fs.writeFileSync(JOURNAL, JSON.stringify(state));
}
const SETTING_KEYS = ['bill_spares_from', 'bill_spares_per_day'];

async function saveSettings() {
  if (state.savedSettings) return;
  const db = await getDb();
  const s = {};
  for (const k of SETTING_KEYS) {
    const r = await db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    s[k] = r ? r.value : null;
  }
  state.savedSettings = s;
  writeJournal();
}

async function setSetting(key, value) {
  await saveSettings();
  const db = await getDb();
  await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(String(value), key);
}

async function testShop(ownerId, name, gstin) {
  const db = await getDb();
  const r = await db.prepare("INSERT INTO locations (name, type, is_active, gst_number, created_by) VALUES (?, 'shop', 1, ?, ?)").run(name, gstin, ownerId);
  const id = Number(r.lastInsertRowid);
  state.locationIds.push(id);
  writeJournal();
  return id;
}

// ─── Small helpers ───────────────────────────────────────────────────

const paise = (n) => Math.round((Number(n) || 0) * 100);
function noonUtc(day) {
  return new Date(localMidnightUtc(day, getTimezone()).getTime() + 12 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}
function daysBack(fromDay, toDay) {
  return Math.round((Date.parse(`${fromDay}T00:00:00Z`) - Date.parse(`${toDay}T00:00:00Z`)) / 86400000);
}

async function newSale(token, locationId, body) {
  const res = await api('POST', '/sales', token, {
    location_id: locationId, order_type: 'walk_in', channel: 'walk_in', skip_assignment: true,
    items: [{ product_name: 'Accounting test roses', quantity: 1, unit_price: 100, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 100 }],
    ...body,
  });
  assert(res.status === 201, `sale ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.id;
}

// Moves a sale and all its payments back to noon of `day`
async function moveSale(id, day) {
  const db = await getDb();
  await db.prepare('UPDATE sales SET created_at = ?, scheduled_date = ? WHERE id = ?').run(noonUtc(day), day, id);
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(noonUtc(day), id);
}

async function summary(token, qs) {
  const r = await api('GET', `/accounting/summary?${qs}`, token);
  assert(r.status === 200 && r.body && r.body.success === true && r.body.data, `summary ${qs}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body.data;
}
async function numbers(token, qs) {
  const r = await api('GET', `/accounting/numbers?${qs}`, token);
  assert(r.status === 200 && r.body && r.body.success === true && Array.isArray(r.body.data && r.body.data.rows), `numbers ${qs}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body.data.rows;
}
const dayRow = (s, day) => (s.days || []).find((d) => d.day === day) || null;

// Fixed days: September and October 2026 (financial year 2026-27)
const A_DAY = '2026-09-30'; // focus 1: made here
const B_DAY = '2026-10-01'; // focus 1: paid here
const TOP_DAY = '2026-10-05'; // focus 3: closed session with a top-up
const BILL_DAY = '2026-10-10'; // focus 2: billed sale, paper bill with the owner
const REFUND_DAY = '2026-10-12'; // focus 2: the refund
const EXP_DAY = '2026-10-03';
const SEP = 'from=2026-09-01&to=2026-09-30';
const OCT = 'from=2026-10-01&to=2026-10-31';

const t = {
  shop: null, plain: null, s1: null, s2: null, s3: null, s4: null, s5: null, top: null, reg: null,
  spares: {}, hbTop: null, hbOwner: null, notUsed: null, open: null, s3Number: null, creditNote: null,
  topDayBefore: null,
};

// ─── Set-up ──────────────────────────────────────────────────────────

check('set-up: two test shops, sales over two months, a closed session with a top-up, spares', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const today = todayStr();
  await setSetting('bill_spares_from', today); // nothing due while sales are made
  await setSetting('bill_spares_per_day', '3');
  t.shop = await testShop(owner.id, 'Accounting test shop', SHOP_GSTIN);
  t.plain = await testShop(owner.id, 'Accounting test no GSTIN', null);

  // Focus 1, unbilled: made on A_DAY with nothing paid, paid in full on B_DAY
  t.s1 = await newSale(owner.token, t.shop, { payments: [] });
  await moveSale(t.s1, A_DAY);
  const pay = await api('POST', `/sales/${t.s1}/payments`, owner.token, { method: 'upi', amount: 100 });
  assert(pay.status < 300, `payment ${pay.status} ${JSON.stringify(pay.body)}`);
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(noonUtc(B_DAY), t.s1);

  // Focus 1, billed: billed today at creation (buyer GSTIN), then the sale
  // and its payment moved back to A_DAY; its bill date stays today
  t.s2 = await newSale(owner.token, t.shop, { buyer_gstin: BUYER_GSTIN, buyer_legal_name: 'Accounting Buyer Pvt Ltd' });
  await moveSale(t.s2, A_DAY);
  const s2 = await db.prepare("SELECT invoice_number, to_char(bill_date, 'YYYY-MM-DD') AS bill_date FROM sales WHERE id = ?").get(t.s2);
  assert(s2.invoice_number && s2.bill_date === today, `s2 not billed today ${JSON.stringify(s2)}`);

  // Focus 2: ₹1000 paid by UPI on BILL_DAY (billed below from that day's spare)
  t.s3 = await newSale(owner.token, t.shop, {
    items: [{ product_name: 'Accounting test bouquet', quantity: 1, unit_price: 1000, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 1000 }],
  });
  await moveSale(t.s3, BILL_DAY);

  // Focus 4: an old sale with no GST split on BILL_DAY
  t.s4 = await newSale(owner.token, t.shop, {
    items: [{ product_name: 'Accounting test old sale', quantity: 1, unit_price: 200, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 200 }],
  });
  await moveSale(t.s4, BILL_DAY);
  await db.prepare('UPDATE sales SET bill_version = NULL WHERE id = ?').run(t.s4);

  // An unbilled GST sale with a 5% and an 18% line on EXP_DAY (B2C by rate)
  t.s6 = await newSale(owner.token, t.shop, {
    items: [
      { product_name: 'Accounting test lilies', quantity: 2, unit_price: 105, tax_rate: 5 },
      { product_name: 'Accounting test basket', quantity: 1, unit_price: 118, tax_rate: 18 },
    ],
    payments: [{ method: 'upi', amount: 328 }],
  });
  await moveSale(t.s6, EXP_DAY);

  // A sale at the shop with no GSTIN
  t.s5 = await newSale(owner.token, t.plain, {
    items: [{ product_name: 'Accounting test plain', quantity: 1, unit_price: 150, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 150 }],
  });
  await moveSale(t.s5, BILL_DAY);

  // Focus 3: a session at the test shop closed with ₹500 booked at close,
  // moved back to TOP_DAY whole days so its times stay in order
  const reg = await h.openRegister(owner.token, t.shop, 0);
  t.reg = reg.id;
  t.top = await newSale(owner.token, t.shop, {
    entry_mode: 'close_topup', items: [{ product_name: 'Unrecorded sales (booked at close)', quantity: 1, unit_price: 500 }],
    payments: [{ method: 'cash', amount: 500 }],
  });
  const closed = await h.closeRegisterWith(owner.token, t.shop, 500);
  assert(Number(closed.discrepancy) === 0, `close ${JSON.stringify(closed)}`);
  const iv = `INTERVAL '${daysBack(today, TOP_DAY)} days'`;
  await db.prepare(`UPDATE cash_registers SET opened_at = opened_at - ${iv}, closed_at = closed_at - ${iv}, opening_time = opening_time - ${iv}, closing_time = closing_time - ${iv}, date = ? WHERE id = ?`).run(TOP_DAY, t.reg);
  await db.prepare(`UPDATE sales SET created_at = created_at - ${iv}, scheduled_date = ? WHERE id = ?`).run(TOP_DAY, t.top);
  await db.prepare(`UPDATE payments SET created_at = created_at - ${iv} WHERE sale_id = ?`).run(t.top);

  // Expenses on EXP_DAY: ₹120 out, ₹20 back (same head), and one by item
  for (const body of [
    { category: 'transport', amount: 120, is_return: false },
    { category: 'transport', amount: 20, is_return: true },
  ]) {
    const r = await api('POST', '/expenses', owner.token, { location_id: t.shop, payment_method: 'upi', expense_date: EXP_DAY, description: 'Accounting test', ...body });
    assert(r.status === 201 || r.status === 200, `expense ${r.status} ${JSON.stringify(r.body)}`);
  }
  const item = await db.prepare('SELECT id, name FROM expense_items ORDER BY id LIMIT 1').get();
  if (item) {
    const r = await api('POST', '/expenses', owner.token, { location_id: t.shop, payment_method: 'upi', expense_date: EXP_DAY, amount: 30, item_id: item.id, description: 'Accounting test' });
    assert(r.status === 201 || r.status === 200, `item expense ${r.status} ${JSON.stringify(r.body)}`);
    t.itemName = item.name;
  }

  // Spares for every counting day at the test shop before today
  await setSetting('bill_spares_from', A_DAY);
  const made = await withMoneyTx((tx) => require('../utils/bill-spares').reserveDueSpares(tx, { locationId: t.shop, today }));
  await setSetting('bill_spares_from', today);
  assert(made > 0, `no spares made (${made})`);
  const rows = await db.prepare("SELECT id, invoice_number, to_char(for_date, 'YYYY-MM-DD') AS d FROM bill_spares WHERE location_id = ? ORDER BY id").all(t.shop);
  for (const r of rows) (t.spares[r.d] = t.spares[r.d] || []).push(r);
  assert((t.spares[BILL_DAY] || []).length === 3 && (t.spares[TOP_DAY] || []).length === 3, `spares ${JSON.stringify(Object.keys(t.spares))}`);

  // Focus 2: owner bills BILL_DAY's sale (takes that day's first spare), refund ₹400 moved to REFUND_DAY
  const b = await api('POST', `/sales/${t.s3}/bill`, owner.token, {});
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  t.s3Number = b.body.data.invoice_number;
  const s3 = await db.prepare("SELECT to_char(bill_date, 'YYYY-MM-DD') AS bill_date FROM sales WHERE id = ?").get(t.s3);
  assert(s3.bill_date === BILL_DAY, `s3 bill date ${s3.bill_date}`);
  const rf = await api('POST', `/sales/${t.s3}/refund`, owner.token, { amount: 400, reason: 'Accounting test', refund_method: 'upi' });
  assert(rf.status === 201 && rf.body.data.credit_note_number, `refund ${rf.status} ${JSON.stringify(rf.body)}`);
  t.creditNote = rf.body.data.credit_note_number;
  await db.prepare('UPDATE refunds SET created_at = ?, processed_at = ? WHERE sale_id = ?').run(noonUtc(REFUND_DAY), noonUtc(REFUND_DAY), t.s3);

  // A paper bill with the owner on BILL_DAY (₹328 cash, 5% and 18% lines, a buyer GSTIN)
  const own = await api('POST', `/bill-spares/${t.spares[BILL_DAY][1].id}/hand-bill`, owner.token, {
    customer_name: 'Accounting Paper Buyer', buyer_legal_name: 'Paper Buyer Pvt Ltd', buyer_gstin: BUYER_GSTIN,
    items: [
      { product_name: 'Accounting paper roses', quantity: 2, price: 105, tax_rate: 5 },
      { product_name: 'Accounting paper vase', quantity: 1, price: 118, tax_rate: 18 },
    ],
    method: 'cash', money_place: 'owner',
  });
  assert(own.status === 200 && own.body.data.sale_id, `paper bill ${own.status} ${JSON.stringify(own.body)}`);
  t.hbOwner = own.body.data.sale_id;
  t.hbOwnerNumber = t.spares[BILL_DAY][1].invoice_number;

  // TOP_DAY: one spare Not used, one left open
  const nu = await api('POST', `/bill-spares/${t.spares[TOP_DAY][1].id}/not-used`, owner.token, { note: 'Accounting test' });
  assert(nu.status === 200, `not used ${nu.status} ${JSON.stringify(nu.body)}`);
  t.notUsed = t.spares[TOP_DAY][1];
  t.open = t.spares[TOP_DAY][2];
});

// ─── Access and range ────────────────────────────────────────────────

check('summary: counter staff get 403; a range over a year gets 400 with plain copy', async () => {
  const owner = await loginOwner();
  const c = await api('GET', `/accounting/summary?${OCT}`, mint(COUNTER_ID));
  assert(c.status === 403, `counter ${c.status}`);
  const cn = await api('GET', `/accounting/numbers?${OCT}`, mint(COUNTER_ID));
  assert(cn.status === 403, `counter numbers ${cn.status}`);
  for (const qs of ['from=2025-01-01&to=2026-11-30', 'from=2026-10-31&to=2026-10-01', 'from=2026-02-30&to=2026-03-01', 'from=junk&to=2026-10-01']) {
    const r = await api('GET', `/accounting/summary?${qs}`, owner.token);
    assert(r.status === 400 && r.body && r.body.message === RANGE_MSG, `${qs}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const ok = await api('GET', '/accounting/summary?from=2025-11-30&to=2026-11-30', owner.token);
  assert(ok.status === 200, `366 days ${ok.status}`);
});

check('parseRange: no range is this shop-local month', async () => {
  const r = acc().parseRange({});
  const today = todayStr();
  const [y, m] = today.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  assert(r.from === `${today.slice(0, 7)}-01` && r.to === last && r.locationId == null, JSON.stringify(r));
  const bad = acc().parseRange({ from: '2026-10-01', to: '2026-10-31', location_id: 'x' });
  assert(bad.error, `bad shop ${JSON.stringify(bad)}`);
});

// ─── Review Focus 1: one day rule ────────────────────────────────────

check('focus 1: a sale made in September and paid in October counts in October only', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const sep = await acc().countedSales(db, { from: '2026-09-01', to: '2026-09-30', locationId: t.shop });
  const oct = await acc().countedSales(db, { from: '2026-10-01', to: '2026-10-31', locationId: t.shop });
  assert(!sep.some((s) => s.id === t.s1), 'counted in September');
  const s1 = oct.find((s) => s.id === t.s1);
  assert(s1 && s1.day === B_DAY && s1.billed === false, `October ${JSON.stringify(s1)}`);
  assert(Array.isArray(s1.payments) && s1.payments.length === 1 && s1.payments[0].method === 'upi', `payments ${JSON.stringify(s1.payments)}`);
  const sepSum = await summary(owner.token, `${SEP}&location_id=${t.shop}`);
  assert(sepSum.sales.all.count === 0 && sepSum.sales.all.total === 0, `September sales ${JSON.stringify(sepSum.sales)}`);
  const octSum = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const b = dayRow(octSum, B_DAY);
  assert(b && b.count === 1 && b.upi === 100 && b.cash === 0, `B day ${JSON.stringify(b)}`);
});

check('focus 1: a billed sale counts on its bill date, not the day it was made or paid', async () => {
  const db = await getDb();
  const today = todayStr();
  const sep = await acc().countedSales(db, { from: '2026-09-01', to: '2026-09-30', locationId: t.shop });
  assert(!sep.some((s) => s.id === t.s2), 'counted on the day it was made');
  const now = await acc().countedSales(db, { from: today, to: today, locationId: t.shop });
  const s2 = now.find((s) => s.id === t.s2);
  assert(s2 && s2.day === today && s2.billed === true && s2.buyer_gstin === BUYER_GSTIN, `today ${JSON.stringify(s2)}`);
});

// ─── Review Focus 2: refunded bill ───────────────────────────────────

check('focus 2: a refunded bill stays issued; its credit note is its own row on the refund day', async () => {
  const owner = await loginOwner();
  const rows = await numbers(owner.token, `${OCT}&location_id=${t.shop}`);
  const bill = rows.find((r) => r.number === t.s3Number);
  assert(bill && bill.kind === 'bill' && bill.day === BILL_DAY && bill.sale_id === t.s3 && bill.total === 1000 && /issued/i.test(bill.status), `bill ${JSON.stringify(bill)}`);
  const cn = rows.find((r) => r.number === t.creditNote);
  assert(cn && cn.kind === 'credit_note' && cn.day === REFUND_DAY && cn.sale_id === t.s3 && cn.total === 400, `credit note ${JSON.stringify(cn)}`);
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const rd = dayRow(s, REFUND_DAY);
  assert(rd && rd.refunds === 400 && rd.net === paise(rd.cash + rd.upi + rd.other - 400) / 100, `refund day ${JSON.stringify(rd)}`);
  for (const d of s.days) {
    assert(paise(d.net) === paise(d.cash) + paise(d.upi) + paise(d.other) - paise(d.refunds), `net ${JSON.stringify(d)}`);
  }
  const bd = dayRow(s, BILL_DAY);
  assert(bd && bd.upi === 1200, `bill day upi ${JSON.stringify(bd)}`); // s3 1000 + old sale 200
  const block = s.gst.find((g) => g.gstin === SHOP_GSTIN);
  assert(block && block.credit_notes.count === 1 && block.credit_notes.amount === 400, `credit notes ${JSON.stringify(block && block.credit_notes)}`);
  const refunds = await acc().refundsInRange(await getDb(), { from: REFUND_DAY, to: REFUND_DAY, locationId: t.shop });
  assert(refunds.length === 1 && refunds[0].credit_note_number === t.creditNote && refunds[0].against_invoice === t.s3Number && refunds[0].day === REFUND_DAY, `refunds ${JSON.stringify(refunds)}`);
});

// ─── Review Focus 3: paper bill from the close top-up ────────────────

check('focus 3: a paper bill taking ₹300 from the close top-up leaves that day\'s cash the same', async () => {
  const owner = await loginOwner();
  const before = dayRow(await summary(owner.token, `from=${TOP_DAY}&to=${TOP_DAY}&location_id=${t.shop}`), TOP_DAY);
  assert(before && before.cash === 500 && before.count === 1, `before ${JSON.stringify(before)}`);
  const r = await api('POST', `/bill-spares/${t.spares[TOP_DAY][0].id}/hand-bill`, owner.token, {
    customer_name: 'Accounting Top-up Buyer', items: [{ product_name: 'Accounting paper bunch', quantity: 1, price: 300, tax_rate: 0 }],
    method: 'cash', money_place: 'topup', topup_sale_id: t.top,
  });
  assert(r.status === 200 && r.body.data.sale_id, `hand bill ${r.status} ${JSON.stringify(r.body)}`);
  t.hbTop = r.body.data.sale_id;
  const after = dayRow(await summary(owner.token, `from=${TOP_DAY}&to=${TOP_DAY}&location_id=${t.shop}`), TOP_DAY);
  assert(after && after.cash === 500 && after.count === 2 && after.outside_cash === 0, `after ${JSON.stringify(after)}`);
});

// ─── Review Focus 4: old bills and block totals ──────────────────────

check('focus 4: an old sale is under old bills, and each block total equals its day-wise sales', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  assert(s.gst.length === 1, `blocks ${s.gst.length}`);
  const g = s.gst[0];
  assert(g.gstin === SHOP_GSTIN && g.shops.includes('Accounting test shop'), `block ${JSON.stringify({ gstin: g.gstin, shops: g.shops })}`);
  assert(g.old_bills.count === 1 && g.old_bills.total === 200, `old bills ${JSON.stringify(g.old_bills)}`);
  const daySales = s.days.reduce((tt, d) => tt + paise(d.cash) + paise(d.upi) + paise(d.other), 0);
  assert(paise(g.total) === daySales, `block ${g.total} days ${daySales / 100}`);
  const parts = g.b2b.reduce((tt, x) => tt + paise(x.total), 0) + g.b2c.reduce((tt, x) => tt + paise(x.total), 0) + paise(g.old_bills.total);
  assert(parts === paise(g.total), `b2b+b2c+old ${parts / 100} vs ${g.total}`);
  assert(paise(s.sales.all.total) === paise(g.total), `all ${s.sales.all.total} vs ${g.total}`);
  assert(paise(s.sales.billed.total) + paise(s.sales.unbilled.total) === paise(s.sales.all.total)
    && s.sales.billed.count + s.sales.unbilled.count === s.sales.all.count, `split ${JSON.stringify(s.sales)}`);
  // B2B: the paper bill with a buyer GSTIN, at its stored totals
  const b2b = g.b2b.find((x) => x.number === t.hbOwnerNumber);
  assert(b2b && b2b.total === 328 && b2b.buyer_gstin === BUYER_GSTIN && b2b.day === BILL_DAY, `b2b ${JSON.stringify(g.b2b)}`);
  // B2C rows: unbilled sales are in, rows add up to the stored totals
  const db = await getDb();
  const ids = (await acc().countedSales(db, { from: '2026-10-01', to: '2026-10-31', locationId: t.shop }))
    .filter((x) => Number(x.bill_version) === 2 && !x.buyer_gstin);
  assert(ids.some((x) => x.id === t.s1) && ids.some((x) => x.id === t.top), 'unbilled sales missing from B2C');
  for (const k of ['taxable', 'cgst', 'sgst', 'total']) {
    const want = ids.reduce((tt, x) => tt + paise(k === 'total' ? x.grand_total : x[`${k}_total`]), 0);
    const got = g.b2c.reduce((tt, x) => tt + paise(x[k]), 0);
    assert(want === got, `b2c ${k}: rows ${got / 100} vs sales ${want / 100}`);
  }
  // The 5% and 18% rows hold that sale's saved lines (only B2C sale with those rates)
  const lines = await db.prepare('SELECT tax_rate, taxable_value, cgst_amount, sgst_amount FROM sale_items WHERE sale_id = ?').all(t.s6);
  for (const rate of [5, 18]) {
    const mine = lines.filter((l) => Number(l.tax_rate) === rate);
    const row = g.b2c.find((x) => x.rate === rate);
    assert(mine.length === 1 && row && paise(row.taxable) === paise(mine[0].taxable_value) && paise(row.cgst) === paise(mine[0].cgst_amount)
      && paise(row.sgst) === paise(mine[0].sgst_amount), `rate ${rate}: ${JSON.stringify(row)} vs ${JSON.stringify(mine)}`);
  }
  // HSN rows hold every GST line (B2B and B2C) of the block
  const hsnTaxable = g.hsn.reduce((tt, x) => tt + paise(x.taxable), 0);
  const gstTaxable = g.b2b.reduce((tt, x) => tt + paise(x.taxable), 0) + g.b2c.reduce((tt, x) => tt + paise(x.taxable), 0);
  assert(hsnTaxable === gstTaxable, `hsn taxable ${hsnTaxable / 100} vs ${gstTaxable / 100}`);
});

check('a shop with no GSTIN is in its own block with the plain heading', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `${OCT}&location_id=${t.plain}`);
  assert(s.gst.length === 1 && s.gst[0].gstin == null && s.gst[0].heading === NO_GSTIN_HEADING, `blocks ${JSON.stringify(s.gst.map((g) => [g.gstin, g.heading]))}`);
  assert(s.gst[0].total === 150 && s.gst[0].shops.includes('Accounting test no GSTIN'), `plain ${JSON.stringify(s.gst[0])}`);
  const all = await summary(owner.token, OCT);
  const plain = all.gst.find((g) => g.heading === NO_GSTIN_HEADING);
  const mine = all.gst.find((g) => g.gstin === SHOP_GSTIN);
  assert(plain && plain.shops.includes('Accounting test no GSTIN') && mine && !mine.shops.includes('Accounting test no GSTIN'), 'all shops blocks');
});

// ─── Paper bills, spares, outside the register ───────────────────────

check('numbers: a paper bill is a bill, Not used and empty spares are listed', async () => {
  const owner = await loginOwner();
  const rows = await numbers(owner.token, `${OCT}&location_id=${t.shop}`);
  const paper = rows.find((r) => r.number === t.hbOwnerNumber);
  assert(paper && paper.kind === 'bill' && paper.sale_id === t.hbOwner && paper.spare_id === t.spares[BILL_DAY][1].id && paper.total === 328, `paper ${JSON.stringify(paper)}`);
  const nu = rows.find((r) => r.number === t.notUsed.invoice_number);
  assert(nu && nu.kind === 'spare' && nu.status === 'Not used' && nu.day === TOP_DAY && nu.spare_id === t.notUsed.id, `not used ${JSON.stringify(nu)}`);
  const open = rows.find((r) => r.number === t.open.invoice_number);
  assert(open && open.kind === 'spare' && open.status === 'Empty spare' && open.sale_id == null, `open ${JSON.stringify(open)}`);
  // number order: series, then the number
  const keys = rows.map((r) => [r.number.slice(0, r.number.lastIndexOf('/')), Number(r.number.split('/').pop())]);
  for (let i = 1; i < keys.length; i++) {
    const [p0, n0] = keys[i - 1]; const [p1, n1] = keys[i];
    assert(p0 < p1 || (p0 === p1 && n0 < n1), `order ${rows[i - 1].number} then ${rows[i].number}`);
  }
  const only = await numbers(owner.token, `${OCT}&location_id=${t.shop}&kind=not_used`);
  assert(only.length >= 1 && only.every((r) => r.status === 'Not used'), `kind=not_used ${JSON.stringify(only)}`);
  const cns = await numbers(owner.token, `${OCT}&location_id=${t.shop}&kind=credit_note`);
  assert(cns.length === 1 && cns[0].number === t.creditNote, `kind=credit_note ${JSON.stringify(cns)}`);
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const series = s.ranges.find((x) => t.s3Number.startsWith(`${x.prefix}/`));
  assert(series && series.not_used >= 1 && series.count >= 6, `ranges ${JSON.stringify(s.ranges)}`);
});

check('outside the register: a paper bill day\'s outside cash equals its cash', async () => {
  const owner = await loginOwner();
  const d = dayRow(await summary(owner.token, `${OCT}&location_id=${t.shop}`), BILL_DAY);
  assert(d && d.outside_cash === 328 && d.cash === 328 && d.outside_upi === 0, `bill day ${JSON.stringify(d)}`);
});

check('numbers?q= finds by number and by GSTIN', async () => {
  const owner = await loginOwner();
  const byNum = await numbers(owner.token, `${OCT}&location_id=${t.shop}&q=${encodeURIComponent(t.s3Number.toLowerCase())}`);
  assert(byNum.length === 1 && byNum[0].number === t.s3Number, `by number ${JSON.stringify(byNum)}`);
  const byGstin = await numbers(owner.token, `${OCT}&location_id=${t.shop}&q=${BUYER_GSTIN.toLowerCase()}`);
  assert(byGstin.length === 1 && byGstin[0].number === t.hbOwnerNumber, `by GSTIN ${JSON.stringify(byGstin)}`);
  const byName = await numbers(owner.token, `${OCT}&location_id=${t.shop}&q=paper%20buyer`);
  assert(byName.some((r) => r.number === t.hbOwnerNumber), `by name ${JSON.stringify(byName)}`);
});

check('expenses: by day and by head, returns subtract', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const want = 100 + (t.itemName ? 30 : 0);
  const d = s.expenses.by_day.find((x) => x.day === EXP_DAY);
  assert(d && d.amount === want, `by day ${JSON.stringify(s.expenses.by_day)}`);
  const tr = s.expenses.by_head.find((x) => x.head === 'transport');
  assert(tr && tr.amount === 100, `by head ${JSON.stringify(s.expenses.by_head)}`);
  if (t.itemName) assert(s.expenses.by_head.some((x) => x.head === t.itemName && x.amount === 30), `item head ${JSON.stringify(s.expenses.by_head)}`);
});

check('an empty range gives zeros, not an error', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `from=2026-08-01&to=2026-08-31&location_id=${t.shop}`);
  assert(s.sales.all.count === 0 && s.days.length === 0 && s.gst.length === 1 && s.gst[0].total === 0, JSON.stringify(s).slice(0, 300));
  const rows = await numbers(owner.token, `from=2026-08-01&to=2026-08-31&location_id=${t.shop}`);
  assert(rows.length === 0, `rows ${rows.length}`);
});

check('a month of ~600 sales comes back in well under a second', async () => {
  const owner = await loginOwner();
  const t0 = Date.now();
  await summary(owner.token, 'from=2026-04-01&to=2026-11-30');
  const ms = Date.now() - t0;
  assert(ms < 1000, `${ms} ms`);
});

// ─── Cleanup ─────────────────────────────────────────────────────────

async function cleanup() {
  const db = await getDb();
  const locs = state.locationIds.slice();
  for (const loc of locs) {
    const sales = await db.prepare('SELECT id FROM sales WHERE location_id = ?').all(loc);
    for (const { id } of sales) {
      try {
        await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(id);
        await db.prepare('DELETE FROM refunds WHERE sale_id = ?').run(id);
        await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(id);
        await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(id);
        await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'sale' AND entity_id = ?").run(id);
        await db.prepare('DELETE FROM notifications WHERE data LIKE ? OR data LIKE ?').run(`%"saleId":${id},%`, `%"saleId":${id}}%`);
      } catch (e) { console.error(`   (cleanup warning: sale ${id}: ${e.message})`); }
    }
    const spares = await db.prepare('SELECT id FROM bill_spares WHERE location_id = ?').all(loc);
    for (const { id } of spares) {
      try { await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'bill_spare' AND entity_id = ?").run(id); } catch (e) { console.error(`   (cleanup warning: spare audit ${id}: ${e.message})`); }
    }
    const steps = [
      ['DELETE FROM bill_spares WHERE location_id = ?', 'spares'],
      ['DELETE FROM bill_spare_days WHERE location_id = ? RETURNING 1 AS ok', 'spare days'],
      ['DELETE FROM sales WHERE location_id = ?', 'sales'],
      ["DELETE FROM audit_logs WHERE entity_type = 'cash_register' AND entity_id IN (SELECT id FROM cash_registers WHERE location_id = ?)", 'register audit'],
      ['DELETE FROM cash_registers WHERE location_id = ?', 'registers'],
      ['DELETE FROM expenses WHERE location_id = ?', 'expenses'],
      ['DELETE FROM bill_locks WHERE location_id = ?', 'locks'],
    ];
    for (const [sql, label] of steps) {
      try { await db.prepare(sql).run(loc); } catch (e) { console.error(`   (cleanup warning: ${label} at ${loc}: ${e.message})`); }
    }
    try {
      await db.prepare('DELETE FROM invoice_counters WHERE series_key IN (?, ?, ?, ?) RETURNING 1 AS ok').run(`bill:loc:${loc}`, `credit_bill:loc:${loc}`, `invoice:loc:${loc}`, `credit_note:loc:${loc}`);
    } catch (e) { console.error(`   (cleanup warning: counters at ${loc}: ${e.message})`); }
    try { await db.prepare('DELETE FROM user_locations WHERE location_id = ?').run(loc); } catch (e) { /* table may not hold it */ }
    try { await db.prepare('DELETE FROM locations WHERE id = ?').run(loc); } catch (e) { console.error(`   (cleanup warning: shop ${loc}: ${e.message})`); }
  }
  if (state.savedSettings) {
    for (const k of SETTING_KEYS) {
      const v = state.savedSettings[k];
      if (v != null) {
        try { await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(v, k); } catch (e) { console.error(`   (cleanup warning: setting ${k}: ${e.message})`); }
      }
    }
  }
  h.createdRegisterIds.length = 0; // deleted with their shop above
  try { fs.unlinkSync(JOURNAL); } catch (e) { if (e.code !== 'ENOENT') console.error(`   (cleanup warning: journal: ${e.message})`); }
}

async function recoverInterruptedRun() {
  if (!fs.existsSync(JOURNAL)) return;
  h.assertLocalTarget();
  const j = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
  console.log(`Cleaning up an interrupted run first (pid ${j.pid})`);
  state.locationIds = j.locationIds || [];
  state.savedSettings = j.savedSettings || null;
  await cleanup();
  state.locationIds = [];
  state.savedSettings = null;
  state.pid = process.pid;
}

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${sig}: cleaning up`);
    try { await cleanup(); } catch (e) { console.error(`   (cleanup warning: ${e.message})`); }
    process.exit(130);
  });
}

recoverInterruptedRun()
  .catch((err) => { console.error(`Could not clean up the interrupted run: ${err.message}`); process.exit(1); })
  .then(() => h.run({ cleanup }))
  .catch((err) => { console.error(`Run stopped: ${err.message}`); process.exit(1); });
