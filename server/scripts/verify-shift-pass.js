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
const { codeSecret, checkShiftCode } = require('../utils/shift-rules');

const { check, api, loginOwner, assert, getDb, TEST_LOCATION_ID } = h;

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
const ALL_KEYS = [IP_A, IP_B, IP_C, `2401:4900:${run.toString(16)}:1::/64`];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const from = (key, ip) => ({ 'X-Shop-Device': key, 'X-Forwarded-For': ip });

let phoneSeq = 0;
const people = {};
async function person(role) {
  if (people[role]) return people[role];
  if (role === 'owner') { people.owner = await loginOwner(); return people.owner; }
  const owner = await person('owner');
  phoneSeq += 1;
  const phone = '7' + String((Date.now() + phoneSeq) % 1000000000).padStart(9, '0');
  const made = await api('POST', '/users', owner.token, {
    name: `Verify Shift ${role}`, phone, password: PASSWORD, role, location_ids: [TEST_LOCATION_ID],
  });
  assert(made.status === 201, `create ${role}: ${made.status} ${made.body?.message}`);
  createdUserIds.push(made.body.data.user.id);
  const login = await api('POST', '/auth/login', null, { phone, password: PASSWORD });
  assert(login.status === 200, `login ${role}: ${login.status} ${login.body?.message}`);
  people[role] = { id: login.body.data.user.id, token: login.body.data.token };
  return people[role];
}

async function makeDevice(token, name) {
  const res = await api('POST', '/shift/shop-devices', token, { location_id: TEST_LOCATION_ID, name });
  assert(res.status === 201, `Expected 201, got ${res.status}: ${res.body?.message}`);
  createdDeviceIds.push(res.body.data.id);
  return res.body.data;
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
check('(setup) remember the newest notification', async () => {
  const db = await getDb();
  alertsBefore = (await db.prepare('SELECT COALESCE(MAX(id), 0)::int AS id FROM notifications').get()).id;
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
  await api('GET', '/shift/ping', staff.token, undefined, from(first.key, IP_A));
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

async function cleanup() {
  const db = await getDb();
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
