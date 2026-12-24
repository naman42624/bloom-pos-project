#!/usr/bin/env node
/**
 * Live verification of the shift pass: shop devices, the learned shop address
 * and the Start shift code. Local dev only. The server is told the request
 * address with X-Forwarded-For (trust proxy 1).
 *
 * Usage: VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node scripts/verify-shift-pass.js
 */
require('./lib/alert-cleanup');
const h = require('./lib/verify-harness');
const crypto = require('crypto');
const { codeSecret, checkShiftCode, shiftCode, codeWindow } = require('../utils/shift-rules');

const { check, api, loginOwner, assert, getDb, TEST_LOCATION_ID } = h;

const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const createdUserIds = [];
const createdDeviceIds = [];
const PASSWORD = 'shift123';
const ALERT_TITLE = 'Shop internet address changed';

// Fresh addresses every run, so an earlier run's rows never count as "known".
const run = crypto.randomInt(1, 250);
const IP_A = `49.36.${run}.5`;
const IP_B = `49.37.${run}.1`;
const IP_C = `49.38.${run}.9`;
const IP_V6 = `2401:4900:${run.toString(16)}:1:aaaa::1`;
const IP_V6_SAME_64 = `2401:4900:${run.toString(16)}:1:bbbb::2`;
const IP_SHOP = `49.40.${run}.7`;
const IP_HOME = `49.41.${run}.3`;
const IP_PRIVATE = `10.${run}.0.7`;
const ALL_KEYS = [IP_A, IP_B, IP_C, `2401:4900:${run.toString(16)}:1::/64`, IP_SHOP, IP_HOME, IP_PRIVATE];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const from = (key, ip) => ({ 'X-Shop-Device': key, 'X-Forwarded-For': ip });

let phoneSeq = 0;
const people = {};
// key lets a test have a second person of the same role; noShop makes one
// linked to no shop (the legacy "any shop" rule).
async function person(role, { key = role, noShop = false } = {}) {
  if (people[key]) return people[key];
  if (role === 'owner') { people.owner = await loginOwner(); return people.owner; }
  const owner = await person('owner');
  phoneSeq += 1;
  const phone = '7' + String((Date.now() + phoneSeq) % 1000000000).padStart(9, '0');
  const made = await api('POST', '/users', owner.token, {
    name: `Verify Shift ${key}`, phone, password: PASSWORD, role, location_ids: noShop ? [] : [TEST_LOCATION_ID],
  });
  assert(made.status === 201, `create ${role}: ${made.status} ${made.body?.message}`);
  createdUserIds.push(made.body.data.user.id);
  const login = await api('POST', '/auth/login', null, { phone, password: PASSWORD });
  assert(login.status === 200, `login ${role}: ${login.status} ${login.body?.message}`);
  people[key] = { id: login.body.data.user.id, token: login.body.data.token };
  return people[key];
}

