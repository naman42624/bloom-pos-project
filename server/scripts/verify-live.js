#!/usr/bin/env node
/**
 * Live verification of the live-update hub and socket sign-in.
 * Local dev only. Tokens are minted directly; no password login is used.
 * Start the server with LIVE_TEST_HOOK=1 and DISABLE_PUSH=1.
 * Throwaway users are listed in .verify-live.state.json so a crashed run
 * is cleaned up on the next start.
 */
require('./lib/alert-cleanup');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');
const { io: connect } = require('socket.io-client');
const h = require('./lib/verify-harness');
const { check, checks, assert, getDb, assertLocalTarget, TEST_LOCATION_ID } = h;

const OWNER_ID = 7777;
const COUNTER_ID = 7778;
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const ORIGIN = API_BASE.replace(/\/api\/?$/, '');
const JOURNAL = path.join(__dirname, '..', '.verify-live.state.json');

const tokenFor = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET);
const created = { userIds: [], saleIds: [] };
require('./lib/alert-cleanup').trackSales(created.saleIds);
const sockets = [];
const children = [];

function saveJournal() { fs.writeFileSync(JOURNAL, JSON.stringify(created)); }

async function deleteUsers(ids) {
  const db = await getDb();
  for (const id of ids) {
    try {
      await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    } catch (err) { console.error(`   (cleanup warning: user ${id}: ${err.message})`); }
  }
}

async function api(method, url, token, body) {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, body: json };
}

// Cancels throwaway sales so nothing is left open. Already cancelled is fine.
async function cancelSales(ids) {
  const token = tokenFor(OWNER_ID, 'owner');
  for (const id of ids) {
    try { await api('PUT', `/sales/${id}/cancel`, token, { reason: 'live test cleanup' }); }
    catch (err) { console.error(`   (cleanup warning: sale ${id}: ${err.message})`); }
  }
}

async function cleanup() {
  sockets.forEach((s) => s.close());
  children.forEach((c) => { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); });
  await cancelSales(created.saleIds);
  await deleteUsers(created.userIds);
  try { fs.unlinkSync(JOURNAL); } catch { /* none */ }
}

async function makeUser(label, role, extra = {}) {
  const db = await getDb();
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const phone = `9${String(stamp).slice(-9)}`;
  const r = await db.prepare(
    'INSERT INTO users (phone, password, name, role, is_active, access_until) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(phone, 'x-not-a-real-hash', `LiveTest ${label}`, role, extra.active === false ? 0 : 1, extra.accessUntil || null);
  const id = r.lastInsertRowid;
  created.userIds.push(id);
  saveJournal();
  if (extra.location !== false) {
    await db.prepare('INSERT INTO user_locations (user_id, location_id, is_primary) VALUES (?, ?, 0)').run(id, TEST_LOCATION_ID);
  }
  return { id, role, token: tokenFor(id, role) };
}

// Resolves with the socket once connected, or rejects with the connect error message.
function open(token, opts = {}) {
  return new Promise((resolve, reject) => {
    const s = connect(ORIGIN, { transports: ['websocket'], auth: token === undefined ? {} : { token }, reconnection: false, forceNew: true, ...opts });
    sockets.push(s);
    const timer = setTimeout(() => { s.close(); reject(new Error('socket connect timed out')); }, 5000);
    s.on('connect', () => { clearTimeout(timer); resolve(s); });
    s.on('connect_error', (e) => { clearTimeout(timer); s.close(); reject(new Error(e.message)); });
  });
}

// Collects live:change messages on a socket.
function listen(s) {
  const got = [];
  s.on('live:change', (p) => got.push(p));
  return got;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let owner, counter, inactive, expiredHelper, helper, customer;
const heard = {};

async function setup() {
  if (fs.existsSync(JOURNAL)) {
    try {
      const old = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
      await cancelSales(old.saleIds || []);
      await deleteUsers(old.userIds || []);
    } catch { /* ignore */ }
    try { fs.unlinkSync(JOURNAL); } catch { /* none */ }
  }
  inactive = await makeUser('inactive', 'counter_staff', { active: false });
  const yesterday = new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);
  const nextWeek = new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10);
  expiredHelper = await makeUser('expired helper', 'helper', { accessUntil: yesterday });
  helper = await makeUser('helper', 'helper', { accessUntil: nextWeek });
  customer = await makeUser('customer', 'customer');
  owner = { id: OWNER_ID, token: tokenFor(OWNER_ID, 'owner') };
  counter = { id: COUNTER_ID, token: tokenFor(COUNTER_ID, 'counter_staff') };
}

