#!/usr/bin/env node
/**
 * Verification of rider petrol against km money (fix 2026-12-22):
 *  1. Rider petrol paid in cash/UPI must name the rider, or say it is not
 *     for a rider (not_for_rider), so it never silently drops out.
 *  2/3. The km account, the rider list and the rider's own money show the
 *     full working: km money, petrol (counted now and waiting for the next
 *     going-home reading), carry, and the balance now.
 *  Suggestions carry is_rider_petrol so the app knows to ask for the rider.
 * Test rows are named VerifyRKF. Cleans up only what this run created.
 * Usage: cd server && DISABLE_PUSH=1 API_BASE_URL=http://localhost:3050/api node scripts/verify-rider-km-petrol.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');

const TEST_LOCATION_ID = 4; // Test Loc
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const checks = [];
const createdUserIds = [];
function check(name, fn) { checks.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const eq = (a, b, what) => assert(a === b, `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assertLocalTarget() {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('Refusing to run: DATABASE_URL not local.'); process.exit(1); }
  if (process.env.DISABLE_PUSH !== '1') { console.error('Refusing to run: set DISABLE_PUSH=1 here AND start the dev API with DISABLE_PUSH=1.'); process.exit(1); }
}
const tok = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
async function api(method, p, userId, body) {
  const res = await fetch(`${API_BASE}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(userId ? { Authorization: `Bearer ${tok(userId)}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}
async function reading(counter, rider, kind, meter) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ user_id: rider, location_id: TEST_LOCATION_ID, kind, meter })) fd.append(k, String(v));
  const res = await fetch(`${API_BASE}/rider-km/readings`, { method: 'POST', headers: { Authorization: `Bearer ${tok(counter)}` }, body: fd });
  const body = await res.json().catch(() => null);
  assert(res.status === 201, `reading ${kind} ${meter}: ${res.status} ${JSON.stringify(body)}`);
  await sleep(1100); // readings keep whole seconds: keep each step in its own second
  return body;
}
async function makeUser(db, { role, name, location = TEST_LOCATION_ID }) {
  const phone = 'rkf' + Date.now() + Math.floor(Math.random() * 1e6);
  const row = await db.prepare('INSERT INTO users (phone, password, name, role, is_active) VALUES (?, ?, ?, ?, 1) RETURNING id').get(phone, 'x', name, role);
  createdUserIds.push(row.id);
  if (location) await db.prepare('INSERT INTO user_locations (user_id, location_id) VALUES (?, ?)').run(row.id, location);
  return row.id;
}
let cast = null;
async function getCast() {
  if (cast) return cast;
  const db = await getDb();
  const item = await db.prepare('SELECT id FROM expense_items WHERE is_rider_petrol = TRUE AND is_active = TRUE AND merged_into IS NULL ORDER BY id LIMIT 1').get();
  assert(item, 'no Rider petrol item on this database');
  cast = {
    owner: await makeUser(db, { role: 'owner', name: 'VerifyRKF Owner', location: null }),
    counter: await makeUser(db, { role: 'counter_staff', name: 'VerifyRKF Counter' }),
    petrolItem: Number(item.id),
  };
  return cast;
}
const freshRider = async () => makeUser(await getDb(), { role: 'delivery_partner', name: 'VerifyRKF Rider ' + createdUserIds.length });
async function petrol(by, body) {
  const c = await getCast();
  const r = await api('POST', '/expenses', by, { location_id: TEST_LOCATION_ID, item_id: c.petrolItem, payment_method: 'upi', category: 'transport', ...body });
  await sleep(1100);
  return r;
}
const money = async (rider) => {
  const r = await api('GET', `/rider-km/${rider}`, (await getCast()).counter);
  eq(r.status, 200, 'account status');
  assert(r.body.data.money, 'account has a money block: ' + Object.keys(r.body.data).join(','));
  return r.body.data.money;
};
const listRow = async (rider) => {
  const r = await api('GET', `/rider-km/riders?location_id=${TEST_LOCATION_ID}`, (await getCast()).counter);
  eq(r.status, 200, 'riders status');
  return r.body.data.find((x) => Number(x.id) === Number(rider));
};
const mineKm = async (rider) => {
  const r = await api('GET', '/staff-money/mine', rider);
  eq(r.status, 200, 'staff-money/mine status ' + JSON.stringify(r.body));
  return (r.body.data || r.body).km;
};

// ── 1. Who got the petrol ──
check('suggestions say which items are rider petrol', async () => {
  const c = await getCast();
  const r = await api('GET', `/expenses/suggest?location_id=${TEST_LOCATION_ID}&q=petrol`, c.counter);
  eq(r.status, 200, 'status');
  const row = (r.body.data || []).find((x) => x.id === c.petrolItem);
  assert(row, 'petrol item in type-ahead');
  eq(row.is_rider_petrol, true, 'is_rider_petrol');
});

check('rider petrol by UPI with nobody picked is refused with the copy', async () => {
  const c = await getCast();
  const r = await petrol(c.counter, { amount: 50 });
  eq(r.status, 400, 'status ' + JSON.stringify(r.body));
  eq(r.body.message, 'Pick the rider who got the petrol — or tap Not for a rider.', 'copy');
});

check('rider petrol marked not for a rider saves', async () => {
  const c = await getCast();
  const r = await petrol(c.counter, { amount: 40, not_for_rider: true });
  eq(r.status, 201, 'status ' + JSON.stringify(r.body));
});

check('rider petrol given to a rider saves', async () => {
  const c = await getCast();
  const rider = await freshRider();
  const r = await petrol(c.counter, { amount: 30, given_to_user_id: rider });
  eq(r.status, 201, 'status ' + JSON.stringify(r.body));
});

// ── 2/3. The full working everywhere ──
check('arrive, petrol, going home: money block nets petrol; nothing waiting', async () => {
  const c = await getCast();
  const rider = await freshRider();
  await reading(c.counter, rider, 'arrive', 1000);
  // While the day is open the petrol waits for the going-home reading.
  eq((await petrol(c.counter, { amount: 200, given_to_user_id: rider })).status, 201, 'petrol saved');
  let m = await money(rider);
  eq(m.petrol_waiting_paise, 20000, 'waiting while at work');
  eq(m.balance_paise, -20000, 'balance while at work');
  await reading(c.counter, rider, 'leave', 1040);
  m = await money(rider);
  assert(m.km_paise > 0, 'km money ' + m.km_paise);
  eq(m.petrol_taken_paise, 20000, 'petrol counted');
  eq(m.petrol_waiting_paise, 0, 'nothing waiting');
  eq(m.balance_paise, m.km_paise - 20000, 'balance = km - petrol');
  eq(m.settle_paise, m.km_paise - 20000, 'settle figure = km - petrol');
  const row = await listRow(rider);
  eq(row.balance_paise, m.km_paise - 20000, 'rider list balance');
  const k = await mineKm(rider);
  eq(k.balance_paise, m.km_paise - 20000, 'rider own balance');
  eq(k.petrol_waiting_paise, 0, 'rider own waiting');
});

check('petrol after going home shows as waiting and in the balance, not in the settle', async () => {
  const c = await getCast();
  const rider = await freshRider();
  await reading(c.counter, rider, 'arrive', 2000);
  await reading(c.counter, rider, 'leave', 2040);
  eq((await petrol(c.counter, { amount: 70, given_to_user_id: rider })).status, 201, 'petrol saved');
  const m = await money(rider);
  eq(m.petrol_taken_paise, 0, 'not counted in this settle');
  eq(m.petrol_waiting_paise, 7000, 'waiting');
  eq(m.balance_paise, m.km_paise - 7000, 'balance now includes waiting petrol');
  eq(m.settle_paise, m.km_paise, 'settle figure leaves it for next time');
  eq((await listRow(rider)).balance_paise, m.km_paise - 7000, 'rider list balance');
  const k = await mineKm(rider);
  eq(k.balance_paise, m.km_paise - 7000, 'rider own balance');
  eq(k.petrol_waiting_paise, 7000, 'rider own waiting');
  // The settle preview still settles km only and lists the waiting petrol.
  const p = await api('POST', `/rider-km/${rider}/settle`, c.counter, { preview: true, location_id: TEST_LOCATION_ID });
  eq(p.status, 200, 'preview ' + JSON.stringify(p.body));
  eq(p.body.data.net_paise, m.km_paise, 'preview net');
  eq(p.body.data.lines.petrol_waiting_paise, 7000, 'preview waiting line');
});

check('after a carry, the money block shows the carried balance', async () => {
  const c = await getCast();
  const rider = await freshRider();
  await reading(c.counter, rider, 'arrive', 3000);
  eq((await petrol(c.counter, { amount: 500, given_to_user_id: rider })).status, 201, 'petrol saved');
  await reading(c.counter, rider, 'leave', 3010);
  const before = await money(rider);
  const net = before.km_paise - 50000;
  const s = await api('POST', `/rider-km/${rider}/settle`, c.counter, {
    location_id: TEST_LOCATION_ID, action: 'carry', expected_net_paise: net,
  });
  eq(s.status, 201, 'carry ' + JSON.stringify(s.body));
  const m = await money(rider);
  eq(m.km_paise, 0, 'no km left');
  eq(m.carried_in_paise, net, 'carried');
  eq(m.balance_paise, net, 'balance is the carry');
});

async function cleanup() {
  const db = await getDb();
  const del = async (what, sql, ...args) => { try { await db.prepare(sql).run(...args); } catch (e) { console.error(`cleanup ${what}: ${e.message}`); } };
  for (const id of createdUserIds) {
    await del('item last person', 'UPDATE expense_items SET last_given_to_user_id = NULL WHERE last_given_to_user_id = ?', id);
    await del('expenses', 'DELETE FROM expenses WHERE given_to_user_id = ? OR created_by = ?', id, id);
    await del('settlements', 'DELETE FROM rider_km_settlements WHERE user_id = ?', id);
    await del('readings', 'DELETE FROM rider_km_readings WHERE user_id = ?', id);
    await del('audits', 'DELETE FROM audit_logs WHERE user_id = ? OR (entity_type = \'rider_km\' AND new_state::text LIKE ?)', id, `%"user_id":${id}%`);
    await del('notifications', 'DELETE FROM notifications WHERE user_id = ?', id);
  }
  for (const id of createdUserIds) {
    await del('links', 'DELETE FROM user_locations WHERE user_id = ?', id);
    await del('user ' + id, 'DELETE FROM users WHERE id = ?', id);
  }
}

async function main() {
  assertLocalTarget();
  let pass = 0, fail = 0;
  try {
    for (const { name, fn } of checks) {
      try { await fn(); console.log(`PASS ${name}`); pass++; }
      catch (err) { console.log(`FAIL ${name}\n   ${err.message}`); fail++; }
    }
  } finally { await cleanup(); }
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail > 0 ? 1 : 0);
}
main();