async function makeDevice(token, name) {
  const res = await fetch(`${API_BASE}/shift/shop-devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ location_id: TEST_LOCATION_ID, name }),
  });
  const body = await res.json();
  assert(res.status === 201, `Expected 201, got ${res.status}: ${body?.message}`);
  createdDeviceIds.push(body.data.id);
  assert(res.headers.get('cache-control') === 'no-store', `create response must not be cached: ${res.headers.get('cache-control')}`);
  return body.data;
}

async function ownerAlerts() {
  const owner = await person('owner');
  const db = await getDb();
  const row = await db.prepare('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = ? AND title = ?').get(owner.id, ALERT_TITLE);
  return row.n;
}
// The alert is written after the response, so give it a moment.
async function settledAlerts() { await sleep(700); return ownerAlerts(); }

const addressRow = async (address) => (await getDb()).prepare(
  'SELECT * FROM shop_network_addresses WHERE location_id = ? AND address = ?'
).get(TEST_LOCATION_ID, address);

let alertsBefore = null; // newest notification id before the run
let auditBefore = 0; // newest audit row before the run
check('(setup) remember the newest notification', async () => {
  const db = await getDb();
  alertsBefore = (await db.prepare('SELECT COALESCE(MAX(id), 0)::int AS id FROM notifications').get()).id;
  auditBefore = (await db.prepare('SELECT COALESCE(MAX(id), 0)::int AS id FROM audit_logs').get()).id;
});

check('the shift pass cannot be turned on while no shop device is approved', async () => {
  const owner = await person('owner');
  const db = await getDb();
  const devices = await db.prepare('SELECT COUNT(*)::int AS n FROM shop_devices WHERE removed_at IS NULL').get();
  assert(devices.n === 0, `this check needs a bench with no shop devices; found ${devices.n}`);
  const was = await db.prepare("SELECT value FROM settings WHERE key = 'shift_pass_required'").get();
  assert(was.value === '0', `needs the pass off to start with: ${was.value}`);
  const r = await api('PUT', '/settings', owner.token, { settings: { shift_pass_required: '1' } });
  const now = await db.prepare("SELECT value FROM settings WHERE key = 'shift_pass_required'").get();
  if (now.value !== '0') {
    await api('PUT', '/settings', owner.token, { settings: { shift_pass_required: '0' } });
  }
  assert(r.status === 409, `expected 409, got ${r.status}`);
  assert(r.body.message === "Approve the counter computer as a shop device first, or staff can't start a shift.", r.body.message);
  assert(now.value === '0', `stored ${now.value}`);
  const off = await api('PUT', '/settings', owner.token, { settings: { shift_pass_required: '0' } });
  assert(off.status === 200, `turning it off is always fine: ${off.status}`);
});

let first; // the device most checks use
let second;

check('manager approves a shop device; the key is returned once and never listed', async () => {
  const manager = await person('manager');
  first = await makeDevice(manager.token, 'Counter PC');
  assert(/^[A-Za-z0-9_-]{43}$/.test(first.key), 'key is 32 random bytes, base64url');
  const list = await api('GET', '/shift/shop-devices', manager.token);
  assert(list.status === 200, `list: ${list.status}`);
  const mine = list.body.data.find((d) => d.id === first.id);
  assert(mine && mine.name === 'Counter PC' && mine.location_id === TEST_LOCATION_ID, 'device listed');
  const text = JSON.stringify(list.body);
  assert(!text.includes(first.key) && !text.includes('key_hash'), 'no key or hash in the list');
  const db = await getDb();
  const row = await db.prepare('SELECT key_hash FROM shop_devices WHERE id = ?').get(first.id);
  assert(row.key_hash === crypto.createHash('sha256').update(first.key).digest('hex'), 'SHA-256 stored');
});

check('counter staff cannot approve, list or remove shop devices, or see addresses', async () => {
  const staff = await person('counter_staff');
  const manager = await person('manager');
  const calls = [
    await api('POST', '/shift/shop-devices', staff.token, { location_id: TEST_LOCATION_ID, name: 'Home' }),
    await api('GET', '/shift/shop-devices', staff.token),
    await api('DELETE', `/shift/shop-devices/${first.id}`, staff.token),
    await api('GET', `/shift/addresses?location_id=${TEST_LOCATION_ID}`, staff.token),
    await api('GET', `/shift/addresses?location_id=${TEST_LOCATION_ID}`, manager.token),
  ];
  calls.forEach((r, i) => assert(r.status === 403, `call ${i}: expected 403, got ${r.status}`));
});

check('a device needs a real shop and a name', async () => {
  const manager = await person('manager');
  for (const body of [{ name: 'X' }, { location_id: 99999999, name: 'X' }, { location_id: TEST_LOCATION_ID, name: '  ' }, { location_id: TEST_LOCATION_ID, name: 'x'.repeat(61) }]) {
    const r = await api('POST', '/shift/shop-devices', manager.token, body);
    assert(r.status === 400, `${JSON.stringify(body).slice(0, 60)}: expected 400, got ${r.status}`);
  }
});

check('a request with the key records the shop address, device and user', async () => {
  const staff = await person('counter_staff');
  const ping = await api('GET', '/shift/ping', staff.token, undefined, from(first.key, IP_A));
  assert(ping.status === 200 && ping.body.ok === true && ping.body.shop_device === true, `ping: ${ping.status} ${JSON.stringify(ping.body)}`);
  const row = await addressRow(IP_A);
  assert(row && row.family === 4 && row.seen_from_device_id === first.id, 'address recorded');
  const db = await getDb();
  const device = await db.prepare('SELECT * FROM shop_devices WHERE id = ?').get(first.id);
  assert(device.last_ip === IP_A && device.last_user_id === staff.id && device.last_seen_at, 'device last seen updated');
});

check('a new address alerts the owner once; a known one does not', async () => {
  const staff = await person('counter_staff');
  const before = await settledAlerts();
  await api('GET', '/shift/ping', staff.token, undefined, from(first.key, IP_B));
  assert(await addressRow(IP_B), 'second address recorded');
  assert(await settledAlerts() === before + 1, `one alert for the new address, got ${(await ownerAlerts()) - before}`);
  // A second device, so the per-device write throttle cannot hide the check.
  const spare = await makeDevice((await person('manager')).token, 'Spare tablet');
  await api('GET', '/shift/ping', staff.token, undefined, from(spare.key, IP_A));
  const seen = await addressRow(IP_A);
  assert(seen.seen_from_device_id === spare.id, 'the known address really was written again');
  assert(await settledAlerts() === before + 1, 'no alert for the first address again');
  const owner = await person('owner');
  const db = await getDb();
  const note = await db.prepare('SELECT body FROM notifications WHERE user_id = ? AND title = ? ORDER BY id DESC').get(owner.id, ALERT_TITLE);
  assert(note.body === 'Seen from Counter PC. If this device is not at the shop, remove it in Settings → Shift pass.', note.body);
});

check('an address not seen for more than 7 days alerts again', async () => {
  const manager = await person('manager');
  second = await makeDevice(manager.token, 'Back tablet');
  const db = await getDb();
  await db.prepare("UPDATE shop_network_addresses SET last_seen_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE location_id = ? AND address = ?")
    .run(TEST_LOCATION_ID, IP_A);
  const before = await settledAlerts();
  await api('GET', '/shift/ping', manager.token, undefined, from(second.key, IP_A));
  assert(await settledAlerts() === before + 1, 'alert for an address back after 8 days');
});

check('IPv6 is learned by its /64', async () => {
  const { isShopAddress, clearShopCaches } = require('../utils/shop-device');
  const staff = await person('counter_staff');
  await api('GET', '/shift/ping', staff.token, undefined, from(first.key, IP_V6));
  const row = await addressRow(ALL_KEYS[3]);
  assert(row && row.family === 6, 'stored as /64');
  clearShopCaches();
  const db = await getDb();
  assert(await isShopAddress(db, TEST_LOCATION_ID, IP_V6_SAME_64), 'another phone in the /64');
  assert(await isShopAddress(db, TEST_LOCATION_ID, IP_B), 'earlier IPv4 address still counts');
  assert(await isShopAddress(db, TEST_LOCATION_ID, `::ffff:${IP_A}`), 'IPv4-mapped form');
  assert(!(await isShopAddress(db, TEST_LOCATION_ID, `49.39.${run}.1`)), 'unknown address');
  assert(!(await isShopAddress(db, TEST_LOCATION_ID, '')), 'no address');
  assert(!(await isShopAddress(db, 99999999, IP_B)), 'another shop');
});

check('a learned address counts for 24 hours only', async () => {
  const { isShopAddress, clearShopCaches } = require('../utils/shop-device');
  const db = await getDb();
  await db.prepare("UPDATE shop_network_addresses SET last_seen_at = CURRENT_TIMESTAMP - INTERVAL '25 hours' WHERE location_id = ? AND address = ?")
    .run(TEST_LOCATION_ID, IP_B);
  clearShopCaches();
  assert(!(await isShopAddress(db, TEST_LOCATION_ID, IP_B)), '25 hours old');
});

check('owner sees the learned addresses', async () => {
  const owner = await person('owner');
  const res = await api('GET', `/shift/addresses?location_id=${TEST_LOCATION_ID}`, owner.token);
  assert(res.status === 200, `addresses: ${res.status}`);
  const a = res.body.data.find((x) => x.address === IP_A);
  assert(a && a.device_name === 'Back tablet' && a.last_seen_at, JSON.stringify(a));
});

check('the Start shift code: shop device or manager, not a staff phone', async () => {
  const staff = await person('counter_staff');
  const manager = await person('manager');
  const bare = await api('GET', `/shift/code?location_id=${TEST_LOCATION_ID}`, staff.token);
  assert(bare.status === 403, `no device: expected 403, got ${bare.status}`);
  const bad = await api('GET', `/shift/code?location_id=${TEST_LOCATION_ID}`, staff.token, undefined, { 'X-Shop-Device': 'nonsense' });
  assert(bad.status === 403, `wrong key: expected 403, got ${bad.status}`);
  // A shop device always gets its own shop, whatever it asks for.
  const onDevice = await api('GET', '/shift/code?location_id=1', staff.token, undefined, from(first.key, IP_A));
  const byManager = await api('GET', `/shift/code?location_id=${TEST_LOCATION_ID}`, manager.token);
  for (const res of [onDevice, byManager]) {
    assert(res.status === 200, `code: ${res.status} ${res.body?.message}`);
    const { code, qr_svg, seconds_left, location_id } = res.body;
    assert(location_id === TEST_LOCATION_ID, `location ${location_id}`);
    assert(checkShiftCode(codeSecret(), TEST_LOCATION_ID, code, Date.now()), 'code passes checkShiftCode');
    assert(qr_svg.startsWith('<svg'), 'svg');
    assert(Number.isInteger(seconds_left) && seconds_left >= 1 && seconds_left <= 30, `seconds_left ${seconds_left}`);
  }
  const noShop = await api('GET', '/shift/code', manager.token);
  assert(noShop.status === 400, `manager without a shop: ${noShop.status}`);
});

check('a missing or wrong key changes nothing on other routes', async () => {
  const staff = await person('counter_staff');
  for (const headers of [undefined, { 'X-Shop-Device': 'nonsense' }, { 'X-Shop-Device': 'x'.repeat(5000) }]) {
    const me = await api('GET', '/auth/me', staff.token, undefined, headers);
    assert(me.status === 200, `auth/me: ${me.status}`);
    const ping = await api('GET', '/shift/ping', staff.token, undefined, headers);
    assert(ping.status === 200 && ping.body.shop_device === false, JSON.stringify(ping.body));
  }
});

check('a removed device stops working at once, and so does its address', async () => {
  const { isShopAddress, clearShopCaches } = require('../utils/shop-device');
  const manager = await person('manager');
  await api('GET', '/shift/ping', manager.token, undefined, from(second.key, IP_C));
  const db = await getDb();
  clearShopCaches();
  assert(await isShopAddress(db, TEST_LOCATION_ID, IP_C), 'address counts before removal');
  const gone = await api('DELETE', `/shift/shop-devices/${second.id}`, manager.token);
  assert(gone.status === 200, `remove: ${gone.status}`);
  const ping = await api('GET', '/shift/ping', manager.token, undefined, from(second.key, IP_C));
  assert(ping.body.shop_device === false, 'removed key no longer identifies');
  clearShopCaches();
  assert(!(await isShopAddress(db, TEST_LOCATION_ID, IP_C)), 'removed device address does not count');
  assert(await isShopAddress(db, TEST_LOCATION_ID, IP_A), 'its older shop address moved to another device and still counts');
  const moved = await addressRow(IP_A);
  assert(moved.seen_from_device_id !== second.id, 'address re-attributed');
  const audits = await db.prepare(
    "SELECT action FROM audit_logs WHERE entity_type = 'shop_device' AND entity_id = ? ORDER BY id"
  ).all(second.id);
  assert(audits.map((a) => a.action).join(',') === 'shop_device_approved,shop_device_removed', JSON.stringify(audits));
  const list = await api('GET', '/shift/shop-devices', manager.token);
  assert(!list.body.data.some((d) => d.id === second.id), 'not listed');
  const again = await api('DELETE', `/shift/shop-devices/${second.id}`, manager.token);
  assert(again.status === 404, `remove twice: ${again.status}`);
});

check('the shop device header is hidden by redaction', async () => {
  const { redactHeaders } = require('../utils/redact');
  const out = redactHeaders({ 'x-shop-device': 'secret', authorization: 'Bearer t', accept: 'a' });
  assert(out['x-shop-device'] === '[redacted]' && out.authorization === '[redacted]' && out.accept === 'a', JSON.stringify(out));
});

// ─── Task 3: the shift pass and the off-shift gate ─────────────────

const OFF_SHIFT_MSG = "You're not on shift. Sales, orders and photos open at the shop. Tap Start shift and scan the code on the counter screen.";
const OFF_WIFI_MSG = 'Connect to the shop Wi-Fi to keep working.';
const PHONE_1 = `verifyphone1${run}`;
const PHONE_2 = `verifyphone2${run}`;
const phone = (deviceId, ip) => ({ 'X-Device-Id': deviceId, 'X-Forwarded-For': ip });
const codeFor = (locationId) => shiftCode(codeSecret(), locationId, codeWindow(Date.now()));

let settingsBefore = null; // the three settings as found, put back by cleanup
let tempLocationId = null;
let shopDevice = null; // the device the gate checks use

async function setShift(values) {
  const owner = await person('owner');
  const res = await api('PUT', '/settings', owner.token, { settings: values });
  assert(res.status === 200, `owner sets ${JSON.stringify(values)}: ${res.status} ${res.body?.message}`);
}
const openPass = async (userId) => (await getDb()).prepare(
  'SELECT * FROM shift_passes WHERE user_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1'
).get(userId);
const lastPass = async (userId) => (await getDb()).prepare(
  'SELECT * FROM shift_passes WHERE user_id = ? ORDER BY id DESC LIMIT 1'
).get(userId);
function refused(res, code, label) {
  assert(res.status === 403, `${label}: expected 403, got ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
  assert(res.body.code === code && res.body.success === false, `${label}: code ${res.body.code}`);
  assert(res.body.message === (code === 'OFF_WIFI' ? OFF_WIFI_MSG : OFF_SHIFT_MSG), `${label}: message ${res.body.message}`);
}
async function startShift(token, headers, body) {
  return api('POST', '/shift/start', token, body || { location_id: TEST_LOCATION_ID, code: codeFor(TEST_LOCATION_ID) }, headers);
}

check('(setup) note the shift settings and approve the shop device the gate checks use', async () => {
  const db = await getDb();
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('shift_pass_required', 'shift_wifi_check', 'gallery_roles')").all();
  settingsBefore = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const owner = await person('owner');
  shopDevice = await makeDevice((await person('manager')).token, 'Gate counter');
  const ping = await api('GET', '/shift/ping', owner.token, undefined, from(shopDevice.key, IP_SHOP));
  assert(ping.body.shop_device === true, 'shop device recognised');
  assert(await addressRow(IP_SHOP), 'shop address learned');
});

check('only the owner may change the three shift settings; bad values refused; changes audited', async () => {
  const manager = await person('manager');
  for (const settings of [{ shift_pass_required: '1' }, { shift_wifi_check: '0' }, { gallery_roles: 'manager' }]) {
    const r = await api('PUT', '/settings', manager.token, { settings });
    assert(r.status === 403 && r.body.message === 'Only the owner can change the shift pass and gallery settings.', `manager ${JSON.stringify(settings)}: ${r.status} ${r.body?.message}`);
  }
  const owner = await person('owner');
  for (const settings of [{ shift_pass_required: 'yes' }, { shift_wifi_check: '2' }, { gallery_roles: 'manager,customer' }]) {
    const r = await api('PUT', '/settings', owner.token, { settings });
    assert(r.status === 400, `owner ${JSON.stringify(settings)}: expected 400, got ${r.status}`);
  }
  await setShift({ gallery_roles: 'florist_staff, manager,manager' });
  const db = await getDb();
  const roles = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_roles'").get();
  assert(roles.value === 'manager,florist_staff', `cleaned roles: ${roles.value}`);
  await setShift({ gallery_roles: settingsBefore.gallery_roles });
  const audits = await db.prepare(
    "SELECT previous_state, new_state FROM audit_logs WHERE entity_type = 'setting' AND action = 'setting_changed' AND id > ? ORDER BY id"
  ).all(auditBefore);
  assert(audits.length === (settingsBefore.gallery_roles === 'manager,florist_staff' ? 0 : 2), `audit rows: ${audits.length}`);
  if (audits.length) {
    assert(audits[0].new_state.key === 'gallery_roles' && audits[0].new_state.value === 'manager,florist_staff', JSON.stringify(audits[0]));
  }
});

check('shift pass off: counter staff with no headers works as today', async () => {
  const staff = await person('counter_staff');
  await setShift({ shift_pass_required: '0', shift_wifi_check: '1' });
  const sales = await api('GET', '/sales', staff.token);
  assert(sales.status === 200, `sales: ${sales.status}`);
  const status = await api('GET', '/shift/status', staff.token, undefined, phone(PHONE_1, IP_HOME));
  assert(status.status === 200 && status.body.required === false && status.body.state === 'not_gated', JSON.stringify(status.body));
});

check('shift pass on: an old login with no headers gets OFF_SHIFT; session, clock-out and own reads still answer', async () => {
  const staff = await person('counter_staff');
  await setShift({ shift_pass_required: '1' });
  refused(await api('GET', '/sales', staff.token), 'OFF_SHIFT', 'sales');
  refused(await api('GET', '/customers', staff.token), 'OFF_SHIFT', 'customers');
  refused(await api('GET', '/gallery/designs', staff.token), 'OFF_SHIFT', 'gallery');
  refused(await api('POST', '/attendance/clock-in', staff.token, { location_id: TEST_LOCATION_ID }), 'OFF_SHIFT', 'clock-in');
  for (const path of ['/auth/me', '/attendance/today', '/attendance', '/attendance/outdoor-duty', '/pay/mine', '/staff-money/mine', '/settings/shop-info', '/shift/status']) {
    const r = await api('GET', path, staff.token);
    assert(r.status !== 403 && r.status !== 503, `${path}: ${r.status} ${r.body?.message}`);
  }
  const out = await api('POST', '/attendance/clock-out', staff.token, {});
  assert(out.status === 400 && /No active clock-in/.test(out.body.message), `clock-out reaches the route: ${out.status} ${out.body?.message}`);
  const status = await api('GET', '/shift/status', staff.token, undefined, phone(PHONE_1, IP_HOME));
  assert(status.body.required === true && status.body.wifi_check === true && status.body.state === 'off' && status.body.pass === null, JSON.stringify(status.body));
});

check('off shift, every call My attendance and My pay make on load still answers', async () => {
  const staff = await person('counter_staff');
  // AttendanceScreen fetchData (Promise.all + getShifts) and MyPayScreen.
  const calls = [
    ['/attendance/today', (b) => b.data && 'attendance' in b.data],
    ['/locations', (b) => Array.isArray(b.data.locations) && b.data.locations.every((l) => l.id === TEST_LOCATION_ID)],
    ['/attendance?limit=7', (b) => Array.isArray(b.data.attendance) && b.data.attendance.every((a) => a.user_id === staff.id)],
    ['/staff/shifts', (b) => Array.isArray(b.data) && b.data.every((x) => x.user_id === staff.id)],
    ['/pay/mine', null],
  ];
  for (const [path, shape] of calls) {
    const r = await api('GET', path, staff.token, undefined, phone(PHONE_1, IP_HOME));
    assert(r.status === 200, `${path}: ${r.status} ${r.body?.message}`);
    if (shape) assert(shape(r.body), `${path}: ${JSON.stringify(r.body).slice(0, 160)}`);
  }
  refused(await api('GET', `/locations/${TEST_LOCATION_ID}`, staff.token, undefined, phone(PHONE_1, IP_HOME)), 'OFF_SHIFT', 'one location stays gated');
});

check('owner, manager and rider are never gated', async () => {
  for (const role of ['owner', 'manager', 'delivery_partner']) {
    const p = await person(role);
    const r = await api('GET', '/sales', p.token, undefined, { 'X-Forwarded-For': IP_HOME });
    assert(r.status === 200, `${role}: ${r.status} ${r.body?.message}`);
  }
  const manager = await person('manager');
  const start = await startShift(manager.token, phone(PHONE_1, IP_SHOP));
  assert(start.status === 400 && start.body.message === "Managers and the owner don't need a shift pass.", `${start.status} ${start.body?.message}`);
});

check('a shop device works without a pass', async () => {
  const staff = await person('counter_staff');
  const r = await api('GET', '/sales', staff.token, undefined, from(shopDevice.key, IP_SHOP));
  assert(r.status === 200, `sales on shop device: ${r.status} ${r.body?.message}`);
  const status = await api('GET', '/shift/status', staff.token, undefined, from(shopDevice.key, IP_SHOP));
  assert(status.body.state === 'shop_device', JSON.stringify(status.body));
  refused(await api('GET', '/sales', staff.token, undefined, { 'X-Shop-Device': 'nonsense', 'X-Forwarded-For': IP_SHOP }), 'OFF_SHIFT', 'wrong key');
});

check('Start shift refuses: old app, wrong code, another shop, phone off the shop Wi-Fi', async () => {
  const staff = await person('counter_staff');
  const noId = await startShift(staff.token, { 'X-Forwarded-For': IP_SHOP });
  assert(noId.status === 400 && noId.body.message === 'Update the app, then try again.', `no device id: ${noId.status} ${noId.body?.message}`);
  const shortId = await startShift(staff.token, phone('abc', IP_SHOP));
  assert(shortId.status === 400 && shortId.body.message === 'Update the app, then try again.', `bad device id: ${shortId.status}`);
  const wrong = String((Number(codeFor(TEST_LOCATION_ID)) + 1) % 1000000).padStart(6, '0');
  for (const body of [{ location_id: TEST_LOCATION_ID, code: wrong }, { location_id: TEST_LOCATION_ID, code: '' }, { location_id: 99999999, code: codeFor(99999999) }]) {
    const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP), body);
    assert(r.status === 400 && r.body.message === 'That code has changed. Scan the code on the counter screen again.', `${JSON.stringify(body)}: ${r.status} ${r.body?.message}`);
  }
  const db = await getDb();
  const owner = await person('owner');
  tempLocationId = (await db.prepare(
    "INSERT INTO locations (name, type, created_by, is_active) VALUES ('Verify Shift Temp', 'shop', ?, 1) RETURNING id"
  ).get(owner.id)).id;
  const other = await startShift(staff.token, phone(PHONE_1, IP_SHOP), { location_id: tempLocationId, code: codeFor(tempLocationId) });
  assert(other.status === 403 && other.body.message === 'You are not assigned to this location.', `not assigned: ${other.status} ${other.body?.message}`);
  const offWifi = await startShift(staff.token, phone(PHONE_1, IP_HOME));
  assert(offWifi.status === 403 && offWifi.body.code === 'OFF_WIFI'
    && offWifi.body.message === "Your phone isn't on the shop Wi-Fi. Join the shop Wi-Fi and scan again.", `off wifi: ${offWifi.status} ${JSON.stringify(offWifi.body)}`);
  assert(!(await openPass(staff.id)), 'no pass made');
});

