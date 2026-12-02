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
require('./lib/alert-cleanup');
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
const ORDER_MSG = 'Pick a start date on or before the end date.';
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
  t.twin = await testShop(owner.id, 'Accounting test twin', SHOP_GSTIN); // same GSTIN as t.shop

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

  // A 12% sale whose stored totals are 1 paisa off its line sums (remainder)
  t.s7 = await newSale(owner.token, t.shop, {
    items: [{ product_name: 'Accounting test orchid', quantity: 1, unit_price: 112, tax_rate: 12 }],
    payments: [{ method: 'upi', amount: 112 }],
  });
  await moveSale(t.s7, EXP_DAY);
  await db.prepare('UPDATE sales SET taxable_total = taxable_total + 0.01, cgst_total = cgst_total - 0.01 WHERE id = ?').run(t.s7);

  // A taxed sale (5% and 18% lines) billed below from EXP_DAY's spare, then refunded ₹100
  t.s8 = await newSale(owner.token, t.shop, {
    items: [
      { product_name: 'Accounting test tulips', quantity: 2, unit_price: 105, tax_rate: 5 },
      { product_name: 'Accounting test pot', quantity: 1, unit_price: 118, tax_rate: 18 },
    ],
    payments: [{ method: 'upi', amount: 328 }],
  });
  await moveSale(t.s8, EXP_DAY);

  // Part paid: ₹500, ₹200 taken, on EXP_DAY
  t.s9 = await newSale(owner.token, t.shop, {
    items: [{ product_name: 'Accounting test wreath', quantity: 1, unit_price: 500, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 200 }],
  });
  await moveSale(t.s9, EXP_DAY);

  // A sale at the shop with no GSTIN
  t.s5 = await newSale(owner.token, t.plain, {
    items: [{ product_name: 'Accounting test plain', quantity: 1, unit_price: 150, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 150 }],
  });
  await moveSale(t.s5, BILL_DAY);
  // A buyer GSTIN at a shop with no GSTIN: saved, but no number
  t.s10 = await newSale(owner.token, t.plain, {
    buyer_gstin: BUYER_GSTIN, buyer_legal_name: 'No Number Buyer',
    items: [{ product_name: 'Accounting test plain buyer', quantity: 1, unit_price: 80, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 80 }],
  });
  await moveSale(t.s10, BILL_DAY);
  const s10 = await db.prepare('SELECT invoice_number, buyer_gstin, bill_version FROM sales WHERE id = ?').get(t.s10);
  assert(!s10.invoice_number && s10.buyer_gstin === BUYER_GSTIN && Number(s10.bill_version) === 2, `s10 ${JSON.stringify(s10)}`);
  // The twin shop (same GSTIN as the test shop)
  t.s11 = await newSale(owner.token, t.twin, {
    items: [{ product_name: 'Accounting test twin', quantity: 1, unit_price: 50, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 50 }],
  });
  await moveSale(t.s11, BILL_DAY);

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
  const b8 = await api('POST', `/sales/${t.s8}/bill`, owner.token, {});
  assert(b8.status === 200, `bill s8 ${b8.status} ${JSON.stringify(b8.body)}`);
  const rf8 = await api('POST', `/sales/${t.s8}/refund`, owner.token, { amount: 100, reason: 'Accounting test', refund_method: 'upi' });
  assert(rf8.status === 201 && rf8.body.data.credit_note_number, `refund s8 ${rf8.status} ${JSON.stringify(rf8.body)}`);
  t.creditNote8 = rf8.body.data.credit_note_number;
  await db.prepare('UPDATE refunds SET created_at = ?, processed_at = ? WHERE sale_id = ?').run(noonUtc(REFUND_DAY), noonUtc(REFUND_DAY), t.s8);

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
  for (const [qs, msg] of [['from=2025-01-01&to=2026-11-30', RANGE_MSG], ['from=2026-10-31&to=2026-10-01', ORDER_MSG], ['from=2026-02-30&to=2026-03-01', ORDER_MSG], ['from=junk&to=2026-10-01', ORDER_MSG]]) {
    const r = await api('GET', `/accounting/summary?${qs}`, owner.token);
    assert(r.status === 400 && r.body && r.body.message === msg, `${qs}: ${r.status} ${JSON.stringify(r.body)}`);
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
  assert(rd && rd.refunds === 500 && rd.net === paise(rd.cash + rd.upi + rd.other - 500) / 100, `refund day ${JSON.stringify(rd)}`); // s3 400 + s8 100
  for (const d of s.days) {
    assert(paise(d.net) === paise(d.cash) + paise(d.upi) + paise(d.other) - paise(d.refunds), `net ${JSON.stringify(d)}`);
  }
  const bd = dayRow(s, BILL_DAY);
  assert(bd && bd.upi === 1200, `bill day upi ${JSON.stringify(bd)}`); // s3 1000 + old sale 200
  const block = s.gst.find((g) => g.gstin === SHOP_GSTIN);
  assert(block && block.credit_notes.count === 2 && block.credit_notes.amount === 500, `credit notes ${JSON.stringify(block && block.credit_notes)}`);
  const refunds = await acc().refundsInRange(await getDb(), { from: REFUND_DAY, to: REFUND_DAY, locationId: t.shop });
  const r3 = refunds.find((r) => r.sale_id === t.s3);
  assert(refunds.length === 2 && r3 && r3.credit_note_number === t.creditNote && r3.against_invoice === t.s3Number && r3.day === REFUND_DAY, `refunds ${JSON.stringify(refunds)}`);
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
  // cash + upi + other + due = block total, with a part-paid sale (₹300 not paid yet on EXP_DAY)
  const ed = dayRow(s, EXP_DAY);
  assert(ed && ed.due === 300, `due ${JSON.stringify(ed)}`);
  const daySales = s.days.reduce((tt, d) => tt + paise(d.cash) + paise(d.upi) + paise(d.other) + paise(d.due), 0);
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
  // The 5% and 18% rows hold the saved lines of the B2C sales with those rates (s6, s8)
  const lines = await db.prepare('SELECT tax_rate, taxable_value, cgst_amount, sgst_amount FROM sale_items WHERE sale_id IN (?, ?)').all(t.s6, t.s8);
  for (const rate of [5, 18]) {
    const mine = lines.filter((l) => Number(l.tax_rate) === rate);
    const row = g.b2c.find((x) => x.rate === rate);
    const sum = (k) => mine.reduce((tt, l) => tt + paise(l[k]), 0);
    assert(mine.length === 2 && row && paise(row.taxable) === sum('taxable_value') && paise(row.cgst) === sum('cgst_amount')
      && paise(row.sgst) === sum('sgst_amount'), `rate ${rate}: ${JSON.stringify(row)} vs ${JSON.stringify(mine)}`);
  }
  // The 12% sale's stored totals are 1 paisa off its line: rows follow the stored totals
  const s7 = await db.prepare('SELECT taxable_total, cgst_total FROM sales WHERE id = ?').get(t.s7);
  const r12 = g.b2c.find((x) => x.rate === 12);
  assert(r12 && paise(r12.taxable) === paise(s7.taxable_total) && paise(r12.cgst) === paise(s7.cgst_total), `12% row ${JSON.stringify(r12)} vs ${JSON.stringify(s7)}`);
  // HSN rows follow the stored totals too: HSN = B2B + B2C, for taxable, CGST and SGST
  for (const k of ['taxable', 'cgst', 'sgst']) {
    const hsn = g.hsn.reduce((tt, x) => tt + paise(x[k]), 0);
    const gst = g.b2b.reduce((tt, x) => tt + paise(x[k]), 0) + g.b2c.reduce((tt, x) => tt + paise(x[k]), 0);
    assert(hsn === gst, `hsn ${k} ${hsn / 100} vs b2b+b2c ${gst / 100}`);
  }
});

