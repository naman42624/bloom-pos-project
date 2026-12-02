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
require('./lib/alert-cleanup');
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

// ─── Journal: an interrupted run is cleaned up by the next one ───────
// Everything cleanup needs (rows made, counters and settings saved) is
// written here each time it grows. A run that finds the file cleans up
// that run first; a normal cleanup deletes it.
const fs = require('fs');
const path = require('path');
const JOURNAL = path.join(__dirname, '.verify-bill-spares.state.json');
const tracked = []; // [name, array] pairs written to the journal
function track(name, arr) {
  tracked.push([name, arr]);
  arr.push = (...items) => {
    const n = Array.prototype.push.apply(arr, items);
    writeJournal();
    return n;
  };
  return arr;
}
function writeJournal() {
  const lists = {};
  for (const [name, arr] of tracked) lists[name] = arr.slice();
  fs.writeFileSync(JOURNAL, JSON.stringify({ pid: process.pid, lists, savedCounters: [...savedCounters], savedSettings }));
}
for (const k of Object.keys(created)) track(`created.${k}`, created[k]);
track('harness.registerIds', h.createdRegisterIds);

async function touchCounter(key) {
  if (savedCounters.has(key)) return;
  const db = await getDb();
  savedCounters.set(key, await db.prepare('SELECT series_key, fy, last_no FROM invoice_counters WHERE series_key = ?').all(key));
  writeJournal();
}

async function saveState() {
  if (savedSettings) return;
  const db = await getDb();
  for (const k of COUNTER_KEYS) await touchCounter(k);
  const s = {};
  for (const k of SETTING_KEYS) {
    const r = await db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    s[k] = r ? r.value : null;
  }
  savedSettings = s;
  writeJournal();
}

// A test location (deleted in cleanup) with its bill counter saved
async function testLocation(ownerId, { name = 'Spare bills test shop', type = 'shop', active = 1, gstin = '27AAPFU0939F1ZV' } = {}) {
  const db = await getDb();
  const r = await db.prepare('INSERT INTO locations (name, type, is_active, gst_number, created_by) VALUES (?, ?, ?, ?, ?)').run(name, type, active, gstin, ownerId);
  const id = Number(r.lastInsertRowid);
  created.locationIds.push(id);
  await touchCounter(`bill:loc:${id}`);
  return id;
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
  const other = await testLocation(owner.id);
  assert(other > LOC, `test shop id ${other}`);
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

check('a shop with no GSTIN, an inactive shop and a warehouse get no spares', async () => {
  const owner = await loginOwner();
  const [d] = await takeFreeDays(1);
  const noGstin = await testLocation(owner.id, { name: 'Spare bills test no GSTIN', gstin: null });
  const blank = await testLocation(owner.id, { name: 'Spare bills test blank GSTIN', gstin: '   ' });
  const inactive = await testLocation(owner.id, { name: 'Spare bills test closed shop', active: 0 });
  const store = await testLocation(owner.id, { name: 'Spare bills test store', type: 'warehouse' });
  const shops = [noGstin, blank, inactive, store];
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  for (const id of shops) await registerOn(id, d, owner.id); // each had a register that day
  for (const id of shops) {
    // The day is marked done with 0 spares, so it can never get any later
    const r = await reserve({ locationId: id, today: addDays(d, 1) });
    assert(r.made === 0 && r.rows.length === 0, `shop ${id}: ${JSON.stringify(r)}`);
    assert(r.days.length === 1 && Number(r.days[0].location_id) === id && r.days[0].d === d && Number(r.days[0].spares) === 0, `shop ${id} days: ${JSON.stringify(r.days)}`);
  }
  const every = await reserve({ today: addDays(d, 1) });
  assert(every.made === 0 && every.rows.length === 0 && every.days.length === 0, `every shop: ${JSON.stringify(every)}`);
  await setSetting('invoice_series_mode', 'all');
  try {
    const all = await reserve({ today: addDays(d, 1) });
    assert(all.made === 0 && all.rows.length === 0 && all.days.length === 0, `all mode: ${JSON.stringify(all)}`);
  } finally {
    await setSetting('invoice_series_mode', savedSettings.invoice_series_mode || 'shop');
  }
});

check('a shop that can bill later starts spares from then, none for its past days', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const [d, d2] = await takeFreeDays(2);
  const late = await testLocation(owner.id, { name: 'Spare bills test late GSTIN', gstin: null });
  const reopened = await testLocation(owner.id, { name: 'Spare bills test reopened', active: 0 });
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  for (const id of [late, reopened]) {
    await saleOn(owner.token, d).then(async (sid) => db.prepare('UPDATE sales SET location_id = ? WHERE id = ?').run(id, sid));
    const r = await reserve({ locationId: id, today: addDays(d, 1) });
    assert(r.made === 0 && r.rows.length === 0, `before: ${JSON.stringify(r)}`);
    assert(r.days.length === 1 && r.days[0].d === d && Number(r.days[0].spares) === 0, `before days ${JSON.stringify(r.days)}`);
  }
  await db.prepare('UPDATE locations SET gst_number = ? WHERE id = ?').run(GOOD_GSTIN, late);
  await db.prepare('UPDATE locations SET is_active = 1 WHERE id = ?').run(reopened);
  for (const id of [late, reopened]) {
    await registerOn(id, d2, owner.id);
    const r = await reserve({ locationId: id, today: addDays(d2, 1) });
    assert(r.made === 3 && r.rows.every((x) => x.for_date === d2 && Number(x.location_id) === id), `after: ${JSON.stringify(r.rows)}`);
    const past = await db.prepare('SELECT COUNT(*) AS n FROM bill_spares WHERE location_id = ? AND for_date = ?').get(id, d);
    assert(Number(past.n) === 0, `shop ${id} got ${past.n} spares for ${d}`);
  }
  await setSetting('bill_spares_from', todayStr());
});

check('summary and reminder count leave out spares at a shop closed since', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const [d] = await takeFreeDays(1);
  const shop = await testLocation(owner.id, { name: 'Spare bills test closing shop' });
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  await registerOn(shop, d, owner.id);
  const r = await reserve({ locationId: shop, today: addDays(d, 1) });
  assert(r.made === 3, `made ${r.made}`);
  await setSetting('bill_spares_from', todayStr());
  const sum = async () => {
    const x = await api('GET', '/bill-spares/summary', owner.token);
    assert(x.status === 200, `summary ${x.status} ${JSON.stringify(x.body)}`);
    return x.body.data;
  };
  const stat = () => bs().openOlderSpares(db, todayStr());
  const before = await sum();
  const sBefore = await stat();
  await db.prepare('UPDATE locations SET is_active = 0 WHERE id = ?').run(shop);
  const after = await sum();
  const sAfter = await stat();
  assert(after.open_older === before.open_older - 3, `summary ${before.open_older} -> ${after.open_older}`);
  assert(after.oldest_location_id !== shop, `oldest shop ${after.oldest_location_id}`);
  assert(sAfter.n === sBefore.n - 3, `reminder count ${sBefore.n} -> ${sAfter.n}`);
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
    assert(r.status === 409 && r.body.message === 'Change this paper bill from Accounting.', `${JSON.stringify(body)}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const after = await db.prepare('SELECT customer_notes, (SELECT COUNT(*) FROM payments WHERE sale_id = ?) AS n FROM sales WHERE id = ?').get(t2.saleId, t2.saleId);
  assert(after.customer_notes !== 'changed' && Number(after.n) === 6, `sale changed: ${JSON.stringify(after)}`);
});

// ─── Task 3: list, link, take back, Not used, buyer edit, owner bill ─

const jwt = require('jsonwebtoken');
const mint = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
const MANAGER_ID = 8117;
const MSG_TAKEN = 'This spare bill was already used. Refresh the list.';
const MSG_BILLED = 'That sale already has a bill.';
const MSG_REFUND_BACK = "This bill has a refund, so it can't be taken back.";
const MSG_GSTIN = "That GSTIN doesn't look right. Check it with the customer, or leave it blank.";
const GOOD_GSTIN = '27AAPFU0939F1ZV';
const dayMon = (day) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(new Date(`${day}T12:00:00Z`));
const t3 = { d: null, e: null, spD: [], spE: [], sA: null, sB: null, sH: null, sC: null, sG: null, refundIds: [] };
track('t3.refundIds', t3.refundIds);

async function spareRow(id) {
  const db = await getDb();
  return db.prepare("SELECT id, status, sale_id, note, filled_by, filled_at, invoice_number, fy, to_char(for_date, 'YYYY-MM-DD') AS for_date FROM bill_spares WHERE id = ?").get(id);
}
async function saleBill(id) {
  const db = await getDb();
  return db.prepare("SELECT invoice_number, invoice_fy, to_char(bill_date, 'YYYY-MM-DD') AS bill_date, billed_at, billed_by, customer_name, buyer_legal_name, buyer_gstin, buyer_address FROM sales WHERE id = ?").get(id);
}
async function auditRows(entity, id, action) {
  const db = await getDb();
  return db.prepare('SELECT * FROM audit_logs WHERE entity_type = ? AND entity_id = ? AND action = ? ORDER BY id').all(entity, id, action);
}

check('list shows day D\'s spares newest day first; manager gets 403', async () => {
  const owner = await loginOwner();
  const [d, e] = await takeFreeDays(2, { consecutive: true });
  Object.assign(t3, { d, e });
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  t3.sA = await saleOn(owner.token, d);
  t3.sB = await saleOn(owner.token, d);
  t3.sH = await saleOn(owner.token, d);
  t3.sC = await saleOn(owner.token, e);
  // Made on D, paid on E: its bill day is E
  t3.sG = await saleOn(owner.token, d);
  const db = await getDb();
  await db.prepare('UPDATE payments SET created_at = ? WHERE sale_id = ?').run(noonUtc(e), t3.sG);
  const r = await reserve({ locationId: LOC, today: addDays(e, 1) });
  assert(r.made === 6, `made ${r.made}`);
  t3.spD = r.rows.filter((x) => x.for_date === d).map((x) => x.id);
  t3.spE = r.rows.filter((x) => x.for_date === e).map((x) => x.id);
  // Nothing else is due from here on
  await setSetting('bill_spares_from', todayStr());

  const list = await api('GET', `/bill-spares?location_id=${LOC}&from=${d}&to=${e}`, owner.token);
  assert(list.status === 200, `list ${list.status} ${JSON.stringify(list.body)}`);
  assert(list.body.success === true && list.body.data, `shape ${JSON.stringify(list.body)}`);
  const { days } = list.body.data;
  assert(Array.isArray(days) && days.length === 2, `days ${JSON.stringify(list.body)}`);
  assert(days[0].for_date === e && days[1].for_date === d, `order ${days.map((x) => x.for_date)}`);
  assert(days.every((x) => Number(x.location_id) === LOC && x.location_name && x.spares.length === 3), JSON.stringify(days));
  assert(JSON.stringify(days[1].spares.map((s) => s.id)) === JSON.stringify(t3.spD), `D spares ${JSON.stringify(days[1].spares)}`);
  assert(days[1].spares.every((s) => s.status === 'open' && s.sale_id == null && s.invoice_number), JSON.stringify(days[1].spares));

  const sum = await api('GET', '/bill-spares/summary', owner.token);
  const sd = sum.body.data;
  assert(sum.body.success === true && sd && 'open_older' in sd && 'oldest' in sd, `summary shape ${JSON.stringify(sum.body)}`);
  assert(sum.status === 200 && Number(sd.open_older) >= 6 && sd.oldest && sd.oldest <= d, `summary ${sum.status} ${JSON.stringify(sum.body)}`);
  {
    const sdb = await getDb();
    const first = await sdb.prepare(`SELECT b.location_id, to_char(b.for_date, 'YYYY-MM-DD') AS d FROM bill_spares b JOIN locations l ON l.id = b.location_id
      WHERE b.status = 'open' AND b.for_date < ? AND ${bs().SPARE_SHOP_SQL} ORDER BY b.for_date, b.id LIMIT 1`).get(todayStr());
    assert(Number.isInteger(sd.oldest_location_id) && first && first.d === sd.oldest && Number(first.location_id) === sd.oldest_location_id,
      `summary oldest_location_id ${JSON.stringify(sd)} vs ${JSON.stringify(first)}`);
  }

  const mgr = mint(MANAGER_ID);
  for (const [m, p] of [['GET', `/bill-spares?location_id=${LOC}`], ['GET', '/bill-spares/summary'], ['POST', `/bill-spares/${t3.spD[0]}/link`], ['POST', `/bill-spares/${t3.spD[0]}/not-used`]]) {
    const x = await api(m, p, mgr, m === 'POST' ? { sale_id: t3.sA } : undefined);
    assert(x.status === 403, `manager ${m} ${p}: ${x.status}`);
  }
});

check('candidates show only sales whose bill day is D', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const r = await api('GET', `/bill-spares/${t3.spD[0]}/candidates`, owner.token);
  assert(r.status === 200, `candidates ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.body.success === true && Array.isArray(r.body.data), `shape ${JSON.stringify(r.body)}`);
  const ids = r.body.data.map((s) => s.id);
  for (const id of [t3.sA, t3.sB, t3.sH]) assert(ids.includes(id), `missing ${id}: ${ids}`);
  for (const id of [t3.sC, t3.sG]) assert(!ids.includes(id), `has ${id}: ${ids}`);
  const rE = await api('GET', `/bill-spares/${t3.spE[0]}/candidates`, owner.token);
  assert(rE.status === 200 && Array.isArray(rE.body.data), `E shape ${rE.status} ${JSON.stringify(rE.body)}`);
  const idsE = rE.body.data.map((s) => s.id);
  assert(idsE.includes(t3.sC) && idsE.includes(t3.sG) && !idsE.includes(t3.sA), `E candidates ${idsE}`);
  const db = await getDb();
  const num = (await db.prepare('SELECT sale_number FROM sales WHERE id = ?').get(t3.sB)).sale_number;
  const q = await api('GET', `/bill-spares/${t3.spD[0]}/candidates?q=${encodeURIComponent(num)}`, owner.token);
  assert(q.status === 200 && Array.isArray(q.body.data), `q shape ${q.status} ${JSON.stringify(q.body)}`);
  const qIds = q.body.data.map((s) => s.id);
  assert(qIds.length === 1 && qIds[0] === t3.sB, `q ${num}: ${qIds}`);
});