check('Start shift at a shop whose counter screen has not been on today: 409', async () => {
  const anywhere = await person('employee', { key: 'employee_no_shop', noShop: true });
  const r = await startShift(anywhere.token, phone(PHONE_2, IP_SHOP), { location_id: tempLocationId, code: codeFor(tempLocationId) });
  assert(r.status === 409 && r.body.message === "The counter screen hasn't been on today. Open the app on the counter computer first.", `${r.status} ${r.body?.message}`);
});

let firstPass = null;
check('Start shift from the shop Wi-Fi: clocked in, pass made, the app opens on that phone only', async () => {
  const staff = await person('counter_staff');
  const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200, `start: ${r.status} ${r.body?.message}`);
  const { pass, attendance_id, clocked_in } = r.body.data;
  assert(clocked_in === true && pass.location_id === TEST_LOCATION_ID && new Date(pass.ends_at) > new Date(), JSON.stringify(r.body.data));
  const db = await getDb();
  const att = await db.prepare('SELECT * FROM attendance WHERE id = ?').get(attendance_id);
  assert(att && att.user_id === staff.id && att.clock_out === null && att.clock_in_method === 'shift_scan' && att.location_id === TEST_LOCATION_ID, JSON.stringify(att));
  firstPass = await openPass(staff.id);
  assert(firstPass && firstPass.device_id === PHONE_1 && firstPass.attendance_id === attendance_id && firstPass.last_onsite_at, 'pass row');
  const sales = await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP));
  assert(sales.status === 200, `sales with the pass: ${sales.status}`);
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_2, IP_SHOP)), 'OFF_SHIFT', 'another phone');
  refused(await api('GET', '/sales', staff.token, undefined, { 'X-Forwarded-For': IP_SHOP }), 'OFF_SHIFT', 'no device id');
  const status = await api('GET', '/shift/status', staff.token, undefined, phone(PHONE_1, IP_SHOP));
  assert(status.body.state === 'on' && status.body.pass && status.body.pass.location_id === TEST_LOCATION_ID, JSON.stringify(status.body));
});

