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
const urgent = { priority: 'urgent', notificationId: 5, alert_key: 'late:1', toUserId: 7 };
const on = { userId: 7, connected: true, keys: [] };
test('foreground: urgent is hidden while live updates work, shown when not', () => {
  assert.strictEqual(p.shouldShowSystem(urgent, on), false);
  assert.strictEqual(p.shouldShowSystem(urgent, { ...on, connected: false }), true);
});
test('foreground: an alert already in the banner is not sounded again', () => {
  assert.strictEqual(p.shouldShowSystem(urgent, { ...on, connected: false, keys: ['late:1'] }), false);
});
test('foreground: routine pushes always show', () => {
  assert.strictEqual(p.shouldShowSystem({ priority: 'normal', toUserId: 7 }, on), true);
  assert.strictEqual(p.shouldShowSystem({}, { userId: null, connected: false, keys: [] }), true);
});
test('foreground: a push for someone else is hidden', () => {
  assert.strictEqual(p.shouldShowSystem({ ...urgent, toUserId: 8 }, { ...on, connected: false }), false);
  assert.strictEqual(p.shouldShowSystem({ priority: 'normal', toUserId: 8 }, on), false);
  assert.strictEqual(p.shouldShowSystem(urgent, { userId: null, connected: false, keys: [] }), false);
});
test('foreground: a userId inside the data is not who the push is for', () => {
  assert.strictEqual(p.shouldShowSystem({ ...urgent, userId: 99 }, { ...on, connected: false }), true);
});
const batch = { priority: 'urgent', notificationId: null, alert_key: null, toUserId: 7, alert_keys: ['assigned:1:7', 'assigned:2:7'] };
test('foreground: a batch is hidden only when the banner has all of it', () => {
  const off = { ...on, connected: false };
  assert.deepStrictEqual(p.pushKeys(batch), ['assigned:1:7', 'assigned:2:7']);
  assert.deepStrictEqual(p.pushKeys({ ...batch, alert_keys: JSON.stringify(batch.alert_keys) }), ['assigned:1:7', 'assigned:2:7']);
  assert.deepStrictEqual(p.pushKeys(urgent), ['late:1']);
  assert.deepStrictEqual(p.pushKeys({ ...batch, alert_keys: undefined }), []);
  assert.strictEqual(p.shouldShowSystem(batch, off), true);
  assert.strictEqual(p.shouldShowSystem({ ...batch, alert_keys: undefined }, off), true);
  assert.strictEqual(p.shouldShowSystem(batch, { ...off, keys: ['assigned:1:7'] }), true);
  assert.strictEqual(p.shouldShowSystem(batch, { ...off, keys: ['assigned:1:7', 'assigned:2:7'] }), false);
});
test('heard: a batch the phone sounded does not chime when the reload brings it, only 30 s on', () => {
  const heard = { 'assigned:1:7': 1000, 'assigned:2:7': 1000 };
  const got = r.ringHeard(r.NO_CHIME, ['assigned:1:7', 'assigned:2:7'], heard, 4000);
  const state = r.startRings(got.state, ['assigned:1:7', 'assigned:2:7'], 4000);
  const plan = r.chimePlan(state, 4000);
  assert.strictEqual(plan.play, false);
  assert.strictEqual(plan.nextAt, 31000);
  assert.strictEqual(r.chimePlan(plan.state, 31000).play, true);
  assert.deepStrictEqual(got.heard, {});
});
test('heard: kept until its alert arrives, used once, forgotten after 2 minutes', () => {
  const heard = { 'late:1': 1000 };
  assert.deepStrictEqual(r.ringHeard(r.NO_CHIME, ['late:9'], heard, 2000).heard, heard);
  assert.deepStrictEqual(r.ringHeard(r.NO_CHIME, ['late:1'], heard, 1000 + r.FRESH_MS + 1), { state: r.NO_CHIME, heard: {} });
  const running = r.startRings(r.NO_CHIME, ['late:1'], 500);
  assert.deepStrictEqual(r.ringHeard(running, ['late:1'], heard, 2000).state.rings, running.rings);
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
    register: send('reg'), unregister: send('un'), release: send('rel'),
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

test('line: a helper releases the phone; a failed release is tried again, a done one is not', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush(); l.calls[0].ok(); await flush();
  l.line.signIn('H');
  let one = l.line.add('T', 'H', 'release'); await flush(); l.calls[1].no({ status: 0 });
  assert.strictEqual(await one, false);
  one = l.line.add('T', 'H', 'release'); await flush(); l.calls[2].ok();
  assert.strictEqual(await one, true);
  assert.strictEqual(await l.line.add('T', 'H', 'release'), true);
  assert.deepStrictEqual(l.log, ['reg T A', 'rel T H', 'rel T H']);
});
test('line: a failed logout removal, then a helper: the helper releases', async () => {
  const l = line();
  l.line.signIn('A'); l.line.add('T', 'A'); await flush(); l.calls[0].ok(); await flush();
  l.line.leave(3000); await flush(); l.calls[1].no({ status: 0 }); await flush();
  l.line.signIn('H'); l.line.add('T', 'H', 'release'); await flush();
  assert.deepStrictEqual(l.log, ['reg T A', 'un T A', 'rel T H']);
});
test('line: after a restart a helper releases with nothing remembered', async () => {
  const l = line();
  l.line.signIn('H'); l.line.add('T', 'H', 'release'); await flush();
  assert.deepStrictEqual(l.log, ['rel T H']);
});
test('line: someone who registers still takes the phone over after a helper', async () => {
  const l = line();
  l.line.signIn('H'); l.line.add('T', 'H', 'release'); await flush(); l.calls[0].ok(); await flush();
  l.line.signIn('B'); l.line.add('T', 'B'); await flush();
  assert.deepStrictEqual(l.log, ['rel T H', 'reg T B']);
});
test('line: an add skipped because someone else signed in is not "try again"', async () => {
  const l = line();
  l.line.signIn('A'); const gone = l.line.add('T', 'A'); l.line.signIn('B');
  assert.strictEqual(await gone, true);
});

// ─── syncs ───────────────────────────────────────────────────
test('sync: one asked for while locked runs again, unlocked, when the first ends', async () => {
  const ends = []; const seen = [];
  const run = p.makeSyncRunner((a) => { seen.push(a); return new Promise((ok) => ends.push(ok)); });
  run({ token: 'A', locked: true }); run({ token: 'A', locked: true }); run({ token: 'A', locked: false });
  await flush();
  assert.strictEqual(seen.length, 1);
  ends[0](true); await flush();
  assert.deepStrictEqual(seen.map((a) => a.locked), [true, false]);
  ends[1](true); await flush();
  assert.strictEqual(seen.length, 2);
});
test('sync: another person does not wait, and the end is reported', async () => {
  const ends = []; const seen = [];
  const run = p.makeSyncRunner((a) => { seen.push(a.token); return new Promise((ok) => ends.push(ok)); });
  const a = run({ token: 'A' }); const b = run({ token: 'B' }); await flush();
  assert.deepStrictEqual(seen, ['A', 'B']);
  ends[0](false); ends[1](true);
  assert.strictEqual(await a, false);
  assert.strictEqual(await b, true);
});
test('time limit: a hung call fails, a quick one passes through', async () => {
  let fire;
  const hung = p.withLimit(new Promise(() => {}), 15000, (fn) => { fire = fn; return 1; }, () => {});
  fire();
  await assert.rejects(hung);
  assert.strictEqual(await p.withLimit(Promise.resolve(4), 15000), 4);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed += 1; console.log(`FAIL  ${name}: ${e.message}`); }
  }
  console.log(`\n${tests.length - failed} of ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