check('a shop with no GSTIN is in its own block with the plain heading', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `${OCT}&location_id=${t.plain}`);
  assert(s.gst.length === 1 && s.gst[0].gstin == null && s.gst[0].heading === NO_GSTIN_HEADING, `blocks ${JSON.stringify(s.gst.map((g) => [g.gstin, g.heading]))}`);
  assert(s.gst[0].total === 230 && s.gst[0].shops.includes('Accounting test no GSTIN'), `plain ${JSON.stringify(s.gst[0])}`);
  // A buyer GSTIN with no bill number is B2C, not B2B
  assert(s.gst[0].b2b.length === 0 && s.gst[0].b2c.reduce((tt, x) => tt + paise(x.total), 0) === 23000, `plain b2b/b2c ${JSON.stringify(s.gst[0])}`);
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
  assert(cns.length === 2 && cns.every((r) => r.kind === 'credit_note') && cns.some((r) => r.number === t.creditNote), `kind=credit_note ${JSON.stringify(cns)}`);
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

check('credit notes on a taxed bill split like the printed credit note', async () => {
  const owner = await loginOwner();
  const { buildCreditNoteView } = require('../utils/invoice-view');
  const db = await getDb();
  const v3 = await buildCreditNoteView(db, t.s3);
  const v8 = await buildCreditNoteView(db, t.s8);
  assert(v8 && v8.kind === 'credit_note' && v8.tax_by_rate.length === 2 && v8.tax_totals.cgst > 0, `s8 credit note ${JSON.stringify(v8)}`);
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const cn = s.gst.find((g) => g.gstin === SHOP_GSTIN).credit_notes;
  for (const k of ['taxable', 'cgst', 'sgst']) {
    const want = paise(v3.tax_totals[k]) + paise(v8.tax_totals[k]);
    assert(paise(cn[k]) === want, `${k}: block ${cn[k]} vs credit notes ${want / 100}`);
  }
});

