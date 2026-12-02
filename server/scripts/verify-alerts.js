#!/usr/bin/env node
/**
 * Urgent notification rows, the shop-wide clear and the counts.
 * Local dev only. Runs its own small HTTP + socket server inside this
 * process (the real notifications router and the real live hub), so no other
 * server is needed. Tokens are minted; no password login is used.
 * Throwaway users and alert keys are listed in .verify-alerts.state.json, so
 * a crashed run is cleaned up on the next start. Only notification rows made
 * by this run (its own alert keys, its own users) are ever deleted.
 * `--push-child` is the stubbed push process (ruling P2).
 */
const PUSH_CHILD = process.argv[2] === '--push-child';
const pushed = [];
if (PUSH_CHILD) {
  // Before any server module is loaded: nothing here can reach exp.host.
  delete process.env.DISABLE_PUSH;
  global.fetch = async (url, opts) => {
    pushed.push({ url: String(url), messages: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ data: [] }) };
  };
} else {
  process.env.DISABLE_PUSH = '1';
}

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');
const { check, checks, assert, getDb, assertLocalTarget, TEST_LOCATION_ID } = require('./lib/verify-harness');

const JOURNAL = path.join(__dirname, '..', '.verify-alerts.state.json');
const created = { userIds: [], keys: [] };
const sockets = [];
let server; let io; let base;

const tokenFor = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const saveJournal = () => fs.writeFileSync(JOURNAL, JSON.stringify(created));
const RUN = `${Date.now()}`.slice(-8);
let seq = 0;
// An event id no real order or delivery can have.
function freshId(event) {
  seq += 1;
  const id = `99${RUN}${seq}`;
  created.keys.push(`${event}:${id}`);
  saveJournal();
  return id;
}

async function wipe(st) {
  const db = await getDb();
  for (const k of st.keys || []) await db.prepare('DELETE FROM notifications WHERE alert_key = ?').run(k);
  for (const id of st.userIds || []) {
    for (const t of ['notifications', 'push_tokens', 'user_locations']) {
      await db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(id);
    }
    await db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }
}

async function cleanup() {
  sockets.forEach((s) => s.close());
  if (io) io.close();
  if (server) server.close();
  try {
    await wipe(created);
    try { fs.unlinkSync(JOURNAL); } catch { /* none */ }
  } catch (err) { console.error(`   (cleanup warning, journal kept: ${err.message})`); }
}

async function makeUser(label, role, { location = true, active = 1 } = {}) {
  const db = await getDb();
  seq += 1;
  const r = await db.prepare(
    'INSERT INTO users (phone, password, name, role, is_active, access_until) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(`8${RUN.slice(-6)}${String(seq).padStart(3, '0')}`, 'x-not-a-real-hash', `AlertTest ${label}`, role, active,
    role === 'helper' ? new Date(Date.now() + 7 * 86400e3).toISOString().slice(0, 10) : null);
  const id = Number(r.lastInsertRowid);
  created.userIds.push(id);
  saveJournal();
  if (location) await db.prepare('INSERT INTO user_locations (user_id, location_id, is_primary) VALUES (?, ?, 0)').run(id, TEST_LOCATION_ID);
  return { id, role, label, token: tokenFor(id, role) };
}