check('Start shift again keeps the same clock-in and replaces the old pass', async () => {
  const staff = await person('counter_staff');
  const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200 && r.body.data.clocked_in === false && r.body.data.attendance_id === firstPass.attendance_id, JSON.stringify(r.body));
  const db = await getDb();
  const old = await db.prepare('SELECT ended_reason FROM shift_passes WHERE id = ?').get(firstPass.id);
  assert(old.ended_reason === 'replaced', `old pass: ${old.ended_reason}`);
  const open = await db.prepare('SELECT COUNT(*)::int AS n FROM attendance WHERE user_id = ? AND clock_out IS NULL').get(staff.id);
  assert(open.n === 1, `open clock-ins: ${open.n}`);
});

check('Start shift after midnight reuses the clock-in from yesterday 22:00 (no second clock-in)', async () => {
  const { todayStr, getTimezone, localMidnightUtc } = require('../utils/time');
  const late = await person('counter_staff', { key: 'late_staff' });
  const db = await getDb();
  const yday = new Date(localMidnightUtc(todayStr(), getTimezone()).getTime() - 2 * 60 * 60 * 1000); // yesterday 22:00 shop time
  // Late in the shop evening, yesterday 22:00 is already past 24 hours: use 20 hours ago instead.
  const at = Date.now() - yday.getTime() < 23 * 60 * 60 * 1000 ? yday : new Date(Date.now() - 20 * 60 * 60 * 1000);
  // Stored as the app stores it (UTC wall time, attendance.js insertClockIn).
  const ins = await db.prepare(
    "INSERT INTO attendance (user_id, location_id, date, clock_in, status) VALUES (?, ?, ?, ?, 'present')"
  ).run(late.id, TEST_LOCATION_ID, todayStr(at), at.toISOString());
  const r = await startShift(late.token, phone(`latephone${run}`, IP_SHOP));
  assert(r.status === 200, `start: ${r.status} ${r.body?.message}`);
  assert(r.body.data.clocked_in === false && r.body.data.attendance_id === ins.lastInsertRowid, JSON.stringify(r.body.data));
  const open = await db.prepare('SELECT COUNT(*)::int AS n FROM attendance WHERE user_id = ? AND clock_out IS NULL').get(late.id);
  assert(open.n === 1, `open clock-ins: ${open.n}`);
});