check('all shops: one block per GSTIN, totals equal the per-shop calls added up', async () => {
  const owner = await loginOwner();
  const all = await summary(owner.token, OCT);
  const keys = all.gst.map((g) => g.gstin || '');
  assert(new Set(keys).size === keys.length, `blocks ${keys}`);
  const mine = all.gst.find((g) => g.gstin === SHOP_GSTIN);
  assert(mine && mine.shops.includes('Accounting test shop') && mine.shops.includes('Accounting test twin'), `twin ${JSON.stringify(mine && mine.shops)}`);
  const want = new Map();
  const dayWant = { cash: 0, upi: 0, other: 0, refunds: 0, due: 0, count: 0 };
  for (const shop of all.shops) {
    const one = await summary(owner.token, `${OCT}&location_id=${shop.id}`);
    for (const g of one.gst) {
      const k = g.gstin || '';
      const w = want.get(k) || { total: 0, b2b: 0, b2c: 0, hsn: 0, old: 0, cn: 0 };
      w.total += paise(g.total);
      w.b2b += g.b2b.reduce((tt, x) => tt + paise(x.taxable), 0);
      w.b2c += g.b2c.reduce((tt, x) => tt + paise(x.taxable), 0);
      w.hsn += g.hsn.reduce((tt, x) => tt + paise(x.taxable), 0);
      w.old += paise(g.old_bills.total);
      w.cn += paise(g.credit_notes.amount);
      want.set(k, w);
    }
    for (const d of one.days) {
      for (const f of ['cash', 'upi', 'other', 'refunds', 'due']) dayWant[f] += paise(d[f]);
      dayWant.count += d.count;
    }
  }
  for (const g of all.gst) {
    const w = want.get(g.gstin || '');
    const got = {
      total: paise(g.total), b2b: g.b2b.reduce((tt, x) => tt + paise(x.taxable), 0), b2c: g.b2c.reduce((tt, x) => tt + paise(x.taxable), 0),
      hsn: g.hsn.reduce((tt, x) => tt + paise(x.taxable), 0), old: paise(g.old_bills.total), cn: paise(g.credit_notes.amount),
    };
    assert(w && JSON.stringify(got) === JSON.stringify(w), `${g.heading}: all ${JSON.stringify(got)} vs shops ${JSON.stringify(w)}`);
  }
  const dayGot = { cash: 0, upi: 0, other: 0, refunds: 0, due: 0, count: 0 };
  for (const d of all.days) {
    for (const f of ['cash', 'upi', 'other', 'refunds', 'due']) dayGot[f] += paise(d[f]);
    dayGot.count += d.count;
  }
  assert(JSON.stringify(dayGot) === JSON.stringify(dayWant), `days all ${JSON.stringify(dayGot)} vs shops ${JSON.stringify(dayWant)}`);
});


// ─── Cancelled bill with a credit note (Excel review round 1) ────────

const CXL_DAY = BILL_DAY; // the third spare of that day is still open

