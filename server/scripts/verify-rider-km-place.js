#!/usr/bin/env node
/**
 * Verification of rider km readings in their new place (live API, plan
 * 2026-11-28-rider-km-place): riders add their own readings with a meter
 * photo, the rider status, photos on counter readings, today on the rider
 * list and the rider_km_required setting.
 * Test rows are named VerifyRKP. Cleans up only rows and uploaded photos this
 * run created, and puts rider_km_required back as it was.
 * Usage: cd server && DISABLE_PUSH=1 API_BASE_URL=http://localhost:3002/api node scripts/verify-rider-km-place.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');
const { todayStr } = require('../utils/time');
const { fmtLocal } = require('../utils/rider-km-data');

const TEST_LOCATION_ID = 4; // Test Loc
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'rider-km');
const checks = [];
const createdUserIds = [];
let requiredBefore; // undefined = not read yet, null = no row
function check(name, fn) { checks.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const eq = (a, b, what) => assert(a === b, `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

function assertLocalTarget() {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('Refusing to run: DATABASE_URL not local.'); process.exit(1); }
  if (process.env.DISABLE_PUSH !== '1') { console.error('Refusing to run: set DISABLE_PUSH=1 here AND start the dev API with DISABLE_PUSH=1, or real pushes reach the shop owner.'); process.exit(1); }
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
// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
async function multipart(p, userId, fields, { photo = true } = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) fd.append(k, String(v));
  if (photo) fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'meter.png');
  const res = await fetch(`${API_BASE}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${tok(userId)}` }, body: fd });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}
const mine = (rider, kind, meter, extra) => multipart('/rider-km/mine/readings', rider, { kind, meter, location_id: TEST_LOCATION_ID, ...(extra || {}) });
const uploads = () => (fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR).sort() : []);

async function makeUser(db, { role, name, location = TEST_LOCATION_ID }) {
  const phone = 'rkp' + Date.now() + Math.floor(Math.random() * 1e6);
  const row = await db.prepare('INSERT INTO users (phone, password, name, role, is_active) VALUES (?, ?, ?, ?, 1) RETURNING id').get(phone, 'x', name, role);
  createdUserIds.push(row.id);
  if (location) await db.prepare('INSERT INTO user_locations (user_id, location_id) VALUES (?, ?)').run(row.id, location);
  return row.id;
}
let cast = null;
async function getCast() {
  if (cast) return cast;
  const db = await getDb();
  cast = {
    owner: await makeUser(db, { role: 'owner', name: 'VerifyRKP Owner', location: null }),
    counter: await makeUser(db, { role: 'counter_staff', name: 'VerifyRKP Counter' }),
  };
  return cast;
}
async function freshRider() {
  return makeUser(await getDb(), { role: 'delivery_partner', name: 'VerifyRKP Rider ' + createdUserIds.length });
}
// Minutes between two shop-local 'YYYY-MM-DD HH:MM:SS' strings.
const minutesApart = (a, b) => Math.abs(new Date(a.replace(' ', 'T') + 'Z') - new Date(b.replace(' ', 'T') + 'Z')) / 60000;
async function readingsOf(rider) {
  const db = await getDb();
  return db.prepare(`SELECT id, kind, meter, photo_url, created_by, to_char(read_at, 'YYYY-MM-DD HH24:MI:SS') AS read_at
    FROM rider_km_readings WHERE user_id = ? AND removed_at IS NULL ORDER BY id`).all(rider);
}

check('mine/readings without a photo is refused with the copy', async () => {
  const r = await freshRider();
  const p = await multipart('/rider-km/mine/readings', r, { kind: 'arrive', meter: 100, location_id: TEST_LOCATION_ID }, { photo: false });
  eq(p.status, 400, 'status ' + JSON.stringify(p.body));
  eq(p.body && p.body.message, 'Take a photo of the bike meter.', 'copy');
});

check('mine/readings as counter staff is 403', async () => {
  const c = await getCast();
  const before = uploads();
  const p = await mine(c.counter, 'arrive', 100);
  eq(p.status, 403, 'status');
  eq(p.body && p.body.message, 'This is only for riders.', 'copy');
  eq(JSON.stringify(uploads()), JSON.stringify(before), 'no file kept');
});

check('rider arrive with a photo saves now, by the rider, with the photo', async () => {
  const r = await freshRider();
  const p = await mine(r, 'arrive', 2000);
  eq(p.status, 201, 'status ' + JSON.stringify(p.body));
  const rd = p.body.data.reading;
  assert(String(rd.photo_url || '').startsWith('/uploads/rider-km/km_'), 'photo_url ' + rd.photo_url);
  eq(rd.created_by, r, 'created_by');
  eq(rd.kind, 'arrive', 'kind');
  eq(rd.meter, 2000, 'meter');
  assert(minutesApart(rd.read_at, fmtLocal(new Date())) <= 2, `read_at ${rd.read_at} not now`);
  assert(fs.existsSync(path.join(UPLOAD_DIR, path.basename(rd.photo_url))), 'file on disk');
  const served = await fetch(API_BASE.replace(/\/api$/, '') + rd.photo_url);
  eq(served.status, 200, 'photo served');
  // The rider's km account (RiderKmScreen) carries the photo too.
  const acct = await api('GET', `/rider-km/${r}`, (await getCast()).counter);
  eq(acct.status, 200, 'account status');
  const row = (acct.body.data.readings || []).find((x) => Number(x.id) === Number(rd.id));
  eq(row && row.photo_url, rd.photo_url, 'account reading photo_url');
});

check('a client read_at is ignored for a rider', async () => {
  const r = await freshRider();
  const d = new Date(`${todayStr()}T09:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 2);
  const p = await mine(r, 'arrive', 3000, { read_at: `${d.toISOString().slice(0, 10)} 09:00:00` });
  eq(p.status, 201, 'status ' + JSON.stringify(p.body));
  eq(String(p.body.data.reading.read_at).slice(0, 10), fmtLocal(new Date()).slice(0, 10), 'stored today');
});

check('a rider cannot add a typed reading', async () => {
  const r = await freshRider();
  const p = await multipart('/rider-km/mine/readings', r, { kind: 'typed', typed_km: 20, location_id: TEST_LOCATION_ID });
  eq(p.status, 400, 'status ' + JSON.stringify(p.body));
  eq((await readingsOf(r)).length, 0, 'nothing saved');
});

check('a rider at another shop is refused', async () => {
  const r = await freshRider();
  const db = await getDb();
  const other = await db.prepare('SELECT id FROM locations WHERE id <> ? ORDER BY id LIMIT 1').get(TEST_LOCATION_ID);
  if (!other) return;
  const p = await multipart('/rider-km/mine/readings', r, { kind: 'arrive', meter: 10, location_id: other.id });
  assert(p.status === 400 || p.status === 403, 'status ' + p.status);
  eq((await readingsOf(r)).length, 0, 'nothing saved');
});

check('CONFIRM_BIG keeps no file; resend with confirm_big=1 saves one reading', async () => {
  const r = await freshRider();
  eq((await mine(r, 'arrive', 1000)).status, 201, 'arrive');
  const before = uploads();
  const p = await mine(r, 'leave', 1400);
  eq(p.status, 409, 'status ' + JSON.stringify(p.body));
  eq(p.body.code, 'CONFIRM_BIG', 'code');
  eq(p.body.message, 'Is 1400 right? That is 400 km of work.', 'copy');
  eq(JSON.stringify(uploads()), JSON.stringify(before), 'no new file left');
  eq((await readingsOf(r)).length, 1, 'rolled back');
  const ok = await mine(r, 'leave', 1400, { confirm_big: 1 });
  eq(ok.status, 201, 'confirmed ' + JSON.stringify(ok.body));
  const rows = await readingsOf(r);
  eq(rows.length, 2, 'exactly one new reading');
  eq(uploads().length, before.length + 1, 'one new file');
});

check('meter down from a rider is refused and the file removed', async () => {
  const r = await freshRider();
  eq((await mine(r, 'arrive', 5000)).status, 201, 'arrive');
  const before = uploads();
  const p = await mine(r, 'leave', 4000);
  eq(p.status, 409, 'status');
  eq(p.body.code, 'METER_DOWN', 'code');
  eq(JSON.stringify(uploads()), JSON.stringify(before), 'no new file left');
});

check('counter /readings: JSON still works; multipart photo sets photo_url', async () => {
  const c = await getCast();
  const r = await freshRider();
  const j = await api('POST', '/rider-km/readings', c.counter, { user_id: r, location_id: TEST_LOCATION_ID, kind: 'arrive', meter: 700 });
  eq(j.status, 201, 'json ' + JSON.stringify(j.body));
  eq(j.body.data.reading.photo_url, null, 'no photo');
  eq(j.body.data.reading.created_by, c.counter, 'created_by counter');
  const m = await multipart('/rider-km/readings', c.counter, { user_id: r, location_id: TEST_LOCATION_ID, kind: 'leave', meter: 720 });
  eq(m.status, 201, 'multipart ' + JSON.stringify(m.body));
  assert(String(m.body.data.reading.photo_url || '').startsWith('/uploads/rider-km/'), 'photo_url ' + m.body.data.reading.photo_url);
  const none = await multipart('/rider-km/readings', c.counter, { user_id: r, location_id: TEST_LOCATION_ID, kind: 'typed', typed_km: 5 }, { photo: false });
  eq(none.status, 201, 'multipart without photo ' + JSON.stringify(none.body));
});

check('GET /riders row has today_arrive and today_leave', async () => {
  const c = await getCast();
  const r = await freshRider();
  eq((await mine(r, 'arrive', 8800)).status, 201, 'arrive');
  let list = await api('GET', `/rider-km/riders?location_id=${TEST_LOCATION_ID}`, c.counter);
  eq(list.status, 200, 'list');
  let row = list.body.data.find((x) => x.id === r);
  assert(row, 'rider listed');
  eq(row.today_arrive && row.today_arrive.meter, 8800, 'today_arrive.meter');
  eq(row.today_leave, null, 'today_leave null');
  eq((await mine(r, 'leave', 8830)).status, 201, 'leave');
  list = await api('GET', `/rider-km/riders?location_id=${TEST_LOCATION_ID}`, c.counter);
  row = list.body.data.find((x) => x.id === r);
  eq(row.today_leave && row.today_leave.meter, 8830, 'today_leave.meter');
  assert(row.today_leave.read_at, 'today_leave.read_at');
});

check('GET /mine/status follows arrive and leave', async () => {
  const c = await getCast();
  const r = await freshRider();
  eq((await api('GET', '/rider-km/mine/status', c.counter)).status, 403, 'counter 403');
  let s = await api('GET', '/rider-km/mine/status', r);
  eq(s.status, 200, 'status ' + JSON.stringify(s.body));
  eq(typeof s.body.data.required, 'boolean', 'required');
  eq(s.body.data.clocked_in, false, 'clocked_in');
  eq(s.body.data.has_arrive, false, 'no arrive yet');
  eq(s.body.data.last_reading, null, 'no last reading');
  eq((await mine(r, 'arrive', 900)).status, 201, 'arrive');
  s = await api('GET', '/rider-km/mine/status', r);
  eq(s.body.data.has_arrive, true, 'has_arrive');
  eq(s.body.data.has_leave, false, 'has_leave false');
  eq(s.body.data.last_reading && s.body.data.last_reading.kind, 'arrive', 'last reading');
  eq((await mine(r, 'leave', 920)).status, 201, 'leave');
  s = await api('GET', '/rider-km/mine/status', r);
  eq(s.body.data.has_leave, true, 'has_leave');
});

check('settings PUT rider_km_required takes only 0 or 1', async () => {
  const c = await getCast();
  const db = await getDb();
  if (requiredBefore === undefined) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'rider_km_required'").get();
    requiredBefore = row ? row.value : null;
  }
  const bad = await api('PUT', '/settings', c.owner, { settings: { rider_km_required: 'yes' } });
  eq(bad.status, 400, 'yes ' + JSON.stringify(bad.body));
  eq(bad.body.message, 'Pick on or off.', 'copy');
  const ok = await api('PUT', '/settings', c.owner, { settings: { rider_km_required: '1' } });
  eq(ok.status, 200, 'one ' + JSON.stringify(ok.body));
  const row = await db.prepare("SELECT value, description FROM settings WHERE key = 'rider_km_required'").get();
  eq(row && row.value, '1', 'saved');
  eq(row.description, 'Riders must add a bike meter reading to clock in and out', 'description');
  eq((await api('GET', '/rider-km/mine/status', await freshRider())).body.data.required, true, 'status says required');
});

// ── Task 2: clock-in/out block ─────────────────────────────────
const ARRIVE_IN = 'Add your bike meter reading first. Tap Clock In again to take the photo.';
const ARRIVE_OUT = 'Your Arriving bike meter reading is missing. Tap Add km reading at the top, or ask the counter to add it.';
const LEAVE_OUT = 'Add your Going home bike meter reading first. Tap Clock Out again to take the photo.';
async function setRequired(v) {
  const db = await getDb();
  if (requiredBefore === undefined) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'rider_km_required'").get();
    requiredBefore = row ? row.value : null;
  }
  await db.prepare("UPDATE settings SET value = ? WHERE key = 'rider_km_required'").run(v);
}
const clockIn = (by, body) => api('POST', '/attendance/clock-in', by, { location_id: TEST_LOCATION_ID, ...(body || {}) });
const clockOut = (by, body) => api('POST', '/attendance/clock-out', by, body || {});
const blocked = (res, code, message, what) => {
  eq(res.status, 409, `${what} status ${JSON.stringify(res.body)}`);
  eq(res.body && res.body.success, false, `${what} success`);
  eq(res.body.code, code, `${what} code`);
  eq(res.body.message, message, `${what} copy`);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

check('required=0: clock-in and clock-out with no readings work', async () => {
  await setRequired('0');
  const r = await freshRider();
  const i = await clockIn(r);
  eq(i.status, 201, 'clock-in ' + JSON.stringify(i.body));
  const o = await clockOut(r);
  eq(o.status, 200, 'clock-out ' + JSON.stringify(o.body));
});

check('required=1: clock-in with no reading is 409 KM_ARRIVE_NEEDED and writes nothing', async () => {
  await setRequired('1');
  const r = await freshRider();
  blocked(await clockIn(r), 'KM_ARRIVE_NEEDED', ARRIVE_IN, 'clock-in');
  const db = await getDb();
  eq((await db.prepare('SELECT COUNT(*)::int AS n FROM attendance WHERE user_id = ?').get(r)).n, 0, 'no attendance row');
});

check('required=1: arrive, clock-in 201; clock-out without leave 409; leave, clock-out 200', async () => {
  await setRequired('1');
  const r = await freshRider();
  eq((await mine(r, 'arrive', 100)).status, 201, 'arrive');
  eq((await clockIn(r)).status, 201, 'clock-in');
  blocked(await clockOut(r), 'KM_LEAVE_NEEDED', LEAVE_OUT, 'clock-out');
  const db = await getDb();
  eq((await db.prepare('SELECT COUNT(*)::int AS n FROM attendance WHERE user_id = ? AND clock_out IS NULL').get(r)).n, 1, 'still open');
  eq((await mine(r, 'leave', 120)).status, 201, 'leave');
  const o = await clockOut(r);
  eq(o.status, 200, 'clock-out ' + JSON.stringify(o.body));
});

check('required=1: split day: second clock-in needs a new arrive', async () => {
  await setRequired('1');
  const r = await freshRider();
  eq((await mine(r, 'arrive', 200)).status, 201, 'arrive');
  eq((await clockIn(r)).status, 201, 'clock-in 1');
  eq((await mine(r, 'leave', 210)).status, 201, 'leave');
  eq((await clockOut(r)).status, 200, 'clock-out 1');
  blocked(await clockIn(r), 'KM_ARRIVE_NEEDED', ARRIVE_IN, 'clock-in 2');
  await pause(1100); // a reading in the same second as the clock-out is not after it
  eq((await mine(r, 'arrive', 230)).status, 201, 'arrive 2');
  const i = await clockIn(r);
  eq(i.status, 201, 'clock-in 2 after arrive ' + JSON.stringify(i.body));
});

check('required=1: counter adds arrive (no photo), rider clock-in 201', async () => {
  await setRequired('1');
  const c = await getCast();
  const r = await freshRider();
  const a = await api('POST', '/rider-km/readings', c.counter, { user_id: r, location_id: TEST_LOCATION_ID, kind: 'arrive', meter: 300 });
  eq(a.status, 201, 'counter arrive ' + JSON.stringify(a.body));
  const i = await clockIn(r);
  eq(i.status, 201, 'clock-in ' + JSON.stringify(i.body));
});

check('required=1: counter clocks the rider in and out with user_id, not blocked', async () => {
  await setRequired('1');
  const c = await getCast();
  const r = await freshRider();
  const i = await clockIn(c.counter, { user_id: r });
  eq(i.status, 201, 'clock-in ' + JSON.stringify(i.body));
  eq(i.body.data.user_id, r, 'for the rider');
  const o = await clockOut(c.counter, { user_id: r });
  eq(o.status, 200, 'clock-out ' + JSON.stringify(o.body));
});

check('required=1: auto clock-in then rider clock-out with no arrive is 409 with the clock-out copy', async () => {
  await setRequired('1');
  const r = await freshRider();
  const db = await getDb();
  const { nowLocal } = require('../utils/time');
  await db.prepare(`INSERT INTO attendance (user_id, location_id, date, clock_in, clock_in_method, late_arrival, status)
    VALUES (?, ?, ?, ?, 'auto_geofence', 0, 'present')`).run(r, TEST_LOCATION_ID, todayStr(), nowLocal());
  blocked(await clockOut(r), 'KM_ARRIVE_NEEDED', ARRIVE_OUT, 'clock-out');
  eq((await db.prepare('SELECT COUNT(*)::int AS n FROM attendance WHERE user_id = ? AND clock_out IS NULL').get(r)).n, 1, 'still open');
});

check('required=1: GET /mine/status after a failed clock-out and a saved leave has has_leave true', async () => {
  await setRequired('1');
  const r = await freshRider();
  eq((await mine(r, 'arrive', 400)).status, 201, 'arrive');
  eq((await clockIn(r)).status, 201, 'clock-in');
  blocked(await clockOut(r), 'KM_LEAVE_NEEDED', LEAVE_OUT, 'clock-out');
  eq((await mine(r, 'leave', 420)).status, 201, 'leave');
  const s = await api('GET', '/rider-km/mine/status', r);
  eq(s.status, 200, 'status');
  eq(s.body.data.clocked_in, true, 'clocked_in');
  eq(s.body.data.has_leave, true, 'has_leave');
  eq((await clockOut(r)).status, 200, 'clock-out after leave');
});

check('rider with no shop link gets the rider copy (403) and no file is left', async () => {
  const db = await getDb();
  const r = await makeUser(db, { role: 'delivery_partner', name: 'VerifyRKP Unlinked', location: null });
  const before = uploads();
  const res = await mine(r, 'arrive', 100);
  eq(res.status, 403, 'status');
  eq(res.body.message, 'You are not added to this shop yet. Ask the owner to add you.', 'copy');
  eq(JSON.stringify(uploads()), JSON.stringify(before), 'no file left');
});

check('a .xjpgx filename is refused', async () => {
  const r = await freshRider();
  const before = uploads();
  const fd = new FormData();
  fd.append('kind', 'arrive'); fd.append('meter', '100'); fd.append('location_id', String(TEST_LOCATION_ID));
  fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'meter.xjpgx');
  const res = await fetch(`${API_BASE}/rider-km/mine/readings`, { method: 'POST', headers: { Authorization: `Bearer ${tok(r)}` }, body: fd });
  eq(res.status, 400, 'status');
  eq(JSON.stringify(uploads()), JSON.stringify(before), 'no file left');
});

check('customer and florist multipart POST /readings get 403 and write no file', async () => {
  const db = await getDb();
  const rider = await freshRider();
  const before = uploads();
  for (const role of ['customer', 'florist_staff']) {
    const u = await makeUser(db, { role, name: 'VerifyRKP ' + role });
    const res = await multipart('/rider-km/readings', u, { user_id: rider, kind: 'arrive', meter: 100, location_id: TEST_LOCATION_ID });
    eq(res.status, 403, role + ' status');
  }
  eq(JSON.stringify(uploads()), JSON.stringify(before), 'no file written');
});

async function cleanup() {
  const db = await getDb();
  const del = async (label, sql, ...p) => { try { await db.prepare(sql).run(...p); } catch (e) { console.error(`cleanup ${label}: ${e.message}`); } };
  if (requiredBefore !== undefined && requiredBefore !== null) {
    await del('setting', "UPDATE settings SET value = ? WHERE key = 'rider_km_required'", requiredBefore);
  }
  for (const id of createdUserIds) {
    let photos = [];
    try { photos = await db.prepare('SELECT photo_url FROM rider_km_readings WHERE user_id = ? AND photo_url IS NOT NULL').all(id); } catch { /* column missing before Task 1 */ }
    for (const { photo_url: url } of photos) {
      const f = path.join(UPLOAD_DIR, path.basename(url));
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { console.error('cleanup photo: ' + e.message); }
    }
    await del('km audits', "DELETE FROM audit_logs WHERE entity_type = 'rider_km' AND user_id = ?", id);
    await del('readings', 'DELETE FROM rider_km_readings WHERE user_id = ?', id);
    await del('attendance', 'DELETE FROM attendance WHERE user_id = ?', id);
    await del('notifications', 'DELETE FROM notifications WHERE user_id = ?', id);
  }
  for (const id of createdUserIds) {
    await del('settings by', 'UPDATE settings SET updated_by = NULL WHERE updated_by = ?', id);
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