check('candidates leave out a ₹0 sale', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const db = await getDb();
  // A close top-up that a paper bill took in full is left at ₹0
  const zero = await saleOn(owner.token, t3.d);
  await db.prepare('UPDATE sales SET grand_total = 0 WHERE id = ?').run(zero);
  const r = await api('GET', `/bill-spares/${t3.spD[0]}/candidates`, owner.token);
  assert(r.status === 200 && Array.isArray(r.body.data), `candidates ${r.status} ${JSON.stringify(r.body)}`);
  const ids = r.body.data.map((s) => s.id);
  assert(!ids.includes(zero), `₹0 sale ${zero} offered: ${ids}`);
  assert(ids.includes(t3.sA), `missing ${t3.sA}: ${ids}`);
});

check('link gives the sale the spare\'s number, bill_date D, spare used', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const bad = await api('POST', `/bill-spares/${t3.spD[0]}/link`, owner.token, { sale_id: t3.sA, buyer_gstin: 'NOTAGSTIN' });
  assert(bad.status === 400 && bad.body.message === MSG_GSTIN, `bad gstin ${bad.status} ${JSON.stringify(bad.body)}`);
  assert((await spareRow(t3.spD[0])).status === 'open', 'spare changed by a refused link');
  const r = await api('POST', `/bill-spares/${t3.spD[0]}/link`, owner.token, { sale_id: t3.sA, buyer_gstin: GOOD_GSTIN, buyer_legal_name: 'Test Legal' });
  assert(r.status === 200 && r.body.success === true && r.body.data && r.body.data.invoice_number && r.body.data.bill_date === t3.d, `link ${r.status} ${JSON.stringify(r.body)}`);
  const sp = await spareRow(t3.spD[0]);
  const s = await saleBill(t3.sA);
  assert(s.invoice_number === sp.invoice_number && s.invoice_fy === sp.fy && s.bill_date === t3.d, `sale ${JSON.stringify(s)} spare ${JSON.stringify(sp)}`);
  assert(s.billed_at && Number(s.billed_by) === 7777 && s.buyer_gstin === GOOD_GSTIN && s.buyer_legal_name === 'Test Legal', `sale ${JSON.stringify(s)}`);
  assert(sp.status === 'used' && Number(sp.sale_id) === t3.sA && Number(sp.filled_by) === 7777 && sp.filled_at, `spare ${JSON.stringify(sp)}`);
  assert((await auditRows('sale', t3.sA, 'bill_spare_linked')).length === 1, 'no bill_spare_linked audit');
  const inv = await api('GET', `/sales/${t3.sA}/invoice`, owner.token);
  assert(inv.status === 200 && inv.body.data.bill_date === t3.d && !inv.body.data.for_sale_on, `invoice ${JSON.stringify(inv.body.data && { b: inv.body.data.bill_date, f: inv.body.data.for_sale_on })}`);
  // The printed date is day D, not the day the link was made
  assert(inv.body.data.date === t3.d, `printed date ${inv.body.data.date} want ${t3.d}`);
});

check('link refuses a sale from another day with the exact copy', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const r = await api('POST', `/bill-spares/${t3.spD[1]}/link`, owner.token, { sale_id: t3.sC });
  const want = `That sale isn't from ${dayMon(t3.d)}. Pick a sale from that day.`;
  assert(r.status === 409 && r.body.message === want, `${r.status} ${JSON.stringify(r.body)} want ${want}`);
  const g = await api('POST', `/bill-spares/${t3.spD[1]}/link`, owner.token, { sale_id: t3.sG });
  assert(g.status === 409 && g.body.message === want, `paid later: ${g.status} ${JSON.stringify(g.body)}`);
  const billed = await api('POST', `/bill-spares/${t3.spD[1]}/link`, owner.token, { sale_id: t3.sA });
  assert(billed.status === 409 && billed.body.message === MSG_BILLED, `billed: ${billed.status} ${JSON.stringify(billed.body)}`);
  const sp = await spareRow(t3.spD[1]);
  assert(sp.status === 'open' && sp.sale_id == null, `spare ${JSON.stringify(sp)}`);
  assert(!(await saleBill(t3.sC)).invoice_number, 'sale C got a number');
});

check('two links on one spare at once: one wins, the other gets the exact copy', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const [a, b] = await Promise.all([
    api('POST', `/bill-spares/${t3.spD[1]}/link`, owner.token, { sale_id: t3.sB }),
    api('POST', `/bill-spares/${t3.spD[1]}/link`, owner.token, { sale_id: t3.sH }),
  ]);
  const ok = [a, b].filter((x) => x.status === 200);
  const no = [a, b].filter((x) => x.status === 409 && x.body.message === MSG_TAKEN);
  assert(ok.length === 1 && no.length === 1, `${a.status} ${JSON.stringify(a.body)} / ${b.status} ${JSON.stringify(b.body)}`);
  const sp = await spareRow(t3.spD[1]);
  const winner = sp.sale_id;
  const loser = Number(winner) === t3.sB ? t3.sH : t3.sB;
  assert([t3.sB, t3.sH].includes(Number(winner)), `spare sale ${winner}`);
  assert((await saleBill(winner)).invoice_number === sp.invoice_number, 'winner number');
  assert(!(await saleBill(loser)).invoice_number, 'loser got a number');
  t3.loser = loser;
});

check('unlink puts the spare back to open and clears the sale\'s number', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const r = await api('POST', `/bill-spares/${t3.spD[0]}/unlink`, owner.token, {});
  assert(r.status === 200 && r.body.success === true && r.body.data && Number(r.body.data.sale_id) === t3.sA, `unlink ${r.status} ${JSON.stringify(r.body)}`);
  const sp = await spareRow(t3.spD[0]);
  assert(sp.status === 'open' && sp.sale_id == null, `spare ${JSON.stringify(sp)}`);
  const s = await saleBill(t3.sA);
  assert(!s.invoice_number && !s.invoice_fy && !s.bill_date && !s.billed_at && s.billed_by == null, `sale ${JSON.stringify(s)}`);
  assert((await auditRows('sale', t3.sA, 'bill_spare_unlinked')).length === 1, 'no bill_spare_unlinked audit');
  const again = await api('POST', `/bill-spares/${t3.spD[0]}/unlink`, owner.token, {});
  assert(again.status === 409, `second unlink ${again.status}`);
});

check('unlink refuses a refunded bill', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const l = await api('POST', `/bill-spares/${t3.spD[0]}/link`, owner.token, { sale_id: t3.sA });
  assert(l.status === 200, `relink ${l.status} ${JSON.stringify(l.body)}`);
  const db = await getDb();
  const ref = await db.prepare("INSERT INTO refunds (sale_id, amount, reason, status, requested_by, refund_method) VALUES (?, 10, 'spare bills test', 'requested', ?, 'cash') RETURNING id").get(t3.sA, owner.id);
  t3.refundIds.push(ref.id);
  const r = await api('POST', `/bill-spares/${t3.spD[0]}/unlink`, owner.token, {});
  assert(r.status === 409 && r.body.message === MSG_REFUND_BACK, `${r.status} ${JSON.stringify(r.body)}`);
  const sp = await spareRow(t3.spD[0]);
  assert(sp.status === 'used' && Number(sp.sale_id) === t3.sA, `spare ${JSON.stringify(sp)}`);
  assert((await saleBill(t3.sA)).invoice_number === sp.invoice_number, 'sale lost its number');
});

check('Not used on an open spare', async () => {
  assert(t3.spD.length, 'needs the spares above');
  const owner = await loginOwner();
  const r = await api('POST', `/bill-spares/${t3.spD[2]}/not-used`, owner.token, { note: 'Page torn' });
  assert(r.status === 200 && r.body.success === true && r.body.data && r.body.data.status === 'not_used', `not used ${r.status} ${JSON.stringify(r.body)}`);
  const sp = await spareRow(t3.spD[2]);
  assert(sp.status === 'not_used' && sp.note === 'Page torn' && sp.sale_id == null, `spare ${JSON.stringify(sp)}`);
  assert((await auditRows('bill_spare', t3.spD[2], 'bill_spare_not_used')).length === 1, 'no bill_spare_not_used audit');
  const used = await api('POST', `/bill-spares/${t3.spD[1]}/not-used`, owner.token, {});
  assert(used.status === 409 && used.body.message === MSG_TAKEN, `used: ${used.status} ${JSON.stringify(used.body)}`);
  const link = await api('POST', `/bill-spares/${t3.spD[2]}/link`, owner.token, { sale_id: t3.loser });
  assert(link.status === 409 && link.body.message === MSG_TAKEN, `link a not-used spare: ${link.status} ${JSON.stringify(link.body)}`);
});