check('fixture: a billed sale fully refunded with a credit note, then cancelled', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  t.cx = await newSale(owner.token, t.shop, {});
  await moveSale(t.cx, CXL_DAY);
  const b = await api('POST', `/sales/${t.cx}/bill`, owner.token, {});
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  t.cxNumber = b.body.data.invoice_number;
  const cxd = await db.prepare("SELECT to_char(bill_date, 'YYYY-MM-DD') AS bd, status FROM sales WHERE id = ?").get(t.cx);
  assert(cxd.bd === CXL_DAY, `cx bill date ${cxd.bd}`);
  const rf = await api('POST', `/sales/${t.cx}/refund`, owner.token, { amount: 100, reason: 'Accounting test', refund_method: 'upi' });
  assert(rf.status === 201 && rf.body.data.credit_note_number, `refund ${rf.status} ${JSON.stringify(rf.body)}`);
  t.cxCn = rf.body.data.credit_note_number;
  await db.prepare('UPDATE refunds SET created_at = ?, processed_at = ? WHERE sale_id = ?').run(noonUtc(CXL_DAY), noonUtc(CXL_DAY), t.cx);
  const c = await api('PUT', `/sales/${t.cx}/cancel`, owner.token, { reason: 'Accounting test' });
  assert(c.status === 200, `cancel ${c.status} ${JSON.stringify(c.body)}`);
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const d = dayRow(s, CXL_DAY);
  assert(d && d.refunds === 0 && d.count === 3, `the cancelled sale and its refund are in no total: ${JSON.stringify(d)}`);
});

check('excel: a credit note on a cancelled bill is listed, labelled, and in no total', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const { wb } = await loadBook(owner.token, `${OCT}&location_id=${t.shop}`);
  const cn = wb.getWorksheet('Credit notes');
  const row = rowsOf(cn).find((r) => r.v[0] === t.cxCn);
  const st = colOf(cn, 'Status');
  assert(row && row.v[st.i] === 'Bill cancelled — not in totals', `row ${JSON.stringify(row)}`);
  const normal = rowsOf(cn).find((r) => r.v[0] === t.creditNote);
  assert(normal && normal.v[st.i] !== 'Bill cancelled — not in totals', 'a normal credit note keeps its own status');
  const ca = colOf(cn, 'Amount');
  assert(sumCol([totalRow(cn).v[ca.i]]) === sumCol(s.gst.map((g) => g.credit_notes.amount)), `credit notes total ${totalRow(cn).v[ca.i]}`);
  const dw = wb.getWorksheet('Day-wise sales');
  const rc = colOf(dw, 'Refunds');
  assert(sumCol([totalRow(dw).v[rc.i]]) === sumCol(s.days.map((d) => d.refunds)), 'day-wise refunds total');
  // The bill itself stays in the register as Cancelled and is out of the Total
  const br = wb.getWorksheet('Bill register');
  const reg = rowsOf(br).find((r) => r.v[0] === t.cxNumber);
  assert(reg && /Cancelled/.test(reg.v[colOf(br, 'Status').i]), `register ${JSON.stringify(reg)}`);
});

check('excel: Document summary counts Not used and Cancelled separately', async () => {
  const owner = await loginOwner();
  const rows = await numbers(owner.token, `${OCT}&location_id=${t.shop}`);
  const wantCancelled = rows.filter((r) => r.kind === 'bill' && r.status === 'Cancelled').length;
  const wantNotUsed = rows.filter((r) => r.kind === 'spare' && r.status === 'Not used').length;
  assert(wantCancelled >= 1 && wantNotUsed >= 1, `fixture ${wantCancelled} ${wantNotUsed}`);
  const { wb } = await loadBook(owner.token, `${OCT}&location_id=${t.shop}`);
  const grows = rowsOf(wb.getWorksheet('GST summary'));
  const a = grows.findIndex((r) => r.v[0] === 'Document summary');
  const header = grows[a + 1].v;
  assert(header[4] === 'Not used' && header[5] === 'Cancelled', `header ${JSON.stringify(header)}`);
  const tr = grows.slice(a).find((r) => String(r.v[0]).startsWith('Total'));
  assert(tr.v[4] === wantNotUsed && tr.v[5] === wantCancelled, `doc totals ${JSON.stringify(tr.v)} want ${wantNotUsed}/${wantCancelled}`);
  assert(tr.v[3] === rows.length, `count ${tr.v[3]} vs ${rows.length}`);
});

