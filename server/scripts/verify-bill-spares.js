#!/usr/bin/env node
/**
 * Live verification of spare bills (bills PR 2). Local dev only.
 * Organised by task section; later tasks append below.
 *
 * Usage (the server must run with DISABLE_BILL_SPARES_SCHEDULER=1):
 *   API_BASE_URL=http://localhost:3108/api DATABASE_URL=<local> \
 *   VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node scripts/verify-bill-spares.js
 *
 * Every check that reserves spares picks past days with no sale and no
 * register at any shop, puts its own backdated test sale or register there,
 * and passes `today` so only those days are due. Cleanup deletes exactly the
 * spares, spare days, sales, registers and shops it made and restores every
 * bill counter row and setting it changed, even after a failed check.
 */
const h = require('./lib/verify-harness');
const { withMoneyTx } = require('../config/database-async');
const inv = require('../utils/invoice-number');
const { todayStr, getTimezone } = require('../utils/time');

const { check, api, loginOwner, assert, getDb, TEST_LOCATION_ID } = h;
const LOC = TEST_LOCATION_ID; // 4

let spares = null;
function bs() {
  // Loaded lazily so a missing module fails the checks, not the whole run
  if (!spares) spares = require('../utils/bill-spares');
  return spares;
}

// ─── Saved state, restored in cleanup ────────────────────────────────

const created = { saleIds: [], registerIds: [], locationIds: [], spareIds: [], spareDays: [] };
// Counter keys these checks can move, saved key by key before first use and
// put back exactly in cleanup. No other counter row is touched.
const COUNTER_KEYS = [`bill:loc:${LOC}`, 'bill:all', `credit_bill:loc:${LOC}`];
const savedCounters = new Map(); // series_key -> its rows (every fy)
let savedSettings = null;
const SETTING_KEYS = ['bill_spares_from', 'bill_spares_per_day', 'invoice_series_mode'];

async function touchCounter(key) {
  if (savedCounters.has(key)) return;
  const db = await getDb();
  savedCounters.set(key, await db.prepare('SELECT series_key, fy, last_no FROM invoice_counters WHERE series_key = ?').all(key));
}

async function saveState() {
  if (savedSettings) return;
  const db = await getDb();
  for (const k of COUNTER_KEYS) await touchCounter(k);
  savedSettings = {};
  for (const k of SETTING_KEYS) {
    const r = await db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    savedSettings[k] = r ? r.value : null;
  }
}

async function setSetting(key, value) {
  await saveState();
  const db = await getDb();
  await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(String(value), key);
}

async function restoreSettings() {
  const db = await getDb();
  for (const k of SETTING_KEYS) {
    if (savedSettings && savedSettings[k] != null) await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(savedSettings[k], k);
  }
}

// Runs reserveDueSpares in its own committed money transaction and records
// exactly the spare and spare-day rows that call made.
async function reserve(opts) {
  await saveState();
  return withMoneyTx(async (tx) => {
    const before = await tx.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM bill_spares').get();
    const daysBefore = await tx.prepare("SELECT location_id, to_char(for_date, 'YYYY-MM-DD') AS d FROM bill_spare_days").all();
    const had = new Set(daysBefore.map((r) => `${r.location_id}|${r.d}`));
    const made = await bs().reserveDueSpares(tx, opts);
    const rows = await tx.prepare("SELECT id, location_id, series_key, fy, invoice_number, to_char(for_date, 'YYYY-MM-DD') AS for_date, status FROM bill_spares WHERE id > ? ORDER BY id").all(before.m);
    for (const r of rows) created.spareIds.push(r.id);
    const daysAfter = await tx.prepare("SELECT location_id, to_char(for_date, 'YYYY-MM-DD') AS d, spares FROM bill_spare_days").all();
    const newDays = daysAfter.filter((r) => !had.has(`${r.location_id}|${r.d}`));
    for (const r of newDays) created.spareDays.push({ location_id: r.location_id, d: r.d });
    return { made, rows, days: newDays };
  });
}

