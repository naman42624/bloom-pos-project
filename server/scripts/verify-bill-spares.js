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
let savedCounters = null; // every bill:* / credit_bill:* row
let savedSettings = null;
const SETTING_KEYS = ['bill_spares_from', 'bill_spares_per_day', 'invoice_series_mode'];

async function saveState() {
  if (savedCounters) return;
  const db = await getDb();
  savedCounters = await db.prepare("SELECT series_key, fy, last_no FROM invoice_counters WHERE series_key LIKE 'bill:%' OR series_key LIKE 'credit_bill:%'").all();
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
  for (const id of created.registerIds) {
    try { await db.prepare('DELETE FROM cash_registers WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: register ${id}: ${e.message})`); }
  }
  for (const id of created.locationIds) {
    try { await db.prepare('DELETE FROM locations WHERE id = ?').run(id); } catch (e) { console.error(`   (cleanup warning: shop ${id}: ${e.message})`); }
  }
  if (savedCounters) {
    await db.prepare("DELETE FROM invoice_counters WHERE series_key LIKE 'bill:%' OR series_key LIKE 'credit_bill:%' RETURNING 1 AS ok").run();
    for (const c of savedCounters) {
      await db.prepare('INSERT INTO invoice_counters (series_key, fy, last_no) VALUES (?, ?, ?) RETURNING 1 AS ok').run(c.series_key, c.fy, c.last_no);
    }
  }
  if (savedSettings) await restoreSettings();
}

h.run({ cleanup });
