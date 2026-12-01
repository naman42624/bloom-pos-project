#!/usr/bin/env node
/**
 * Live verification of the live-update hub and socket sign-in.
 * Local dev only. Tokens are minted directly; no password login is used.
 * Start the server with LIVE_TEST_HOOK=1 and DISABLE_PUSH=1.
 * Throwaway users are listed in .verify-live.state.json so a crashed run
 * is cleaned up on the next start.
 */
const fs = require('fs');
const path = require('path');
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
const created = { userIds: [] };
const sockets = [];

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

async function cleanup() {
  sockets.forEach((s) => s.close());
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
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => { s.close(); reject(new Error(e.message)); });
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
    try { await deleteUsers(JSON.parse(fs.readFileSync(JOURNAL, 'utf8')).userIds || []); } catch { /* ignore */ }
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
  assert(msg, 'connection was allowed');
});

check('socket refuses a helper whose access ended', async () => {
  let msg = null;
  try { await open(expiredHelper.token); } catch (e) { msg = e.message; }
  assert(msg && /access ended/.test(msg), `got ${msg}`);
});

check('socket refuses a token for a user that does not exist', async () => {
  let msg = null;
  try { await open(tokenFor(999999999, 'counter_staff')); } catch (e) { msg = e.message; }
  assert(msg, 'connection was allowed');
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