check('owner earlier-day Generate bill takes D\'s first open spare, bill_date D, no For sale on line', async () => {
  assert(t3.spE.length, 'needs the spares above');
  const owner = await loginOwner();
  const b = await api('POST', `/sales/${t3.sC}/bill`, owner.token, {});
  assert(b.status === 200 && b.body.data.from_spare === true, `bill ${b.status} ${JSON.stringify(b.body)}`);
  const first = await spareRow(t3.spE[0]);
  assert(b.body.data.invoice_number === first.invoice_number && b.body.data.bill_date === t3.e, `bill ${JSON.stringify(b.body.data)} spare ${JSON.stringify(first)}`);
  assert(first.status === 'used' && Number(first.sale_id) === t3.sC && Number(first.filled_by) === 7777 && first.filled_at, `spare ${JSON.stringify(first)}`);
  const s = await saleBill(t3.sC);
  assert(s.invoice_number === first.invoice_number && s.invoice_fy === first.fy && s.bill_date === t3.e, `sale ${JSON.stringify(s)}`);
  const inv = await api('GET', `/sales/${t3.sC}/invoice`, owner.token);
  assert(inv.status === 200 && inv.body.data.bill_date === t3.e && !inv.body.data.for_sale_on, `invoice ${JSON.stringify(inv.body.data && { b: inv.body.data.bill_date, f: inv.body.data.for_sale_on })}`);
  assert(inv.body.data.date === t3.e, `printed date ${inv.body.data.date} want ${t3.e}`);
  const again = await api('POST', `/sales/${t3.sC}/bill`, owner.token, {});
  assert(again.status === 200 && again.body.data.already === true && again.body.data.from_spare === true && again.body.data.invoice_number === first.invoice_number, `repeat ${again.status} ${JSON.stringify(again.body)}`);

  // Day F was never reserved: the bill reserves it first (ruling R1)
  const db = await getDb();
  const f = freeDays.pop();
  const sF = await saleOn(owner.token, f);
  await setSetting('bill_spares_from', f);
  const snap = await spareSnapshot(db);
  let bf; let made;
  try {
    bf = await api('POST', `/sales/${sF}/bill`, owner.token, {});
  } finally {
    made = await recordNewSpares(db, snap.beforeId, snap.hadDays);
    await setSetting('bill_spares_from', todayStr());
  }
  const fRows = made.rows.filter((x) => x.for_date === f);
  assert(bf.status === 200 && bf.body.data.from_spare === true && bf.body.data.bill_date === f, `bill F ${bf.status} ${JSON.stringify(bf.body)}`);
  assert(fRows.length === 3 && bf.body.data.invoice_number === fRows[0].invoice_number, `F spares ${JSON.stringify(fRows)} bill ${bf.body.data.invoice_number}`);

  // Staff still can't bill an earlier day
  const mgr = await api('POST', `/sales/${t3.sG}/bill`, mint(MANAGER_ID), {});
  assert(mgr.status === 403, `manager earlier-day bill ${mgr.status}`);
});

check('owner earlier-day bill with no open spare keeps PR 1 behaviour', async () => {
  assert(t3.loser, 'needs the unbilled day D sale above');
  const owner = await loginOwner();
  const open = (await getDb()).prepare("SELECT COUNT(*) AS n FROM bill_spares WHERE location_id = ? AND for_date = ? AND status = 'open'");
  assert(Number((await open.get(LOC, t3.d)).n) === 0, 'day D still has an open spare');
  const b = await api('POST', `/sales/${t3.loser}/bill`, owner.token, {});
  assert(b.status === 200 && b.body.data.from_spare === false && b.body.data.bill_date === todayStr(), `bill ${b.status} ${JSON.stringify(b.body)}`);
  const usedNums = [];
  for (const id of t3.spD) usedNums.push((await spareRow(id)).invoice_number);
  assert(!usedNums.includes(b.body.data.invoice_number), 'took a spare number');
  const inv = await api('GET', `/sales/${t3.loser}/invoice`, owner.token);
  assert(inv.body.data.for_sale_on === t3.d, `for_sale_on ${inv.body.data.for_sale_on}`);
  const { parseServerDate } = require('../utils/time');
  assert(inv.body.data.date !== todayStr() && todayStr(parseServerDate(inv.body.data.date)) === todayStr(), `printed date ${inv.body.data.date} should be billed_at today`);
  const again = await api('POST', `/sales/${t3.loser}/bill`, owner.token, {});
  assert(again.status === 200 && again.body.data.already === true && again.body.data.from_spare === false, `repeat ${JSON.stringify(again.body)}`);
});

check('buyer edit changes the buyer and is audited', async () => {
  assert(t3.sC, 'needs the billed sale above');
  const owner = await loginOwner();
  const before = await saleBill(t3.sC);
  const bad = await api('PUT', `/bill-spares/sales/${t3.sC}/buyer`, owner.token, { buyer_gstin: 'NOPE' });
  assert(bad.status === 400 && bad.body.message === MSG_GSTIN, `bad ${bad.status} ${JSON.stringify(bad.body)}`);
  const body = { customer_name: 'Spare Buyer', buyer_legal_name: 'Spare Buyer Pvt Ltd', buyer_gstin: GOOD_GSTIN.toLowerCase(), buyer_address: '1 Test Road' };
  const r = await api('PUT', `/bill-spares/sales/${t3.sC}/buyer`, owner.token, body);
  assert(r.status === 200 && r.body.success === true && r.body.data && r.body.data.buyer_gstin === GOOD_GSTIN, `edit ${r.status} ${JSON.stringify(r.body)}`);
  const s = await saleBill(t3.sC);
  assert(s.customer_name === 'Spare Buyer' && s.buyer_legal_name === 'Spare Buyer Pvt Ltd' && s.buyer_gstin === GOOD_GSTIN && s.buyer_address === '1 Test Road', `sale ${JSON.stringify(s)}`);
  assert(s.invoice_number === before.invoice_number, 'number changed');
  const a = await auditRows('sale', t3.sC, 'bill_buyer_edited');
  assert(a.length === 1, `audit ${a.length}`);
  const asObj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const prev = asObj(a[0].previous_state); const next = asObj(a[0].new_state);
  assert(prev.customer_name === before.customer_name && (prev.buyer_gstin || null) === (before.buyer_gstin || null) && next.buyer_gstin === GOOD_GSTIN && next.customer_name === 'Spare Buyer', `audit ${JSON.stringify(prev)} ${JSON.stringify(next)}`);
  const unbilled = await api('PUT', `/bill-spares/sales/${t3.sG}/buyer`, owner.token, { customer_name: 'X' });
  assert(unbilled.status === 409, `unbilled ${unbilled.status} ${JSON.stringify(unbilled.body)}`);
  const mgr = await api('PUT', `/bill-spares/sales/${t3.sC}/buyer`, mint(MANAGER_ID), { customer_name: 'X' });
  assert(mgr.status === 403, `manager ${mgr.status}`);
});

// ─── Task 4: hand bills (paper bills typed in) ───────────────────────

const { computeBill } = require('../utils/gst');
const MSG_NO_LINES = 'Add at least one item.';
const MSG_ZERO = 'The bill total must be more than ₹0.';
const MSG_NO_SPLIT = "This booked-at-close amount can't be split. Pick With the owner instead.";
const msgTooMuch = (x) => `That's more than the ₹${x} left from the amount booked at close.`;
const t4 = { d: null, sp: [], reg: null, closed: null, top: null, top2: null, hbTop: null, hbOwner: null, hbReg: null };

// Hand-bill test lines: a 5% and an 18% line, ₹328 in all (GST included)
const HB_LINES = [
  { product_name: 'Hand bill test roses', quantity: 2, price: 105, tax_rate: 5 },
  { product_name: 'Hand bill test vase', quantity: 1, price: 118, tax_rate: 18 },
];

async function handBill(token, spareId, body, method = 'POST') {
  const r = await api(method, `/bill-spares/${spareId}/hand-bill`, token, body);
  if (r.body && r.body.data && r.body.data.sale_id && !created.saleIds.includes(r.body.data.sale_id)) created.saleIds.push(r.body.data.sale_id);
  return r;
}

async function saleRow(id) {
  const db = await getDb();
  return db.prepare(`SELECT id, status, entry_mode, location_id, customer_id, customer_name, customer_phone, order_type, channel, payment_status,
    stock_deducted, created_by, sold_by, created_at, to_char(scheduled_date, 'YYYY-MM-DD') AS scheduled_date, scheduled_time, bill_version,
    invoice_number, invoice_fy, to_char(bill_date, 'YYYY-MM-DD') AS bill_date, billed_at, billed_by, grand_total, taxable_total, cgst_total,
    sgst_total, tax_total, round_off, buyer_gstin, buyer_legal_name, buyer_address FROM sales WHERE id = ?`).get(id);
}
async function payRows(saleId) {
  const db = await getDb();
  return db.prepare('SELECT id, method, amount, outside_register, received_by, created_at, reference_number FROM payments WHERE sale_id = ? ORDER BY id').all(saleId);
}
async function itemRows(saleId) {
  const db = await getDb();
  return db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id').all(saleId);
}
// Stored times are UTC; the pool reads them back as Dates, SQL strings have no zone
const asMs = (v) => (v instanceof Date ? v.getTime() : require('../utils/time').parseServerDate(v).getTime());
const sameTime = (a, b) => asMs(a) === asMs(b);

// computeRegisterClose for the test's closed session vs what close saved
async function reconcile() {
  return withMoneyTx(async (tx) => {
    const row = await tx.prepare('SELECT * FROM cash_registers WHERE id = ?').get(t4.reg);
    const calc = await computeRegisterClose(tx, row, LOC, { until: row.closed_at });
    return { calcCash: Number(calc.paymentTotals.cash_total), calcUpi: Number(calc.paymentTotals.upi_total), saved: Number(row.total_cash_sales), savedUpi: Number(row.total_upi_sales) };
  });
}
async function assertReconciles(label) {
  const r = await reconcile();
  assert(Math.round(r.calcCash * 100) === Math.round(r.saved * 100) && Math.round(r.calcUpi * 100) === Math.round(r.savedUpi * 100), `${label}: reconcile ${JSON.stringify(r)}`);
}