check('off the shop Wi-Fi: 3-minute grace, then OFF_WIFI; Wi-Fi check off lets it through', async () => {
  const staff = await person('counter_staff');
  const pass = await openPass(staff.id);
  const db = await getDb();
  await db.prepare("UPDATE shift_passes SET last_onsite_at = CURRENT_TIMESTAMP - INTERVAL '60 seconds' WHERE id = ?").run(pass.id);
  const inGrace = await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_HOME));
  assert(inGrace.status === 200, `within grace: ${inGrace.status} ${inGrace.body?.message}`);
  await db.prepare("UPDATE shift_passes SET last_onsite_at = CURRENT_TIMESTAMP - INTERVAL '200 seconds' WHERE id = ?").run(pass.id);
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_HOME)), 'OFF_WIFI', 'grace over');
  const status = await api('GET', '/shift/status', staff.token, undefined, phone(PHONE_1, IP_HOME));
  assert(status.body.state === 'off_wifi' && status.body.pass, JSON.stringify(status.body));
  await setShift({ shift_wifi_check: '0' });
  const anyIp = await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_HOME));
  assert(anyIp.status === 200, `wifi check off: ${anyIp.status}`);
  await setShift({ shift_wifi_check: '1' });
  const back = await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP));
  assert(back.status === 200, `back on the shop wifi: ${back.status}`);
  const touched = await openPass(staff.id);
  assert(Date.now() - new Date(touched.last_onsite_at).getTime() < 30000, 'last on-site time refreshed');
});

check('the geofence event route works off shift; clocking out someone else does not', async () => {
  const staff = await person('counter_staff');
  const exit = await api('POST', '/staff/geofence-event', staff.token, { location_id: TEST_LOCATION_ID, event_type: 'exit' }, { 'X-Forwarded-For': IP_HOME });
  assert(exit.status === 200 && exit.body.action === 'exit_recorded', `geofence exit: ${exit.status} ${exit.body?.message}`);
  const other = await person('employee', { key: 'employee_no_shop', noShop: true });
  refused(await api('POST', '/attendance/clock-out', staff.token, { user_id: other.id }, { 'X-Forwarded-For': IP_HOME }), 'OFF_SHIFT', 'clock out someone else');
});

check('clock-out from home with no pass on that phone ends the pass', async () => {
  const staff = await person('counter_staff');
  const pass = await openPass(staff.id);
  const out = await api('POST', '/attendance/clock-out', staff.token, {}, phone(PHONE_2, IP_HOME));
  assert(out.status === 200 && out.body.data.clock_out, `clock-out: ${out.status} ${out.body?.message}`);
  const db = await getDb();
  const ended = await db.prepare('SELECT ended_at, ended_reason FROM shift_passes WHERE id = ?').get(pass.id);
  assert(ended.ended_at && ended.ended_reason === 'clock_out', JSON.stringify(ended));
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP)), 'OFF_SHIFT', 'after clock-out');
  const status = await api('GET', '/shift/status', staff.token, undefined, phone(PHONE_1, IP_SHOP));
  assert(status.body.state === 'off' && status.body.ended_reason === 'clock_out', JSON.stringify(status.body));
});

check('a pass past closing time ends: OFF_SHIFT and status says closing', async () => {
  const staff = await person('counter_staff');
  const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200 && r.body.data.clocked_in === true, `start again: ${r.status} ${r.body?.message}`);
  const pass = await openPass(staff.id);
  const db = await getDb();
  await db.prepare("UPDATE shift_passes SET ends_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = ?").run(pass.id);
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP)), 'OFF_SHIFT', 'past closing');
  const status = await api('GET', '/shift/status', staff.token, undefined, phone(PHONE_1, IP_SHOP));
  assert(status.body.state === 'off' && status.body.ended_reason === 'closing' && status.body.ended_at, JSON.stringify(status.body));
});

check('an automatic clock-out (any path) also ends the pass', async () => {
  const staff = await person('counter_staff');
  const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200, `start: ${r.status}`);
  const db = await getDb();
  // What the geofence timeout sweep writes.
  await db.prepare("UPDATE attendance SET clock_out = CURRENT_TIMESTAMP, clock_out_method = 'auto_timeout' WHERE id = ?").run(r.body.data.attendance_id);
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP)), 'OFF_SHIFT', 'after auto clock-out');
  const pass = await lastPass(staff.id);
  assert(pass.ended_reason === 'clock_out', `ended_reason ${pass.ended_reason}`);
});

check('a deleted clock-in (undo of an automatic clock-in) ends the pass and alerts stop', async () => {
  const { hasLiveSession, clearShiftSettingsCache } = require('../utils/shift-gate');
  clearShiftSettingsCache();
  const staff = await person('counter_staff');
  const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200, `start: ${r.status}`);
  const db = await getDb();
  await db.prepare('UPDATE shop_devices SET last_user_id = NULL WHERE last_user_id = ?').run(staff.id);
  assert(await hasLiveSession(db, staff.id), 'live with the pass');
  // What POST /attendance/undo-auto-clockin does.
  await db.prepare('DELETE FROM attendance WHERE id = ?').run(r.body.data.attendance_id);
  assert(!(await hasLiveSession(db, staff.id)), 'no alerts once the clock-in is gone');
  const passes = await api('GET', `/shift/passes?location_id=${TEST_LOCATION_ID}`, (await person('manager')).token);
  assert(!passes.body.data.some((p) => p.user_id === staff.id), 'not listed as on shift');
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP)), 'OFF_SHIFT', 'after the clock-in was deleted');
  const pass = await lastPass(staff.id);
  assert(pass.ended_at && pass.ended_reason === 'clock_out', `ended_reason ${pass.ended_reason}`);
});

