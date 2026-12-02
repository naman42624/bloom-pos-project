// Plain-node tests for src/utils/alertRules.js and notificationTarget.js.
// Run: node scripts/test-alert-rules.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

function loadModule(file) {
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const plain = m.require.bind(m);
  m.require = (id) => (id.startsWith('./') ? loadModule(path.join(path.dirname(file), `${id}.js`)) : plain(id));
  m._compile(code, file);
  return m.exports;
}

const r = loadModule(path.join(__dirname, '../src/utils/alertRules.js'));
const t = loadModule(path.join(__dirname, '../src/utils/notificationTarget.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);
const at = (minsAgo) => new Date(NOW - minsAgo * 60000).toISOString().slice(0, 19).replace('T', ' ');
const A = (id, o = {}) => ({ id, title: 'New order', body: `INV-${id}`, type: 'new_order', data: { saleId: id, screen: 'SaleDetail' }, priority: 'urgent', alert_key: `new_order:${id}`, created_at: at(1), chime: true, ...o });
const row = (id, o = {}) => ({ ...A(id), data: JSON.stringify({ saleId: id, screen: 'SaleDetail' }), is_read: 0, ...o });

test('the same alert by socket, reload and push is one', () => {
  let list = r.addAlert([], A(1));
  list = r.addAlert(list, A(1));
  list = r.addAlert(list, A(99, { alert_key: 'new_order:1' })); // same key, other id
  list = r.addAlert(list, A(1, { alert_key: null })); // same id, no key
  assert.strictEqual(list.length, 1);
  assert.strictEqual(r.fromServer([row(1), row(1), row(7, { alert_key: 'new_order:1' })], NOW).length, 1);
});
test('adding a known alert returns the same list', () => {
  const list = r.addAlert([], A(1));
  assert.strictEqual(r.addAlert(list, A(1)), list);
});
test('newest is first; normal ones and junk are ignored', () => {
  const list = r.addAlert(r.addAlert([], A(1)), A(2));
  assert.deepStrictEqual(list.map((a) => a.id), [2, 1]);
  assert.strictEqual(r.addAlert(list, A(3, { priority: 'normal' })), list);
  assert.strictEqual(r.addAlert(list, null), list);
});
test('clear by key', () => {
  const list = r.addAlert(r.addAlert([], A(1)), A(2));
  assert.deepStrictEqual(r.clearKey(list, 'new_order:1').map((a) => a.id), [2]);
  assert.strictEqual(r.clearKey(list, 'new_order:5'), list);
});
test('server list: unread, urgent, 2 hours at most; replaces', () => {
  const out = r.fromServer([row(1), row(2, { is_read: 1 }), row(3, { priority: 'normal' }), row(4, { created_at: at(119) }), row(5, { created_at: at(121) }), row(6, { created_at: null })], NOW);
  assert.deepStrictEqual(out.map((a) => a.id), [1, 4]);
  assert.deepStrictEqual(r.fromServer([], NOW), []);
  assert.deepStrictEqual(r.fromServer(undefined, NOW), []);
});
test('data: object, text, double text and junk', () => {
  assert.deepStrictEqual(r.parseData({ a: 1 }), { a: 1 });
  assert.deepStrictEqual(r.parseData('{"a":1}'), { a: 1 });
  assert.deepStrictEqual(r.parseData(JSON.stringify('{"a":1}')), { a: 1 });
  for (const x of ['nope', null, undefined, '[1]', 5]) assert.deepStrictEqual(r.parseData(x), {});
  assert.strictEqual(r.fromServer([row(1)], NOW)[0].data.saleId, 1);
});
test('banner text', () => {
  assert.strictEqual(r.bannerText([]), null);
  const one = r.bannerText([A(1)]);
  assert.deepStrictEqual([one.title, one.body, one.open, one.seen], ['New order', 'INV-1', 'Open', 'Seen']);
  const three = r.bannerText([A(1), A(2), A(3)]);
  assert.deepStrictEqual([three.title, three.open, three.seen], ['3 new orders', 'Open list', 'Seen all']);
  assert.strictEqual(r.bannerText([A(1), A(2), A(3, { alert_key: 'late:3' })]).title, '3 alerts');
});
test('locked text has the title only', () => {
  assert.strictEqual(r.lockedText([A(1)]), 'New order — enter your PIN to see it');
  assert.strictEqual(r.lockedText([A(1), A(2)]), '2 new orders — enter your PIN to see them');
});

// Runs the plan the way the app does: ask, wait until nextAt, ask again.
function run(state, from, until) {
  const played = [];
  let now = from;
  let s = state;
  for (let i = 0; i < 50; i += 1) {
    const p = r.chimePlan(s, now);
    s = p.state;
    if (p.play) played.push((now - NOW) / 1000);
    if (p.nextAt === null || p.nextAt > until) break;
    assert.ok(p.nextAt > now, 'nextAt moves forward');
    now = p.nextAt;
  }
  return { played, state: s };
}
test('one alert chimes at 0, 30, 60, 90 and never again', () => {
  const { played, state } = run(r.startRings(r.NO_CHIME, ['a'], NOW), NOW, NOW + 3600000);
  assert.deepStrictEqual(played, [0, 30, 60, 90]);
  assert.strictEqual(r.chimePlan(state, NOW + 7200000).play, false);
});
test('a second alert chimes on arrival and does not restart the first', () => {
  const first = run(r.startRings(r.NO_CHIME, ['a'], NOW), NOW, NOW + 3600000);
  const s = r.startRings(first.state, ['a', 'b'], NOW + 200000);
  assert.deepStrictEqual(s.rings.a, first.state.rings.a);
  assert.deepStrictEqual(run(s, NOW + 200000, NOW + 3600000).played, [200, 230, 260, 290]);
});
test('two close together never sound twice as often', () => {
  const a = run(r.startRings(r.NO_CHIME, ['a'], NOW), NOW, NOW + 9000);
  const both = run(r.startRings(a.state, ['b'], NOW + 10000), NOW + 10000, NOW + 3600000);
  assert.deepStrictEqual(a.played.concat(both.played), [0, 10, 30, 60, 90]);
});
test('five at once make one sound', () => {
  let s = r.startRings(r.NO_CHIME, ['a'], NOW);
  s = r.chimePlan(s, NOW).state;
  s = r.startRings(s, ['b', 'c', 'd', 'e'], NOW + 100);
  assert.strictEqual(r.chimePlan(s, NOW + 100).play, false);
});
test('chime false adds silently', () => {
  const s = r.startRings(r.NO_CHIME, ['q'], NOW, true);
  assert.deepStrictEqual(run(s, NOW, NOW + 3600000).played, []);
  assert.deepStrictEqual(r.startRings(s, ['q'], NOW + 5).rings, s.rings); // reload does not wake it
});
test('a tab that slept plays once, not once per missed slot', () => {
  const s = r.chimePlan(r.startRings(r.NO_CHIME, ['a'], NOW), NOW).state;
  const p = r.chimePlan(s, NOW + 70000);
  assert.strictEqual(p.play, true);
  assert.strictEqual(p.nextAt, NOW + 90000);
});
test('an answered alert is forgotten, so the same key can ring again', () => {
  let s = run(r.startRings(r.NO_CHIME, ['a'], NOW), NOW, NOW + 3600000).state;
  s = r.keepRings(s, []);
  assert.deepStrictEqual(s.rings, {});
  assert.deepStrictEqual(run(r.startRings(s, ['a'], NOW + 200000), NOW + 200000, NOW + 3600000).played, [200, 230, 260, 290]);
});
test('found at sign-in: fresh sounds, old does not', () => {
  assert.strictEqual(r.isFresh({ created_at: at(1) }, NOW), true);
  assert.strictEqual(r.isFresh({ created_at: at(3) }, NOW), false);
});

test('order opens in the right tab per role', () => {
  const d = { screen: 'SaleDetail', saleId: 5 };
  for (const role of ['employee', 'counter_staff']) assert.deepStrictEqual(t.notificationTarget(d, role), { tab: 'EmployeeOrders', screen: 'SaleDetail', params: { saleId: 5 } });
  for (const role of ['owner', 'manager']) assert.strictEqual(t.notificationTarget(d, role).tab, 'Orders');
  assert.deepStrictEqual(t.notificationTarget(JSON.stringify(d), 'counter_staff'), t.notificationTarget(d, 'counter_staff'));
  assert.strictEqual(t.notificationTarget({ screen: 'SaleDetail' }, 'owner'), null);
});
test('deliveries: one and several, per role', () => {
  const d = { screen: 'DeliveryDetail', deliveryId: 9, saleId: 5 };
  assert.deepStrictEqual(t.notificationTarget(d, 'delivery_partner'), { tab: 'Deliveries', screen: 'DeliveryDetail', params: { deliveryId: 9 } });
  assert.strictEqual(t.notificationTarget(d, 'employee').tab, 'EmployeeOrders');
  assert.strictEqual(t.notificationTarget(d, 'manager').tab, 'Orders');
  assert.deepStrictEqual(t.notificationTarget({ screen: 'Deliveries' }, 'delivery_partner'), { tab: 'Deliveries', screen: 'MyDeliveries', params: undefined });
  assert.strictEqual(t.notificationTarget({ screen: 'Deliveries' }, 'owner').screen, 'DeliveriesList');
});
test('order requests', () => {
  const d = { screen: 'OrderRequests', requestId: 3 };
  assert.strictEqual(t.notificationTarget(d, 'counter_staff').tab, 'EmployeeOrders');
  assert.strictEqual(t.notificationTarget(d, 'owner').tab, 'Orders');
  assert.strictEqual(t.notificationTarget(d, 'delivery_partner'), null);
});
test('routine ones keep their places', () => {
  assert.deepStrictEqual(t.notificationTarget({ screen: 'PayAccount', userId: 4, name: 'Raju' }, 'owner'), { tab: 'More', screen: 'PayAccount', params: { userId: 4, name: 'Raju' } });
  assert.strictEqual(t.notificationTarget({ screen: 'PayAccount', userId: 4 }, 'manager'), null);
  assert.deepStrictEqual(t.notificationTarget({ screen: 'SpareBills' }, 'owner'), { tab: 'More', screen: 'Accounting', params: { tab: 'spares' } });
  assert.strictEqual(t.notificationTarget({ screen: 'ProductionQueue' }, 'florist_staff').tab, 'Florist');
  assert.strictEqual(t.notificationTarget({ screen: 'ProductionQueue' }, 'owner').tab, 'Dashboard');
  assert.strictEqual(t.notificationTarget({ screen: 'CustomerOrderDetail', saleId: 2 }, 'customer').tab, 'MyOrders');
  assert.strictEqual(t.notificationTarget({ screen: 'CustomerOrderDetail', saleId: 2 }, 'owner'), null);
  assert.strictEqual(t.notificationTarget({ screen: 'Attendance' }, 'employee').screen, undefined);
  assert.strictEqual(t.notificationTarget({ screen: 'Attendance' }, 'owner'), null);
  assert.strictEqual(t.notificationTarget({ screen: 'AttendanceHub' }, 'manager').tab, 'More');
  assert.strictEqual(t.notificationTarget({ screen: 'MaterialDetail', materialId: 8 }, 'manager').params.materialId, 8);
  for (const x of [null, '', 'junk', {}, { screen: 'Nowhere' }]) assert.strictEqual(t.notificationTarget(x, 'owner'), null);
  assert.strictEqual(t.notificationTarget({ screen: 'SaleDetail', saleId: 5 }, 'helper'), null);
});
test('the notification list', () => {
  assert.strictEqual(t.notificationListTarget('delivery_partner').tab, 'Deliveries');
  assert.strictEqual(t.notificationListTarget('owner').tab, 'Dashboard');
});

// The plan for moving there: what the tab navigator is asked to do.
const STATE = (o = {}) => ({ index: 0, routes: [
  { name: 'EmployeeOrders', key: 'eo', state: { key: 'stack-1', index: 1, routes: [{ name: 'OrdersInbox' }, { name: 'LogOrder' }], ...o } },
  { name: 'Dashboard', key: 'd' },
] });
const SALE = { tab: 'EmployeeOrders', screen: 'SaleDetail', params: { saleId: 5 } };
test('open on a stack that exists is a push, never a reset', () => {
  assert.deepStrictEqual(t.openPlan(STATE(), SALE), { push: 'stack-1' });
});
test('open when that very screen is already on top does nothing more', () => {
  const s = STATE({ index: 1, routes: [{ name: 'OrdersInbox' }, { name: 'SaleDetail', params: { saleId: 5, x: 1 } }] });
  assert.deepStrictEqual(t.openPlan(s, SALE), { focus: true });
  const other = STATE({ index: 1, routes: [{ name: 'OrdersInbox' }, { name: 'SaleDetail', params: { saleId: 6 } }] });
  assert.deepStrictEqual(t.openPlan(other, SALE), { push: 'stack-1' });
});
test('open in a tab not visited yet keeps its first screen under it', () => {
  assert.deepStrictEqual(t.openPlan(STATE(), { tab: 'Dashboard', screen: 'Notifications' }), { nested: true });
});
test('a tab with no screen, or a tab this person lacks', () => {
  assert.deepStrictEqual(t.openPlan(STATE(), { tab: 'EmployeeOrders' }), { focus: true });
  assert.strictEqual(t.openPlan(STATE(), { tab: 'Orders', screen: 'SaleDetail' }), null);
  assert.strictEqual(t.openPlan(undefined, SALE), null);
});

// ─── The notification list ─────────────────────────────────
const nl = loadModule(path.join(__dirname, '../src/utils/notificationList.js'));
const lrow = (id, o = {}) => ({ id, title: `t${id}`, priority: 'normal', is_read: 0, alert_key: null, ...o });
const lurg = (id, o = {}) => lrow(id, { priority: 'urgent', alert_key: `new_order:${id}`, ...o });
test('list: unread urgent go under Needs attention, the rest under Everything else', () => {
  const items = nl.buildItems([lurg(1), lrow(2), lurg(3, { is_read: 1 }), lrow(4, { is_read: 1 })], true);
  assert.deepStrictEqual(items.map((i) => i.key), ['h:needs', 'r:1', 'h:rest', 'r:2', 'r:3', 'r:4']);
  assert.strictEqual(items[0].title, 'Needs attention');
  assert.strictEqual(items[2].title, 'Everything else');
});
test('list: nothing urgent says so plainly and keeps the rest', () => {
  const items = nl.buildItems([lrow(2)], true);
  assert.deepStrictEqual(items.map((i) => i.key), ['h:needs', 'n:none', 'h:rest', 'r:2']);
  assert.ok(/nothing needs/i.test(items[1].text));
});
test('list: people with no urgent alerts get one plain list, no headings', () => {
  const items = nl.buildItems([lrow(1), lrow(2)], false);
  assert.deepStrictEqual(items.map((i) => i.key), ['r:1', 'r:2']);
  assert.deepStrictEqual(nl.buildItems([], true), []);
});
test('list: a live clear marks every urgent row with that key, others untouched', () => {
  const rows = [lurg(1), lurg(2, { alert_key: 'new_order:1' }), lrow(3, { alert_key: 'new_order:1' })];
  const next = nl.markKeyRead(rows, 'new_order:1');
  assert.deepStrictEqual(next.map((r) => r.is_read), [1, 1, 0]);
  assert.strictEqual(nl.markKeyRead(next, 'new_order:1'), next);
  assert.strictEqual(nl.markKeyRead(rows, 'nope'), rows);
});
test('list: routine read leaves urgent rows alone', () => {
  const next = nl.markRoutineRead([lurg(1), lrow(2), lrow(3, { is_read: 1 })]);
  assert.deepStrictEqual(next.map((r) => r.is_read), [0, 1, 1]);
  const same = [lurg(1)];
  assert.strictEqual(nl.markRoutineRead(same), same);
});
test('list: one row marked by id', () => {
  const rows = [lrow(1), lrow(2)];
  assert.deepStrictEqual(nl.markIdRead(rows, 2).map((r) => r.is_read), [0, 1]);
  assert.strictEqual(nl.markIdRead(rows, 9), rows);
});
test('list: an older page is added without repeats', () => {
  const next = nl.addPage([lrow(1), lrow(2)], [lrow(2), lrow(3)]);
  assert.deepStrictEqual(next.map((r) => r.id), [1, 2, 3]);
});
test('list: a quiet reload asks for everything already loaded, at least one page', () => {
  assert.strictEqual(nl.reloadLimit(0), nl.PAGE_SIZE);
  assert.strictEqual(nl.reloadLimit(90), 90);
  assert.strictEqual(nl.reloadLimit(5), nl.PAGE_SIZE);
});
test('list: more to load only when a full page came back', () => {
  assert.strictEqual(nl.hasMore(30, 30), true);
  assert.strictEqual(nl.hasMore(29, 30), false);
});
test('list: unread routine count', () => {
  assert.strictEqual(nl.routineUnread([lurg(1), lrow(2), lrow(3, { is_read: 1 })]), 1);
});

test('cleared: only keys added since the last look', () => {
  let c = { seq: 0, keys: [] };
  c = nl.addCleared(c, ['late:1', 'late:2']);
  assert.deepStrictEqual(nl.keysSince(c, 0), ['late:1', 'late:2']);
  const seen = c.seq;
  assert.deepStrictEqual(nl.keysSince(c, seen), []);
  c = nl.addCleared(c, ['new_order:9']);
  assert.deepStrictEqual(nl.keysSince(c, seen), ['new_order:9']);
});
test('cleared: a long history keeps working past the cut', () => {
  let c = { seq: 0, keys: [] };
  for (let i = 0; i < 150; i += 1) c = nl.addCleared(c, [`k:${i}`]);
  assert.strictEqual(c.keys.length, 100);
  assert.deepStrictEqual(nl.keysSince(c, 148), ['k:148', 'k:149']);
  assert.strictEqual(nl.keysSince(c, 0).length, 100);
});
test('cleared: an alert raised again is not read by an old clear', () => {
  const keys = new Set(['late:5', 'new_order:1']);
  nl.dropRaised(keys, [{ id: 8, priority: 'urgent', alert_key: 'late:5', is_read: 0 }, { id: 9, priority: 'urgent', alert_key: 'new_order:1', is_read: 1 }, { id: 10, priority: 'normal', is_read: 0 }]);
  assert.deepStrictEqual([...keys], ['new_order:1']);
  nl.dropRaised(keys, [{ id: 11, priority: 'urgent', alert_key: 'new_order:1' }]); // a socket message has no is_read
  assert.deepStrictEqual([...keys], []);
});

let failed = 0;
for (const { name, fn } of tests) {
  try { fn(); console.log(`PASS  ${name}`); } catch (e) { failed += 1; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(`\n${tests.length - failed} of ${tests.length} passed`);
process.exit(failed ? 1 : 0);