// Shop days (YYYY-MM-DD, shop time) in this financial year before
// yesterday with no sale and no register at any shop, oldest first.
let freeDays = null;
async function takeFreeDays(n, { consecutive = false } = {}) {
  const db = await getDb();
  const tz = getTimezone();
  if (!freeDays) {
    const fyStart = `${inv.financialYear().fy.slice(0, 4)}-04-02`;
    const rows = await db.prepare(`
      SELECT to_char(d, 'YYYY-MM-DD') AS d FROM generate_series(?::date, (?::date - 2), '1 day') d
      WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE ((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date = d::date)
        AND NOT EXISTS (SELECT 1 FROM cash_registers c WHERE ((c.opened_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date = d::date)
      ORDER BY d
    `).all(fyStart, todayStr(), tz, tz);
    freeDays = rows.map((r) => r.d);
  }
  for (let i = 0; i + n <= freeDays.length; i++) {
    const pick = freeDays.slice(i, i + n);
    if (!consecutive || pick.every((d, j) => j === 0 || addDays(pick[0], j) === d)) {
      freeDays.splice(i, n);
      return pick;
    }
  }
  throw new Error(`no ${n} free days left`);
}

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// The UTC timestamp of noon shop time on a day (Asia/Kolkata has no DST)
function noonUtc(day) {
  const { localMidnightUtc } = require('../utils/time');
  return new Date(localMidnightUtc(day, getTimezone()).getTime() + 12 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

async function newSale(token, body) {
  await saveState();
  const res = await api('POST', '/sales', token, {
    location_id: LOC, order_type: 'walk_in', channel: 'walk_in', skip_assignment: true,
    items: [{ product_name: 'Spare bills test roses', quantity: 1, unit_price: 100, tax_rate: 0 }],
    payments: [{ method: 'upi', amount: 100 }],
    ...body,
  });
  if (res.body && res.body.data && res.body.data.id) created.saleIds.push(res.body.data.id);
  assert(res.status === 201, `sale ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.id;
}

// A test sale at loc 4, moved to noon of `day`
async function saleOn(token, day) {
  const id = await newSale(token, {});
  const db = await getDb();
  await db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(noonUtc(day), id);
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(noonUtc(day), id);
  return id;
}

// A closed register row at a shop, opened at noon of `day`
async function registerOn(locationId, day, ownerId) {
  const db = await getDb();
  const r = await db.prepare(`
    INSERT INTO cash_registers (location_id, opened_by, opening_balance, opened_at, closed_at, date, status)
    VALUES (?, ?, 0, ?, ?, ?, 'closed')
  `).run(locationId, ownerId, noonUtc(day), noonUtc(day), day);
  created.registerIds.push(r.lastInsertRowid);
  return r.lastInsertRowid;
}

const tail = (num) => Number(String(num).split('/').pop());

// ─── Task 1: reserving spares ────────────────────────────────────────

let t1Day = null; let t1Last = null;

check('day with a sale gets 3 spares after it ends', async () => {
  const owner = await loginOwner();
  const [d] = await takeFreeDays(1);
  t1Day = d;
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  await saleOn(owner.token, d);
  const r = await reserve({ locationId: LOC, today: addDays(d, 1) });
  assert(r.made === 3, `made ${r.made}`);
  assert(r.rows.length === 3, `rows ${r.rows.length}`);
  assert(r.rows.every((x) => x.status === 'open' && x.for_date === d && Number(x.location_id) === LOC && x.series_key === 'bill:loc:4'), JSON.stringify(r.rows));
  const n = r.rows.map((x) => tail(x.invoice_number));
  assert(n[1] === n[0] + 1 && n[2] === n[1] + 1, `not consecutive: ${n}`);
  assert(r.days.length === 1 && Number(r.days[0].spares) === 3 && r.days[0].d === d, `days ${JSON.stringify(r.days)}`);
  t1Last = r.rows[2].invoice_number;
});

check('spares sit before the next day\'s first bill', async () => {
  assert(t1Last, 'needs the spares from the check above');
  const owner = await loginOwner();
  // Nothing else is due: the start moves to today, day D already has its row
  await setSetting('bill_spares_from', todayStr());
  const id = await newSale(owner.token, {});
  const b = await api('POST', `/sales/${id}/bill`, owner.token, {});
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  assert(tail(b.body.data.invoice_number) === tail(t1Last) + 1, `bill ${b.body.data.invoice_number} after spare ${t1Last}`);
});

check('a day is reserved once', async () => {
  assert(t1Day, 'needs day D');
  await setSetting('bill_spares_from', t1Day);
  const r = await reserve({ locationId: LOC, today: addDays(t1Day, 1) });
  assert(r.made === 0 && r.rows.length === 0 && r.days.length === 0, JSON.stringify(r));
});

check('a day with no sale and no register gets none', async () => {
  const [d] = await takeFreeDays(1);
  await setSetting('bill_spares_from', d);
  const r = await reserve({ locationId: LOC, today: addDays(d, 1) });
  assert(r.made === 0 && r.rows.length === 0 && r.days.length === 0, JSON.stringify(r));
});

check('setting 0 reserves 0 but marks the day done', async () => {
  const owner = await loginOwner();
  const [d] = await takeFreeDays(1);
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '0');
  try {
    await saleOn(owner.token, d);
    const r = await reserve({ locationId: LOC, today: addDays(d, 1) });
    assert(r.made === 0 && r.rows.length === 0, JSON.stringify(r));
    assert(r.days.length === 1 && Number(r.days[0].spares) === 0 && r.days[0].d === d, `days ${JSON.stringify(r.days)}`);
  } finally {
    await setSetting('bill_spares_per_day', '3');
  }
});

check('days before bill_spares_from get none', async () => {
  const owner = await loginOwner();
  const [d, next] = await takeFreeDays(2, { consecutive: true });
  await saleOn(owner.token, d);
  await setSetting('bill_spares_from', next);
  const r = await reserve({ locationId: LOC, today: addDays(next, 1) });
  assert(r.made === 0 && r.rows.length === 0 && r.days.length === 0, JSON.stringify(r));
});

check('a blank bill_spares_from is set to today once', async () => {
  await setSetting('bill_spares_from', '');
  const db = await getDb();
  const day = await withMoneyTx((tx) => bs().sparesStart(tx));
  assert(day === todayStr(), `start ${day}`);
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'bill_spares_from'").get();
  assert(row.value === todayStr(), `stored ${row.value}`);
  assert(await withMoneyTx((tx) => bs().sparesStart(tx)) === todayStr(), 'second call changed it');
});

check('all mode: two shops share bill:all, ordered by day then shop', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const [d, d2] = await takeFreeDays(2, { consecutive: true });
  const shop = await db.prepare("INSERT INTO locations (name, type, created_by) VALUES ('Spare bills test shop', 'shop', ?)").run(owner.id);
  created.locationIds.push(shop.lastInsertRowid);
  const other = Number(shop.lastInsertRowid);
  assert(other > LOC, `test shop id ${other}`);
  await touchCounter(`bill:loc:${other}`);
  await setSetting('invoice_series_mode', 'all');
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  try {
    await registerOn(other, d, owner.id); // a register opened that day counts
    await saleOn(owner.token, d);
    await saleOn(owner.token, d2);
    const r = await reserve({ today: addDays(d2, 1) });
    assert(r.made === 9, `made ${r.made}: ${JSON.stringify(r.rows)}`);
    const order = r.rows.map((x) => `${x.for_date}@${x.location_id}`);
    const want = [...Array(3).fill(`${d}@${LOC}`), ...Array(3).fill(`${d}@${other}`), ...Array(3).fill(`${d2}@${LOC}`)];
    assert(JSON.stringify(order) === JSON.stringify(want), `order ${order}`);
    assert(r.rows.every((x) => x.series_key === 'bill:all'), 'series key');
    const n = r.rows.map((x) => tail(x.invoice_number));
    assert(n.every((v, i) => i === 0 || v === n[i - 1] + 1), `not consecutive: ${n}`);
    assert(r.days.length === 3, `days ${JSON.stringify(r.days)}`);
  } finally {
    await setSetting('invoice_series_mode', savedSettings.invoice_series_mode || 'shop');
  }
});

check('31 March spares use the earlier financial year', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const d = '2026-03-31';
  const busy = await db.prepare("SELECT 1 AS x FROM bill_spare_days WHERE location_id = ? AND for_date = ?").get(LOC, d);
  assert(!busy, '31 March already has spares at loc 4');
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  await saleOn(owner.token, d);
  const r = await reserve({ locationId: LOC, today: '2026-04-01' });
  assert(r.made === 3, `made ${r.made}`);
  assert(r.rows.every((x) => x.fy === '2025-26' && /\/2526\/\d{4}$/.test(x.invoice_number)), JSON.stringify(r.rows));
});

check('settings refuse bill_spares_per_day 11 with the exact copy', async () => {
  const owner = await loginOwner();
  await saveState();
  for (const bad of [11, -1, 'abc', 2.5]) {
    const r = await api('PUT', '/settings', owner.token, { settings: { bill_spares_per_day: bad } });
    assert(r.status === 400 && r.body.message === 'Spare bills each day must be from 0 to 10.', `${bad}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  try {
    const ok = await api('PUT', '/settings', owner.token, { settings: { bill_spares_per_day: 5 } });
    assert(ok.status === 200, `5: ${ok.status} ${JSON.stringify(ok.body)}`);
    const db = await getDb();
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'bill_spares_per_day'").get();
    assert(row.value === '5', `stored ${row.value}`);
  } finally {
    await setSetting('bill_spares_per_day', savedSettings.bill_spares_per_day || '3');
  }
});

check('scheduler does nothing when DISABLE_BILL_SPARES_SCHEDULER is 1', async () => {
  const prev = process.env.DISABLE_BILL_SPARES_SCHEDULER;
  process.env.DISABLE_BILL_SPARES_SCHEDULER = '1';
  let called = false;
  try {
    const t = bs().scheduleBillSpares(async () => { called = true; throw new Error('should not run'); });
    if (t) clearInterval(t);
    await new Promise((r) => setTimeout(r, 50));
    assert(!t && !called, 'scheduler ran');
  } finally {
    if (prev === undefined) delete process.env.DISABLE_BILL_SPARES_SCHEDULER; else process.env.DISABLE_BILL_SPARES_SCHEDULER = prev;
  }
});

// The spare and spare-day rows made since `beforeId` / not in `hadDays`,
// recorded for cleanup.
async function recordNewSpares(db, beforeId, hadDays) {
  const rows = await db.prepare("SELECT id, invoice_number, to_char(for_date, 'YYYY-MM-DD') AS for_date FROM bill_spares WHERE id > ? ORDER BY id").all(beforeId);
  for (const r of rows) created.spareIds.push(r.id);
  const days = (await db.prepare("SELECT location_id, to_char(for_date, 'YYYY-MM-DD') AS d FROM bill_spare_days").all())
    .filter((r) => !hadDays.has(`${r.location_id}|${r.d}`));
  for (const r of days) created.spareDays.push({ location_id: r.location_id, d: r.d });
  return { rows, days };
}

async function spareSnapshot(db) {
  const max = await db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM bill_spares').get();
  const days = await db.prepare("SELECT location_id, to_char(for_date, 'YYYY-MM-DD') AS d FROM bill_spare_days").all();
  return { beforeId: max.m, hadDays: new Set(days.map((r) => `${r.location_id}|${r.d}`)) };
}

check('a real bill number reserves the due spares first, then comes right after them', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const [d] = await takeFreeDays(1);
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  await saleOn(owner.token, d);
  const snap = await spareSnapshot(db);
  let num; let made;
  try {
    // The real path: series 'bill', no skipSpares. The day after D is the
    // bill day, so only D is due.
    num = await withMoneyTx((tx) => inv.nextNumber(tx, LOC, 'invoice', addDays(d, 1), { series: 'bill' }));
  } finally {
    made = await recordNewSpares(db, snap.beforeId, snap.hadDays);
  }
  assert(made.rows.length === 3 && made.rows.every((r) => r.for_date === d), `spares ${JSON.stringify(made.rows)}`);
  assert(made.days.length === 1 && made.days[0].d === d, `days ${JSON.stringify(made.days)}`);
  assert(tail(num.number) === tail(made.rows[2].invoice_number) + 1, `number ${num.number} after spares ${made.rows.map((r) => r.invoice_number)}`);
});

check('a credit note number reserves nothing', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const [d] = await takeFreeDays(1);
  await setSetting('bill_spares_from', d);
  await saleOn(owner.token, d);
  const snap = await spareSnapshot(db);
  let made;
  try {
    await withMoneyTx((tx) => inv.nextNumber(tx, LOC, 'credit_note', addDays(d, 1), { series: 'bill' }));
  } finally {
    made = await recordNewSpares(db, snap.beforeId, snap.hadDays);
  }
  assert(made.rows.length === 0 && made.days.length === 0, JSON.stringify(made));
});