check('excel: Block total (all sales) equals the day-wise figures of the same shops', async () => {
  const owner = await loginOwner();
  for (const [loc, gstin] of [[t.shop, SHOP_GSTIN], [t.plain, null]]) {
    const { wb } = await loadBook(owner.token, `${OCT}&location_id=${loc}`);
    const dw = wb.getWorksheet('Day-wise sales');
    const tr = totalRow(dw);
    const dayAll = ['Cash', 'UPI', 'Other', 'Due'].reduce((a, h) => a + sumCol([tr.v[colOf(dw, h).i]]), 0);
    const blocks = rowsOf(wb.getWorksheet('GST summary')).filter((r) => r.v[0] === 'Block total (all sales)');
    assert(blocks.length === 1, `blocks ${blocks.length}`);
    assert(sumCol([blocks[0].v[1]]) === dayAll && dayAll > 0, `shop ${loc} (${gstin}): block ${blocks[0].v[1]} vs day-wise ${dayAll / 100}`);
  }
  const s = await summary(owner.token, OCT);
  const { wb } = await loadBook(owner.token, OCT);
  const blocks = rowsOf(wb.getWorksheet('GST summary')).filter((r) => r.v[0] === 'Block total (all sales)');
  assert(blocks.length === s.gst.length, `all-shop blocks ${blocks.length} vs ${s.gst.length}`);
  assert(sumCol(blocks.map((b) => b.v[1])) === sumCol(s.gst.map((g) => g.total)), 'all-shops block totals');
});

check('excel: dates are real Excel dates and a used spare on a cancelled bill is labelled', async () => {
  const owner = await loginOwner();
  const { wb } = await loadBook(owner.token, `${OCT}&location_id=${t.shop}`);
  const dw = wb.getWorksheet('Day-wise sales');
  const d = colOf(dw, 'Date');
  const cell = dw.getRow(d.headerRow + 1).getCell(d.i + 1);
  assert(cell.value instanceof Date && cell.numFmt === 'dd-mm-yyyy', `date cell ${cell.value} ${cell.numFmt}`);
  const sp = wb.getWorksheet('Spares');
  const st = colOf(sp, 'Status');
  const used = rowsOf(sp).find((r) => r.v[0] === t.cxNumber);
  assert(used && used.v[st.i] === 'Used (bill cancelled)', `spare of cancelled bill ${JSON.stringify(used)}`);
  const bt = colOf(sp, 'Bill total');
  const want = rowsOf(sp).filter((r) => r.v[st.i] === 'Used').reduce((a, r) => a + Math.round((r.v[bt.i] || 0) * 100), 0);
  assert(sumCol([totalRow(sp).v[bt.i]]) === want, `spares total ${totalRow(sp).v[bt.i]} vs ${want / 100}`);
});

// ─── Excel workbook (Task 2) ─────────────────────────────────────────

const SHEETS = ['Bill register', 'GST summary', 'Credit notes', 'Spares', 'Day-wise sales', 'Day-wise expenses'];

async function download(token, qs) {
  const base = process.env.API_BASE_URL || 'http://localhost:3001/api';
  return fetch(`${base}/accounting/export.xlsx?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
}
async function loadBook(token, qs) {
  const res = await download(token, qs);
  if (res.status !== 200) assert(false, `export ${qs}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  return { wb, res };
}
// Rows of a sheet: { n: row number, v: cell values, 0-based }
function rowsOf(ws) {
  const out = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => { out.push({ n, v: row.values.slice(1) }); });
  return out;
}
const totalRow = (ws) => rowsOf(ws).filter((r) => String(r.v[0] || '').startsWith('Total')).pop();
const colOf = (ws, header) => {
  for (const r of rowsOf(ws)) {
    const i = r.v.findIndex((x) => x === header);
    if (i >= 0) return { i, headerRow: r.n };
  }
  return null;
};
const sumCol = (xs) => xs.reduce((a, x) => a + Math.round((Number(x) || 0) * 100), 0);

check('excel: owner downloads six named sheets, frozen headers, ₹ format, file name', async () => {
  const owner = await loginOwner();
  const { wb, res } = await loadBook(owner.token, `${OCT}&location_id=${t.shop}`);
  assert(res.headers.get('content-type').startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), `type ${res.headers.get('content-type')}`);
  const names = wb.worksheets.map((w) => w.name);
  assert(JSON.stringify(names) === JSON.stringify(SHEETS), `sheets ${JSON.stringify(names)}`);
  for (const ws of wb.worksheets) {
    const v = ws.views && ws.views[0];
    assert(v && v.state === 'frozen', `${ws.name} not frozen ${JSON.stringify(v)}`);
    assert(totalRow(ws), `${ws.name} has no Total row`);
  }
  assert(wb.getWorksheet('GST summary').views[0].ySplit === 1, 'GST summary freezes only the top row');
  const dw = wb.getWorksheet('Day-wise sales');
  assert(String(dw.getRow(1).getCell(1).value).includes('Each sale is counted on its bill day'), `note ${dw.getRow(1).getCell(1).value}`);
  const c = colOf(dw, 'Cash');
  const fmt = dw.getRow(c.headerRow + 1).getCell(c.i + 1).numFmt;
  assert(fmt === '₹#,##0.00', `cash format ${fmt}`);
  const cd = res.headers.get('content-disposition');
  assert(cd === 'attachment; filename="accounting-test-shop-accounts-2026-10-01-to-2026-10-31.xlsx"', `disposition ${cd}`);
  const all = await download(owner.token, OCT);
  assert(/filename="all-shops-accounts-2026-10-01-to-2026-10-31\.xlsx"/.test(all.headers.get('content-disposition')), `all ${all.headers.get('content-disposition')}`);
  await all.arrayBuffer();
});