check('socket refuses a missing token', async () => {
  let msg = null;
  try { await open(undefined); } catch (e) { msg = e.message; }
  assert(msg === 'Authentication required', `got ${msg}`);
});

check('socket refuses an inactive user', async () => {
  let msg = null;
  try { await open(inactive.token); } catch (e) { msg = e.message; }
  assert(msg && /deactivated/.test(msg), `got ${msg}`);
});

check('socket refuses a helper whose access ended', async () => {
  let msg = null;
  try { await open(expiredHelper.token); } catch (e) { msg = e.message; }
  assert(msg && /access ended/.test(msg), `got ${msg}`);
});

check('socket refuses a token for a user that does not exist', async () => {
  let msg = null;
  try { await open(tokenFor(999999999, 'counter_staff')); } catch (e) { msg = e.message; }
  assert(msg && /no longer exists/.test(msg), `got ${msg}`);
});

check('owner socket connects; counter socket connects', async () => {
  heard.owner = await open(owner.token);
  heard.counter = await open(counter.token);
  heard.helper = await open(helper.token);
  heard.customer = await open(customer.token);
  heard.ownerGot = listen(heard.owner);
  heard.counterGot = listen(heard.counter);
  heard.helperGot = listen(heard.helper);
  heard.customerGot = listen(heard.customer);
});

check('emitChange with location 4 reaches the counter and the owner, not the helper or the customer', async () => {
  heard.owner.emit('live:test-emit', { kinds: ['order', 'bogus'], locationId: TEST_LOCATION_ID });
  await wait(600);
  assert(heard.ownerGot.length === 1, `owner got ${heard.ownerGot.length}`);
  assert(heard.counterGot.length === 1, `counter got ${heard.counterGot.length}`);
  assert(heard.helperGot.length === 0 && heard.customerGot.length === 0, 'helper or customer heard it');
  assert(JSON.stringify(heard.counterGot[0].kinds) === '["order"]', `kinds ${JSON.stringify(heard.counterGot[0].kinds)}`);
});

check('emitChange for another location does not reach the counter', async () => {
  const before = heard.counterGot.length;
  heard.owner.emit('live:test-emit', { kinds: ['delivery'], locationId: 99999 });
  await wait(500);
  assert(heard.counterGot.length === before, 'counter heard a different location');
});

check('emitChange without location reaches every staff socket', async () => {
  const o = heard.ownerGot.length; const c = heard.counterGot.length;
  heard.owner.emit('live:test-emit', { kinds: ['production'] });
  await wait(600);
  assert(heard.ownerGot.length === o + 1 && heard.counterGot.length === c + 1, 'staff did not all hear it');
  assert(heard.helperGot.length === 0 && heard.customerGot.length === 0, 'helper or customer heard it');
});

check('emitChange with only unknown kinds sends nothing', async () => {
  const c = heard.counterGot.length;
  heard.owner.emit('live:test-emit', { kinds: ['bogus'] });
  await wait(400);
  assert(heard.counterGot.length === c, 'message sent for unknown kind');
});

check('payload has exactly the keys kinds and locationId', async () => {
  const keys = Object.keys(heard.counterGot[0]).sort().join(',');
  assert(keys === 'kinds,locationId', `keys ${keys}`);
  const last = heard.counterGot[heard.counterGot.length - 1];
  assert(last.locationId === null, 'locationId should be null when none was given');
});

check('a counter socket cannot use the test hook', async () => {
  const o = heard.ownerGot.length;
  heard.counter.emit('live:test-emit', { kinds: ['order'], locationId: TEST_LOCATION_ID });
  await wait(400);
  assert(heard.ownerGot.length === o, 'non-owner triggered an emit');
});