// ─── Task 2: register safety ─────────────────────────────────────────

const { computeRegisterClose, computeShutTimePayments } = require('../utils/register-close');
const { listBags } = require('../utils/helper-bags');

const t2 = { saleId: null, regA: null, regB: null };

async function statusFigures(token) {
  const r = await api('GET', `/sales/register/status?location_id=${LOC}`, token);
  assert(r.status === 200 && r.body.isOpen, `status ${r.status} ${JSON.stringify(r.body)}`);
  const x = r.body.data;
  return {
    expected_cash: Number(x.expected_cash), cash: Number(x.total_cash_sales),
    upi: Number(x.total_upi_sales), card: Number(x.total_card_sales),
  };
}

async function previewFigures(token, actual) {
  const r = await api('PUT', '/sales/register/close', token, { location_id: LOC, actual_cash: actual, preview: true });
  assert(r.status === 200 && r.body.data && r.body.data.preview === true, `preview ${r.status} ${JSON.stringify(r.body)}`);
  return { expected_cash: Number(r.body.data.expected_cash), shut: r.body.data.shut_time_payments };
}

async function bagFigures() {
  const db = await getDb();
  return JSON.stringify((await listBags(db, LOC)).map((b) => [b.staff_id, Number(b.held), Number(b.sale_count)]));
}