check('excel: Total rows equal the summary figures for the same range', async () => {
  const owner = await loginOwner();
  const s = await summary(owner.token, `${OCT}&location_id=${t.shop}`);
  const { wb } = await loadBook(owner.token, `${OCT}&location_id=${t.shop}`);
  const dw = wb.getWorksheet('Day-wise sales');
  const tr = totalRow(dw);
  for (const [h, f] of [['Cash', 'cash'], ['UPI', 'upi'], ['Other', 'other'], ['Due', 'due'], ['Refunds', 'refunds'], ['Net', 'net']]) {
    const c = colOf(dw, h);
    assert(sumCol([tr.v[c.i]]) === sumCol(s.days.map((d) => d[f])), `day-wise ${h}: ${tr.v[c.i]}`);
  }
  const cs = colOf(dw, 'Sales');
  assert(tr.v[cs.i] === s.days.reduce((a, d) => a + d.count, 0), `day-wise count ${tr.v[cs.i]}`);
  const headerVals = dw.getRow(colOf(dw, 'Date').headerRow).values.slice(1);
  const outHeaders = headerVals.filter((x) => String(x).startsWith('Kept outside register'));
  assert(outHeaders.length >= 1, 'kept outside register column');
  const outWant = sumCol(s.days.map((d) => d.outside_cash)) + sumCol(s.days.map((d) => d.outside_upi));
  const outGot = outHeaders.reduce((a, h) => a + sumCol([tr.v[colOf(dw, h).i]]), 0);
  assert(outGot === outWant && outWant > 0, `kept outside ${outGot} vs ${outWant}`);
  const ex = wb.getWorksheet('Day-wise expenses');
  const ea = colOf(ex, 'Amount');
  assert(sumCol([totalRow(ex).v[ea.i]]) === sumCol(s.expenses.by_day.map((d) => d.amount)), `expenses ${totalRow(ex).v[ea.i]}`);
  const cn = wb.getWorksheet('Credit notes');
  const ca = colOf(cn, 'Amount');
  assert(sumCol([totalRow(cn).v[ca.i]]) === sumCol(s.gst.map((g) => g.credit_notes.amount)), `credit notes ${totalRow(cn).v[ca.i]}`);
  const billRows = await numbers(owner.token, `${OCT}&location_id=${t.shop}&kind=bill`);
  const br = wb.getWorksheet('Bill register');
  const bt = colOf(br, 'Total');
  assert(sumCol([totalRow(br).v[bt.i]]) === sumCol(billRows.filter((r) => r.status === 'Issued').map((r) => r.total)), `register ${totalRow(br).v[bt.i]}`);
  const gs = wb.getWorksheet('GST summary');
  const grows = rowsOf(gs);
  const at = (label, from = 0) => grows.findIndex((r, i) => i >= from && r.v[0] === label);
  for (const g of s.gst) assert(at(g.heading) >= 0, `GST block heading ${g.heading} missing`);
  const mine = s.gst.find((g) => g.gstin === SHOP_GSTIN);
  const b0 = at(mine.heading);
  const totalAfter = (label) => {
    const a = at(label, b0);
    assert(a > 0, `sub-table ${label} missing`);
    return grows.slice(a).find((r) => String(r.v[0]).startsWith('Total'));
  };
  assert(sumCol([totalAfter('HSN summary').v[2]]) === sumCol(mine.hsn.map((x) => x.taxable)), 'hsn taxable total');
  assert(sumCol([totalAfter('B2C (by rate)').v[4]]) === sumCol(mine.b2c.map((x) => x.total)), 'b2c total');
  assert(sumCol([totalAfter('Old bills (no GST split)').v[2]]) === sumCol([mine.old_bills.total]), 'old bills total');
  assert(sumCol([totalAfter('B2B').v[7]]) === sumCol(mine.b2b.map((x) => x.total)), 'b2b total');
  totalAfter('Document summary'); totalAfter('Credit notes');
});