check('every mounted router in LIVE_ROUTE_KINDS sends on a successful write', async () => {
  const { LIVE_ROUTE_KINDS } = require('../middleware/live-changes');
  const expected = {
    '/api/sales': ['order', 'delivery', 'production'],
    '/api/quick-sale': ['order'],
    '/api/helper-cash': ['order'],
    '/api/customers': ['order'],
    '/api/order-requests': ['order_request', 'order'],
    '/api/order-request': ['order_request'],
    '/api/production': ['production', 'order'],
    '/api/deliveries': ['delivery', 'order'],
    '/api/delivery-routes': ['delivery'],
    '/api/recurring-orders': ['order'],
    '/api/bill-spares': ['order'],
    '/api/rider-km': ['delivery', 'order'],
  };
  assert(JSON.stringify(LIVE_ROUTE_KINDS) === JSON.stringify(expected), `map differs: ${JSON.stringify(LIVE_ROUTE_KINDS)}`);
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  for (const mount of Object.keys(expected)) {
    const liveAt = src.indexOf(`app.use('${mount}', liveChanges(LIVE_ROUTE_KINDS['${mount}']));`);
    assert(liveAt !== -1, `${mount} is not mounted with liveChanges`);
    const routerAt = src.search(new RegExp(`app\\.use\\('${mount}', \\w+Routes\\)`));
    assert(routerAt !== -1 && liveAt < routerAt, `${mount}: liveChanges must come before its router`);
  }
});

check('only a known refusal is told to the client; anything else says Try again', async () => {
  const { socketUserFor, socketErrorMessage } = require('../utils/live');
  let refusal = null;
  try { await socketUserFor(inactive.token); } catch (e) { refusal = e; }
  assert(refusal && /deactivated/.test(socketErrorMessage(refusal)), 'known refusal lost its message');
  let bad = null;
  try { await socketUserFor('not-a-token'); } catch (e) { bad = e; }
  assert(bad && socketErrorMessage(bad) === 'Invalid token', `bad token says ${bad && socketErrorMessage(bad)}`);
  assert(socketErrorMessage(new Error('connect ECONNREFUSED 10.0.0.1:5432')) === 'Try again', 'internal error text leaked');
});

// Runs its own server on port 3012, so the one under test keeps running.
const OWN_PORT = 3012;
const OWN_ORIGIN = `http://localhost:${OWN_PORT}`;
async function startOwnServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(OWN_PORT), DISABLE_PUSH: '1', NODE_ENV: 'development' },
    stdio: 'ignore',
  });
  children.push(child);
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`own server exited with ${child.exitCode}`);
    try { if ((await fetch(`${OWN_ORIGIN}/api/health`)).ok) return child; } catch { /* not up yet */ }
    await wait(250);
  }
  throw new Error('own server did not start within 60 s');
}

check('SIGTERM ends the server within 5 s with a client connected, and the client reconnects after a restart', async () => {
  const first = await startOwnServer();
  const s = connect(OWN_ORIGIN, { transports: ['websocket'], auth: { token: counter.token }, forceNew: true });
  sockets.push(s);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('client never connected')), 8000);
    s.once('connect', () => { clearTimeout(timer); resolve(); });
  });
  let reason = null;
  s.once('disconnect', (r) => { reason = r; });
  const t0 = Date.now();
  const ended = new Promise((resolve) => first.once('exit', (code, signal) => resolve({ code, signal })));
  first.kill('SIGTERM');
  first.kill('SIGTERM'); // a second signal must not break the shutdown
  const out = await Promise.race([ended, wait(5000).then(() => null)]);
  assert(out, 'server still running 5 s after SIGTERM');
  assert(out.code === 0, `exit code ${out.code}, signal ${out.signal}`);
  assert(Date.now() - t0 < 4500, `took ${Date.now() - t0} ms, so the forced exit ended it`);
  await wait(300);
  assert(reason === 'transport close', `client saw ${reason}`);
  const back = new Promise((resolve) => s.once('connect', () => resolve(true)));
  const second = await startOwnServer();
  assert(await Promise.race([back, wait(15000).then(() => false)]), 'client did not reconnect');
  s.close();
  second.kill('SIGTERM');
  await Promise.race([new Promise((r) => second.once('exit', r)), wait(6000)]);
});

// Starts a quiet window: forget what was heard so far.
function mark() {
  return { o: heard.ownerGot.length, c: heard.counterGot.length, h: heard.helperGot.length, u: heard.customerGot.length };
}