async function api(method, url, user) {
  const res = await fetch(`${base}/api/notifications${url}`, { method, headers: { Authorization: `Bearer ${user.token}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function listen(user) {
  const s = connect(base, { transports: ['websocket'], auth: { token: user.token }, reconnection: false, forceNew: true });
  sockets.push(s);
  user.got = [];
  s.on('live:notification', (p) => user.got.push(p));
  await new Promise((resolve, reject) => { s.once('connect', resolve); s.once('connect_error', reject); });
}

// The key of a personal assignment alert.
const riderKey = (key, u) => { const k = `${key}:${u.id}`; created.keys.push(k); saveJournal(); return k; };
const rowsFor = async (key) => (await getDb()).prepare('SELECT * FROM notifications WHERE alert_key = ? ORDER BY id').all(key);
const own = async (user) => (await getDb()).prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id').all(user.id);
const ids = (rows) => rows.map((r) => Number(r.user_id));
const count = async (user) => (await api('GET', '/unread-count', user)).body.data.count;
const reset = async () => {
  await wait(250);
  const db = await getDb();
  for (const u of Object.values(P)) { u.got = []; await db.prepare('DELETE FROM notifications WHERE user_id = ?').run(u.id); }
};

let notes; let alerts; let live;
const P = {};

async function setup() {
  if (fs.existsSync(JOURNAL)) {
    await wipe(JSON.parse(fs.readFileSync(JOURNAL, 'utf8')));
    fs.unlinkSync(JOURNAL);
  }
  notes = require('../routes/notifications');
  alerts = require('../utils/alerts');
  live = require('../utils/live');
  const app = express();
  app.use(express.json());
  app.use('/api/notifications', notes);
  server = http.createServer(app);
  io = new Server(server);
  io.use(async (socket, next) => {
    try {
      const { user, rooms } = await live.socketUserFor(socket.handshake.auth?.token);
      socket.user = user;
      rooms.forEach((r) => socket.join(r));
      next();
    } catch (err) { next(err); }
  });
  live.setIo(io);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  P.owner = await makeUser('owner', 'owner', { location: false });
  P.manager = await makeUser('manager', 'manager');
  P.employee = await makeUser('employee', 'employee');
  P.counter = await makeUser('counter', 'counter_staff');
  P.creator = await makeUser('creator', 'counter_staff');
  P.florist = await makeUser('florist', 'florist_staff');
  P.helper = await makeUser('helper', 'helper');
  P.customer = await makeUser('customer', 'customer');
  P.rider = await makeUser('rider', 'delivery_partner');
  P.elsewhere = await makeUser('elsewhere', 'counter_staff', { location: false });
  P.gone = await makeUser('inactive', 'counter_staff', { active: 0 });
  for (const u of Object.values(P)) if (u !== P.gone) await listen(u); else u.got = [];
}

const urgent = (event, extra = {}) => {
  const id = extra.id || freshId(event);
  return alerts.notifyUrgent({ event, id, locationId: TEST_LOCATION_ID, title: 'Alert test', body: 'Body', data: { saleId: 5, screen: 'SaleDetail' }, ...extra })
    .then(() => `${event}:${id}`);
};

check('the schema has the new columns and indexes', async () => {
  const db = await getDb();
  const cols = await db.prepare(`SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
    WHERE (table_name = 'notifications' AND column_name IN ('priority', 'alert_key')) OR (table_name = 'deliveries' AND column_name = 'late_alerted_at')`).all();
  assert(cols.length === 3, `found ${cols.length} columns`);
  const pr = cols.find((c) => c.column_name === 'priority');
  assert(pr.is_nullable === 'NO' && /'normal'/.test(pr.column_default), JSON.stringify(pr));
  const idx = await db.prepare("SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_notifications_alert_key', 'idx_notifications_unread_urgent')").all();
  assert(idx.length === 2, `found ${idx.length} indexes`);
});

check('an urgent alert reaches owner, manager, employee and counter, and nobody else', async () => {
  await reset();
  const key = await urgent('new_order');
  const rows = await rowsFor(key);
  const got = ids(rows);
  for (const w of ['owner', 'manager', 'employee', 'counter']) assert(got.filter((i) => i === P[w].id).length === 1, `${w} has ${got.filter((i) => i === P[w].id).length} rows`);
  for (const w of ['florist', 'helper', 'customer', 'rider', 'elsewhere', 'gone']) assert(!got.includes(P[w].id), `${w} got a row`);
  assert(rows.every((r) => r.priority === 'urgent' && r.type === 'new_order'), 'priority or type is wrong');
});

check('the creator is left out', async () => {
  const got = ids(await rowsFor(await urgent('new_order', { excludeUserIds: [P.creator.id] })));
  assert(got.includes(P.counter.id) && !got.includes(P.creator.id), 'wrong recipients');
});

check('another location: only owners are told', async () => {
  const got = ids(await rowsFor(await urgent('failed', { locationId: 99999999 })));
  assert(got.includes(P.owner.id), 'owner missed it');
  for (const w of ['manager', 'employee', 'counter', 'elsewhere']) assert(!got.includes(P[w].id), `${w} got a row`);
});

check('without a location an order alert goes to owners only; an order request goes to every reviewer', async () => {
  const a = ids(await rowsFor(await urgent('new_order', { locationId: null })));
  assert(a.includes(P.owner.id) && !a.includes(P.counter.id), 'order alert went wrong');
  const b = ids(await rowsFor(await urgent('order_request', { locationId: null })));
  assert(b.includes(P.owner.id) && b.includes(P.counter.id) && !b.includes(P.florist.id), 'request alert went wrong');
});

check('each recipient hears their own row; nobody else hears anything', async () => {
  await reset();
  const key = await urgent('new_order', { chime: false });
  await wait(300);
  const row = (await rowsFor(key)).find((r) => Number(r.user_id) === P.counter.id);
  assert(P.counter.got.length === 1, `counter heard ${P.counter.got.length}`);
  const m = P.counter.got[0];
  assert(Object.keys(m).sort().join(',') === 'alert_key,body,chime,created_at,data,id,priority,title,type', `keys ${Object.keys(m)}`);
  assert(m.id === row.id && m.alert_key === key && m.priority === 'urgent' && m.chime === false && m.title === 'Alert test', JSON.stringify(m));
  assert(m.data && m.data.saleId === 5, `data ${JSON.stringify(m.data)}`);
  const listed = (await api('GET', '', P.counter)).body.data.notifications[0];
  assert(listed.created_at === m.created_at, `created_at ${m.created_at} vs ${listed.created_at}`);
  assert(P.manager.got[0].id !== m.id, 'manager was sent the id of another row');
  for (const w of ['florist', 'helper', 'customer', 'rider', 'elsewhere']) assert(P[w].got.length === 0, `${w} heard it`);
});

check('a routine row sends only { refresh: true }', async () => {
  await reset();
  await notes.createNotification({ userIds: P.counter.id, title: 'Routine', body: 'secret', type: 'production', data: { taskId: 1 } });
  await wait(300);
  assert(JSON.stringify(P.counter.got) === '[{"refresh":true}]', JSON.stringify(P.counter.got));
  const [r] = await own(P.counter);
  assert(r.priority === 'normal' && r.alert_key === null, JSON.stringify(r));
});

check('reading one clears every row with that key and tells each person', async () => {
  await reset();
  const key = await urgent('late');
  const other = await urgent('late');
  await wait(250);
  Object.values(P).forEach((u) => { u.got = []; });
  const mine = (await rowsFor(key)).find((r) => Number(r.user_id) === P.counter.id);
  const res = await api('PUT', `/${mine.id}/read`, P.counter);
  assert(res.status === 200 && res.body.success, `got ${res.status}`);
  await wait(300);
  assert((await rowsFor(key)).every((r) => Number(r.is_read) === 1), 'a row with the key is still unread');
  assert((await rowsFor(other)).every((r) => Number(r.is_read) === 0), 'a row with another key was cleared');
  for (const w of ['owner', 'manager', 'employee', 'counter', 'creator']) {
    assert(JSON.stringify(P[w].got) === JSON.stringify([{ cleared: key }]), `${w} heard ${JSON.stringify(P[w].got)}`);
  }
  for (const w of ['florist', 'helper', 'customer', 'rider', 'elsewhere']) assert(P[w].got.length === 0, `${w} heard it`);
  assert((await api('PUT', `/${mine.id}/read`, P.counter)).status === 200, 'reading it again should still say yes');
});

check('a person who already read the row can still clear it for the shop', async () => {
  await reset();
  const key = await urgent('failed');
  assert((await api('PUT', '/read-all', P.counter)).status === 200, 'read-all failed');
  assert((await rowsFor(key)).some((r) => Number(r.is_read) === 0), 'read-all cleared other people');
  const mine = (await rowsFor(key)).find((r) => Number(r.user_id) === P.counter.id);
  await api('PUT', `/${mine.id}/read`, P.counter);
  assert((await rowsFor(key)).every((r) => Number(r.is_read) === 1), 'still unread for the shop');
});

check('two people answering at once both get a yes', async () => {
  await reset();
  const key = await urgent('new_order');
  const rows = await rowsFor(key);
  const row = (u) => rows.find((r) => Number(r.user_id) === u.id).id;
  const out = await Promise.all([P.counter, P.manager, P.owner, P.employee].map((u) => api('PUT', `/${row(u)}/read`, u)));
  assert(out.every((r) => r.status === 200), out.map((r) => r.status).join(','));
  assert((await rowsFor(key)).every((r) => Number(r.is_read) === 1), 'not all read');
});

check('a personal assigned alert is one row, heard and cleared by that rider', async () => {
  await reset();
  const key = riderKey(await urgent('assigned', { userIds: [P.rider.id] }), P.rider);
  const rows = await rowsFor(key);
  assert(rows.length === 1 && Number(rows[0].user_id) === P.rider.id && rows[0].type === 'delivery', JSON.stringify(rows));
  await wait(250);
  assert(P.rider.got.length === 1 && P.counter.got.length === 0, 'wrong people heard it');
  await api('PUT', `/${rows[0].id}/read`, P.rider);
  await wait(250);
  assert(Number((await rowsFor(key))[0].is_read) === 1, 'not read');
  assert(JSON.stringify(P.rider.got[1]) === JSON.stringify({ cleared: key }), JSON.stringify(P.rider.got));
});

check('named people who are a helper, florist, customer or inactive are skipped', async () => {
  const rows = await rowsFor(riderKey(await urgent('assigned', { userIds: [P.helper.id, P.florist.id, P.customer.id, P.gone.id, P.rider.id, P.rider.id] }), P.rider));
  assert(ids(rows).join(',') === String(P.rider.id), ids(rows).join(','));
});

check('an assigned key always names the delivery and the rider', async () => {
  const base = await urgent('assigned', { userIds: [P.rider.id, P.counter.id] });
  assert((await rowsFor(base)).length === 0, 'the key has no rider in it');
  assert(ids(await rowsFor(riderKey(base, P.rider))).join() === String(P.rider.id), 'rider row');
  assert(ids(await rowsFor(riderKey(base, P.counter))).join() === String(P.counter.id), 'second row');
  const id = freshId('assigned');
  await alerts.notifyUrgent({ event: 'assigned', id: `${id}:${P.rider.id}`, userIds: [P.rider.id], title: 'x', body: 'x' });
  await alerts.notifyUrgent({ event: 'assigned', id, locationId: TEST_LOCATION_ID, title: 'x', body: 'x' });
  const db = await getDb();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE alert_key LIKE ?").get(`assigned:${id}%`);
  assert(Number(n.n) === 0, 'a badly formed assigned alert was saved');
});

check('read-all and a tap at the same moment cannot block each other', async () => {
  for (let i = 0; i < 8; i++) {
    await reset();
    const keys = [await urgent('late'), await urgent('late'), await urgent('failed')];
    const rows = (await Promise.all(keys.map(rowsFor))).flat();
    const out = await Promise.all([
      ...[P.counter, P.manager, P.owner].map((u) => api('PUT', '/read-all', u)),
      ...rows.filter((r) => Number(r.user_id) === P.employee.id).map((r) => api('PUT', `/${r.id}/read`, P.employee)),
    ]);
    assert(out.every((r) => r.status === 200), out.map((r) => r.status).join());
  }
});

check('another person cannot clear a key they have no row for', async () => {
  await reset();
  const key = await urgent('late');
  const [row] = await rowsFor(key);
  for (const u of [P.rider, P.elsewhere, P.florist, P.customer]) {
    assert((await api('PUT', `/${row.id}/read`, u)).status === 404, `${u.label} was not refused`);
  }
  assert((await rowsFor(key)).every((r) => Number(r.is_read) === 0), 'a refused tap cleared a row');
  for (const id of ['abc', '99999999999', '0']) assert((await api('PUT', `/${id}/read`, P.counter)).status === 404, `id ${id}`);
  assert((await api('PUT', `/${row.id}/read`, P.helper)).status === 403, 'helper was not refused');
});

check('a row with no key is cleared for its owner only', async () => {
  await reset();
  await notes.createNotification({ userIds: [P.counter.id, P.manager.id], title: 'Routine', body: 'x' });
  const [a] = await own(P.counter);
  assert((await api('PUT', `/${a.id}/read`, P.manager)).status === 404, 'manager read the row of another person');
  assert((await api('PUT', `/${a.id}/read`, P.counter)).status === 200, 'own row refused');
  assert(Number((await own(P.counter))[0].is_read) === 1 && Number((await own(P.manager))[0].is_read) === 0, 'wrong rows');
});

check('a normal row that carries a key is not cleared shop-wide', async () => {
  await reset();
  const key = `late:${freshId('late')}`;
  await notes.createNotification({ userIds: [P.counter.id, P.manager.id], title: 'R', body: 'x', alertKey: key });
  const [a] = await own(P.counter);
  await api('PUT', `/${a.id}/read`, P.counter);
  assert(Number((await own(P.manager))[0].is_read) === 0, 'cleared');
});

check('unread-count is urgent-only for owner, manager, employee, counter and rider, all unread for others', async () => {
  await reset();
  const everyone = ['owner', 'manager', 'employee', 'counter', 'rider', 'florist', 'customer'];
  await notes.createNotification({ userIds: everyone.map((w) => P[w].id), title: 'Routine', body: 'x' });
  await notes.createNotification({ userIds: everyone.map((w) => P[w].id), title: 'Urgent', body: 'x', priority: 'urgent' });
  for (const w of ['owner', 'manager', 'employee', 'counter', 'rider']) { const n = await count(P[w]); assert(n === 1, `${w} count ${JSON.stringify(n)}`); }
  for (const w of ['florist', 'customer']) { const n = await count(P[w]); assert(n === 2, `${w} count ${JSON.stringify(n)}`); }
});

check('the list is unread urgent first, then newest', async () => {
  await reset();
  const db = await getDb();
  const add = async (title, priority, read, at) => db.prepare('INSERT INTO notifications (user_id, title, body, type, data, priority, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(P.counter.id, title, 'b', 'general', '{"a":1}', priority, read, at);
  await add('urgent old', 'urgent', 0, '2026-01-01 10:00:00');
  await add('normal mid', 'normal', 0, '2026-01-02 10:00:00');
  await add('urgent read', 'urgent', 1, '2026-01-03 10:00:00');
  await add('normal new', 'normal', 0, '2026-01-04 10:00:00');
  await add('urgent new', 'urgent', 0, '2026-01-01 11:00:00');
  const list = (await api('GET', '?limit=100', P.counter)).body.data;
  const titles = list.notifications.map((n) => n.title).join('|');
  assert(titles === 'urgent new|urgent old|normal new|urgent read|normal mid', titles);
  assert(list.notifications.every((n) => n.data === '{"a":1}'), 'data is not the same object string');
  assert(Number(list.unread_count) === 4, `unread_count ${list.unread_count}`);
  const p2 = (await api('GET', '?limit=2&offset=2', P.counter)).body.data.notifications.map((n) => n.title).join('|');
  assert(p2 === 'normal new|urgent read', p2);
});

check('data is always an object string, whatever is stored', async () => {
  await reset();
  const db = await getDb();
  for (const v of [null, '', 'not json', '[1]', '"{\\"a\\":2}"']) {
    await db.prepare("INSERT INTO notifications (user_id, title, body, type, data) VALUES (?, 't', 'b', 'general', ?)").run(P.counter.id, v);
  }
  const list = (await api('GET', '', P.counter)).body.data.notifications;
  for (const n of list) { const o = JSON.parse(n.data); assert(o && typeof o === 'object' && !Array.isArray(o), `data ${n.data}`); }
  const { parseData } = alerts;
  assert(parseData({ a: 1 }).a === 1 && parseData('{"a":1}').a === 1 && parseData('"{\\"a\\":2}"').a === 2, 'parseData');
  for (const v of [null, undefined, '', 'x', '[1]', [1], 5]) assert(JSON.stringify(parseData(v)) === '{}', `parseData(${JSON.stringify(v)})`);
});

check('read-all?priority=normal leaves urgent unread; plain read-all clears only the caller', async () => {
  await reset();
  const key = await urgent('late');
  await notes.createNotification({ userIds: [P.counter.id, P.manager.id], title: 'Routine', body: 'x' });
  assert((await api('PUT', '/read-all?priority=bogus', P.counter)).status === 400, 'unknown priority accepted');
  assert((await api('PUT', '/read-all?priority=normal', P.counter)).status === 200, 'refused');
  let mine = await own(P.counter);
  assert(mine.filter((r) => Number(r.is_read) === 0).map((r) => r.priority).join() === 'urgent', 'wrong rows left');
  await wait(250);
  P.counter.got = []; P.manager.got = [];
  assert((await api('PUT', '/read-all', P.counter)).status === 200, 'refused');
  mine = await own(P.counter);
  assert(mine.every((r) => Number(r.is_read) === 1), 'own rows left unread');
  assert((await own(P.manager)).every((r) => Number(r.is_read) === 0), 'rows of another person were cleared');
  await wait(250);
  assert(P.counter.got.some((m) => m.cleared === key), `own devices heard ${JSON.stringify(P.counter.got)}`);
  assert(P.manager.got.length === 0, 'another person heard it');
});

check('insertNotifications works in a money transaction, sends nothing itself and returns the rows', async () => {
  await reset();
  const { withMoneyTx } = require('../config/database-async');
  const out = await withMoneyTx((tx) => notes.insertNotifications(tx, [P.counter.id, P.manager.id], { title: 'T', body: 'b', type: 'bill_spares', data: { x: 1 } }));
  const [c] = await own(P.counter); const [m] = await own(P.manager);
  assert(JSON.stringify(out) === JSON.stringify([{ id: c.id, userId: P.counter.id }, { id: m.id, userId: P.manager.id }]), JSON.stringify(out));
  await wait(250);
  assert(P.counter.got.length === 0, 'it sent a message');
  await assertRejects(withMoneyTx(async (tx) => { await notes.insertNotifications(tx, P.counter.id, { title: 'T2', body: 'b' }); throw new Error('roll back'); }));
  assert((await own(P.counter)).length === 1, 'a rolled-back row stayed');
});
async function assertRejects(p) { let threw = false; try { await p; } catch { threw = true; } assert(threw, 'should have thrown'); }

check('a message that cannot be sent, or a row that cannot be written, never throws', async () => {
  await reset();
  live.setIo({ to() { throw new Error('test: socket layer is down'); } });
  try {
    const key = await urgent('late');
    const mine = (await rowsFor(key)).find((r) => Number(r.user_id) === P.counter.id);
    assert(mine, 'row missing');
    assert((await api('PUT', `/${mine.id}/read`, P.counter)).status === 200, 'the read failed');
    assert((await api('PUT', '/read-all', P.counter)).status === 200, 'read-all failed');
  } finally { live.setIo(io); }
  const before = (await own(P.counter)).length;
  await notes.createNotification({ userIds: [P.counter.id, P.manager.id], title: null, body: 'x' }); // title is NOT NULL
  assert((await own(P.counter)).length === before, 'a bad row was written');
  await notes.notifyByRole({ roles: [], title: 'x', body: 'x' });
  await alerts.notifyUrgent({});
  await alerts.notifyUrgent();
  await alerts.notifyUrgent({ event: 'bogus', id: 1, locationId: TEST_LOCATION_ID, title: 'x', body: 'x' });
  assert((await rowsFor('bogus:1')).length === 0, 'an unknown event was stored');
});

check('routine calls push nothing to staff; urgent calls and customers are pushed (stubbed)', async () => {
  const db = await getDb();
  for (const u of [P.counter, P.customer, P.gone]) {
    await db.prepare("INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, 'expo')").run(u.id, `ExponentPushToken[alert-test-${u.label}]`);
  }
  const key = `late:${freshId('late')}`;
  const r = spawnSync(process.execPath, [__filename, '--push-child'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, DISABLE_PUSH: '', ALERT_TEST: JSON.stringify({ c: P.counter.id, u: P.customer.id, g: P.gone.id, key }) },
  });
  assert(r.status === 0, `child: ${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
  assert(out.routine === '', `routine pushed to ${out.routine}`);
  assert(out.routineCustomer === 'customer', `routine customer: ${out.routineCustomer}`);
  assert(out.urgent === 'counter', `urgent: ${out.urgent}`);
  assert(out.noPush === '', `push: false pushed to ${out.noPush}`);
  assert(out.direct === '', `pushToUsers from the spares reminder pushed to ${out.direct}`);
});

async function pushChild() {
  assertLocalTarget();
  const { c, u, g, key } = JSON.parse(process.env.ALERT_TEST);
  const N = require('../routes/notifications');
  const A = require('../utils/alerts');
  const take = async () => { await wait(200); return pushed.splice(0).flatMap((p) => p.messages.map((m) => /alert-test-(\w+)/.exec(m.to)[1])).sort().join(','); };
  const out = {};
  await N.createNotification({ userIds: [c, g], title: 'r', body: 'r' }); out.routine = await take();
  await N.createNotification({ userIds: [c, u], title: 'r', body: 'r' }); out.routineCustomer = await take();
  await N.createNotification({ userIds: [c, g], title: 'u', body: 'u', priority: 'urgent' }); out.urgent = await take();
  const [event, id] = key.split(':');
  await A.notifyUrgent({ event, id, userIds: [c], title: 'u', body: 'u', push: false }); out.noPush = await take();
  await N.pushToUsers(await getDb(), [c], { title: 'r', body: 'r' }); out.direct = await take();
  console.log(`RESULT ${JSON.stringify(out)}`);
  process.exit(0);
}

async function main() {
  assertLocalTarget();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await cleanup(); process.exit(130); });
  let pass = 0; let fail = 0;
  try {
    await setup();
    for (const { name, fn } of checks) {
      try { await fn(); console.log(`PASS ${name}`); pass++; } catch (err) { console.log(`FAIL ${name}\n   ${err.message}`); fail++; }
    }
  } finally { await cleanup(); }
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail > 0 || pass === 0 ? 1 : 0);
}

(PUSH_CHILD ? pushChild() : main()).catch(async (err) => { console.error(err); if (!PUSH_CHILD) await cleanup(); process.exit(1); });