// Payment rows a hand bill keeps outside the register, on a sale marked as
// a hand bill. `at` is an SQL expression for created_at.
async function addOutsidePayments(saleId, at, rows, receivedBy) {
  const db = await getDb();
  await db.prepare("UPDATE sales SET entry_mode = 'spare' WHERE id = ?").run(saleId);
  for (const [method, amount] of rows) {
    await db.prepare(`INSERT INTO payments (sale_id, method, amount, received_by, created_at, outside_register) VALUES (?, ?, ?, ?, ${at}, 1) RETURNING id`).get(saleId, method, amount, receivedBy);
  }
}

check('register status, close preview and close leave out payments kept outside the register', async () => {
  const owner = await loginOwner();
  const reg = await h.openRegister(owner.token, LOC, 0);
  t2.regA = reg.id;
  t2.saleId = await newSale(owner.token, {}); // a normal ₹100 UPI sale in this session
  const before = await statusFigures(owner.token);
  const prevBefore = await previewFigures(owner.token, before.expected_cash);
  const bagsBefore = await bagFigures();
  assert(before.upi >= 100, `the normal sale is counted: ${JSON.stringify(before)}`);

  await addOutsidePayments(t2.saleId, 'CURRENT_TIMESTAMP', [['cash', 70], ['upi', 30], ['card', 20]], owner.id);

  const after = await statusFigures(owner.token);
  assert(JSON.stringify(after) === JSON.stringify(before), `status before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
  const prevAfter = await previewFigures(owner.token, before.expected_cash);
  assert(prevAfter.expected_cash === prevBefore.expected_cash, `preview before ${prevBefore.expected_cash} after ${prevAfter.expected_cash}`);
  assert(await bagFigures() === bagsBefore, 'helper bags changed');

  const closed = await h.closeRegisterWith(owner.token, LOC, before.expected_cash);
  assert(Number(closed.total_cash_sales) === before.cash && Number(closed.total_upi_sales) === before.upi && Number(closed.total_card_sales) === before.card,
    `saved ${closed.total_cash_sales}/${closed.total_upi_sales}/${closed.total_card_sales} want ${before.cash}/${before.upi}/${before.card}`);
  assert(Number(closed.discrepancy) === 0, `discrepancy ${closed.discrepancy}`);

  // What scripts/reconcile-registers.js compares
  const calc = await withMoneyTx(async (tx) => {
    const row = await tx.prepare('SELECT * FROM cash_registers WHERE id = ?').get(reg.id);
    return computeRegisterClose(tx, row, LOC, { until: row.closed_at });
  });
  const pt = calc.paymentTotals;
  assert(Number(pt.cash_total) === Number(closed.total_cash_sales) && Number(pt.upi_total) === Number(closed.total_upi_sales)
    && Number(pt.card_total) === Number(closed.total_card_sales) && Number(calc.expectedCash) === Number(closed.expected_cash),
    `reconcile ${JSON.stringify(calc.paymentTotals)} ${calc.expectedCash} saved ${JSON.stringify(closed)}`);

  const hist = await api('GET', `/sales/register/history?location_id=${LOC}&limit=200`, owner.token);
  const row = (hist.body.data || []).find((r) => r.id === reg.id);
  assert(row, 'session missing from history');
  for (const k of ['total_cash_sales', 'total_upi_sales', 'total_card_sales', 'expected_cash', 'discrepancy']) {
    assert(Number(row[k]) === Number(closed[k]), `history ${k} ${row[k]} saved ${closed[k]}`);
  }
  assert(await bagFigures() === bagsBefore, 'helper bags changed after close');
});

check('shut-time payments leave out payments kept outside the register', async () => {
  assert(t2.regA && t2.saleId, 'needs the closed session above');
  const owner = await loginOwner();
  const db = await getDb();
  await new Promise((r) => setTimeout(r, 1200)); // a real gap between the two sessions
  const regB = await h.openRegister(owner.token, LOC, 0);
  t2.regB = regB.id;
  const shut = () => withMoneyTx(async (tx) => {
    const row = await tx.prepare('SELECT * FROM cash_registers WHERE id = ?').get(regB.id);
    return computeShutTimePayments(tx, row, LOC);
  });
  const before = await shut();
  assert(before.since, `no shut gap: ${JSON.stringify(before)}`);
  const gap = `(SELECT a.closed_at + (b.opened_at - a.closed_at) / 2 FROM cash_registers a, cash_registers b WHERE a.id = ${Number(t2.regA)} AND b.id = ${Number(regB.id)})`;
  // Control: a normal UPI payment in the gap is counted, so the check can see one
  const ctl = await db.prepare(`INSERT INTO payments (sale_id, method, amount, received_by, created_at) VALUES (?, 'upi', 11, ?, ${gap}) RETURNING id`).get(t2.saleId, owner.id);
  const withCtl = await shut();
  await db.prepare('DELETE FROM payments WHERE id = ?').run(ctl.id);
  assert(Math.round((withCtl.upi - before.upi) * 100) === 1100, `control not counted: ${JSON.stringify(before)} ${JSON.stringify(withCtl)}`);

  await addOutsidePayments(t2.saleId, gap, [['upi', 40], ['card', 25]], owner.id);
  const after = await shut();
  assert(after.upi === before.upi && after.card === before.card, `shut before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
  const prev = await previewFigures(owner.token, 0);
  assert(prev.shut.upi === before.upi && prev.shut.card === before.card, `preview shut ${JSON.stringify(prev.shut)} want ${JSON.stringify(before)}`);
  const st = await api('GET', `/sales/register/status?location_id=${LOC}`, owner.token);
  const sp = st.body.data && st.body.data.shut_time_payments;
  assert(sp && sp.upi === before.upi && sp.card === before.card, `status shut ${JSON.stringify(sp)}`);
  await h.closeRegisterWith(owner.token, LOC, Number(st.body.data.expected_cash) || 0);
});

check('Edit Sale refuses a hand-bill sale', async () => {
  assert(t2.saleId, 'needs the hand-bill sale above');
  const owner = await loginOwner();
  const db = await getDb();
  const s = await db.prepare('SELECT entry_mode FROM sales WHERE id = ?').get(t2.saleId);
  assert(s.entry_mode === 'spare', `entry_mode ${s.entry_mode}`);
  for (const body of [{ order_notes: 'changed' }, { payments: [{ method: 'cash', amount: 100 }] }]) {
    const r = await api('PUT', `/sales/${t2.saleId}`, owner.token, body);
    assert(r.status === 409 && r.body.message === 'Change this paper bill from Spare bills.', `${JSON.stringify(body)}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const after = await db.prepare('SELECT customer_notes, (SELECT COUNT(*) FROM payments WHERE sale_id = ?) AS n FROM sales WHERE id = ?').get(t2.saleId, t2.saleId);
  assert(after.customer_notes !== 'changed' && Number(after.n) === 6, `sale changed: ${JSON.stringify(after)}`);
});

// ─── Cleanup ─────────────────────────────────────────────────────────

async function cleanup() {
  const db = await getDb();
  for (const id of created.spareIds) {
    try { await db.prepare('DELETE FROM bill_spares WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: spare ${id}: ${e.message})`); }
  }
  for (const k of created.spareDays) {
    try { await db.prepare('DELETE FROM bill_spare_days WHERE location_id = ? AND for_date = ? RETURNING 1 AS ok').run(k.location_id, k.d); } catch (e) { console.error(`   (cleanup warning: spare day ${k.d}: ${e.message})`); }
  }
  for (const id of created.saleIds) {
    try {
      await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(id);
      await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'sale' AND entity_id = ?").run(id);
      await db.prepare('DELETE FROM notifications WHERE data LIKE ? OR data LIKE ?').run(`%"saleId":${id},%`, `%"saleId":${id}}%`);
      await db.prepare('DELETE FROM sales WHERE id = ?').run(id);
    } catch (e) { console.error(`   (cleanup warning: sale ${id}: ${e.message})`); }
  }
  for (const id of [...created.registerIds, ...h.createdRegisterIds]) {
    try { await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'cash_register' AND entity_id = ?").run(id); } catch (e) { console.error(`   (cleanup warning: register audit ${id}: ${e.message})`); }
  }
  for (const id of created.registerIds) {
    try { await db.prepare('DELETE FROM cash_registers WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: register ${id}: ${e.message})`); }
  }
  for (const id of created.locationIds) {
    try { await db.prepare('DELETE FROM locations WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: shop ${id}: ${e.message})`); }
  }
  for (const [key, rows] of savedCounters) {
    try {
      await db.prepare('DELETE FROM invoice_counters WHERE series_key = ? RETURNING 1 AS ok').run(key);
      for (const c of rows) {
        await db.prepare('INSERT INTO invoice_counters (series_key, fy, last_no) VALUES (?, ?, ?) RETURNING 1 AS ok').run(c.series_key, c.fy, c.last_no);
      }
    } catch (e) { console.error(`   (cleanup warning: counter ${key}: ${e.message})`); }
  }
  if (savedSettings) await restoreSettings();
}

h.run({ cleanup });