check('log out on the phone ends its pass; the manager can end one; both audited or immediate', async () => {
  const staff = await person('counter_staff');
  let r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200, `start: ${r.status}`);
  const otherPhone = await api('POST', '/shift/leave', staff.token, {}, phone(PHONE_2, IP_HOME));
  assert(otherPhone.status === 200 && otherPhone.body.ended === 0, 'leave on another phone ends nothing');
  const leave = await api('POST', '/shift/leave', staff.token, {}, phone(PHONE_1, IP_HOME));
  assert(leave.status === 200 && leave.body.ended === 1, `leave: ${JSON.stringify(leave.body)}`);
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP)), 'OFF_SHIFT', 'after leave');
  assert((await lastPass(staff.id)).ended_reason === 'logout', 'logout reason');

  r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  const manager = await person('manager');
  refused(await api('GET', `/shift/passes?location_id=${TEST_LOCATION_ID}`, staff.token, undefined, phone(PHONE_2, IP_HOME)), 'OFF_SHIFT', 'staff list');
  const onShiftList = await api('GET', `/shift/passes?location_id=${TEST_LOCATION_ID}`, staff.token, undefined, phone(PHONE_1, IP_SHOP));
  assert(onShiftList.status === 403 && !onShiftList.body.code, `staff cannot list passes: ${onShiftList.status}`);
  const list = await api('GET', `/shift/passes?location_id=${TEST_LOCATION_ID}`, manager.token);
  const mine = list.body.data.find((p) => p.user_id === staff.id);
  assert(list.status === 200 && mine && mine.user_name && !('device_id' in mine), JSON.stringify(list.body).slice(0, 300));
  const end = await api('POST', `/shift/passes/${mine.id}/end`, manager.token);
  assert(end.status === 200, `end: ${end.status}`);
  const again = await api('POST', `/shift/passes/${mine.id}/end`, manager.token);
  assert(again.status === 404, `end twice: ${again.status}`);
  refused(await api('GET', '/sales', staff.token, undefined, phone(PHONE_1, IP_SHOP)), 'OFF_SHIFT', 'after manager ended it');
  const db = await getDb();
  const audit = await db.prepare("SELECT user_id FROM audit_logs WHERE entity_type = 'shift_pass' AND entity_id = ? AND action = 'shift_pass_ended'").get(mine.id);
  assert(audit && audit.user_id === manager.id, 'audited');
});

check('hasLiveSession: pass or recent shop device for gated roles, always for others', async () => {
  const { hasLiveSession, clearShiftSettingsCache } = require('../utils/shift-gate');
  clearShiftSettingsCache();
  const staff = await person('counter_staff');
  const manager = await person('manager');
  const db = await getDb();
  await db.prepare('UPDATE shop_devices SET last_user_id = NULL WHERE last_user_id = ?').run(staff.id);
  assert(await hasLiveSession(db, manager.id), 'manager');
  assert(!(await hasLiveSession(db, staff.id)), 'staff with no pass');
  const r = await startShift(staff.token, phone(PHONE_1, IP_SHOP));
  assert(r.status === 200, `start: ${r.status}`);
  assert(await hasLiveSession(db, staff.id), 'staff with a pass');
  await api('POST', '/shift/leave', staff.token, {}, phone(PHONE_1, IP_SHOP));
  assert(!(await hasLiveSession(db, staff.id)), 'after leave');
  await db.prepare('UPDATE shop_devices SET last_user_id = ?, last_seen_at = CURRENT_TIMESTAMP WHERE id = ?').run(staff.id, shopDevice.id);
  assert(await hasLiveSession(db, staff.id), 'on the shop device');
  await db.prepare("UPDATE shop_devices SET last_seen_at = CURRENT_TIMESTAMP - INTERVAL '20 minutes' WHERE id = ?").run(shopDevice.id);
  assert(!(await hasLiveSession(db, staff.id)), 'shop device 20 minutes ago');
});

check('the code tile (key only) never changes who is on the shop device', async () => {
  const { hasLiveSession, clearShiftSettingsCache } = require('../utils/shift-gate');
  await setShift({ shift_pass_required: '1' });
  clearShiftSettingsCache();
  const staff = await person('counter_staff');
  const manager = await person('manager');
  const db = await getDb();
  // Someone else first, so the signed-in request below is a change of person
  // and really is written, whatever the server remembered from earlier.
  await api('GET', '/shift/ping', manager.token, undefined, from(shopDevice.key, IP_SHOP));
  await api('GET', '/shift/ping', staff.token, undefined, from(shopDevice.key, IP_SHOP));
  let row = await db.prepare('SELECT last_user_id FROM shop_devices WHERE id = ?').get(shopDevice.id);
  assert(row.last_user_id === staff.id, `signed in: ${row.last_user_id}`);
  for (let i = 0; i < 2; i += 1) {
    const tile = await fetch(`${API_BASE}/shift/code`, { headers: from(shopDevice.key, IP_SHOP) });
    assert(tile.status === 200, `tile: ${tile.status}`);
  }
  row = await db.prepare('SELECT last_user_id FROM shop_devices WHERE id = ?').get(shopDevice.id);
  assert(row.last_user_id === staff.id, `after the tile: last_user_id ${row.last_user_id}`);
  assert(await hasLiveSession(db, staff.id), 'still live on the shop device with the pass on');
  // Logging out on the shop device is what clears the person.
  const out = await api('POST', '/shift/leave', staff.token, {}, from(shopDevice.key, IP_SHOP));
  assert(out.status === 200, `leave: ${out.status}`);
  row = await db.prepare('SELECT last_user_id FROM shop_devices WHERE id = ?').get(shopDevice.id);
  assert(row.last_user_id === null, `after log out: ${row.last_user_id}`);
  assert(!(await hasLiveSession(db, staff.id)), 'not live after log out on the shop device');
});

check('locking the counter, clocking out and going home stops alerts; forgetting to clock in does not', async () => {
  const { hasLiveSession, clearShiftSettingsCache, endPasses } = require('../utils/shift-gate');
  await setShift({ shift_pass_required: '1' });
  clearShiftSettingsCache();
  const staff = await person('counter_staff');
  const db = await getDb();
  const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
  await endPasses(db, { userId: staff.id, reason: 'logout' });
  // The counter is locked, not logged out: the lock screen tile keeps the device fresh.
  const onCounter = () => db.prepare('UPDATE shop_devices SET last_user_id = ?, last_seen_at = CURRENT_TIMESTAMP WHERE id = ?').run(staff.id, shopDevice.id);
  await onCounter();
  // Clocked in at the counter: live.
  await db.prepare('UPDATE attendance SET clock_out = CAST(? AS timestamp) WHERE user_id = ? AND clock_out IS NULL').run(iso(), staff.id);
  const inRes = await api('POST', '/attendance/clock-in', staff.token, { location_id: TEST_LOCATION_ID, method: 'manual' }, from(shopDevice.key, IP_SHOP));
  assert(inRes.status === 200 || inRes.status === 201, `clock in: ${inRes.status} ${inRes.body?.message}`);
  await onCounter();
  assert(await hasLiveSession(db, staff.id), 'clocked in on the counter');
  // Clocks out (here, or on their own phone) and goes home; the counter stays locked on them.
  const outRes = await api('POST', '/attendance/clock-out', staff.token, { method: 'manual' }, from(shopDevice.key, IP_SHOP));
  assert(outRes.status === 200, `clock out: ${outRes.status} ${outRes.body?.message}`);
  await onCounter();
  assert(!(await hasLiveSession(db, staff.id)), 'no alerts after clocking out, even with the counter locked on them');
  // Next morning, working at the counter without clocking in: alerts as before.
  await db.prepare(`
    UPDATE attendance SET clock_in = clock_in - INTERVAL '13 hours', clock_out = clock_out - INTERVAL '13 hours'
    WHERE user_id = ? AND clock_out > CAST(? AS timestamp)
  `).run(staff.id, iso(13 * 60 * 60 * 1000));
  await onCounter();
  assert(await hasLiveSession(db, staff.id), 'forgot to clock in: still gets alerts on the counter');
});

