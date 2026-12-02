// Plain-node tests for src/utils/pushRules.js. Run: node scripts/test-push-rules.js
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

const p = loadModule(path.join(__dirname, '../src/utils/pushRules.js'));
const r = loadModule(path.join(__dirname, '../src/utils/alertRules.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const flush = () => new Promise((ok) => setTimeout(ok, 5));

// ─── what the phone shows while the app is open ──────────────
const urgent = { priority: 'urgent', notificationId: 5, alert_key: 'late:1', userId: 7 };
const on = { userId: 7, connected: true, keys: [] };
test('foreground: urgent is hidden while live updates work, shown when not', () => {
  assert.strictEqual(p.shouldShowSystem(urgent, on), false);
  assert.strictEqual(p.shouldShowSystem(urgent, { ...on, connected: false }), true);
});
test('foreground: an alert already in the banner is not sounded again', () => {
  assert.strictEqual(p.shouldShowSystem(urgent, { ...on, connected: false, keys: ['late:1'] }), false);
});
test('foreground: routine pushes always show', () => {
  assert.strictEqual(p.shouldShowSystem({ priority: 'normal', userId: 7 }, on), true);
  assert.strictEqual(p.shouldShowSystem({}, { userId: null, connected: false, keys: [] }), true);
});
test('foreground: a push for someone else is hidden', () => {
  assert.strictEqual(p.shouldShowSystem({ ...urgent, userId: 8 }, { ...on, connected: false }), false);
  assert.strictEqual(p.shouldShowSystem({ priority: 'normal', userId: 8 }, on), false);
  assert.strictEqual(p.shouldShowSystem(urgent, { userId: null, connected: false, keys: [] }), false);
});
test('a pushed alert already heard rings again only after 30 s', () => {
  const s = r.heardRing(r.NO_CHIME, 'late:1', 1000);
  const plan = r.chimePlan(s, 1000);
  assert.strictEqual(plan.play, false);
  assert.strictEqual(plan.nextAt, 31000);
  assert.strictEqual(r.chimePlan(plan.state, 31000).play, true);
  assert.deepStrictEqual(r.heardRing(s, 'late:1', 9000), s);
});

// ─── who registers, when to ask ──────────────────────────────
test('helpers do not register', () => {
  assert.strictEqual(p.wantsPush('helper'), false);
  assert.strictEqual(p.wantsPush(undefined), false);
  for (const role of ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'customer']) assert.strictEqual(p.wantsPush(role), true);
});
test('permission is asked once, never while locked, never after a no', () => {
  const s = { granted: false, canAskAgain: true, asked: false, locked: false };
  assert.strictEqual(p.shouldAsk(s), true);
  assert.strictEqual(p.shouldAsk({ ...s, locked: true }), false);
  assert.strictEqual(p.shouldAsk({ ...s, asked: true }), false);
  assert.strictEqual(p.shouldAsk({ ...s, canAskAgain: false }), false);
  assert.strictEqual(p.shouldAsk({ ...s, granted: true }), false);
});

// ─── taps ────────────────────────────────────────────────────
const resp = (id, data, action) => ({ actionIdentifier: action || 'DEFAULT', notification: { request: { identifier: id, content: { data } } } });
const free = { userId: 7, locked: false, ready: true };
function holder(state) {
  const h = { state: { ...state }, opened: [], saved: [], old: null };
  h.taps = p.makeTapHolder({ state: () => h.state, open: (t) => h.opened.push(t.id), readDone: async () => h.old, saveDone: (id) => h.saved.push(id) });
  return h;
}
test('tap: opens at once when free', async () => {
  const h = holder(free);
  h.taps.take(resp('a', urgent));
  await flush();
  assert.deepStrictEqual(h.opened, ['a']);
  assert.deepStrictEqual(h.saved, ['a']);
});
test('tap: held while locked, opened when the same person unlocks', async () => {
  const h = holder({ ...free, locked: true });
  h.taps.take(resp('a', urgent)); await flush();
  assert.deepStrictEqual(h.opened, []);
  h.state.locked = false; h.taps.flush();
  assert.deepStrictEqual(h.opened, ['a']);
  h.taps.flush();
  assert.deepStrictEqual(h.opened, ['a']);
});
test('tap: dropped for good when someone else unlocks', async () => {
  const h = holder({ ...free, locked: true });
  h.taps.take(resp('a', urgent)); await flush();
  h.state = { userId: 8, locked: false, ready: true }; h.taps.flush();
  h.state = { ...free }; h.taps.flush();
  assert.deepStrictEqual(h.opened, []);
});
test('tap: waits for sign-in and for the screens', async () => {
  const h = holder({ userId: null, locked: true, ready: false });
  h.taps.take(resp('a', urgent)); await flush();
  h.state = { userId: 7, locked: false, ready: false }; h.taps.flush();
  assert.deepStrictEqual(h.opened, []);
  h.state.ready = true; h.taps.flush();
  assert.deepStrictEqual(h.opened, ['a']);
});
test('tap: the same one by listener and as the starting tap opens once', async () => {
  const h = holder(free);
  h.taps.take(resp('a', urgent)); h.taps.take(resp('a', urgent)); await flush();
  h.taps.take(resp('a', urgent)); await flush();
  assert.deepStrictEqual(h.opened, ['a']);
});
test('tap: one handled in an earlier run is not opened again', async () => {
  const h = holder(free);
  h.old = 'a';
  h.taps.take(resp('a', urgent)); await flush();
  assert.deepStrictEqual(h.opened, []);
  h.taps.take(resp('b', urgent)); await flush();
  assert.deepStrictEqual(h.opened, ['b']);
});
test('tap: a newer one replaces the held one; no person named = ignored', async () => {
  const h = holder({ ...free, locked: true });
  h.taps.take(resp('a', urgent)); h.taps.take(resp('b', urgent)); await flush();
  h.state.locked = false; h.taps.flush();
  assert.deepStrictEqual(h.opened, ['b']);
  h.taps.take(resp('c', { screen: 'SaleDetail' })); h.taps.take(null); await flush();
  assert.deepStrictEqual(h.opened, ['b']);
});

// ─── register / unregister order ─────────────────────────────
function line(o = {}) {
  const l = { log: [], calls: [], timers: [] };
  const send = (kind) => (token, session) => new Promise((ok, no) => { l.log.push(`${kind} ${token} ${session}`); l.calls.push({ ok, no }); });
  l.line = p.makePushLine({
    register: send('reg'), unregister: send('un'),
    setTimer: (fn) => { l.timers.push(fn); return l.timers.length; }, clearTimer: () => {}, ...o,
  });
  return l;
}
test('line: registers once per session', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush(); l.calls[0].ok(); await flush();
  l.line.add('T', 'A'); await flush();
  assert.deepStrictEqual(l.log, ['reg T A']);
});
test('line: a failed register can be tried again', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush(); l.calls[0].no({ status: 0 }); await flush();
  l.line.add('T', 'A'); await flush();
  assert.deepStrictEqual(l.log, ['reg T A', 'reg T A']);
});
test('line: the old person register finishes before the new one starts', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush();
  l.line.signIn('B'); l.line.add('T', 'B'); await flush();
  assert.deepStrictEqual(l.log, ['reg T A']);
  l.calls[0].ok(); await flush();
  assert.deepStrictEqual(l.log, ['reg T A', 'reg T B']);
});
test('line: a queued register of someone gone is skipped', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); l.line.add('T', 'A');
  l.line.signIn('B'); l.line.add('T', 'B'); await flush();
  assert.deepStrictEqual(l.log, ['reg T B']);
});
test('line: logout waits for the register in flight, then removes it with the old session', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush();
  let done = false;
  l.line.leave(3000).then(() => { done = true; });
  await flush();
  assert.deepStrictEqual(l.log, ['reg T A']);
  l.calls[0].ok(); await flush();
  assert.deepStrictEqual(l.log, ['reg T A', 'un T A']);
  assert.strictEqual(done, false);
  l.calls[1].ok(); await flush();
  assert.strictEqual(done, true);
});
test('line: after logout the same session cannot register again; the next person can', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush(); l.calls[0].ok(); await flush();
  l.line.leave(3000); await flush();
  l.line.signIn('A'); l.line.add('T', 'A');
  l.line.signIn('B'); l.line.add('T', 'B'); await flush();
  l.calls[1].ok(); await flush();
  assert.deepStrictEqual(l.log, ['reg T A', 'un T A', 'reg T B']);
});
test('line: logout never waits past its limit and never throws', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush(); l.calls[0].ok(); await flush();
  let done = false;
  l.line.leave(3000).then(() => { done = true; });
  await flush();
  l.timers.forEach((fn) => fn()); await flush();
  assert.strictEqual(done, true);
});
test('line: a hung request does not block the next person', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush();
  l.line.signIn('B'); l.line.add('T', 'B'); await flush();
  l.timers.forEach((fn) => fn()); await flush();
  assert.deepStrictEqual(l.log, ['reg T A', 'reg T B']);
});
test('line: logout with nothing registered sends nothing', async () => {
  const l = line();
  l.line.signIn('A');
  await l.line.leave(3000);
  assert.deepStrictEqual(l.log, []);
});
test('line: a send that throws at once is only a failure', async () => {
  const l = line({ register: () => { throw new Error('x'); } });
  l.line.signIn('A'); await l.line.add('T', 'A');
  l.line.leave(3000); await flush();
  assert.deepStrictEqual(l.log, ['un T A']);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed += 1; console.log(`FAIL  ${name}: ${e.message}`); }
  }
  console.log(`\n${tests.length - failed} of ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
