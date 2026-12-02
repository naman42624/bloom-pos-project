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
const DETAIL_CHILD = process.argv[2] === '--push-detail';
const PUSH_CHILD = process.argv[2] === '--push-child' || DETAIL_CHILD;
const pushed = [];
const expo = { calls: [], mode: 'ok' };
if (PUSH_CHILD) {
  // Before any server module is loaded: nothing here can reach exp.host.
  delete process.env.DISABLE_PUSH;
  global.fetch = DETAIL_CHILD ? async (url, opts) => {
    const body = JSON.parse(opts.body);
    expo.calls.push({ url: String(url), body });
    if (expo.mode === 'throw') throw new Error('test: network is down');
    if (expo.mode === 'html') return { ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } };
    const refused = (errors, status = 400) => ({ ok: false, status, json: async () => ({ errors }) });
    if (expo.mode === 'html502') return { ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } };
    if (expo.mode === 'refuse') return refused([{ code: 'SOME_REFUSAL', message: 'no' }]);
    if (expo.mode === 'refuseMessage') return refused([{ message: 'bad ExponentPushToken[pd-secret] here' }], 429);
    if (expo.mode === 'refuseOdd') return refused([null], 500);
    if (expo.mode === 'projects' && String(url).endsWith('/send') && expo.details !== undefined) {
      const details = expo.details; expo.details = undefined;
      return refused([{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', message: 'many', details }]);
    }
    if (expo.mode === 'projects' && String(url).endsWith('/send') && expo.refuseAgain && expo.refuseAgain.test(body[0].to)) {
      return refused([{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', message: 'many', details: { '@a/z': body.map((m) => m.to) } }]);
    }
    if (String(url).endsWith('/send')) {
      return { ok: true, json: async () => ({ data: body.map((m) => (/pd-bad/.test(m.to)
        ? { status: 'error', message: 'rate', details: { error: 'MessageRateExceeded' } }
        : /pd-rcptgone/.test(m.to) ? { status: 'ok', id: `T:${m.to}` }
          : /pd-gone/.test(m.to) ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }
            : { status: 'ok', id: `T:${m.to}` })) }) };
    }
    return { ok: true, json: async () => ({ data: Object.fromEntries(body.ids.map((id) => [id, /pd-rcptgone/.test(id)
      ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' }])) }) };
  } : async (url, opts) => {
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
const created = { userIds: [], keys: [], saleIds: [], requestIds: [], productIds: [], recurringIds: [] };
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
  for (const id of st.saleIds || []) {
    const ds = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').all(id);
    for (const d of ds) {
      await db.prepare("DELETE FROM notifications WHERE alert_key IN (?, ?) OR alert_key LIKE ?").run(`late:${d.id}`, `failed:${d.id}`, `assigned:${d.id}:%`);
    }
    await db.prepare('DELETE FROM notifications WHERE alert_key = ?').run(`new_order:${id}`);
    await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'sale' AND entity_id = ?").run(id);
    for (const t of ['production_logs', 'production_tasks', 'payments', 'pre_orders', 'pickup_load_checks', 'sale_items', 'deliveries']) {
      await db.prepare(`DELETE FROM ${t} WHERE sale_id = ?`).run(id);
    }
    await db.prepare('UPDATE order_requests SET created_sale_id = NULL WHERE created_sale_id = ?').run(id);
    await db.prepare('DELETE FROM sales WHERE id = ?').run(id);
  }
  for (const id of st.requestIds || []) {
    await db.prepare('DELETE FROM notifications WHERE alert_key = ?').run(`order_request:${id}`);
    await db.prepare('DELETE FROM order_requests WHERE id = ?').run(id);
  }
  for (const id of st.recurringIds || []) await db.prepare('DELETE FROM recurring_orders WHERE id = ?').run(id);
  for (const id of st.productIds || []) {
    await db.prepare('DELETE FROM product_stock WHERE product_id = ?').run(id);
    await db.prepare('DELETE FROM products WHERE id = ?').run(id);
  }
  for (const k of st.keys || []) await db.prepare('DELETE FROM notifications WHERE alert_key = ?').run(k);
  for (const id of st.userIds || []) {
    for (const t of ['notifications', 'push_tokens', 'user_locations', 'customer_addresses']) {
      await db.prepare(`DELETE FROM ${t} WHERE ${t === 'customer_addresses' ? 'customer_id' : 'user_id'} = ?`).run(id);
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
  user.sock = s;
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
  for (const [at, file] of [['/api/sales', 'sales'], ['/api/deliveries', 'deliveries'], ['/api/production', 'production'],
    ['/api/order-request', 'order-request-public'], ['/api/order-requests', 'order-requests']]) app.use(at, require(`../routes/${file}`));
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ success: false, message: err.message }));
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
  P.rider2 = await makeUser('rider2', 'delivery_partner');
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
  const logs = await quiet(async () => {
    await alerts.notifyUrgent({ event: 'assigned', id: `${id}:${P.rider.id}`, userIds: [P.rider.id], title: 'x', body: 'x' });
    await alerts.notifyUrgent({ event: 'assigned', id, locationId: TEST_LOCATION_ID, title: 'x', body: 'x' });
  });
  assert(logs.length === 2, `expected two refusals logged: ${logs.length}`);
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

check('the list can be asked for urgent rows only; any other value is ignored', async () => {
  await reset();
  const db = await getDb();
  await urgent('late');
  await notes.createNotification({ userIds: [P.counter.id], title: 'Routine', body: 'x' });
  await notes.createNotification({ userIds: [P.counter.id], title: 'Read', body: 'x', priority: 'urgent' });
  await db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND title = 'Read'").run(P.counter.id);
  const ask = async (q) => (await api('GET', q, P.counter)).body.data;
  const all = await ask('?unread_only=1&limit=100');
  const only = await ask('?unread_only=1&limit=100&priority=urgent');
  assert(all.notifications.length === 2 && only.notifications.length === 1 && only.notifications[0].priority === 'urgent', `rows ${all.notifications.length} ${only.notifications.length}`);
  assert((await ask('?priority=urgent')).notifications.length === 2, 'read urgent rows need unread_only to go');
  assert(Number(only.unread_count) === 2 && only.urgent_alert_sound === all.urgent_alert_sound, 'the rest of the answer changed');
  assert(Object.keys(only).join() === Object.keys(all).join(), 'answer shape');
  for (const q of ['normal', 'URGENT', '', 'bogus', 'urgent&priority=urgent', "'"]) {
    assert((await ask(`?unread_only=1&priority=${encodeURIComponent(q).replace('%26', '&').replace('%3D', '=')}`)).notifications.length === 2, `priority=${q} filtered`);
  }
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
  const logs = await quiet(async () => {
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
  assert(logs.some((l) => /socket layer is down/.test(l)) && logs.some((l) => /not sent, event bogus/.test(l)), `expected errors were not logged: ${logs.length}`);
});

// ─── The events ──────────────────────────────────────────────
async function http_(method, url, user, body) {
  const res = await fetch(`${base}/api${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${user.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = { status: res.status, body: await res.json().catch(() => null) };
  // The response is out; now let the alert work finish. Runs as its own job.
  await alerts.inBackground(() => {});
  return out;
}
const must = async (method, url, user, body) => {
  const r = await http_(method, url, user, body);
  assert(r.status >= 200 && r.status < 300, `${method} ${url}: ${r.status} ${r.body && r.body.message}`);
  return r.body;
};
async function order(type, user = P.creator, extra = {}) {
  const r = await must('POST', '/sales', user, {
    location_id: TEST_LOCATION_ID, order_type: type, customer_id: P.customer.id, customer_name: 'Asha',
    items: [{ product_name: 'Alert bunch', quantity: 1, unit_price: 1250, tax_rate: 0 }],
    ...(type === 'delivery' ? { delivery_address: '12 Rose Lane', scheduled_date: '2031-05-10', scheduled_time: '18:30' } : {}),
    ...(type === 'pre_order' ? { scheduled_date: '2031-05-10' } : {}), ...extra,
  });
  created.saleIds.push(r.data.id); saveJournal();
  const d = await (await getDb()).prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(r.data.id);
  return { id: r.data.id, no: r.data.sale_number, total: r.data.grand_total, d: d && d.id };
}
// Runs fn with console.error held back; returns what it logged.
async function quiet(fn) {
  const was = console.error; const logs = [];
  console.error = (...a) => { logs.push(a.join(' ')); };
  try { await fn(); } finally { console.error = was; }
  return logs;
}
const sql = async (q, ...a) => (await getDb()).prepare(q).run(...a);
const one = async (q, ...a) => (await getDb()).prepare(q).get(...a);
const unread = async (key) => (await rowsFor(key)).filter((r) => Number(r.is_read) === 0);
const isOn = async (key) => (await unread(key)).length > 0;
const at = (o, date, time, status = 'pending') => sql('UPDATE deliveries SET scheduled_date = ?, scheduled_time = ?, status = ?, late_alerted_at = NULL WHERE id = ?', date, time, status, o.d);
const NOON = { date: '2031-05-10', time: '12:00:00' };
const late = () => require('../utils/late-deliveries');
const sweep = (now = NOON) => late().runLateSweep({ locationId: TEST_LOCATION_ID, now });
// A delivery that is late at NOON, with its alert raised.
async function lateOrder() {
  const o = await order('delivery');
  await at(o, '2031-05-10', '11:30');
  await sweep();
  assert(await isOn(`late:${o.d}`), 'the late alert was not raised');
  return o;
}
// A delivery out with the rider.
async function outWith(rider) {
  const o = await order('delivery');
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: rider.id });
  await sql("UPDATE sales SET status = 'ready' WHERE id = ?", o.id);
  await must('PUT', `/deliveries/${o.d}/pickup`, rider);
  return o;
}
async function failedOrder() {
  const o = await outWith(P.rider);
  await must('PUT', `/deliveries/${o.d}/fail`, P.rider, { failure_reason: 'Nobody home' });
  return o;
}
async function product() {
  const r = await sql("INSERT INTO products (name, sku, category, type, selling_price, is_active) VALUES (?, ?, 'other', 'standard', 100, 1)", 'Alert test product', `ALERT-${RUN}-${++seq}`);
  created.productIds.push(Number(r.lastInsertRowid)); saveJournal();
  return Number(r.lastInsertRowid);
}

check('a delivery, pickup or pre-order alerts the shop, minus its creator', async () => {
  for (const [type, word] of [['delivery', 'Delivery'], ['pickup', 'Pickup'], ['pre_order', 'Pre-order']]) {
    await reset();
    const o = await order(type);
    const rows = await rowsFor(`new_order:${o.id}`);
    const got = ids(rows);
    for (const w of ['owner', 'manager', 'employee', 'counter']) assert(got.includes(P[w].id), `${type}: ${w} missed it`);
    for (const w of ['creator', 'florist', 'helper', 'customer', 'rider', 'elsewhere']) assert(!got.includes(P[w].id), `${type}: ${w} got it`);
    const r = rows[0];
    assert(r.title === 'New order' && r.body === `${o.no} — ${word} · ₹1,250 · Asha`, `${r.title} / ${r.body}`);
    assert(JSON.stringify(alerts.parseData(r.data)) === JSON.stringify({ saleId: o.id, screen: 'SaleDetail' }), r.data);
    assert(r.priority === 'urgent' && r.type === 'new_order', r.type);
  }
});

check('an order made by the owner alerts the others, not that owner', async () => {
  const o = await order('pickup', P.owner);
  const got = ids(await rowsFor(`new_order:${o.id}`));
  assert(got.includes(P.creator.id) && !got.includes(P.owner.id), 'wrong people');
});

check('a walk-in, a quick sale and a helper sale alert nobody', async () => {
  const pid = await product();
  const w = await order('walk_in');
  const h = await must('POST', '/sales', P.helper, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', client_ref: `alert-${RUN}-helper-ref`,
    items: [{ product_id: pid, quantity: 1, unit_price: 100 }], payments: [{ method: 'upi', amount: 100 }],
  });
  created.saleIds.push(h.data.id); saveJournal();
  const q = await must('POST', '/sales', P.creator, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in', entry_mode: 'quick',
    items: [{ product_name: 'Quick', quantity: 1, unit_price: 50 }], payments: [{ method: 'upi', amount: 50 }],
  });
  created.saleIds.push(q.data.id); saveJournal();
  assert((await one('SELECT entry_mode FROM sales WHERE id = ?', q.data.id)).entry_mode === 'quick', 'not a quick sale');
  for (const id of [w.id, h.data.id, q.data.id]) assert((await rowsFor(`new_order:${id}`)).length === 0, `sale ${id} alerted`);
});

check('a repeat order alerts the whole shop; a repeat walk-in alerts nobody', async () => {
  const { processRecurringOrders } = require('../routes/recurring-orders');
  const made = [];
  for (const type of ['delivery', 'walk_in']) {
    const r = await sql(`INSERT INTO recurring_orders (customer_id, location_id, order_type, frequency, delivery_address, items, next_run_date, created_by)
      VALUES (?, ?, ?, 'daily', '9 Lily Road', ?, '2000-01-01', ?)`, P.customer.id, TEST_LOCATION_ID, type,
    '[{"product_name":"Repeat bunch","quantity":1,"unit_price":500,"tax_rate":0}]', P.creator.id).catch(async (e) => { if (type === 'walk_in') return null; throw e; });
    if (!r) continue;
    const id = Number(r.lastInsertRowid);
    created.recurringIds.push(id); saveJournal();
    await processRecurringOrders({ onlyIds: [id] });
    await alerts.inBackground(() => {});
    const s = await one('SELECT id, sale_number FROM sales WHERE customer_id = ? AND source = ? ORDER BY id DESC LIMIT 1', P.customer.id, 'recurring');
    created.saleIds.push(s.id); saveJournal();
    made.push({ type, ...s });
  }
  const d = made[0];
  const rows = await rowsFor(`new_order:${d.id}`);
  for (const w of ['owner', 'manager', 'employee', 'counter', 'creator']) assert(ids(rows).includes(P[w].id), `${w} missed it`);
  assert(rows[0].title === 'New order' && rows[0].body === `${d.sale_number} — Delivery · ₹500 · AlertTest customer`, rows[0].body);
  assert(made.length === 2 && made[1].type === 'walk_in' && made[1].id, 'the repeat walk-in was not made');
  assert((await rowsFor(`new_order:${made[1].id}`)).length === 0, 'a repeat walk-in alerted');
});

check('cancelling, finishing or deleting an order clears its new-order alert', async () => {
  const a = await order('delivery');
  assert(await isOn(`new_order:${a.id}`), 'not raised');
  await must('PUT', `/sales/${a.id}/cancel`, P.counter);
  assert(!(await isOn(`new_order:${a.id}`)), 'cancel');
  const b = await order('pickup');
  await sql("UPDATE sales SET status = 'ready', is_credit_sale = 1 WHERE id = ?", b.id);
  await must('PUT', `/sales/${b.id}/status`, P.counter, { status: 'completed' });
  assert(!(await isOn(`new_order:${b.id}`)), 'completed');
  const c = await order('delivery');
  await at(c, '2031-05-10', '11:30'); await sweep();
  assert(await isOn(`late:${c.d}`), 'late not raised');
  await must('DELETE', `/sales/${c.id}`, P.owner);
  assert(!(await isOn(`new_order:${c.id}`)) && !(await isOn(`late:${c.d}`)), 'delete');
  await sql('DELETE FROM notifications WHERE alert_key = ?', `late:${c.d}`);
});

check('cancelling an order clears its late, failed and assigned alerts too', async () => {
  const o = await failedOrder();
  await alerts.notifyUrgent({ event: 'late', id: o.d, locationId: TEST_LOCATION_ID, title: 'x', body: 'x' });
  assert(await isOn(`failed:${o.d}`) && await isOn(`late:${o.d}`), 'not raised');
  await must('PUT', `/sales/${o.id}/cancel`, P.counter);
  for (const k of [`failed:${o.d}`, `late:${o.d}`, `new_order:${o.id}`, `assigned:${o.d}:${P.rider.id}`]) assert(!(await isOn(k)), k);
});

// Submits through the public form and returns the new request id.
async function request(body = {}) {
  const r = await must('POST', '/order-request/open', null, {
    requester_name: `Alert ${RUN}`, requester_phone: '9876500011', recipient_name: 'Meera', recipient_phone: '9876500012',
    order_type: 'pickup', requested_date: '2031-05-10', items: [{ custom: true, description: 'Roses', quantity: 1 }], ...body,
  });
  assert(r.data.status_url, 'no status page');
  const { id } = await one('SELECT id FROM order_requests WHERE requester_name = ? ORDER BY id DESC LIMIT 1', `Alert ${RUN}`);
  created.requestIds.push(id); saveJournal();
  return id;
}

check('three order requests in a row: three rows each, one chime', async () => {
  await reset();
  require('../utils/alert-events').resetRequestChime();
  const reqs = [await request(), await request(), await request()];
  await wait(300);
  for (const id of reqs) {
    const rows = await rowsFor(`order_request:${id}`);
    for (const w of ['owner', 'manager', 'employee', 'counter', 'elsewhere']) assert(ids(rows).includes(P[w].id), `${w} missed ${id}`);
    for (const w of ['florist', 'helper', 'customer', 'rider']) assert(!ids(rows).includes(P[w].id), `${w} got ${id}`);
    assert(rows[0].title === 'New order request' && rows[0].body === `Alert ${RUN} sent an order request`, rows[0].body);
    assert(JSON.stringify(alerts.parseData(rows[0].data)) === JSON.stringify({ requestId: id, screen: 'OrderRequests' }), rows[0].data);
  }
  assert(P.counter.got.map((m) => m.chime).join() === 'true,false,false', P.counter.got.map((m) => m.chime).join());
  assert(P.elsewhere.got.map((m) => m.chime).join() === 'true,false,false', 'other shop');
  const { requestChimeAllowed, resetRequestChime } = require('../utils/alert-events');
  resetRequestChime();
  assert(requestChimeAllowed(1000000) && !requestChimeAllowed(1000000 + 119999) && requestChimeAllowed(1000000 + 120000), 'window');
});

check('a request through a customer link names the customer', async () => {
  const token = `alerttest${RUN}`;
  await sql('UPDATE users SET order_request_token = ? WHERE id = ?', token, P.customer.id);
  const r = await must('POST', `/order-request/${token}`, null, {
    recipient_name: 'Meera', recipient_phone: '9876500012', order_type: 'pickup', requested_date: '2031-05-10', items: [{ custom: true, description: 'Roses', quantity: 1 }],
  });
  created.requestIds.push(r.data.id); saveJournal();
  assert((await rowsFor(`order_request:${r.data.id}`))[0].body === 'AlertTest customer sent an order request', 'body');
});

check('a declined or approved request clears its alert; the approved order alerts as new', async () => {
  const a = await request();
  assert(await isOn(`order_request:${a}`), 'not raised');
  await must('PUT', `/order-requests/${a}/decline`, P.counter, { reason: 'Shut' });
  assert(!(await isOn(`order_request:${a}`)), 'declined, still on');
  const b = await request();
  const o = await order('pickup', P.counter, { source_order_request_id: b });
  assert(!(await isOn(`order_request:${b}`)), 'approved, still on');
  const got = ids(await rowsFor(`new_order:${o.id}`));
  assert(got.includes(P.creator.id) && !got.includes(P.counter.id), 'new order people');
});

check('assigning tells the rider once; the same rider again says nothing', async () => {
  await reset();
  const o = await order('delivery');
  const key = `assigned:${o.d}:${P.rider.id}`;
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  const rows = await rowsFor(key);
  assert(rows.length === 1 && rows[0].title === 'New delivery for you' && rows[0].body === 'To 12 Rose Lane', JSON.stringify(rows));
  const data = alerts.parseData(rows[0].data);
  assert(data.deliveryId === o.d && data.screen === 'DeliveryDetail', rows[0].data);
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  await must('POST', '/deliveries/batch-assign', P.counter, { delivery_ids: [o.d], delivery_partner_id: P.rider.id });
  assert((await rowsFor(key)).length === 1, 'alerted twice');
  const two = await order('delivery');
  await Promise.all([1, 2, 3].map(() => must('PUT', `/deliveries/${two.d}/assign`, P.counter, { delivery_partner_id: P.rider.id })));
  assert((await rowsFor(`assigned:${two.d}:${P.rider.id}`)).length === 1, 'three taps at once alerted more than once');
});

check('giving it to another rider clears the first rider', async () => {
  const o = await order('delivery');
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider2.id });
  assert(!(await isOn(`assigned:${o.d}:${P.rider.id}`)) && await isOn(`assigned:${o.d}:${P.rider2.id}`), 'after assign');
  await must('POST', '/deliveries/batch-assign', P.counter, { delivery_ids: [o.d], delivery_partner_id: P.rider.id });
  assert(await isOn(`assigned:${o.d}:${P.rider.id}`) && !(await isOn(`assigned:${o.d}:${P.rider2.id}`)), 'after batch');
});

check('a batch: one alert each, one chime, none for skipped ids', async () => {
  await reset();
  const [a, b, done, mine] = [await order('delivery'), await order('delivery'), await order('delivery'), await order('delivery')];
  await sql("UPDATE deliveries SET status = 'delivered' WHERE id = ?", done.d);
  await must('PUT', `/deliveries/${mine.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  await sql('UPDATE deliveries SET late_alerted_at = NOW() WHERE id IN (?, ?)', a.d, mine.d);
  await wait(250); P.rider.got = [];
  const r = await must('POST', '/deliveries/batch-assign', P.counter, { delivery_ids: [a.d, b.d, done.d, mine.d, 99999999], delivery_partner_id: P.rider.id });
  assert(r.data.assigned === 3 && r.data.skipped === 2 && /^BATCH-/.test(r.data.batch_id) && r.data.partner_name, JSON.stringify(r.data));
  assert(r.message === `Assigned 3 deliveries to ${r.data.partner_name}. 2 skipped (invalid status).`, r.message);
  await wait(250);
  assert(P.rider.got.length === 2 && P.rider.got.filter((m) => m.chime).length === 1, JSON.stringify(P.rider.got));
  for (const o of [a, b]) assert((await rowsFor(`assigned:${o.d}:${P.rider.id}`)).length === 1, 'row');
  assert((await rowsFor(`assigned:${done.d}:${P.rider.id}`)).length === 0, 'a skipped id alerted');
  const row = await one('SELECT status, batch_id, failure_reason, late_alerted_at FROM deliveries WHERE id = ?', a.d);
  assert(row.status === 'assigned' && row.batch_id === r.data.batch_id && row.failure_reason === null && row.late_alerted_at === null, JSON.stringify(row));
});

check('picking up, delivering or cancelling clears the assigned and late alerts', async () => {
  const a = await lateOrder();
  await must('PUT', `/deliveries/${a.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  assert(await isOn(`late:${a.d}`), 'assigning is not the end of being late');
  await sql("UPDATE sales SET status = 'ready' WHERE id = ?", a.id);
  await must('PUT', `/deliveries/${a.d}/pickup`, P.rider);
  assert(!(await isOn(`late:${a.d}`)) && !(await isOn(`assigned:${a.d}:${P.rider.id}`)), 'picked up');
  await must('PUT', `/deliveries/${a.d}/deliver`, P.rider, {});
  assert(!(await isOn(`new_order:${a.id}`)), 'delivered');

  const b = await lateOrder();
  await must('PUT', `/deliveries/${b.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  await must('PUT', `/deliveries/${b.d}/cancel`, P.counter, {});
  assert(!(await isOn(`late:${b.d}`)) && !(await isOn(`assigned:${b.d}:${P.rider.id}`)), 'cancelled');
  assert(await isOn(`new_order:${b.id}`), 'the order itself is still open');
});

check('changing a delivery to pickup clears its alerts', async () => {
  const o = await lateOrder();
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  await must('PUT', `/sales/${o.id}/convert-type`, P.manager, { new_order_type: 'pickup' });
  assert(!(await isOn(`late:${o.d}`)) && !(await isOn(`assigned:${o.d}:${P.rider.id}`)), 'still on');
});

check('an order marked ready clears late, by each route that can do it', async () => {
  const a = await lateOrder();
  await sql("UPDATE sales SET status = 'preparing' WHERE id = ?", a.id);
  await sql("UPDATE production_tasks SET status = 'completed' WHERE sale_id = ?", a.id);
  await must('PUT', `/sales/${a.id}/status`, P.counter, { status: 'ready' });
  assert(!(await isOn(`late:${a.d}`)), 'status');

  const pid = await product();
  const withProduct = async () => {
    const o = await order('delivery', P.creator, { items: [{ product_id: pid, quantity: 1, unit_price: 100, tax_rate: 0 }] });
    await at(o, '2031-05-10', '11:30'); await sweep();
    assert(await isOn(`late:${o.d}`), 'not raised');
    return o;
  };
  const b = await withProduct();
  const t = await one('SELECT id FROM production_tasks WHERE sale_id = ?', b.id);
  await must('PUT', `/production/tasks/${t.id}/complete`, P.counter, {});
  assert(!(await isOn(`late:${b.d}`)), 'production task');

  const c = await withProduct();
  const item = await one('SELECT id FROM sale_items WHERE sale_id = ?', c.id);
  await sql('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, 5)', pid, TEST_LOCATION_ID)
    .catch(() => sql('UPDATE product_stock SET quantity = 5 WHERE product_id = ?', pid));
  await must('POST', `/sales/${c.id}/fulfill-from-stock`, P.counter, { sale_item_id: item.id });
  assert(!(await isOn(`late:${c.d}`)), 'fulfil from stock');
});

check('a pickup order marked ready then taken clears its alert', async () => {
  const o = await order('pickup');
  await must('PUT', `/deliveries/pickup/${o.id}/ready`, P.counter);
  assert(await isOn(`new_order:${o.id}`), 'ready is not finished');
  await sql('UPDATE sales SET is_credit_sale = 1 WHERE id = ?', o.id);
  await must('PUT', `/deliveries/pickup/${o.id}/picked-up`, P.manager, {});
  assert(!(await isOn(`new_order:${o.id}`)), 'picked up, still on');
});

check('a failed delivery alerts the shop, not the rider; sending it again clears it and tells the rider', async () => {
  await reset();
  const o = await failedOrder();
  const rows = await rowsFor(`failed:${o.d}`);
  for (const w of ['owner', 'manager', 'employee', 'counter', 'creator']) assert(ids(rows).includes(P[w].id), `${w} missed it`);
  assert(!ids(rows).includes(P.rider.id), 'the rider got it');
  assert(rows[0].title === 'Delivery failed' && rows[0].body === `${o.no}: Nobody home`, rows[0].body);
  assert(alerts.parseData(rows[0].data).screen === 'DeliveryDetail' && alerts.parseData(rows[0].data).deliveryId === o.d, rows[0].data);
  await sql('UPDATE deliveries SET late_alerted_at = NOW() WHERE id = ?', o.d);
  const key = `assigned:${o.d}:${P.rider.id}`;
  assert((await rowsFor(key)).length === 1 && !(await isOn(key)), 'before');
  await must('PUT', `/deliveries/${o.d}/reattempt`, P.counter);
  assert(!(await isOn(`failed:${o.d}`)), 'failed still on');
  assert((await unread(key)).length === 1, 'the rider was not told');
  assert((await one('SELECT late_alerted_at AS l FROM deliveries WHERE id = ?', o.d)).l === null, 'late_alerted_at kept');
});

check('a manager who marks it failed is not told; a failed delivery given to a new rider clears it', async () => {
  const o = await outWith(P.rider);
  await must('PUT', `/deliveries/${o.d}/fail`, P.manager, { failure_reason: 'Wrong address' });
  const got = ids(await rowsFor(`failed:${o.d}`));
  assert(!got.includes(P.manager.id) && got.includes(P.counter.id), 'people');
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider2.id });
  assert(!(await isOn(`failed:${o.d}`)), 'still on');
});

check('the sweep alerts a late delivery once', async () => {
  const o = await order('delivery');
  await at(o, '2031-05-10', '11:30');
  assert(await sweep() === 1, 'first sweep');
  assert(await sweep() === 0, 'second sweep');
  const rows = await rowsFor(`late:${o.d}`);
  for (const w of ['owner', 'manager', 'employee', 'counter', 'creator']) assert(ids(rows).filter((i) => i === P[w].id).length === 1, w);
  for (const w of ['florist', 'helper', 'customer', 'rider', 'elsewhere']) assert(!ids(rows).includes(P[w].id), w);
  assert(rows[0].title === 'Delivery is late' && rows[0].body === `${o.no} was due at 11:30 AM`, rows[0].body);
  assert(alerts.parseData(rows[0].data).deliveryId === o.d && alerts.parseData(rows[0].data).screen === 'DeliveryDetail', rows[0].data);
});

check('two sweeps at the same moment alert once', async () => {
  for (let i = 0; i < 3; i++) {
    const o = await order('delivery');
    await at(o, '2031-05-10', '11:00');
    const n = await Promise.all([1, 2, 3].map(() => late().sweepOnce({ locationId: TEST_LOCATION_ID, now: NOON })));
    assert(n.reduce((a, b) => a + b, 0) === 1, n.join());
    assert(ids(await rowsFor(`late:${o.d}`)).filter((x) => x === P.counter.id).length === 1, 'rows');
  }
});

check('the sweep skips old, untimed, badly timed, future and finished deliveries', async () => {
  const o = await order('delivery');
  const none = async (label, now = NOON) => { assert(await sweep(now) === 0 && !(await isOn(`late:${o.d}`)), label); };
  for (const t of ['09:00', '09:59', null, '', 'morning', '10:00 AM', '11:30 or later', '11:75', '10:5', '00', '12:30', '12:01']) {
    await at(o, '2031-05-10', t); await none(`time ${t}`);
  }
  await at(o, '2031-05-09', '11:30'); await none('yesterday');
  await at(o, '2031-05-09', null); await none('yesterday, no time');
  for (const st of ['picked_up', 'in_transit', 'failed', 'cancelled', 'delivered']) { await at(o, '2031-05-10', '11:30', st); await none(st); }
  await at(o, '2031-05-10', '11:30');
  for (const st of ['ready', 'completed', 'cancelled']) { await sql('UPDATE sales SET status = ? WHERE id = ?', st, o.id); await none(`sale ${st}`); }
});

check('the two-hour window works across midnight and at its edges', async () => {
  const o = await order('delivery');
  const at1 = async (date, time, now, want) => {
    await at(o, date, time);
    assert(await sweep(now) === want, `${date} ${time} at ${now.date} ${now.time}`);
  };
  await at1('2031-05-09', '23:30', { date: '2031-05-10', time: '00:30:00' }, 1);
  await at1('2031-05-09', '22:29', { date: '2031-05-10', time: '00:30:00' }, 0);
  await at1('2031-05-31', '23:30', { date: '2031-06-01', time: '00:15:00' }, 1);
  await at1('2031-05-10', '23:30', { date: '2031-05-10', time: '00:30:00' }, 0);
  await at1('2031-05-10', '00:00', { date: '2031-05-10', time: '00:00:30' }, 1);
  await at1('2031-05-10', '10:00:00', NOON, 1);
  await at1('2031-05-10', '12:00', NOON, 1);
});

check('reassigning lets a still-late delivery alert again, without a second unread row', async () => {
  const o = await lateOrder();
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  assert((await one('SELECT late_alerted_at AS l FROM deliveries WHERE id = ?', o.d)).l === null, 'not cleared');
  assert(await sweep() === 1, 'did not alert again');
  assert((await unread(`late:${o.d}`)).filter((r) => Number(r.user_id) === P.counter.id).length === 1, 'two unread rows');
});

check('the sweep timer: off with DISABLE_LATE_ALERTS=1, never keeps the process alive', async () => {
  const was = process.env.DISABLE_LATE_ALERTS;
  try {
    process.env.DISABLE_LATE_ALERTS = '1';
    assert(late().scheduleLateSweep() === null, 'still scheduled');
    delete process.env.DISABLE_LATE_ALERTS;
    const t = late().scheduleLateSweep();
    assert(t && t.hasRef() === false, 'holds the process');
    clearInterval(t);
  } finally { if (was === undefined) delete process.env.DISABLE_LATE_ALERTS; else process.env.DISABLE_LATE_ALERTS = was; }
});

// The at-risk query as it was before the late half moved out of the route.
async function oldAtRisk(locationId) {
  const { todayStr, nowTimeStr } = require('../utils/time');
  const today = todayStr(); const threshold = nowTimeStr();
  let q = `
      SELECT d.id as delivery_id, d.sale_id, d.scheduled_date, d.scheduled_time,
             d.status as delivery_status, d.delivery_address, d.customer_name, d.customer_phone,
             s.sale_number, s.status as order_status, s.order_type, s.grand_total,
             'delivery' as type
      FROM deliveries d
      LEFT JOIN sales s ON d.sale_id = s.id
      WHERE d.status IN ('pending', 'assigned')
        AND s.status NOT IN ('ready', 'completed', 'cancelled')
        AND d.scheduled_date IS NOT NULL
        AND (
          d.scheduled_date < ? OR
          (d.scheduled_date = ? AND d.scheduled_time IS NOT NULL AND d.scheduled_time <= ?)
        )`;
  const params = [today, today, threshold];
  if (locationId) { q += ' AND d.location_id = ?'; params.push(locationId); }
  q += `
      UNION ALL
      SELECT NULL as delivery_id, s2.id as sale_id, s2.scheduled_date, s2.scheduled_time,
             NULL as delivery_status, NULL as delivery_address, s2.customer_name, s2.customer_phone,
             s2.sale_number, s2.status as order_status, s2.order_type, s2.grand_total,
             'pickup' as type
      FROM sales s2
      WHERE s2.order_type = 'pickup'
        AND s2.pickup_status IN ('waiting')
        AND s2.status NOT IN ('ready', 'completed', 'cancelled')
        AND s2.scheduled_date IS NOT NULL
        AND (
          s2.scheduled_date < ? OR
          (s2.scheduled_date = ? AND s2.scheduled_time IS NOT NULL AND s2.scheduled_time <= ?)
        )`;
  params.push(today, today, threshold);
  if (locationId) { q += ' AND s2.location_id = ?'; params.push(locationId); }
  q += ' ORDER BY scheduled_date ASC, scheduled_time ASC';
  return (await getDb()).prepare(q).all(...params);
}

check('the at-risk list is the same as before: rows, fields and order', async () => {
  const o = await order('delivery'); await at(o, '2020-01-01', '10:00');
  const p = await order('pickup'); await sql("UPDATE sales SET scheduled_date = '2020-01-02', scheduled_time = '09:00' WHERE id = ?", p.id);
  for (const loc of [TEST_LOCATION_ID, null]) {
    const r = await must('GET', `/deliveries/at-risk${loc ? `?location_id=${loc}` : ''}`, P.counter);
    assert(r.data.some((x) => x.delivery_id === o.d) && r.data.some((x) => x.sale_id === p.id), 'rows missing');
    assert(JSON.stringify(r.data) === JSON.stringify(await oldAtRisk(loc)), `location ${loc} differs`);
  }
  assert((await must('GET', '/deliveries/at-risk?location_id=abc', P.counter)).data.length === 0, 'bad location');
});

check('alert trouble never fails the request, and later alerts still work', async () => {
  const badHub = { to() { throw new Error('test: socket layer is down'); } };
  let o; let p; let threw = false;
  const logs = await quiet(async () => {
    live.setIo(badHub);
    try { o = await order('delivery'); await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id }); } finally { live.setIo(io); }
    await alerts.inBackground(() => { throw new Error('test: job failed'); }).catch(() => { threw = true; });
    p = await order('pickup');
  });
  assert(await isOn(`new_order:${o.id}`), 'row missing');
  assert(!threw, 'a failed job rejected');
  assert(await isOn(`new_order:${p.id}`), 'the queue stopped');
  assert(logs.some((l) => /test: job failed/.test(l)), `the failure was not logged: ${logs.join(' | ')}`);
});

check('a stuck alert job is given up on after 30 s; later alerts still go out', async () => {
  assert(alerts.JOB_LIMIT_MS === 30000, `limit ${alerts.JOB_LIMIT_MS}`);
  let later = false;
  const logs = await quiet(async () => {
    await alerts.inBackground(() => new Promise(() => {}), 80);
    await alerts.inBackground(() => { later = true; });
  });
  assert(later, 'the job after the stuck one never ran');
  assert(logs.some((l) => /stuck/.test(l)), `not logged: ${logs.join(' | ')}`);
});

check('a late alert that could not be saved is retried by the next sweep', async () => {
  const o = await order('delivery');
  await at(o, '2031-05-10', '11:30');
  const real = notes.notifyByRole;
  notes.notifyByRole = async () => false;
  let n;
  try { await quiet(async () => { n = await sweep(); }); } finally { notes.notifyByRole = real; }
  assert(n === 0, `counted ${n}`);
  assert(!(await isOn(`late:${o.d}`)), 'a row exists');
  assert((await one('SELECT late_alerted_at AS l FROM deliveries WHERE id = ?', o.d)).l === null, 'the delivery was left marked as alerted');
  assert(await sweep() === 1 && await isOn(`late:${o.d}`), 'the next sweep did not alert');
  assert(await sweep() === 0, 'alerted twice');
});

check('the late sweep tells screens once per location it alerted', async () => {
  const a = await order('delivery'); const b = await order('delivery');
  await at(a, '2031-05-10', '11:30'); await at(b, '2031-05-10', '11:00');
  const seen = [];
  const on = (m) => seen.push(m);
  P.manager.sock.on('live:change', on);
  try {
    assert(await sweep() === 2, 'two were not alerted');
    await wait(250);
    assert(await sweep() === 0, 'repeat');
    await wait(250);
  } finally { P.manager.sock.off('live:change', on); }
  const mine = seen.filter((m) => m.locationId === TEST_LOCATION_ID && m.kinds.includes('delivery') && m.kinds.includes('order'));
  assert(mine.length === 1, `got ${JSON.stringify(seen)}`);
});

check('giving a late delivery to the same rider again does not alert again; another rider does', async () => {
  const o = await lateOrder();
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  assert(await sweep() === 1, 'the first assignment did not reset');
  const stamp = async () => (await one('SELECT late_alerted_at AS l FROM deliveries WHERE id = ?', o.d)).l;
  assert(await stamp() !== null, 'not stamped');
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider.id });
  assert(await stamp() !== null && await sweep() === 0, 'single re-assign alerted again');
  await must('POST', '/deliveries/batch-assign', P.counter, { delivery_ids: [o.d], delivery_partner_id: P.rider.id });
  assert(await stamp() !== null && await sweep() === 0, 'batch re-assign alerted again');
  await must('PUT', `/deliveries/${o.d}/assign`, P.counter, { delivery_partner_id: P.rider2.id });
  assert(await stamp() === null && await sweep() === 1, 'a different rider should be told it is late');
});

const tokenCall = (method, url, user, body) => fetch(`${base}/api/notifications/${url}`, { method, headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

check('a phone token belongs to one person: it moves, and two at once never error', async () => {
  const db = await getDb();
  const tok = `ExponentPushToken[reg-${RUN}]`;
  const other = `ExponentPushToken[reg2-${RUN}]`;
  const holders = async (t) => (await db.prepare('SELECT user_id FROM push_tokens WHERE token = ? ORDER BY user_id').all(t)).map((r) => Number(r.user_id));
  assert((await tokenCall('POST', 'register-token', P.counter, {})).status === 400, 'empty token accepted');
  assert((await tokenCall('POST', 'register-token', P.counter, { token: tok, platform: 'ios' })).status === 200, 'first');
  assert((await tokenCall('POST', 'register-token', P.counter, { token: tok })).status === 200, 'same person again');
  assert(JSON.stringify(await holders(tok)) === JSON.stringify([P.counter.id]), 'same person twice made two rows');
  assert((await tokenCall('POST', 'register-token', P.employee, { token: tok })).status === 200, 'moved');
  assert(JSON.stringify(await holders(tok)) === JSON.stringify([P.employee.id]), 'token stayed with the old person');
  const racers = [P.counter, P.manager, P.employee, P.creator, P.rider];
  for (let round = 0; round < 3; round++) {
    const out = await Promise.all(racers.map((u) => tokenCall('POST', 'register-token', u, { token: tok })));
    assert(out.every((r) => r.status === 200), `a call failed: ${JSON.stringify(out.map((r) => r.status))}`);
    assert((await holders(tok)).length === 1, `rows: ${(await holders(tok)).join()}`);
  }
  await tokenCall('POST', 'register-token', P.manager, { token: other });
  await tokenCall('DELETE', 'unregister-token', P.counter, { token: other });
  assert((await holders(other)).length === 1, 'someone else removed another person\'s token');
  await tokenCall('DELETE', 'unregister-token', P.manager, { token: other });
  assert((await holders(other)).length === 0, 'unregister with a token kept it');
  await tokenCall('POST', 'register-token', P.manager, { token: other });
  await tokenCall('DELETE', 'unregister-token', P.manager, {});
  assert((await holders(other)).length === 0, 'unregister without a token kept it');
  await db.prepare('DELETE FROM push_tokens WHERE token = ?').run(tok);
});

check('release-token takes a phone from everyone else; helpers may, and may not register or list', async () => {
  const db = await getDb();
  const tok = `ExponentPushToken[rel-${RUN}]`;
  const holders = async () => (await db.prepare('SELECT user_id FROM push_tokens WHERE token = ?').all(tok)).map((r) => Number(r.user_id));
  try {
    assert((await tokenCall('POST', 'register-token', P.counter, { token: tok })).status === 200, 'register');
    for (const bad of [undefined, '', 'nope', 5, ['x'], `ExponentPushToken[${'x'.repeat(400)}]`]) {
      assert((await tokenCall('POST', 'release-token', P.helper, { token: bad })).status === 400, `release accepted ${bad}`);
      assert((await tokenCall('POST', 'register-token', P.counter, { token: bad })).status === 400, `register accepted ${bad}`);
    }
    assert((await tokenCall('POST', 'release-token', { token: 'bad' }, { token: tok })).status === 401, 'no login');
    assert((await tokenCall('POST', 'release-token', P.counter, { token: tok })).status === 200 && (await holders()).join() === String(P.counter.id), 'the caller lost their own');
    const other = `ExponentPushToken[rel2-${RUN}]`;
    await tokenCall('POST', 'register-token', P.manager, { token: other });
    assert((await tokenCall('POST', 'release-token', P.helper, { token: tok })).status === 200, 'helper release');
    assert((await holders()).length === 0, 'still on the old person');
    assert((await tokenCall('POST', 'release-token', P.helper, { token: tok })).status === 200, 'again is fine');
    assert((await db.prepare('SELECT COUNT(*) AS n FROM push_tokens WHERE token = ?').get(other)).n == 1, 'another phone was touched');
    assert((await tokenCall('POST', 'register-token', P.helper, { token: tok })).status === 403, 'helper registered');
    assert((await api('GET', '', P.helper)).status === 403, 'helper listed');
  } finally {
    await db.prepare("DELETE FROM push_tokens WHERE token IN (?, ?)").run(tok, `ExponentPushToken[rel2-${RUN}]`);
  }
});

check('push: payload, batches, receipts, dead tokens and failures (stubbed)', async () => {
  const db = await getDb();
  for (const t of ['gone', 'rcptgone', 'gone-b', 'rcptgone-b', 'live', 'bad1', 'bad2', 'bad3']) {
    await db.prepare("INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, 'expo')").run(P.counter.id, `ExponentPushToken[pd-${t}]`);
  }
  await db.prepare("INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, 'expo')").run(P.rider.id, 'ExponentPushToken[pd-e2e]');
  const key = `late:${freshId('late')}`;
  const r = spawnSync(process.execPath, [__filename, '--push-detail'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, DISABLE_PUSH: '', PUSH_RECEIPT_DELAY_MS: '60', ALERT_TEST: JSON.stringify({ r: P.rider.id, key }) },
  });
  await db.prepare("DELETE FROM push_tokens WHERE token LIKE 'ExponentPushToken[pd-%'").run();
  assert(r.status === 0, `child: ${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
  assert(out.shape.length === 2 && out.shape[0].data.userId === 99 && out.shape[0].data.toUserId === 5, JSON.stringify(out.shape));
  const [u, n] = out.shape;
  assert(u.sound === 'default' && u.channelId === 'urgent' && u.priority === 'high' && u.title === 'T' && u.body === 'B', JSON.stringify(u));
  assert(u.data.notificationId === 7 && u.data.alert_key === 'late:1' && u.data.priority === 'urgent' && u.data.screen === 'X', JSON.stringify(u.data));
  assert(n.channelId === undefined && n.priority === undefined && n.sound === 'default', JSON.stringify(n));
  assert(n.data.priority === 'normal' && n.data.notificationId === 8 && n.data.alert_key === null, JSON.stringify(n.data));
  assert(JSON.stringify(out.bulk) === JSON.stringify([100, 100, 50]), `batches ${out.bulk}`);
  assert(out.bulkReceipts === 1, `receipt calls ${out.bulkReceipts}`);
  assert(out.skipped === 0, 'a non-Expo token was sent');
  assert(out.gone === false && out.live === true, `ticket pruning: gone present ${out.gone}, live present ${out.live}`);
  assert(out.rcptgoneBefore === true && out.rcptgoneAfter === false, `receipt pruning ${out.rcptgoneBefore} ${out.rcptgoneAfter}`);
  assert(out.badLogs === 1 && out.badKept === 3, `other errors: logged ${out.badLogs}, kept ${out.badKept}`);
  const said = (list, re) => list.filter((e) => re.test(e)).length;
  for (const k of ['refuse', 'rcptRefuse']) assert(out[k].length === 1 && said(out[k], /400.*SOME_REFUSAL/) === 1, `${k}: ${out[k]}`);
  assert(said(out.refuseMessage, /429.*bad/) === 1, `refuseMessage: ${out.refuseMessage}`);
  assert(said(out.refuseOdd, /500/) === 1, `refuseOdd: ${out.refuseOdd}`);
  assert(said(out.html502, /502/) === 1 && said(out.rcptHtml, /502/) === 1, `html: ${out.html502} ${out.rcptHtml}`);
  const pr = out.projects;
  assert(JSON.stringify(pr.sends.map((x) => x.map((t) => t.replace(/.*pd-|\]/g, '')))) === JSON.stringify([
    ['live', 'gone-b', 'a1', 'lost', 'rcptgone-b'], ['live', 'a1'], ['gone-b', 'rcptgone-b']]), `by project: ${JSON.stringify(pr.sends)}`);
  assert(pr.goneB === false && pr.rcptgoneB === false && pr.live === true, `projects pruning ${JSON.stringify(pr)}`);
  assert(pr.receiptIds === 3 && said(pr.logs, /(^|\D)1 .*no project/) === 1 && said(pr.logs, /PUSH_TOO_MANY/) === 1, `projects logs ${pr.logs} ${pr.receiptIds}`);
  assert(out.again.sends === 3 && said(out.again.logs, /PUSH_TOO_MANY/) === 2 && out.again.rest === true, `refused again ${JSON.stringify(out.again)}`);
  assert(out.malformed.every((m) => m.sends === 1 && m.logs === 2), `malformed ${JSON.stringify(out.malformed)}`);
  assert(out.leaks === 0, `${out.leaks} log lines carry a push token`);
  assert(out.throwOk === true && out.htmlOk === true, 'a failed call threw');
  assert(JSON.stringify(out.receiptBatches) === JSON.stringify([1000, 500]), `receipt batches ${out.receiptBatches}`);
  assert(out.disabled === 0, `DISABLE_PUSH=1 made ${out.disabled} calls`);
  assert(out.e2e && out.e2e.notificationId === out.e2e.rowId && out.e2e.userId === P.rider.id && out.e2e.alert_key === key && out.e2e.priority === 'urgent' && out.e2e.channelId === 'urgent', JSON.stringify(out.e2e));
});

check('routine calls push nothing to staff; urgent calls and customers are pushed (stubbed)', async () => {
  const db = await getDb();
  for (const u of [P.counter, P.customer, P.gone, P.rider]) {
    await db.prepare("INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, 'expo')").run(u.id, `ExponentPushToken[alert-test-${u.label}]`);
  }
  const key = `late:${freshId('late')}`;
  const batchIds = [freshId('assigned'), freshId('assigned')];
  for (const id of batchIds) riderKey(`assigned:${id}`, P.rider);
  const r = spawnSync(process.execPath, [__filename, '--push-child'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, DISABLE_PUSH: '', ALERT_TEST: JSON.stringify({ c: P.counter.id, u: P.customer.id, g: P.gone.id, r: P.rider.id, key, ids: batchIds }) },
  });
  assert(r.status === 0, `child: ${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
  assert(out.routine === '', `routine pushed to ${out.routine}`);
  assert(out.routineCustomer === 'customer', `routine customer: ${out.routineCustomer}`);
  assert(out.urgent === 'counter', `urgent: ${out.urgent}`);
  assert(out.noPush === '', `push: false pushed to ${out.noPush}`);
  assert(out.batch === `rider:2 deliveries:Deliveries:${batchIds.map((id) => `assigned:${id}:${P.rider.id}`).join(':')}`, `batch pushed ${out.batch}`);
  assert(out.single === 'rider:To 12 Rose Lane:DeliveryDetail', `single pushed ${out.single}`);
  assert(out.direct === '', `pushToUsers from the spares reminder pushed to ${out.direct}`);
});

async function pushChild() {
  assertLocalTarget();
  const { c, u, g, r, key, ids: dids } = JSON.parse(process.env.ALERT_TEST);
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
  const E = require('../utils/alert-events');
  const raw = async () => { await wait(200); return pushed.splice(0).flatMap((p) => p.messages.map((m) => `${/alert-test-(\w+)/.exec(m.to)[1]}:${m.body}:${m.data.screen}${(m.data.alert_keys || []).map((k) => `:${k}`).join('')}`)).join('|'); };
  E.alertAssigned(r, dids.map((id) => ({ id, sale_id: 1, delivery_address: 'A' }))); await A.inBackground(() => {}); out.batch = await raw();
  E.alertAssigned(r, [{ id: dids[0], sale_id: 1, delivery_address: '12 Rose Lane' }]); await A.inBackground(() => {}); out.single = await raw();
  console.log(`RESULT ${JSON.stringify(out)}`);
  process.exit(0);
}

async function detailChild() {
  assertLocalTarget();
  const { r, key } = JSON.parse(process.env.ALERT_TEST);
  const { sendPush } = require('../utils/push');
  const N = require('../routes/notifications');
  const db = await getDb();
  const out = {};
  const tok = (t) => `ExponentPushToken[pd-${t}]`;
  const present = async (t) => (await db.prepare('SELECT 1 AS x FROM push_tokens WHERE token = ?').get(tok(t))) !== undefined;
  const mark = () => expo.calls.length;
  const sends = (from) => expo.calls.slice(from).filter((c) => c.url.endsWith('/send'));
  const receipts = (from) => expo.calls.slice(from).filter((c) => c.url.endsWith('/getReceipts'));

  let from = mark();
  await sendPush([
    { to: tok('x1'), title: 'T', body: 'B', data: { screen: 'X', userId: 99 }, priority: 'urgent', toUserId: 5, notificationId: 7, alertKey: 'late:1' },
    { to: tok('x2'), title: 'T', body: 'B', priority: 'normal', notificationId: 8 },
  ]);
  out.shape = sends(from)[0].body;
  await wait(250);

  from = mark();
  await sendPush(Array.from({ length: 250 }, (_, i) => ({ to: `ExponentPushToken[pd-bulk${i}]`, title: 'T', body: 'B', priority: 'urgent' })));
  out.bulk = sends(from).map((c) => c.body.length);
  await wait(250);
  out.bulkReceipts = receipts(from).filter((c) => c.body.ids.length === 250).length;

  from = mark();
  await sendPush([{ to: 'not-a-token', title: 'T', body: 'B' }, { to: 'ExponentPushToken', title: 'T', body: 'B' }, { to: null }]);
  out.skipped = expo.calls.length - from;

  await sendPush([{ to: tok('gone'), title: 'T', body: 'B' }, { to: tok('live'), title: 'T', body: 'B' }]);
  out.gone = await present('gone'); out.live = await present('live');

  await sendPush([{ to: tok('rcptgone'), title: 'T', body: 'B' }]);
  out.rcptgoneBefore = await present('rcptgone');
  await wait(250);
  out.rcptgoneAfter = await present('rcptgone');

  const errs = []; const was = console.error; console.error = (...a) => errs.push(a.join(' '));
  try {
    await sendPush([1, 2, 3].map((i) => ({ to: tok(`bad${i}`), title: 'T', body: 'B' })));
    await wait(150);
    out.badLogs = errs.filter((e) => /MessageRateExceeded/.test(e)).length;
    out.badKept = 0;
    for (const i of [1, 2, 3]) if (await present(`bad${i}`)) out.badKept += 1;
    expo.mode = 'throw'; await sendPush([{ to: tok('live'), title: 'T', body: 'B' }]); out.throwOk = true;
    expo.mode = 'html'; await sendPush([{ to: tok('live'), title: 'T', body: 'B' }]); out.htmlOk = true;
  } finally { console.error = was; expo.mode = 'ok'; }

  // Refused requests: said in the log, never thrown, never with a token.
  const allLogs = [];
  const logged = async (fn) => {
    const got = []; const before = console.error; console.error = (...a) => got.push(a.map(String).join(' '));
    try { await fn(); } finally { console.error = before; expo.mode = 'ok'; }
    allLogs.push(...got);
    return got;
  };
  const m1 = (t) => ({ to: tok(t), title: t, body: 'B' });
  const later = async (mode) => { await sendPush([m1('live')]); expo.mode = mode; await wait(200); };
  for (const mode of ['refuse', 'refuseMessage', 'refuseOdd', 'html502']) out[mode] = await logged(async () => { expo.mode = mode; await sendPush([m1('live')]); });
  out.rcptRefuse = await logged(() => later('refuse'));
  out.rcptHtml = await logged(() => later('html502'));

  // Phones of two projects in one request: one request per project, once.
  const split = { '@a/one': [tok('live'), tok('a1')], '@b/two': [tok('rcptgone-b'), tok('gone-b')] };
  from = mark();
  const logs = await logged(async () => {
    expo.mode = 'projects'; expo.details = split;
    await sendPush(['live', 'gone-b', 'a1', 'lost', 'rcptgone-b'].map(m1));
    await wait(250);
  });
  out.projects = {
    sends: sends(from).map((c) => c.body.map((m) => m.to)), logs, receiptIds: receipts(from).flatMap((c) => c.body.ids).length,
    goneB: await present('gone-b'), rcptgoneB: await present('rcptgone-b'), live: await present('live'),
  };
  from = mark();
  const againLogs = await logged(async () => {
    expo.mode = 'projects'; expo.details = split; expo.refuseAgain = /a1|live/;
    await sendPush(['live', 'a1', 'gone-b'].map(m1));
    await wait(150);
  });
  expo.refuseAgain = null;
  out.again = { sends: sends(from).length, logs: againLogs, rest: sends(from).some((c) => c.body.length === 1 && c.body[0].to === tok('gone-b')) };
  out.malformed = [];
  for (const details of [null, 'x', [], {}, { '@a/one': 'x' }, { '@a/one': [1, null] }]) {
    from = mark();
    const l = await logged(async () => { expo.mode = 'projects'; expo.details = details; await sendPush([m1('live')]); });
    out.malformed.push({ sends: sends(from).length, logs: l.length });
  }
  out.leaks = allLogs.filter((e) => /pd-/.test(e)).length;

  from = mark();
  await sendPush(Array.from({ length: 1500 }, (_, i) => ({ to: `ExponentPushToken[pd-big${i}]`, title: 'T', body: 'B' })));
  await wait(300);
  out.receiptBatches = receipts(from).map((c) => c.body.ids.length);

  from = mark();
  process.env.DISABLE_PUSH = '1';
  await sendPush([{ to: tok('live'), title: 'T', body: 'B' }]);
  await N.pushToUsers(db, [r], { title: 'T', body: 'B', priority: 'urgent' });
  await wait(100);
  out.disabled = expo.calls.length - from;
  delete process.env.DISABLE_PUSH;

  from = mark();
  await N.createNotification({ userIds: [r], title: 'E', body: 'E', priority: 'urgent', alertKey: key, type: 'delivery' });
  await wait(200);
  const msg = sends(from).flatMap((c) => c.body).find((m) => m.to === tok('e2e'));
  const row = await db.prepare('SELECT id FROM notifications WHERE alert_key = ? AND user_id = ?').get(key, r);
  out.e2e = msg && { notificationId: msg.data.notificationId, rowId: Number(row.id), userId: msg.data.toUserId, alert_key: msg.data.alert_key, priority: msg.data.priority, channelId: msg.channelId };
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

(DETAIL_CHILD ? detailChild() : PUSH_CHILD ? pushChild() : main()).catch(async (err) => { console.error(err); if (!PUSH_CHILD) await cleanup(); process.exit(1); });