check('the Start shift code shows on a signed-out shop device', async () => {
  const signedOut = await fetch(`${API_BASE}/shift/code`, { headers: { 'X-Shop-Device': shopDevice.key, 'X-Forwarded-For': IP_SHOP } });
  const body = await signedOut.json();
  assert(signedOut.status === 200 && body.location_id === TEST_LOCATION_ID, `${signedOut.status} ${JSON.stringify(body).slice(0, 120)}`);
  assert(signedOut.headers.get('cache-control') === 'no-store', 'no-store');
  assert(checkShiftCode(codeSecret(), TEST_LOCATION_ID, body.code, Date.now()), 'valid code');
  for (const headers of [{}, { 'X-Shop-Device': 'nonsense' }]) {
    const r = await api('GET', '/shift/code', null, undefined, headers);
    assert(r.status === 401, `no key or wrong key: ${r.status}`);
  }
});

check('in production a private address is never learned as the shop address', async () => {
  const { learnAddress } = require('../utils/shop-device');
  const db = await getDb();
  const saved = { env: process.env.NODE_ENV, warn: console.warn };
  let warnings = 0;
  try {
    process.env.NODE_ENV = 'production';
    console.warn = () => { warnings += 1; };
    await learnAddress(db, { id: shopDevice.id, location_id: TEST_LOCATION_ID, name: 'Gate counter' }, IP_PRIVATE);
    await learnAddress(db, { id: shopDevice.id, location_id: TEST_LOCATION_ID, name: 'Gate counter' }, `::ffff:${IP_PRIVATE}`);
  } finally {
    process.env.NODE_ENV = saved.env;
    console.warn = saved.warn;
  }
  assert(!(await addressRow(IP_PRIVATE)), 'not learned');
  assert(warnings === 1, `one warning, got ${warnings}`);
});

// ─── Alerts and live messages stay off phones that are off shift ──
// A small server inside this process: the real live hub, the real shift and
// attendance routes and the real createNotification, so the sockets and the
// pushes can be watched. Nothing reaches Expo.
const pushed = [];
let hub = null;