check('a successful POST /api/sales at Test Loc 4 sends one live:change, and the cancel sends one', async () => {
  const m = mark();
  const res = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Live Test Item' }],
  });
  assert(res.status === 201, `create got ${res.status}: ${JSON.stringify(res.body)}`);
  const saleId = res.body.data.id;
  created.saleIds.push(saleId);
  saveJournal();
  await wait(1500);
  assert(heard.counterGot.length === m.c + 1, `counter got ${heard.counterGot.length - m.c} after create`);
  assert(heard.ownerGot.length === m.o + 1, `owner got ${heard.ownerGot.length - m.o} after create`);
  const msg = heard.counterGot[heard.counterGot.length - 1];
  assert(JSON.stringify(msg) === JSON.stringify({ kinds: ['order', 'delivery', 'production'], locationId: TEST_LOCATION_ID }), `payload ${JSON.stringify(msg)}`);

  const m2 = mark();
  const cancel = await api('PUT', `/sales/${saleId}/cancel`, owner.token, { reason: 'live test' });
  assert(cancel.status === 200, `cancel got ${cancel.status}: ${JSON.stringify(cancel.body)}`);
  await wait(1500);
  assert(heard.counterGot.length === m2.c + 1, `counter got ${heard.counterGot.length - m2.c} after cancel`);
});

check('a failed write sends nothing', async () => {
  const m = mark();
  const res = await api('POST', '/sales', owner.token, {});
  assert(res.status >= 400 && res.status < 500, `expected 4xx, got ${res.status}`);
  await wait(1500);
  assert(heard.counterGot.length === m.c && heard.ownerGot.length === m.o, 'a failed write sent a message');
});

check('a GET sends nothing', async () => {
  const m = mark();
  const res = await api('GET', '/sales?limit=1', owner.token);
  assert(res.status === 200, `got ${res.status}`);
  await wait(1500);
  assert(heard.counterGot.length === m.c && heard.ownerGot.length === m.o, 'a GET sent a message');
});

// Waits for a socket to be closed by the server; resolves with the reason or null.
function closedWithin(s, ms) {
  if (s.disconnected) return Promise.resolve('already');
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    s.once('disconnect', (reason) => { clearTimeout(timer); resolve(reason); });
  });
}

// Asks the server (test hook, owner only) to run recheckSockets now.
function askRecheck(ownerSocket, userId) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 4000);
    ownerSocket.emit('live:test-recheck', { userId }, (n) => { clearTimeout(timer); resolve(n); });
  });
}

check('deactivating a person through the route closes their open socket within 2 s', async () => {
  const u = await makeUser('deactivate me', 'counter_staff');
  const s = await open(u.token);
  const closed = closedWithin(s, 2000);
  const res = await api('PUT', `/users/${u.id}`, owner.token, { is_active: 0 });
  assert(res.status === 200, `put got ${res.status}: ${JSON.stringify(res.body)}`);
  assert(await closed, 'socket still open 2 s after deactivation');
});

check('a helper whose access date passes is closed by recheckSockets()', async () => {
  const nextWeek = new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);
  const u = await makeUser('helper expiring', 'helper', { accessUntil: nextWeek });
  const s = await open(u.token);
  const db = await getDb();
  await db.prepare('UPDATE users SET access_until = ? WHERE id = ?').run(yesterday, u.id);
  const closed = closedWithin(s, 3000);
  const n = await askRecheck(heard.owner, undefined);
  assert(n >= 1, `recheckSockets returned ${n}`);
  assert(await closed, 'helper socket still open after the recheck');
});

check('a user removed from location 4 stops receiving live:change for it', async () => {
  const u = await makeUser('unlinked', 'counter_staff');
  const s = await open(u.token);
  const got = listen(s);
  heard.owner.emit('live:test-emit', { kinds: ['order'], locationId: TEST_LOCATION_ID });
  await wait(600);
  assert(got.length === 1, `before unassign got ${got.length}`);
  const res = await api('POST', `/locations/${TEST_LOCATION_ID}/unassign`, owner.token, { user_ids: [u.id] });
  assert(res.status === 200, `unassign got ${res.status}: ${JSON.stringify(res.body)}`);
  await wait(800);
  heard.owner.emit('live:test-emit', { kinds: ['order'], locationId: TEST_LOCATION_ID });
  await wait(600);
  assert(got.length === 1, `after unassign got ${got.length}`);
  assert(s.connected, 'a still-active person should stay connected');
});