check('excel: an empty range gives six sheets with zero Total rows', async () => {
  const owner = await loginOwner();
  const { wb } = await loadBook(owner.token, `from=2031-01-01&to=2031-01-31&location_id=${t.shop}`);
  assert(wb.worksheets.length === 6, 'six sheets');
  for (const ws of wb.worksheets) {
    const tr = totalRow(ws);
    assert(tr, `${ws.name} no Total row`);
    for (const x of tr.v.slice(1)) assert(x == null || x === '' || x === 0, `${ws.name} total ${JSON.stringify(tr.v)}`);
  }
});

check('excel: counter staff get 403; a bad range gets JSON 400 and no file', async () => {
  const r1 = await download(mint(COUNTER_ID), OCT);
  assert(r1.status === 403, `counter ${r1.status}`);
  await r1.text();
  const owner = await loginOwner();
  const r2 = await download(owner.token, 'from=2026-01-01&to=2027-06-30');
  assert(r2.status === 400 && /json/.test(r2.headers.get('content-type')) && !r2.headers.get('content-disposition'), `bad range ${r2.status} ${r2.headers.get('content-type')}`);
  assert((await r2.json()).message === RANGE_MSG, 'message');
});

// ─── Bill and credit note views for the bills PDF (PR 3 Task 3) ──────

async function billsPage(token, qs) {
  const r = await api('GET', `/accounting/bills?${qs}`, token);
  return r;
}