check('hand bill set-up: a closed session on day D with close top-ups, and spares for D', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const [d] = await takeFreeDays(1);
  t4.d = d;
  const reg = await h.openRegister(owner.token, LOC, 0);
  t4.reg = reg.id;
  const top = await newSale(owner.token, {
    entry_mode: 'close_topup', items: [{ product_name: 'Unrecorded sales (booked at close)', quantity: 1, unit_price: 500 }],
    payments: [{ method: 'cash', amount: 500 }],
  });
  const top2 = await newSale(owner.token, {
    entry_mode: 'close_topup', items: [{ product_name: 'Booked A', quantity: 1, unit_price: 100 }, { product_name: 'Booked B', quantity: 1, unit_price: 50 }],
    payments: [{ method: 'cash', amount: 150 }],
  });
  Object.assign(t4, { top, top2 });
  t4.closed = await h.closeRegisterWith(owner.token, LOC, 650);
  assert(Number(t4.closed.discrepancy) === 0 && Number(t4.closed.total_cash_sales) === 650, `close ${JSON.stringify(t4.closed)}`);
  // Move the whole session back to day D, whole days, so its times stay in order
  const back = Math.round((Date.parse(`${todayStr()}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400000);
  const iv = `INTERVAL '${back} days'`;
  await db.prepare(`UPDATE cash_registers SET opened_at = opened_at - ${iv}, closed_at = closed_at - ${iv}, opening_time = opening_time - ${iv}, closing_time = closing_time - ${iv}, date = ? WHERE id = ?`).run(d, reg.id);
  for (const id of [top, top2]) {
    await db.prepare(`UPDATE sales SET created_at = created_at - ${iv}, scheduled_date = ? WHERE id = ?`).run(d, id);
    await db.prepare(`UPDATE payments SET created_at = created_at - ${iv} WHERE sale_id = ?`).run(id);
  }
  await assertReconciles('after the move');
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '6');
  const r = await reserve({ locationId: LOC, today: addDays(d, 1) });
  await setSetting('bill_spares_from', todayStr());
  await setSetting('bill_spares_per_day', savedSettings.bill_spares_per_day || '3');
  assert(r.made === 6, `made ${r.made}`);
  t4.sp = r.rows.map((x) => x.id);

  const list = await api('GET', `/bill-spares/${t4.sp[0]}/topups`, owner.token);
  assert(list.status === 200 && list.body.success === true && Array.isArray(list.body.data), `topups ${list.status} ${JSON.stringify(list.body)}`);
  const ids = list.body.data.map((x) => Number(x.sale_id));
  assert(ids.length === 1 && ids[0] === top && Number(list.body.data[0].amount_left) === 500, `topups ${JSON.stringify(list.body.data)}`);
});

check('hand bill with the owner: sale on day D, number from the spare, GST lines match computeBill, payment outside_register', async () => {
  assert(t4.sp.length, 'needs the set-up above');
  const owner = await loginOwner();
  const spId = t4.sp[0];
  const r = await handBill(owner.token, spId, {
    customer_name: 'Hand Bill Buyer', customer_phone: '9000000001', buyer_legal_name: 'Hand Bill Pvt Ltd', buyer_gstin: GOOD_GSTIN,
    buyer_address: '2 Test Road', items: HB_LINES, method: 'cash', money_place: 'owner',
  });
  assert(r.status === 200 && r.body.success === true && r.body.data && r.body.data.sale_id && r.body.data.invoice_number, `hand bill ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.sale_id;
  t4.hbOwner = id;
  const sp = await spareRow(spId);
  assert(sp.status === 'used' && Number(sp.sale_id) === id && Number(sp.filled_by) === 7777 && sp.filled_at, `spare ${JSON.stringify(sp)}`);
  const s = await saleRow(id);
  assert(s.entry_mode === 'spare' && s.status === 'completed' && s.payment_status === 'paid' && s.order_type === 'walk_in' && s.channel === 'walk_in', `sale ${JSON.stringify(s)}`);
  assert(Number(s.location_id) === LOC && s.customer_id == null && Number(s.stock_deducted) === 0 && Number(s.bill_version) === 2, `sale ${JSON.stringify(s)}`);
  assert(Number(s.created_by) === 7777 && Number(s.sold_by) === 7777 && Number(s.billed_by) === 7777 && s.billed_at, `sale people ${JSON.stringify(s)}`);
  assert(s.invoice_number === sp.invoice_number && s.invoice_fy === sp.fy && s.bill_date === t4.d && r.body.data.invoice_number === sp.invoice_number, `number ${JSON.stringify(s)}`);
  assert(sameTime(s.created_at, noonUtc(t4.d)) && s.scheduled_date === t4.d && String(s.scheduled_time).slice(0, 5) === '12:00', `time ${s.created_at} ${s.scheduled_date} ${s.scheduled_time}`);
  assert(s.customer_name === 'Hand Bill Buyer' && s.customer_phone === '9000000001' && s.buyer_gstin === GOOD_GSTIN && s.buyer_legal_name === 'Hand Bill Pvt Ltd' && s.buyer_address === '2 Test Road', `buyer ${JSON.stringify(s)}`);
  const bill = computeBill(HB_LINES.map((l) => ({ unitPrice: l.price, qty: l.quantity, taxRate: l.tax_rate })), null, { amount: 0, taxRate: 18 }, { roundOff: false });
  assert(Number(s.grand_total) === bill.payableP / 100 && Number(s.grand_total) === 328 && Number(s.round_off) === 0, `total ${s.grand_total} want ${bill.payableP / 100}`);
  assert(Number(s.taxable_total) === bill.taxableP / 100 && Number(s.cgst_total) === bill.cgstP / 100 && Number(s.sgst_total) === bill.sgstP / 100, `tax ${JSON.stringify(s)} want ${JSON.stringify({ t: bill.taxableP, c: bill.cgstP, s: bill.sgstP })}`);
  const items = await itemRows(id);
  assert(items.length === 2, `items ${items.length}`);
  items.forEach((it, i) => {
    const l = bill.lines[i];
    assert(it.product_name === HB_LINES[i].product_name && Number(it.quantity) === HB_LINES[i].quantity && Number(it.tax_rate) === HB_LINES[i].tax_rate, `line ${i} ${JSON.stringify(it)}`);
    assert(Number(it.gross_amount) === l.grossP / 100 && Number(it.taxable_value) === l.taxableP / 100 && Number(it.cgst_amount) === l.cgstP / 100
      && Number(it.sgst_amount) === l.sgstP / 100 && Number(it.tax_amount) === l.taxP / 100, `line ${i} ${JSON.stringify(it)} want ${JSON.stringify(l)}`);
  });
  const pays = await payRows(id);
  assert(pays.length === 1 && pays[0].method === 'cash' && Number(pays[0].amount) === 328 && Number(pays[0].outside_register) === 1
    && Number(pays[0].received_by) === 7777 && sameTime(pays[0].created_at, noonUtc(t4.d)), `payments ${JSON.stringify(pays)}`);
  const db = await getDb();
  const tasks = await db.prepare('SELECT COUNT(*) AS n FROM production_tasks WHERE sale_id = ?').get(id);
  assert(Number(tasks.n) === 0, `production tasks ${tasks.n}`);
  assert((await auditRows('sale', id, 'bill_spare_hand_bill')).length === 1, 'no bill_spare_hand_bill audit');
  await assertReconciles('owner hand bill');
  const again = await handBill(owner.token, spId, { customer_name: 'X', items: HB_LINES, method: 'cash', money_place: 'owner' });
  assert(again.status === 409 && again.body.message === MSG_TAKEN, `second create ${again.status} ${JSON.stringify(again.body)}`);
});

check('hand bill already in that day\'s register: outside_register, register figures unchanged', async () => {
  assert(t4.sp.length, 'needs the set-up above');
  const owner = await loginOwner();
  const db = await getDb();
  const cfg = await db.prepare("SELECT value FROM settings WHERE key = 'gst_default_rate'").get();
  const before = await reconcile();
  const r = await handBill(owner.token, t4.sp[1], {
    customer_name: 'Register Hand Bill', items: [{ product_name: 'Hand bill test loose', quantity: 1, price: 150 }],
    method: 'upi', money_place: 'register', time: '15:30',
  });
  assert(r.status === 200 && r.body.data && r.body.data.sale_id, `hand bill ${r.status} ${JSON.stringify(r.body)}`);
  t4.hbReg = r.body.data.sale_id;
  const [it] = await itemRows(t4.hbReg);
  assert(Number(it.tax_rate) === Number(cfg ? cfg.value : 0), `default rate ${it.tax_rate} want ${cfg && cfg.value}`);
  const s = await saleRow(t4.hbReg);
  const { localMidnightUtc } = require('../utils/time');
  const at = new Date(localMidnightUtc(t4.d, getTimezone()).getTime() + (15.5 * 3600 * 1000)).toISOString().replace('T', ' ').slice(0, 19);
  assert(sameTime(s.created_at, at) && String(s.scheduled_time).slice(0, 5) === '15:30', `time ${s.created_at} want ${at}`);
  const pays = await payRows(t4.hbReg);
  assert(pays.length === 1 && pays[0].method === 'upi' && Number(pays[0].amount) === 150 && Number(pays[0].outside_register) === 1 && sameTime(pays[0].created_at, at), `payments ${JSON.stringify(pays)}`);
  // Even with its time inside the closed session, no register sum takes it
  await db.prepare('UPDATE payments SET created_at = (SELECT opened_at + (closed_at - opened_at) / 2 FROM cash_registers WHERE id = ?) WHERE sale_id = ?').run(t4.reg, t4.hbReg);
  const after = await reconcile();
  assert(JSON.stringify(after) === JSON.stringify(before), `before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
  await assertReconciles('register hand bill');
  const reg = await db.prepare('SELECT total_cash_sales, total_upi_sales, expected_cash FROM cash_registers WHERE id = ?').get(t4.reg);
  assert(Number(reg.total_cash_sales) === Number(t4.closed.total_cash_sales) && Number(reg.total_upi_sales) === Number(t4.closed.total_upi_sales)
    && Number(reg.expected_cash) === Number(t4.closed.expected_cash), `saved register changed ${JSON.stringify(reg)}`);
});

check('hand bill from the close top-up', async () => {
  assert(t4.sp.length && t4.top, 'needs the set-up above');
  const owner = await loginOwner();
  const [topPayBefore] = await payRows(t4.top);
  const r = await handBill(owner.token, t4.sp[2], {
    customer_name: 'Top-up Hand Bill', items: [{ product_name: 'Hand bill test bunch', quantity: 1, price: 200, tax_rate: 0 }],
    method: 'cash', money_place: 'topup', topup_sale_id: t4.top,
  });
  assert(r.status === 200 && r.body.data && r.body.data.sale_id, `hand bill ${r.status} ${JSON.stringify(r.body)}`);
  t4.hbTop = r.body.data.sale_id;
  const top = await saleRow(t4.top);
  const topPays = await payRows(t4.top);
  const [topItem] = await itemRows(t4.top);
  assert(Number(top.grand_total) === 300 && topPays.length === 1 && Number(topPays[0].amount) === 300 && Number(topItem.gross_amount) === 300 && Number(topItem.quantity) === 1, `top-up ${top.grand_total} ${JSON.stringify(topPays)} ${JSON.stringify(topItem)}`);
  const pays = await payRows(t4.hbTop);
  assert(pays.length === 1 && pays[0].method === 'cash' && Number(pays[0].amount) === 200 && Number(pays[0].outside_register) === 0
    && sameTime(pays[0].created_at, topPayBefore.created_at), `hand-bill payment ${JSON.stringify(pays)} top-up paid at ${topPayBefore.created_at}`);
  await assertReconciles('top-up hand bill');
  const list = await api('GET', `/bill-spares/${t4.sp[3]}/topups`, owner.token);
  assert(list.status === 200 && list.body.data.length === 1 && Number(list.body.data[0].amount_left) === 300, `topups ${JSON.stringify(list.body)}`);
});

check('top-up too small and top-up with two lines give the exact copy', async () => {
  assert(t4.sp.length, 'needs the set-up above');
  const owner = await loginOwner();
  const db = await getDb();
  const count = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM sales WHERE entry_mode = 'spare' AND location_id = ?").get(LOC)).n);
  const n0 = await count();
  const big = await handBill(owner.token, t4.sp[3], { customer_name: 'Too big', items: [{ product_name: 'Big', quantity: 1, price: 301, tax_rate: 0 }], method: 'cash', money_place: 'topup', topup_sale_id: t4.top });
  assert(big.status === 409 && big.body.message === msgTooMuch(300), `too big ${big.status} ${JSON.stringify(big.body)}`);
  const two = await handBill(owner.token, t4.sp[3], { customer_name: 'Two lines', items: [{ product_name: 'Small', quantity: 1, price: 50, tax_rate: 0 }], method: 'cash', money_place: 'topup', topup_sale_id: t4.top2 });
  assert(two.status === 409 && two.body.message === MSG_NO_SPLIT, `two lines ${two.status} ${JSON.stringify(two.body)}`);
  assert((await spareRow(t4.sp[3])).status === 'open', 'spare changed by a refused hand bill');
  assert(await count() === n0, 'a refused hand bill left a sale');
  assert(Number((await saleRow(t4.top)).grand_total) === 300 && Number((await saleRow(t4.top2)).grand_total) === 150, 'a top-up changed');
  await assertReconciles('refused top-ups');
});

check('no lines and a ₹0 total give the exact copy', async () => {
  assert(t4.sp.length, 'needs the set-up above');
  const owner = await loginOwner();
  const none = await handBill(owner.token, t4.sp[3], { customer_name: 'Nothing', items: [], method: 'cash', money_place: 'owner' });
  assert(none.status === 400 && none.body.message === MSG_NO_LINES, `no lines ${none.status} ${JSON.stringify(none.body)}`);
  const zero = await handBill(owner.token, t4.sp[3], { customer_name: 'Zero', items: [{ product_name: 'Free', quantity: 1, price: 0 }], method: 'cash', money_place: 'owner' });
  assert(zero.status === 400 && zero.body.message === MSG_ZERO, `zero ${zero.status} ${JSON.stringify(zero.body)}`);
  assert((await spareRow(t4.sp[3])).status === 'open', 'spare changed');
});

check('edit a hand bill from top-up to owner gives the amount back to the top-up', async () => {
  assert(t4.hbTop, 'needs the top-up hand bill above');
  const owner = await loginOwner();
  const r = await handBill(owner.token, t4.sp[2], {
    customer_name: 'Top-up Hand Bill (edited)', items: [{ product_name: 'Hand bill test bunch', quantity: 1, price: 220, tax_rate: 0 }],
    method: 'upi', money_place: 'owner',
  }, 'PUT');
  assert(r.status === 200 && Number(r.body.data.sale_id) === t4.hbTop, `edit ${r.status} ${JSON.stringify(r.body)}`);
  const top = await saleRow(t4.top);
  const topPays = await payRows(t4.top);
  assert(Number(top.grand_total) === 500 && Number(topPays[0].amount) === 500, `top-up ${top.grand_total} ${JSON.stringify(topPays)}`);
  const s = await saleRow(t4.hbTop);
  const pays = await payRows(t4.hbTop);
  assert(s.customer_name === 'Top-up Hand Bill (edited)' && Number(s.grand_total) === 220 && s.entry_mode === 'spare', `sale ${JSON.stringify(s)}`);
  assert(pays.length === 1 && pays[0].method === 'upi' && Number(pays[0].amount) === 220 && Number(pays[0].outside_register) === 1, `payments ${JSON.stringify(pays)}`);
  const sp = await spareRow(t4.sp[2]);
  assert(sp.status === 'used' && Number(sp.sale_id) === t4.hbTop && s.invoice_number === sp.invoice_number, `spare ${JSON.stringify(sp)}`);
  const audits = await auditRows('sale', t4.hbTop, 'bill_spare_hand_bill');
  assert(audits.length === 2, `audits ${audits.length}`);
  const asObj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  assert(asObj(audits[1].previous_state).money_place === 'topup' && asObj(audits[1].new_state).money_place === 'owner', `audit ${JSON.stringify(audits[1])}`);
  await assertReconciles('edit top-up to owner');
  // PUT on a spare that is open or linked to a normal sale is refused
  const open = await handBill(owner.token, t4.sp[3], { customer_name: 'X', items: HB_LINES, method: 'cash', money_place: 'owner' }, 'PUT');
  assert(open.status === 409, `PUT on open spare ${open.status}`);
});

check('Not used on a hand bill from the top-up restores it and reconcile still matches', async () => {
  assert(t4.hbTop, 'needs the hand bill above');
  const owner = await loginOwner();
  const back = await handBill(owner.token, t4.sp[2], {
    customer_name: 'Top-up Hand Bill', items: [{ product_name: 'Hand bill test bunch', quantity: 1, price: 500, tax_rate: 0 }],
    method: 'cash', money_place: 'topup', topup_sale_id: t4.top,
  }, 'PUT');
  assert(back.status === 200, `edit to top-up ${back.status} ${JSON.stringify(back.body)}`);
  const top0 = await saleRow(t4.top);
  assert(Number(top0.grand_total) === 0 && top0.status !== 'cancelled' && Number((await payRows(t4.top))[0].amount) === 0, `top-up at ₹0 ${JSON.stringify(top0)}`);
  await assertReconciles('top-up used up');
  const list = await api('GET', `/bill-spares/${t4.sp[3]}/topups`, owner.token);
  assert(list.status === 200 && list.body.data.length === 0, `empty top-up still listed ${JSON.stringify(list.body)}`);

  const r = await api('POST', `/bill-spares/${t4.sp[2]}/not-used`, owner.token, { note: 'Written by mistake' });
  assert(r.status === 200 && r.body.success === true && r.body.data.status === 'not_used', `not used ${r.status} ${JSON.stringify(r.body)}`);
  const top = await saleRow(t4.top);
  assert(Number(top.grand_total) === 500 && Number((await payRows(t4.top))[0].amount) === 500, `top-up ${top.grand_total}`);
  const s = await saleRow(t4.hbTop);
  assert(s.status === 'cancelled', `hand-bill sale ${s.status}`);
  const sp = await spareRow(t4.sp[2]);
  assert(sp.status === 'not_used' && sp.note === 'Written by mistake', `spare ${JSON.stringify(sp)}`);
  assert((await auditRows('bill_spare', t4.sp[2], 'bill_spare_not_used')).length === 1, 'no bill_spare_not_used audit');
  await assertReconciles('not used');
  const again = await api('POST', `/bill-spares/${t4.sp[2]}/not-used`, owner.token, {});
  assert(again.status === 200 && again.body.data.already === true, `repeat ${again.status} ${JSON.stringify(again.body)}`);
  assert(Number((await saleRow(t4.top)).grand_total) === 500, 'repeat changed the top-up');
});

check('two hand bills on one spare at once: one wins, no extra sale', async () => {
  assert(t4.sp.length, 'needs the set-up above');
  const owner = await loginOwner();
  const db = await getDb();
  const count = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM sales WHERE entry_mode = 'spare' AND location_id = ?").get(LOC)).n);
  const n0 = await count();
  const body = (name) => ({ customer_name: name, items: [{ product_name: 'Hand bill test race', quantity: 1, price: 80, tax_rate: 5 }], method: 'cash', money_place: 'owner' });
  const [a, b] = await Promise.all([handBill(owner.token, t4.sp[4], body('Race A')), handBill(owner.token, t4.sp[4], body('Race B'))]);
  const ok = [a, b].filter((x) => x.status === 200);
  const no = [a, b].filter((x) => x.status === 409 && x.body.message === MSG_TAKEN);
  assert(ok.length === 1 && no.length === 1, `${a.status} ${JSON.stringify(a.body)} / ${b.status} ${JSON.stringify(b.body)}`);
  assert(await count() === n0 + 1, `sales ${await count()} want ${n0 + 1}`);
  const sp = await spareRow(t4.sp[4]);
  assert(sp.status === 'used' && Number(sp.sale_id) === Number(ok[0].body.data.sale_id), `spare ${JSON.stringify(sp)}`);
});

check('a new hand bill waits for the sale number before it locks the spare', async () => {
  const owner = await loginOwner();
  const [d] = await takeFreeDays(1);
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  await saleOn(owner.token, d);
  const r = await reserve({ locationId: LOC, today: addDays(d, 1) });
  await setSetting('bill_spares_from', todayStr());
  assert(r.made === 3, `made ${r.made}`);
  const spare = r.rows[0].id;
  // Hold this shop's sale-number lock (41001) while the hand bill starts
  let release; const gate = new Promise((ok) => { release = ok; });
  let holding; const held = new Promise((ok) => { holding = ok; });
  const holder = withMoneyTx(async (tx) => {
    await tx.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(41001, ?::int)) x').get(LOC);
    holding();
    await gate;
  });
  await held;
  const pending = handBill(owner.token, spare, { customer_name: 'Lock order buyer', items: HB_LINES, method: 'upi', money_place: 'owner' });
  let spareFree = null;
  try {
    await new Promise((ok) => setTimeout(ok, 700));
    // The spare row is not locked while the hand bill waits on 41001
    spareFree = await withMoneyTx(async (tx) => {
      try {
        await tx.prepare('SELECT id FROM bill_spares WHERE id = ? FOR UPDATE NOWAIT').get(spare);
        return true;
      } catch (e) {
        if (/could not obtain lock/i.test(e.message)) return false;
        throw e;
      }
    });
  } finally {
    release();
    await holder;
  }
  const done = await pending;
  assert(done.status === 200, `hand bill ${done.status} ${JSON.stringify(done.body)}`);
  assert(spareFree === true, 'the spare row was locked while the hand bill waited for its sale number');
});

check('a hand-bill sale appears in that day\'s sales report', async () => {
  assert(t4.hbOwner, 'needs the owner hand bill above');
  const owner = await loginOwner();
  const db = await getDb();
  const r = await api('GET', `/reports/sales-summary?from=${t4.d}&to=${t4.d}&location_id=${LOC}`, owner.token);
  assert(r.status === 200, `report ${r.status} ${JSON.stringify(r.body)}`);
  const body = r.body.data || r.body;
  const totals = body.totals || body.summary || body;
  const { start, end } = require('../utils/time').shopDayRangeUtc(t4.d);
  const want = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(grand_total), 0) AS t FROM sales WHERE location_id = ? AND status <> 'cancelled' AND created_at >= ? AND created_at < ?").get(LOC, start, end);
  const has = await db.prepare("SELECT COUNT(*) AS n FROM sales WHERE id = ? AND created_at >= ? AND created_at < ?").get(t4.hbOwner, start, end);
  assert(Number(has.n) === 1, 'hand bill not on day D');
  assert(Number(totals.total_orders) === Number(want.n) && Math.round(Number(totals.total_revenue) * 100) === Math.round(Number(want.t) * 100),
    `report ${JSON.stringify(totals)} want ${JSON.stringify(want)}`);
});

// ─── Task 4 carry-overs ──────────────────────────────────────────────

const MSG_CHANGED = 'This spare bill changed. Refresh the list.';
const MSG_TOPUP_CHANGED = "The amount booked at close for this paper bill was changed, so it can't be changed here.";

check('a hand bill with an unknown money place: Edit and Not used say refresh, nothing changes', async () => {
  assert(t4.hbOwner, 'needs the owner hand bill above');
  const owner = await loginOwner();
  const db = await getDb();
  const [p] = await payRows(t4.hbOwner);
  try {
    for (const ref of ['paper:bogus', 'paper:topup:x', 'UPI-123']) {
      await db.prepare('UPDATE payments SET reference_number = ? WHERE id = ?').run(ref, p.id);
      const e = await handBill(owner.token, t4.sp[0], { customer_name: 'X', items: HB_LINES, method: 'cash', money_place: 'owner' }, 'PUT');
      assert(e.status === 409 && e.body.message === MSG_CHANGED, `${ref} edit ${e.status} ${JSON.stringify(e.body)}`);
      const n = await api('POST', `/bill-spares/${t4.sp[0]}/not-used`, owner.token, {});
      assert(n.status === 409 && n.body.message === MSG_CHANGED, `${ref} not used ${n.status} ${JSON.stringify(n.body)}`);
      assert((await saleRow(t4.hbOwner)).status === 'completed' && (await spareRow(t4.sp[0])).status === 'used', `${ref}: something changed`);
    }
  } finally {
    await db.prepare('UPDATE payments SET reference_number = ? WHERE id = ?').run(p.reference_number, p.id);
  }
});

check('top-ups list leaves out a top-up a paper bill could not come from', async () => {
  assert(t4.top, 'needs the set-up above');
  const owner = await loginOwner();
  const db = await getDb();
  const [p] = await payRows(t4.top);
  const listed = async () => {
    const r = await api('GET', `/bill-spares/${t4.sp[3]}/topups`, owner.token);
    assert(r.status === 200 && Array.isArray(r.body.data), `topups ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.data.map((x) => Number(x.sale_id));
  };
  assert((await listed()).includes(t4.top), 'top-up not listed to start with');
  const tweaks = [
    ['old bill version', 'UPDATE sales SET bill_version = 1 WHERE id = ?', 'UPDATE sales SET bill_version = 2 WHERE id = ?', t4.top],
    ['payment outside the register', 'UPDATE payments SET outside_register = 1 WHERE id = ?', 'UPDATE payments SET outside_register = 0 WHERE id = ?', p.id],
    ['payment held by a helper', 'UPDATE payments SET held_by = 7777 WHERE id = ?', 'UPDATE payments SET held_by = NULL WHERE id = ?', p.id],
    ['invoice number only', "UPDATE sales SET invoice_number = 'T5-NOPE' WHERE id = ?", 'UPDATE sales SET invoice_number = NULL WHERE id = ?', t4.top],
  ];
  for (const [label, on, off, id] of tweaks) {
    await db.prepare(on).run(id);
    try {
      assert(!(await listed()).includes(t4.top), `${label}: still listed`);
    } finally {
      await db.prepare(off).run(id);
    }
  }
  assert((await listed()).includes(t4.top), 'top-up not listed again');
});

check('a paper bill whose top-up was billed or undone since: Edit and Not used give the exact copy', async () => {
  assert(t4.top && t4.sp[5], 'needs the set-up above');
  const owner = await loginOwner();
  const db = await getDb();
  const r = await handBill(owner.token, t4.sp[5], {
    customer_name: 'Top-up Hand Bill 2', items: [{ product_name: 'Hand bill test stem', quantity: 1, price: 100, tax_rate: 0 }],
    method: 'cash', money_place: 'topup', topup_sale_id: t4.top,
  });
  assert(r.status === 200 && r.body.data && r.body.data.sale_id, `hand bill ${r.status} ${JSON.stringify(r.body)}`);
  const hbId = r.body.data.sale_id;
  const tweaks = [
    ['billed', 'UPDATE sales SET billed_at = CURRENT_TIMESTAMP WHERE id = ?', 'UPDATE sales SET billed_at = NULL WHERE id = ?'],
    ['undone', "UPDATE sales SET status = 'cancelled' WHERE id = ?", "UPDATE sales SET status = 'completed' WHERE id = ?"],
  ];
  for (const [label, on, off] of tweaks) {
    await db.prepare(on).run(t4.top);
    try {
      const e = await handBill(owner.token, t4.sp[5], { customer_name: 'X', items: HB_LINES, method: 'upi', money_place: 'owner' }, 'PUT');
      assert(e.status === 409 && e.body.message === MSG_TOPUP_CHANGED, `${label} edit ${e.status} ${JSON.stringify(e.body)}`);
      const n = await api('POST', `/bill-spares/${t4.sp[5]}/not-used`, owner.token, {});
      assert(n.status === 409 && n.body.message === MSG_TOPUP_CHANGED, `${label} not used ${n.status} ${JSON.stringify(n.body)}`);
      assert((await saleRow(hbId)).status === 'completed' && (await spareRow(t4.sp[5])).status === 'used', `${label}: something changed`);
    } finally {
      await db.prepare(off).run(t4.top);
    }
  }
  const back = await api('POST', `/bill-spares/${t4.sp[5]}/not-used`, owner.token, {});
  assert(back.status === 200, `not used ${back.status} ${JSON.stringify(back.body)}`);
  assert(Number((await saleRow(t4.top)).grand_total) === 500, 'top-up not given its amount back');
  await assertReconciles('carry-over (c)');
});

// ─── Task 5: lock a month, reminders ─────────────────────────────────

process.env.DISABLE_PUSH = '1'; // reminders run in this process
const monthLong = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const msgLocked = (m) => `${monthLong(m)} is locked. Unlock it in Accounting to change it.`;
const msgOpenSpares = (n, m) => (n === 1
  ? `1 spare bill in ${monthLong(m)} is still empty. It will be marked Not used.`
  : `${n} spare bills in ${monthLong(m)} are still empty. They will be marked Not used.`);
const t5 = { d: null, e: null, m: null, sLink: null, sE: null, spD: [], spE: [], hb: null, lockIds: [], notifIds: [], claimIds: [], refundSales: [] };
for (const k of ['lockIds', 'notifIds', 'claimIds', 'refundSales']) track(`t5.${k}`, t5[k]);

async function openSpareIds(month, locationId) {
  const db = await getDb();
  const { from, before } = require('../utils/bill-locks').monthRange(month);
  const rows = locationId == null
    ? await db.prepare("SELECT id FROM bill_spares WHERE status = 'open' AND for_date >= ? AND for_date < ? ORDER BY id").all(from, before)
    : await db.prepare("SELECT id FROM bill_spares WHERE status = 'open' AND for_date >= ? AND for_date < ? AND location_id = ? ORDER BY id").all(from, before, locationId);
  return rows.map((r) => Number(r.id));
}
function assertAllMine(ids, label) {
  const mine = new Set(created.spareIds.map(Number));
  const other = ids.filter((id) => !mine.has(id));
  assert(!other.length, `${label}: open spares not made by this run ${other} (would be closed by a lock)`);
}
async function lockMonth(token, body) {
  const r = await api('POST', '/bill-spares/locks', token, body);
  if (r.status === 200 && r.body.data && r.body.data.id && !t5.lockIds.includes(r.body.data.id)) t5.lockIds.push(r.body.data.id);
  return r;
}

check('lock asks first when empty spares exist (OPEN_SPARES, count)', async () => {
  const owner = await loginOwner();
  const cur = todayStr().slice(0, 7);
  let pair = null;
  for (let i = 0; i < 40 && !pair; i++) {
    const [a, b] = await takeFreeDays(2, { consecutive: true });
    if (a.slice(0, 7) === b.slice(0, 7) && a.slice(0, 7) !== cur) pair = [a, b];
  }
  assert(pair, 'no two free days in one past month');
  [t5.d, t5.e] = pair;
  t5.m = t5.d.slice(0, 7);
  await setSetting('bill_spares_from', t5.d);
  await setSetting('bill_spares_per_day', '3');
  t5.sLink = await saleOn(owner.token, t5.d);
  const r = await reserve({ locationId: LOC, today: addDays(t5.d, 1) });
  await setSetting('bill_spares_from', todayStr());
  assert(r.made === 3, `made ${r.made}`);
  t5.spD = r.rows.map((x) => x.id);
  const l = await api('POST', `/bill-spares/${t5.spD[0]}/link`, owner.token, { sale_id: t5.sLink });
  assert(l.status === 200, `link ${l.status} ${JSON.stringify(l.body)}`);
  const hb = await handBill(owner.token, t5.spD[1], { customer_name: 'Locked month buyer', items: HB_LINES, method: 'upi', money_place: 'owner' });
  assert(hb.status === 200, `hand bill ${hb.status} ${JSON.stringify(hb.body)}`);
  t5.hb = hb.body.data.sale_id;

  const open = await openSpareIds(t5.m, LOC);
  assert(open.includes(t5.spD[2]), `open ${open}`);
  assertAllMine(open, 'shop');
  const db = await getDb();
  const locksBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM bill_locks').get()).n);
  const ask = await lockMonth(owner.token, { location_id: LOC, month: t5.m });
  assert(ask.status === 409 && ask.body.code === 'OPEN_SPARES' && Number(ask.body.count) === open.length && ask.body.message === msgOpenSpares(open.length, t5.m),
    `ask ${ask.status} ${JSON.stringify(ask.body)} want ${msgOpenSpares(open.length, t5.m)}`);
  const all = await openSpareIds(t5.m, null);
  const askAll = await lockMonth(owner.token, { location_id: null, month: t5.m });
  assert(askAll.status === 409 && askAll.body.code === 'OPEN_SPARES' && Number(askAll.body.count) === all.length, `all shops ${askAll.status} ${JSON.stringify(askAll.body)} want ${all.length}`);
  assert(Number((await db.prepare('SELECT COUNT(*) AS n FROM bill_locks').get()).n) === locksBefore, 'a lock was saved without confirm');
  assert((await spareRow(t5.spD[2])).status === 'open', 'spare changed without confirm');
  const bad = await lockMonth(owner.token, { location_id: LOC, month: '2026-13' });
  assert(bad.status === 400, `bad month ${bad.status}`);
  const mgr = await api('POST', '/bill-spares/locks', mint(MANAGER_ID), { location_id: LOC, month: t5.m, confirm: true });
  assert(mgr.status === 403, `manager ${mgr.status}`);
  const { openSparesMessage } = require('../utils/bill-locks');
  assert(openSparesMessage(1, '2026-11') === '1 spare bill in November 2026 is still empty. It will be marked Not used.', `one: ${openSparesMessage(1, '2026-11')}`);
  assert(openSparesMessage(3, '2026-11') === '3 spare bills in November 2026 are still empty. They will be marked Not used.', `three: ${openSparesMessage(3, '2026-11')}`);
});

check('lock with confirm marks them Not used', async () => {
  assert(t5.m, 'needs the set-up above');
  const owner = await loginOwner();
  const open = await openSpareIds(t5.m, LOC);
  assertAllMine(open, 'shop');
  const r = await lockMonth(owner.token, { location_id: LOC, month: t5.m, confirm: true });
  assert(r.status === 200 && r.body.success === true && r.body.data && r.body.data.id && r.body.data.month === t5.m && Number(r.body.data.location_id) === LOC,
    `lock ${r.status} ${JSON.stringify(r.body)}`);
  for (const id of open) {
    const sp = await spareRow(id);
    assert(sp.status === 'not_used' && sp.note === 'Month locked', `spare ${JSON.stringify(sp)}`);
  }
  assert((await spareRow(t5.spD[0])).status === 'used' && (await spareRow(t5.spD[1])).status === 'used', 'a used spare changed');
  assert((await auditRows('bill_lock', r.body.data.id, 'bill_month_locked')).length === 1, 'no bill_month_locked audit');
  const list = await api('GET', '/bill-spares/locks', owner.token);
  const row = list.status === 200 && Array.isArray(list.body.data) && list.body.data.find((x) => x.id === r.body.data.id);
  assert(row && row.month === t5.m && Number(row.location_id) === LOC && row.locked_by_name === 'E2E Owner' && row.locked_at, `list ${list.status} ${JSON.stringify(list.body)}`);
  const again = await lockMonth(owner.token, { location_id: LOC, month: t5.m, confirm: true });
  assert(again.status === 200 && again.body.data.id === r.body.data.id && again.body.data.already === true, `repeat ${again.status} ${JSON.stringify(again.body)}`);
});

check('a locked month refuses link, hand bill, buyer edit and Generate bill with the exact copy', async () => {
  assert(t5.lockIds.length, 'needs the lock above');
  const owner = await loginOwner();
  const db = await getDb();
  // A later day of the locked month gets its spares after the lock
  t5.sE = await saleOn(owner.token, t5.e);
  await setSetting('bill_spares_from', t5.e);
  const r = await reserve({ locationId: LOC, today: addDays(t5.e, 1) });
  await setSetting('bill_spares_from', todayStr());
  assert(r.made === 3, `made ${r.made}`);
  t5.spE = r.rows.map((x) => x.id);
  const want = msgLocked(t5.m);
  const no = (x, label) => assert(x.status === 409 && x.body.message === want, `${label}: ${x.status} ${JSON.stringify(x.body)} want ${want}`);
  const audits0 = Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_type IN ('sale', 'bill_spare') AND entity_id = ANY(?::int[])").get(`{${[t5.sLink, t5.sE, t5.hb, ...t5.spD, ...t5.spE].join(',')}}`)).n);

  no(await api('POST', `/bill-spares/${t5.spE[0]}/link`, owner.token, { sale_id: t5.sE }), 'link');
  no(await api('POST', `/bill-spares/${t5.spD[0]}/unlink`, owner.token, {}), 'unlink');
  no(await api('POST', `/bill-spares/${t5.spE[0]}/not-used`, owner.token, {}), 'not used (open)');
  no(await api('POST', `/bill-spares/${t5.spD[1]}/not-used`, owner.token, {}), 'not used (paper bill)');
  no(await handBill(owner.token, t5.spE[1], { customer_name: 'Locked', items: HB_LINES, method: 'cash', money_place: 'owner' }), 'hand bill create');
  no(await handBill(owner.token, t5.spD[1], { customer_name: 'Locked edit', items: HB_LINES, method: 'upi', money_place: 'owner' }, 'PUT'), 'hand bill edit');
  no(await api('PUT', `/bill-spares/sales/${t5.sLink}/buyer`, owner.token, { buyer_legal_name: 'Locked Ltd' }), 'buyer edit');
  no(await api('POST', `/sales/${t5.sE}/bill`, owner.token, {}), 'Generate bill');

  for (const id of t5.spE) assert((await spareRow(id)).status === 'open', `spare ${id} changed`);
  assert((await spareRow(t5.spD[0])).status === 'used' && (await spareRow(t5.spD[1])).status === 'used', 'used spares changed');
  assert(!(await saleBill(t5.sE)).invoice_number, 'sale E got a number');
  assert((await saleBill(t5.sLink)).buyer_legal_name !== 'Locked Ltd', 'buyer changed');
  assert((await saleRow(t5.hb)).customer_name === 'Locked month buyer' && (await saleRow(t5.hb)).status === 'completed', 'paper bill changed');
  const audits1 = Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_type IN ('sale', 'bill_spare') AND entity_id = ANY(?::int[])").get(`{${[t5.sLink, t5.sE, t5.hb, ...t5.spD, ...t5.spE].join(',')}}`)).n);
  assert(audits1 === audits0, `audit rows ${audits0} -> ${audits1}`);
});

check('unlock lets them through again', async () => {
  assert(t5.lockIds.length && t5.spE.length, 'needs the lock above');
  const owner = await loginOwner();
  const lockId = t5.lockIds[0];
  const del = await api('DELETE', `/bill-spares/locks/${lockId}`, owner.token);
  assert(del.status === 200 && del.body.success === true, `unlock ${del.status} ${JSON.stringify(del.body)}`);
  assert((await auditRows('bill_lock', lockId, 'bill_month_unlocked')).length === 1, 'no bill_month_unlocked audit');
  const list = await api('GET', '/bill-spares/locks', owner.token);
  assert(list.status === 200 && !list.body.data.some((x) => x.id === lockId), `still listed ${JSON.stringify(list.body)}`);
  const gone = await api('DELETE', `/bill-spares/locks/${lockId}`, owner.token);
  assert(gone.status === 404, `second unlock ${gone.status}`);

  const b = await api('POST', `/sales/${t5.sE}/bill`, owner.token, {});
  assert(b.status === 200 && b.body.data.from_spare === true && b.body.data.bill_date === t5.e, `bill ${b.status} ${JSON.stringify(b.body)}`);
  const be = await api('PUT', `/bill-spares/sales/${t5.sLink}/buyer`, owner.token, { buyer_legal_name: 'Unlocked Ltd' });
  assert(be.status === 200, `buyer ${be.status} ${JSON.stringify(be.body)}`);
  const ul = await api('POST', `/bill-spares/${t5.spD[0]}/unlink`, owner.token, {});
  assert(ul.status === 200, `unlink ${ul.status} ${JSON.stringify(ul.body)}`);
  const hb = await handBill(owner.token, t5.spE[1], { customer_name: 'Unlocked', items: HB_LINES, method: 'cash', money_place: 'owner' });
  assert(hb.status === 200, `hand bill ${hb.status} ${JSON.stringify(hb.body)}`);
  const ed = await handBill(owner.token, t5.spD[1], { customer_name: 'Unlocked edit', items: HB_LINES, method: 'upi', money_place: 'owner' }, 'PUT');
  assert(ed.status === 200, `hand bill edit ${ed.status} ${JSON.stringify(ed.body)}`);

  // A lock on all shops covers this shop too
  const open = await openSpareIds(t5.m, null);
  assertAllMine(open, 'all shops');
  const all = await lockMonth(owner.token, { location_id: null, month: t5.m, confirm: true });
  assert(all.status === 200 && all.body.data.location_id === null, `all-shops lock ${all.status} ${JSON.stringify(all.body)}`);
  for (const id of open) assert((await spareRow(id)).status === 'not_used', `spare ${id} still open`);
  const l = await api('POST', `/bill-spares/${t5.spD[0]}/link`, owner.token, { sale_id: t5.sLink });
  assert(l.status === 409 && l.body.message === msgLocked(t5.m), `link under all-shops lock ${l.status} ${JSON.stringify(l.body)}`);
  const del2 = await api('DELETE', `/bill-spares/locks/${all.body.data.id}`, owner.token);
  assert(del2.status === 200, `unlock all ${del2.status}`);
});

check('a lock on this month refuses Generate bill and a credit note today, not a refund without a bill', async () => {
  const owner = await loginOwner();
  const cur = todayStr().slice(0, 7);
  const sToday = await newSale(owner.token, {});
  const sBilled = await newSale(owner.token, {});
  const sPlain = await newSale(owner.token, {});
  t5.refundSales.push(sBilled, sPlain);
  const b0 = await api('POST', `/sales/${sBilled}/bill`, owner.token, {});
  assert(b0.status === 200, `bill ${b0.status} ${JSON.stringify(b0.body)}`);
  const open = await openSpareIds(cur, LOC);
  assertAllMine(open, 'this month');
  const lk = await lockMonth(owner.token, { location_id: LOC, month: cur, confirm: true });
  assert(lk.status === 200, `lock ${lk.status} ${JSON.stringify(lk.body)}`);
  const db = await getDb();
  try {
    const want = msgLocked(cur);
    const b = await api('POST', `/sales/${sToday}/bill`, owner.token, {});
    assert(b.status === 409 && b.body.message === want, `bill today ${b.status} ${JSON.stringify(b.body)}`);
    assert(!(await saleBill(sToday)).invoice_number, 'got a number');
    const rf = await api('POST', `/sales/${sBilled}/refund`, owner.token, { amount: 10, reason: 'spare bills test', refund_method: 'upi' });
    assert(rf.status === 409 && rf.body.message === want, `credit note ${rf.status} ${JSON.stringify(rf.body)}`);
    assert(!(await db.prepare('SELECT id FROM refunds WHERE sale_id = ?').get(sBilled)), 'refund row saved');
    const plain = await api('POST', `/sales/${sPlain}/refund`, owner.token, { amount: 10, reason: 'spare bills test', refund_method: 'upi' });
    assert(plain.status === 201 && !plain.body.data.credit_note_number, `refund without a bill ${plain.status} ${JSON.stringify(plain.body)}`);
  } finally {
    await api('DELETE', `/bill-spares/locks/${lk.body.data.id}`, owner.token);
  }
  const b = await api('POST', `/sales/${sToday}/bill`, owner.token, {});
  assert(b.status === 200, `bill after unlock ${b.status} ${JSON.stringify(b.body)}`);
  const rf = await api('POST', `/sales/${sBilled}/refund`, owner.token, { amount: 10, reason: 'spare bills test', refund_method: 'upi' });
  assert(rf.status === 201 && rf.body.data.credit_note_number, `credit note after unlock ${rf.status} ${JSON.stringify(rf.body)}`);
});

check('lock reserves the spares still due first, so they are counted and closed', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const cur = todayStr().slice(0, 7);
  let d = null;
  for (let i = 0; i < 40 && !d; i++) {
    const [x] = await takeFreeDays(1);
    if (x.slice(0, 7) !== cur) d = x;
  }
  assert(d, 'no free day in a past month');
  const m = d.slice(0, 7);
  // Its own shop, so the lock's reservation can only reach this one day
  const shop = await testLocation(owner.id, { name: 'Spare bills test late shop' });
  await registerOn(shop, d, owner.id);
  await setSetting('bill_spares_from', d);
  await setSetting('bill_spares_per_day', '3');
  const snap = await spareSnapshot(db);
  let ask; let made;
  try {
    ask = await lockMonth(owner.token, { location_id: shop, month: m });
  } finally {
    made = await recordNewSpares(db, snap.beforeId, snap.hadDays);
    await setSetting('bill_spares_from', todayStr());
  }
  assert(made.rows.length === 3 && made.rows.every((x) => x.for_date === d), `reserved ${JSON.stringify(made.rows)}`);
  assert(ask.status === 409 && ask.body.code === 'OPEN_SPARES' && Number(ask.body.count) === 3, `ask ${ask.status} ${JSON.stringify(ask.body)}`);
  const ok = await lockMonth(owner.token, { location_id: shop, month: m, confirm: true });
  assert(ok.status === 200 && Number(ok.body.data.closed) === 3, `lock ${ok.status} ${JSON.stringify(ok.body)}`);
  for (const x of made.rows) assert((await spareRow(x.id)).status === 'not_used', `spare ${x.id} still open`);
  const del = await api('DELETE', `/bill-spares/locks/${ok.body.data.id}`, owner.token);
  assert(del.status === 200, `unlock ${del.status}`);
});

check('Edit Sale on a billed sale refuses printed-field changes in a locked month', async () => {
  const owner = await loginOwner();
  const cur = todayStr().slice(0, 7);
  // Its own shop, so the lock on this month stops nothing else
  const shop = await testLocation(owner.id, { name: 'Spare bills test edit shop' });
  const billed = await newSale(owner.token, { location_id: shop });
  const plain = await newSale(owner.token, { location_id: shop });
  const b = await api('POST', `/sales/${billed}/bill`, owner.token, {});
  assert(b.status === 200, `bill ${b.status} ${JSON.stringify(b.body)}`);
  const lk = await lockMonth(owner.token, { location_id: shop, month: cur, confirm: true });
  assert(lk.status === 200, `lock ${lk.status} ${JSON.stringify(lk.body)}`);
  const want = msgLocked(cur);
  try {
    for (const body of [{ customer_name: 'Locked name' }, { customer_phone: '9000000001' }, { delivery_address: 'Locked street' }, { payments: [{ method: 'upi', amount: 100 }] }]) {
      const r = await api('PUT', `/sales/${billed}`, owner.token, body);
      assert(r.status === 409 && r.body.message === want && r.body.code === 'MONTH_LOCKED', `${JSON.stringify(body)}: ${r.status} ${JSON.stringify(r.body)}`);
    }
    assert((await saleBill(billed)).customer_name !== 'Locked name', 'name changed');
    const note = await api('PUT', `/sales/${billed}`, owner.token, { order_notes: 'spare bills test note' });
    assert(note.status === 200, `note ${note.status} ${JSON.stringify(note.body)}`);
    const p = await api('PUT', `/sales/${plain}`, owner.token, { customer_name: 'Unbilled name' });
    assert(p.status === 200 && (await saleBill(plain)).customer_name === 'Unbilled name', `unbilled ${p.status} ${JSON.stringify(p.body)}`);
  } finally {
    await api('DELETE', `/bill-spares/locks/${lk.body.data.id}`, owner.token);
  }
  const after = await api('PUT', `/sales/${billed}`, owner.token, { customer_name: 'Open name' });
  assert(after.status === 200 && (await saleBill(billed)).customer_name === 'Open name', `after unlock ${after.status} ${JSON.stringify(after.body)}`);
});

check('reminder sent once a day to owners only, with the exact body', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  // An open spare from an earlier day, whatever else this run left
  const [f] = await takeFreeDays(1);
  await setSetting('bill_spares_from', f);
  await saleOn(owner.token, f);
  const r = await reserve({ locationId: LOC, today: addDays(f, 1) });
  await setSetting('bill_spares_from', todayStr());
  assert(r.made === 3, `made ${r.made}`);
  let today = todayStr();
  if (await db.prepare("SELECT 1 AS ok FROM audit_logs WHERE entity_type = 'bill_spare_reminder' AND entity_id = 0 AND action = ?").get(today)) today = addDays(today, 3650);
  const stat = await bs().openOlderSpares(db, today);
  const n = Number(stat.n);
  const body = n === 1
    ? `1 spare bill is still empty, from ${dayMon(stat.oldest)}. Fill it or mark it Not used.`
    : `${n} spare bills are still empty, the oldest from ${dayMon(stat.oldest)}. Fill them or mark them Not used.`;
  const owners = [7777]; // only the test owner is told (opts.ownerIds)
  const opts = { ownerIds: owners };
  const maxN = Number((await db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM notifications').get()).m);
  const maxA = Number((await db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_logs').get()).m);
  try {
    // A failed notify leaves the day unclaimed, and nobody is told
    const failed = await bs().runSpareReminders(db, today, { ...opts, notify: async () => { throw new Error('test: notify failed'); } });
    const leftClaim = await db.prepare("SELECT id FROM audit_logs WHERE id > ? AND entity_type = 'bill_spare_reminder' AND action = ?").all(maxA, today);
    const leftRows = await db.prepare("SELECT id FROM notifications WHERE id > ? AND type = 'bill_spares'").all(maxN);
    t5.claimIds.push(...leftClaim.map((x) => x.id));
    t5.notifIds.push(...leftRows.map((x) => x.id));
    assert(failed === 0 && !leftClaim.length && !leftRows.length, `failed notify: sent ${failed}, claims ${leftClaim.length}, rows ${leftRows.length}`);
    const sent = await bs().runSpareReminders(db, today, opts);
    const rows = await db.prepare("SELECT id, user_id, title, body, type, data FROM notifications WHERE id > ? AND type = 'bill_spares' ORDER BY user_id").all(maxN);
    t5.notifIds.push(...rows.map((x) => x.id));
    const claims = await db.prepare("SELECT id FROM audit_logs WHERE id > ? AND entity_type = 'bill_spare_reminder' AND entity_id = 0 AND action = ?").all(maxA, today);
    t5.claimIds.push(...claims.map((x) => x.id));
    assert(sent === 1, `sent ${sent}`);
    assert(JSON.stringify(rows.map((x) => Number(x.user_id))) === JSON.stringify(owners), `to ${rows.map((x) => x.user_id)} want owners ${owners}`);
    for (const x of rows) {
      assert(x.title === 'Spare bills still empty' && x.body === body, `copy ${JSON.stringify(x)} want ${body}`);
      assert(JSON.stringify(JSON.parse(x.data)) === JSON.stringify({ screen: 'SpareBills' }), `data ${x.data}`);
    }
    assert(claims.length === 1, `claims ${claims.length}`);
    const again = await bs().runSpareReminders(db, today, opts);
    const rows2 = await db.prepare("SELECT id FROM notifications WHERE id > ? AND type = 'bill_spares'").all(maxN);
    t5.notifIds.push(...rows2.map((x) => x.id).filter((id) => !t5.notifIds.includes(id)));
    assert(again === 0 && rows2.length === rows.length, `second run sent ${again}, rows ${rows2.length}`);
  } finally {
    for (const id of t5.notifIds) await db.prepare('DELETE FROM notifications WHERE id = ?').run(id);
    for (const id of t5.claimIds) await db.prepare('DELETE FROM audit_logs WHERE id = ?').run(id);
  }
  const t = bs().spareReminderText;
  assert(typeof t === 'function', 'spareReminderText not exported');
  assert(t(1, '2026-11-27') === '1 spare bill is still empty, from 27 Nov. Fill it or mark it Not used.', `one: ${t(1, '2026-11-27')}`);
  assert(t(4, '2026-11-03') === '4 spare bills are still empty, the oldest from 3 Nov. Fill them or mark them Not used.', `four: ${t(4, '2026-11-03')}`);
});

check('the scheduler reserves from 00:30 and reminds only from 09:00 shop time', async () => {
  const plan = bs().tickPlan;
  assert(typeof plan === 'function', 'tickPlan not exported');
  const want = { '00:05:00': [false, false], '24:10:00': [false, false], '00:30:00': [true, false], '08:59:59': [true, false], '09:00:00': [true, true], '23:30:00': [true, true] };
  for (const [at, [reserve, remind]] of Object.entries(want)) {
    const p = plan(at);
    assert(p.reserve === reserve && p.remind === remind, `${at}: ${JSON.stringify(p)}`);
  }
});

check('no reminder when no open spare is older than today', async () => {
  const db = await getDb();
  const day = '2000-01-01';
  const maxN = Number((await db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM notifications').get()).m);
  const sent = await bs().runSpareReminders(db, day, { ownerIds: [7777] });
  const rows = await db.prepare("SELECT id FROM notifications WHERE id > ? AND type = 'bill_spares'").all(maxN);
  const claim = await db.prepare("SELECT id FROM audit_logs WHERE entity_type = 'bill_spare_reminder' AND action = ?").all(day);
  for (const x of rows) await db.prepare('DELETE FROM notifications WHERE id = ?').run(x.id);
  for (const x of claim) await db.prepare('DELETE FROM audit_logs WHERE id = ?').run(x.id);
  assert(sent === 0 && rows.length === 0 && claim.length === 0, `sent ${sent} rows ${rows.length} claims ${claim.length}`);
});

// ─── Cleanup ─────────────────────────────────────────────────────────

async function cleanup() {
  const db = await getDb();
  for (const id of t5.lockIds) {
    try {
      await db.prepare('DELETE FROM bill_locks WHERE id = ?').run(id);
      await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'bill_lock' AND entity_id = ?").run(id);
    } catch (e) { console.error(`   (cleanup warning: lock ${id}: ${e.message})`); }
  }
  for (const id of t5.notifIds) {
    try { await db.prepare('DELETE FROM notifications WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: notification ${id}: ${e.message})`); }
  }
  for (const id of t5.claimIds) {
    try { await db.prepare('DELETE FROM audit_logs WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: reminder claim ${id}: ${e.message})`); }
  }
  for (const id of t5.refundSales) {
    try { await db.prepare('DELETE FROM refunds WHERE sale_id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: refund of ${id}: ${e.message})`); }
  }
  for (const id of t3.refundIds) {
    try { await db.prepare('DELETE FROM refunds WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: refund ${id}: ${e.message})`); }
  }
  for (const id of created.spareIds) {
    try { await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'bill_spare' AND entity_id = ?").run(id); } catch (e) { console.error(`   (cleanup warning: spare audit ${id}: ${e.message})`); }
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
  // The harness deletes these after cleanup too; done here as well so the
  // journal can go once everything is gone
  for (const id of h.createdRegisterIds) {
    try { await db.prepare('DELETE FROM cash_registers WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: register ${id}: ${e.message})`); }
  }
  try { fs.unlinkSync(JOURNAL); } catch (e) { if (e.code !== 'ENOENT') console.error(`   (cleanup warning: journal: ${e.message})`); }
}

// A run that was stopped part way left its journal: clean that run up
// first, then start with nothing saved.
async function recoverInterruptedRun() {
  if (!fs.existsSync(JOURNAL)) return;
  h.assertLocalTarget();
  const j = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
  console.log(`Cleaning up an interrupted run first (pid ${j.pid})`);
  const byName = new Map(tracked);
  for (const [name, ids] of Object.entries(j.lists || {})) {
    const arr = byName.get(name);
    if (arr) Array.prototype.push.apply(arr, ids);
  }
  for (const [key, rows] of j.savedCounters || []) savedCounters.set(key, rows);
  savedSettings = j.savedSettings || null;
  await cleanup();
  for (const [, arr] of tracked) arr.length = 0;
  savedCounters.clear();
  savedSettings = null;
  try { fs.unlinkSync(JOURNAL); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

// Ctrl-C or a kill: clean up, then stop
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