async function startHub() {
  if (hub) return hub;
  const http = require('http');
  const express = require('express');
  const { Server } = require('socket.io');
  const live = require('../utils/live');
  const realFetch = global.fetch;
  const realDisable = process.env.DISABLE_PUSH;
  delete process.env.DISABLE_PUSH;
  global.fetch = async (url, opts) => {
    if (!String(url).includes('exp.host')) return realFetch(url, opts);
    pushed.push(...JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  };
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/shift', require('../routes/shift'));
  app.use('/api/attendance', require('../routes/attendance'));
  const server = http.createServer(app);
  const io = new Server(server);
  io.use(async (socket, next) => {
    try {
      const { user, rooms } = await live.socketUserFor(socket.handshake.auth?.token);
      socket.user = { id: user.id, role: user.role };
      socket.liveRooms = rooms;
      next();
    } catch (err) { next(err); }
  });
  io.on('connection', (socket) => { for (const room of socket.liveRooms) socket.join(room); });
  live.setIo(io);
  // The shop address was learned by the other server process.
  require('../utils/shop-device').clearShopCaches();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  hub = {
    async post(url, token, body, headers) {
      const res = await realFetch(`${base}/api${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify(body || {}),
      });
      return { status: res.status, body: await res.json() };
    },
    async open(user) {
      const { io: connect } = require('socket.io-client');
      const client = connect(base, { transports: ['websocket'], auth: { token: user.token }, reconnection: false, forceNew: true });
      clients.push(client);
      const got = [];
      client.on('live:notification', (p) => got.push(p));
      await new Promise((resolve, reject) => { client.on('connect', resolve); client.on('connect_error', reject); });
      await sleep(100);
      const rooms = () => [...io.sockets.sockets.get(client.id).rooms].filter((r) => r !== client.id);
      return { got, rooms };
    },
    close() {
      clients.forEach((c) => c.close());
      io.close();
      server.close();
      live.setIo(null);
      global.fetch = realFetch;
      if (realDisable !== undefined) process.env.DISABLE_PUSH = realDisable;
    },
  };
  return hub;
}

const pushToken = (u) => `ExponentPushToken[shift-test-${u.id}]`;
const pushedTo = (u) => pushed.filter((m) => m.to === pushToken(u)).length;
const savedRows = async (u, title) => (await (await getDb()).prepare(
  'SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = ? AND title = ?'
).get(u.id, title)).n;

// Sends one urgent and one routine alert to these people; says what arrived.
async function alertBoth(title, people2) {
  const { createNotification } = require('../routes/notifications');
  pushed.length = 0;
  for (const p of people2) p.socket.got.length = 0;
  const userIds = people2.map((p) => p.user.id);
  assert(await createNotification({ userIds, title, body: 'Order for 12 Rose Lane', priority: 'urgent' }), 'urgent saved');
  assert(await createNotification({ userIds, title, body: 'Order for 12 Rose Lane' }), 'routine saved');
  await sleep(400);
}

let off; // the counter staff and manager watched by the next checks

check('off shift: the alert row is saved, but no live message and no push; others get both', async () => {
  const { clearShiftSettingsCache } = require('../utils/shift-gate');
  await setShift({ shift_pass_required: '1', shift_wifi_check: '1' });
  clearShiftSettingsCache();
  const staff = await person('counter_staff');
  const manager = await person('manager');
  const db = await getDb();
  await db.prepare("UPDATE shift_passes SET ended_at = CURRENT_TIMESTAMP, ended_reason = 'logout' WHERE user_id = ? AND ended_at IS NULL").run(staff.id);
  await db.prepare('UPDATE shop_devices SET last_user_id = NULL WHERE last_user_id = ?').run(staff.id);
  for (const u of [staff, manager]) {
    await db.prepare("INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, 'expo')").run(u.id, pushToken(u));
  }
  const h2 = await startHub();
  off = { staff: { user: staff, socket: await h2.open(staff) }, manager: { user: manager, socket: await h2.open(manager) } };
  assert(off.staff.socket.rooms().length === 0, `off-shift rooms: ${off.staff.socket.rooms()}`);
  await alertBoth('Shift test off', [off.staff, off.manager]);
  assert(await savedRows(staff, 'Shift test off') === 2, 'rows saved for the off-shift person');
  assert(off.staff.socket.got.length === 0, `off shift heard ${JSON.stringify(off.staff.socket.got)}`);
  assert(pushedTo(staff) === 0, 'off shift was pushed');
  assert(off.manager.socket.got.length === 2 && pushedTo(manager) === 1, `manager: ${off.manager.socket.got.length} live, ${pushedTo(manager)} push`);
  // Other senders (spare bill reminder, rider events) call pushToUsers directly.
  const { pushToUsers } = require('../routes/notifications');
  pushed.length = 0;
  await pushToUsers(db, [staff.id, manager.id], { title: 'Direct', body: 'x', priority: 'urgent' });
  await sleep(200);
  assert(pushedTo(staff) === 0 && pushedTo(manager) === 1, `direct push: staff ${pushedTo(staff)}, manager ${pushedTo(manager)}`);
});

async function hearsAlerts(expected, label) {
  const title = `Shift test ${label}`;
  await alertBoth(title, [off.staff]);
  const got = off.staff.socket.got.length;
  const sent = pushedTo(off.staff.user);
  assert(expected ? got === 2 && sent === 1 : got === 0 && sent === 0, `${label}: ${got} live, ${sent} push`);
  assert(await savedRows(off.staff.user, title) === 2, `${label}: rows saved`);
}

check('the same socket hears alerts after Start shift, and stops after leave, a manager end and clock-out', async () => {
  const h2 = await startHub();
  const { user } = off.staff;
  const start = async () => {
    const r = await h2.post('/shift/start', user.token, { location_id: TEST_LOCATION_ID, code: codeFor(TEST_LOCATION_ID) }, phone(PHONE_1, IP_SHOP));
    assert(r.status === 200, `start: ${r.status} ${r.body?.message}`);
    await sleep(400);
    assert(off.staff.socket.rooms().includes(`user:${user.id}`), `rooms after Start shift: ${off.staff.socket.rooms()}`);
  };
  const silent = async (label) => {
    await sleep(400);
    assert(off.staff.socket.rooms().length === 0, `${label}: rooms ${off.staff.socket.rooms()}`);
    await hearsAlerts(false, label);
  };
  await start();
  await hearsAlerts(true, 'on shift');

  await h2.post('/shift/leave', user.token, {}, phone(PHONE_1, IP_SHOP));
  await silent('after leave');

  await start();
  const pass = await openPass(user.id);
  const end = await h2.post(`/shift/passes/${pass.id}/end`, off.manager.user.token);
  assert(end.status === 200, `end: ${end.status}`);
  await silent('after manager end');

  await start();
  const out = await h2.post('/attendance/clock-out', user.token, {}, phone(PHONE_1, IP_SHOP));
  assert(out.status === 200, `clock-out: ${out.status} ${out.body?.message}`);
  await silent('after clock-out');
});

check('signing in and out of the shop device moves live messages at once', async () => {
  await startHub();
  const { learnAddress } = require('../utils/shop-device');
  const db = await getDb();
  const device = { id: shopDevice.id, location_id: TEST_LOCATION_ID, name: 'Gate counter' };
  const staff = off.staff.user;
  // Clocked in at the counter (someone who clocked out earlier is not live there).
  const clockIn = await hub.post('/attendance/clock-in', staff.token, { location_id: TEST_LOCATION_ID, method: 'manual' }, from(shopDevice.key, IP_SHOP));
  assert([200, 201].includes(clockIn.status) || /Already clocked in/.test(clockIn.body?.message || ''), `clock in: ${clockIn.status} ${clockIn.body?.message}`);
  // Two different people within the one-minute write throttle.
  await learnAddress(db, device, IP_SHOP, off.manager.user.id);
  await learnAddress(db, device, IP_SHOP, staff.id);
  await sleep(400);
  assert(off.staff.socket.rooms().includes(`user:${staff.id}`), `rooms on the shop device: ${off.staff.socket.rooms()}`);
  await hearsAlerts(true, 'on the shop device');
  // The code tile asks with the key only, signed in or not: nothing moves.
  await learnAddress(db, device, IP_SHOP, null);
  await sleep(400);
  assert(off.staff.socket.rooms().includes(`user:${staff.id}`), `rooms after a key-only request: ${off.staff.socket.rooms()}`);
  // Logging out on the shop device ends it.
  const out = await hub.post('/shift/leave', staff.token, {}, from(shopDevice.key, IP_SHOP));
  assert(out.status === 200, `leave: ${out.status} ${out.body?.message}`);
  await sleep(400);
  assert(off.staff.socket.rooms().length === 0, `rooms after log out: ${off.staff.socket.rooms()}`);
  await hearsAlerts(false, 'logged out of the shop device');
});

check('shift pass off: alerts reach counter staff as before', async () => {
  const { clearShiftSettingsCache } = require('../utils/shift-gate');
  await setShift({ shift_pass_required: '0' });
  clearShiftSettingsCache();
  const h2 = await startHub();
  off.staff.socket = await h2.open(off.staff.user);
  assert(off.staff.socket.rooms().includes(`user:${off.staff.user.id}`), 'rooms');
  await hearsAlerts(true, 'pass off');
});

check('a failed shift check for alerts still tells people who are never gated, and everyone when the pass is off', async () => {
  const { onShiftOnly } = require('../routes/notifications');
  const staff = await person('counter_staff');
  const manager = await person('manager');
  const ids = [staff.id, manager.id];
  const broken = async () => { throw new Error('test: shift check down'); };
  const realError = console.error;
  console.error = () => {};
  try {
    const off = await onShiftOnly(ids, { liveUserIds: broken, cachedShiftSettings: () => ({ required: false }) });
    assert(off.join(',') === ids.join(','), `pass off: ${off}`);
    for (const known of [{ required: true }, null]) {
      const kept = await onShiftOnly(ids, { liveUserIds: broken, cachedShiftSettings: () => known });
      assert(kept.join(',') === String(manager.id), `settings ${JSON.stringify(known)}: ${kept}`);
    }
    const none = await onShiftOnly(ids, {
      liveUserIds: broken, cachedShiftSettings: () => null, getDb: async () => { throw new Error('test: database down'); },
    });
    assert(none.length === 0, `database down: ${none}`);
  } finally {
    console.error = realError;
  }
});

async function cleanup() {
  const db = await getDb();
  if (hub) hub.close();
  for (const id of createdUserIds) {
    await db.prepare('DELETE FROM notifications WHERE user_id = ?').run(id);
    await db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(id);
  }
  // Put the shift settings back through the owner, so the server forgets
  // its cached values at once; the database write is the fallback.
  if (settingsBefore) {
    try { await setShift(settingsBefore); } catch (err) { console.error(`   (cleanup warning: settings: ${err.message})`); }
    for (const [k, v] of Object.entries(settingsBefore)) {
      await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(v, k);
    }
  }
  for (const id of createdUserIds) {
    await db.prepare('DELETE FROM shift_passes WHERE user_id = ?').run(id);
    await db.prepare('DELETE FROM geofence_events WHERE user_id = ?').run(id);
    await db.prepare('DELETE FROM attendance WHERE user_id = ?').run(id);
  }
  if (tempLocationId) await db.prepare('DELETE FROM locations WHERE id = ?').run(tempLocationId);
  if (auditBefore) {
    await db.prepare("DELETE FROM audit_logs WHERE id > ? AND entity_type IN ('setting', 'shop_device', 'shift_pass')").run(auditBefore);
  }
  for (const id of createdDeviceIds) await db.prepare('DELETE FROM shop_devices WHERE id = ?').run(id);
  for (const key of ALL_KEYS) {
    await db.prepare('DELETE FROM shop_network_addresses WHERE location_id = ? AND address = ?').run(TEST_LOCATION_ID, key);
  }
  if (alertsBefore !== null) {
    await db.prepare('DELETE FROM notifications WHERE title = ? AND id > ?').run(ALERT_TITLE, alertsBefore);
  }
  for (const id of createdUserIds) {
    try {
      await db.prepare('DELETE FROM audit_logs WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    } catch (err) {
      console.error(`   (cleanup warning: user ${id}: ${err.message})`);
    }
  }
}

h.run({ cleanup });