check('bills: every bill and credit note in number order, views equal the invoice route', async () => {
  const owner = await loginOwner();
  const rows = await numbers(owner.token, `${OCT}&location_id=${t.shop}`);
  const want = rows.filter((r) => r.kind === 'bill' || r.kind === 'credit_note');
  const r = await billsPage(owner.token, `${OCT}&location_id=${t.shop}`);
  assert(r.status === 200 && r.body.success === true, `bills ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  const d = r.body.data;
  assert(d.total === want.length && d.items.length === want.length && d.offset === 0 && d.limit === 500, `counts ${d.total}/${d.items.length}/${d.offset}/${d.limit} want ${want.length}`);
  assert(JSON.stringify(d.items.map((i) => i.number)) === JSON.stringify(want.map((x) => x.number)), 'number order');
  const paper = d.items.find((i) => i.number === t.hbOwnerNumber);
  assert(paper && paper.kind === 'bill' && paper.status === 'Issued', 'paper bill included');
  const cx = d.items.find((i) => i.number === t.cxNumber);
  assert(cx && cx.status === 'Cancelled', `cancelled bill included ${JSON.stringify(cx && cx.status)}`);
  for (const it of d.items.filter((i) => i.kind === 'bill')) {
    const inv = await api('GET', `/sales/${rows.find((x) => x.number === it.number).sale_id}/invoice`, owner.token);
    assert(inv.status === 200 && JSON.stringify(inv.body.data) === JSON.stringify(it.view), `view of ${it.number} differs from invoice route`);
  }
  // a credit note comes after its own bill and carries the credit note view
  const cn = d.items.find((i) => i.number === t.creditNote);
  assert(cn && cn.kind === 'credit_note' && cn.view && cn.view.credit_note_number === t.creditNote, `credit note view ${JSON.stringify(cn && cn.view && cn.view.credit_note_number)}`);
  const cn2 = await api('GET', `/sales/${rows.find((x) => x.number === t.creditNote).sale_id}/credit-note`, owner.token);
  assert(JSON.stringify(cn2.body.data) === JSON.stringify(cn.view), 'credit note view equals the credit-note route');
  // order is numbersInRange's (series, then number): credit notes are a series of their own, so
  // they are not forced to follow their bill
  const cxcn = d.items.find((i) => i.number === t.cxCn);
  assert(cxcn && cxcn.status === 'Bill cancelled — not in totals', `cancelled-bill credit note ${cxcn && cxcn.status}`);
});

check('numbers: a credit note on a later-cancelled bill says so; a normal one keeps its own status', async () => {
  const owner = await loginOwner();
  const rows = await numbers(owner.token, `${OCT}&location_id=${t.shop}`);
  const cx = rows.find((r) => r.number === t.cxCn);
  assert(cx && cx.kind === 'credit_note' && cx.status === 'Bill cancelled — not in totals', `cancelled-bill credit note ${JSON.stringify(cx && cx.status)}`);
  const normal = rows.find((r) => r.number === t.creditNote);
  assert(normal && normal.status === `Credit note against ${t.s3Number}`, `normal credit note ${JSON.stringify(normal && normal.status)}`);
  const only = await numbers(owner.token, `${OCT}&location_id=${t.shop}&kind=credit_note`);
  assert(only.find((r) => r.number === t.cxCn).status === cx.status, 'the kind filter keeps the status');
});

check('bills: paging by limit and offset, limit clamped to 500, bad paging gets plain 400', async () => {
  const owner = await loginOwner();
  const base = `${OCT}&location_id=${t.shop}`;
  const all = (await billsPage(owner.token, base)).body.data;
  const p1 = (await billsPage(owner.token, `${base}&limit=1`)).body.data;
  const p2 = (await billsPage(owner.token, `${base}&limit=1&offset=1`)).body.data;
  assert(p1.items.length === 1 && p1.total === all.total && p1.limit === 1 && p1.offset === 0, 'page 1');
  assert(p2.items.length === 1 && p2.total === all.total && p2.offset === 1 && p2.items[0].number === all.items[1].number, 'page 2');
  const big = (await billsPage(owner.token, `${base}&limit=9999`)).body.data;
  assert(big.limit === 500, `limit clamp ${big.limit}`);
  const zero = (await billsPage(owner.token, `${base}&limit=0`)).body.data;
  assert(zero.limit === 1, `limit floor ${zero.limit}`);
  for (const q of ['offset=-1', 'offset=abc', 'limit=x', 'limit=1.5']) {
    const r = await billsPage(owner.token, `${base}&${q}`);
    assert(r.status === 400 && r.body.message === 'Something went wrong with the page of bills. Try again.', `${q} ${r.status} ${JSON.stringify(r.body)}`);
  }
  const past = (await billsPage(owner.token, `${base}&offset=${all.total + 5}`)).body.data;
  assert(past.items.length === 0 && past.total === all.total && past.not_used.length === 0, 'past the end');
});

check('bills: Not used spares only on the first page; counter 403; bad range 400', async () => {
  const owner = await loginOwner();
  const base = `${OCT}&location_id=${t.shop}`;
  const first = (await billsPage(owner.token, `${base}&limit=1`)).body.data;
  const nu = first.not_used.find((x) => x.number === t.notUsed.invoice_number);
  assert(nu && nu.day === TOP_DAY && 'note' in nu, `not_used ${JSON.stringify(first.not_used)}`);
  assert(first.not_used.every((x) => Object.keys(x).sort().join() === 'day,note,number'), 'not_used shape');
  const second = (await billsPage(owner.token, `${base}&limit=1&offset=1`)).body.data;
  assert(second.not_used.length === 0, 'not_used only at offset 0');
  const c = await billsPage(mint(COUNTER_ID), base);
  assert(c.status === 403, `counter ${c.status}`);
  const bad = await billsPage(owner.token, 'from=2026-01-01&to=2027-06-30');
  assert(bad.status === 400 && bad.body.message === RANGE_MSG, 'bad range');
});

check('a close top-up a paper bill used up whole (₹0) is not counted as a sale', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const q = `from=${TOP_DAY}&to=${TOP_DAY}&location_id=${t.shop}`;
  const before = await summary(owner.token, q);
  const b = dayRow(before, TOP_DAY);
  assert(b && b.count === 2 && b.cash === 500, `before ${JSON.stringify(b)}`);
  // the paper bill takes the rest of the top-up: it becomes a Rs 0 sale
  await db.prepare('UPDATE sales SET grand_total = 0 WHERE id = ?').run(t.top);
  await db.prepare('UPDATE payments SET amount = 0 WHERE sale_id = ?').run(t.top);
  const after = await summary(owner.token, q);
  const a = dayRow(after, TOP_DAY);
  assert(a && a.count === 1 && a.cash === 300, `after ${JSON.stringify(a)}`);
  assert(after.sales.all.count === before.sales.all.count - 1 && paise(after.sales.all.total) === paise(before.sales.all.total) - 20000, `all ${JSON.stringify(after.sales.all)} vs ${JSON.stringify(before.sales.all)}`);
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