check('a role change to customer takes the socket out of the staff rooms', async () => {
  const u = await makeUser('demoted', 'counter_staff');
  const s = await open(u.token);
  const got = listen(s);
  const res = await api('PUT', `/users/${u.id}/change-role`, owner.token, { role: 'customer' });
  assert(res.status === 200, `change-role got ${res.status}: ${JSON.stringify(res.body)}`);
  await wait(800);
  heard.owner.emit('live:test-emit', { kinds: ['production'] });
  await wait(600);
  assert(got.length === 0, `customer socket heard ${got.length}`);
});

check('a manager demoted to employee leaves tracking:managers', async () => {
  const m = await makeUser('demoted manager', 'manager');
  const r = await makeUser('tracking rider', 'delivery_partner');
  const ms = await open(m.token);
  const rs = await open(r.token);
  const got = [];
  ms.on('partner:location', (p) => { if (p.user_id === r.id) got.push(p); });
  rs.emit('location:update', { latitude: 1, longitude: 1 });
  await wait(600);
  assert(got.length === 1, `before the change the manager got ${got.length}`);
  const res = await api('PUT', `/users/${m.id}/change-role`, owner.token, { role: 'employee' });
  assert(res.status === 200, `change-role got ${res.status}: ${JSON.stringify(res.body)}`);
  await wait(800);
  rs.emit('location:update', { latitude: 2, longitude: 2 });
  await wait(600);
  assert(got.length === 1, 'the former manager still gets rider locations');
  assert(ms.connected, 'an employee should stay connected');
});

// A private copy of utils/live.js in this process, with a replaceable database.
async function withOwnLive(getDbStub, sockets2, fn) {
  const livePath = require.resolve('../utils/live');
  const dbModule = require('../config/database-async');
  const realGetDb = dbModule.getDb;
  const cached = require.cache[livePath];
  delete require.cache[livePath];
  if (getDbStub) dbModule.getDb = getDbStub;
  try {
    const live = require('../utils/live');
    live.setIo({ sockets: { sockets: new Map(sockets2.map((s) => [s.id, s])) } });
    return await fn(live);
  } finally {
    dbModule.getDb = realGetDb;
    if (cached) require.cache[livePath] = cached; else delete require.cache[livePath];
  }
}

function fakeSocket(userId, connected = true) {
  const s = { id: `fake-${userId}`, user: { id: userId, role: 'counter_staff' }, rooms: new Set(), connected, closed: 0, joined: [] };
  s.disconnect = () => { s.closed++; s.connected = false; };
  s.join = (r) => { s.joined.push(r); s.rooms.add(r); };
  s.leave = (r) => s.rooms.delete(r);
  return s;
}

check('a DB error in recheckSockets closes nobody', async () => {
  const s = fakeSocket(inactive.id); // would be closed if the database answered
  const broken = async () => ({ prepare: () => ({ all: async () => { throw new Error('test: database is away'); } }) });
  const n = await withOwnLive(broken, [s], (live) => live.recheckSockets());
  assert(n === 0 && s.closed === 0, `returned ${n}, closed ${s.closed}`);
  const n2 = await withOwnLive(null, [s], (live) => live.recheckSockets());
  assert(n2 === 1 && s.closed === 1, `with a working database: returned ${n2}, closed ${s.closed}`);
});

check('recheckSockets joins no rooms for a socket that has already gone', async () => {
  const gone = fakeSocket(COUNTER_ID, false);
  await withOwnLive(null, [gone], (live) => live.recheckSockets());
  assert(gone.joined.length === 0, `joined ${gone.joined.join(', ')}`);
  const here = fakeSocket(COUNTER_ID);
  await withOwnLive(null, [here], (live) => live.recheckSockets());
  assert(here.joined.length > 0, 'a connected socket joined nothing');
});

check('the helper and customer sockets received nothing during the run', async () => {
  assert(heard.helperGot.length === 0, `helper heard ${heard.helperGot.length}`);
  assert(heard.customerGot.length === 0, `customer heard ${heard.customerGot.length}`);
});

async function main() {
  assertLocalTarget();
  process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
  process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });
  let pass = 0; let fail = 0;
  try {
    await setup();
    for (const { name, fn } of checks) {
      try { await fn(); console.log(`PASS ${name}`); pass++; } catch (err) { console.log(`FAIL ${name}`); console.log(`   ${err.message}`); fail++; }
    }
  } finally {
    await cleanup();
  }
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail > 0 || pass === 0 ? 1 : 0);
}

main().catch(async (err) => { console.error(err); await cleanup(); process.exit(1); });
