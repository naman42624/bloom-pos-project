// Plain-node tests for src/utils/alertGate.js. Run: node scripts/test-alert-gate.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

function loadModule(file) {
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(code, file);
  return m.exports;
}

const g = loadModule(path.join(__dirname, '../src/utils/alertGate.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const flush = () => new Promise((r) => setImmediate(r));

// Timers fired by hand.
function clock() {
  const timers = new Map();
  let n = 0;
  return {
    set: (fn, ms) => { n += 1; timers.set(n, { fn, ms }); return n; },
    clear: (id) => { timers.delete(id); },
    fire: () => { const all = [...timers.values()]; timers.clear(); all.forEach((t) => t.fn()); },
    all: () => [...timers.values()],
  };
}
function setup(o = {}) {
  const c = clock();
  const s = { session: 'A', version: 0, calls: [], answers: [], fails: [] };
  s.c = c;
  s.gate = g.makeReloadGate({
    fetchList: () => new Promise((ok, no) => { s.calls.push({ ok, no }); }),
    session: () => s.session,
    version: () => s.version,
    onAnswer: (res, fresh) => s.answers.push([res, fresh]),
    onFail: (err) => s.fails.push(err),
    setTimer: c.set, clearTimer: c.clear, ...o,
  });
  return s;
}

test('the limit is 15 s', () => {
  const s = setup();
  s.gate.reload();
  assert.strictEqual(s.c.all()[0].ms, 15000);
});
test('one answer is used and its timer cleared', async () => {
  const s = setup();
  s.gate.reload();
  s.calls[0].ok('x');
  await flush();
  assert.deepStrictEqual(s.answers, [['x', true]]);
  assert.strictEqual(s.c.all().length, 0);
});
test('overlapping reloads become one more', async () => {
  const s = setup();
  s.gate.reload(); s.gate.reload(); s.gate.reload();
  assert.strictEqual(s.calls.length, 1);
  s.calls[0].ok(1);
  await flush();
  assert.strictEqual(s.calls.length, 2);
  s.calls[1].ok(2);
  await flush();
  assert.strictEqual(s.calls.length, 2);
});
test('a hung request is given up, the next one runs, the late answer is ignored', async () => {
  const s = setup();
  s.gate.reload();
  s.c.fire();
  assert.strictEqual(s.fails.length, 1);
  s.gate.reload();
  assert.strictEqual(s.calls.length, 2);
  s.calls[0].ok('late');
  await flush();
  assert.deepStrictEqual(s.answers, []);
  s.calls[1].ok('new');
  await flush();
  assert.deepStrictEqual(s.answers, [['new', true]]);
});
test('a late error is ignored too', async () => {
  const s = setup();
  s.gate.reload();
  s.c.fire();
  s.calls[0].no({ status: 401 });
  await flush();
  assert.strictEqual(s.fails.length, 1);
});
test('a reload asked for during a hung one runs when it is given up', () => {
  const s = setup();
  s.gate.reload(); s.gate.reload();
  s.c.fire();
  assert.strictEqual(s.calls.length, 2);
});
test('an answer after a PIN switch is dropped, errors too', async () => {
  for (const how of ['ok', 'no']) {
    const s = setup();
    s.gate.reload();
    s.session = 'B';
    s.calls[0][how]({ status: 401 });
    await flush();
    assert.deepStrictEqual([s.answers, s.fails], [[], []]);
    s.gate.reload();
    assert.strictEqual(s.calls.length, 2);
  }
});
test('no session: nothing is asked; stop drops everything', async () => {
  const s = setup();
  s.session = null;
  s.gate.reload();
  assert.strictEqual(s.calls.length, 0);
  s.session = 'A';
  s.gate.reload(); s.gate.reload();
  s.gate.stop();
  s.calls[0].ok(1);
  await flush();
  assert.deepStrictEqual(s.answers, []);
  assert.strictEqual(s.calls.length, 1);
  assert.strictEqual(s.c.all().length, 0);
  s.gate.reload();
  assert.strictEqual(s.calls.length, 1);
});
test('something changed meanwhile: the answer is marked old and it asks again', async () => {
  const s = setup();
  s.gate.reload();
  s.version = 1;
  s.calls[0].ok('old');
  await flush();
  assert.deepStrictEqual(s.answers, [['old', false]]);
  assert.strictEqual(s.calls.length, 2);
});
test('a fetch that throws at once still frees the gate', async () => {
  let n = 0;
  const s = setup({ fetchList: () => { n += 1; throw new Error('x'); } });
  s.gate.reload();
  await flush();
  s.gate.reload();
  await flush();
  assert.strictEqual(n, 2);
  assert.strictEqual(s.fails.length, 2);
});
test('only 401 and 403 mean signed out', () => {
  assert.deepStrictEqual([401, 403, 0, 404, 500, undefined].map((status) => g.accessEnded({ status })), [true, true, false, false, false, false]);
  assert.strictEqual(g.accessEnded(undefined), false);
});

function seen() {
  const c = clock();
  const s = { c, calls: [], busy: [], done: [] };
  s.q = g.makeSeenQueue({
    mark: (a) => new Promise((ok, no) => { s.calls.push({ a, ok, no }); }),
    onBusy: (b) => s.busy.push(b),
    onDone: (ok, failed) => s.done.push([ok.map((a) => a.id), failed.map((a) => a.id)]),
    setTimer: c.set, clearTimer: c.clear,
  });
  return s;
}
const a1 = { id: 1 }; const a2 = { id: 2 }; const a3 = { id: 3 };
test('seen: saved, gone (404) and failed', async () => {
  const s = seen();
  s.q.add([a1, a2, a3]);
  s.calls[0].ok(); s.calls[1].no({ status: 404 }); s.calls[2].no({ status: 500 });
  await flush(); await flush();
  assert.deepStrictEqual(s.done, [[[1, 2], [3]]]);
  assert.deepStrictEqual(s.busy, [true, false]);
});
test('seen: a hung save fails after 15 s and the next tap works', async () => {
  const s = seen();
  s.q.add([a1]);
  assert.strictEqual(s.c.all()[0].ms, 15000);
  s.c.fire();
  await flush(); await flush();
  assert.deepStrictEqual(s.done, [[[], [1]]]);
  assert.deepStrictEqual(s.busy, [true, false]);
  s.q.add([a1]);
  assert.strictEqual(s.calls.length, 2);
});
test('seen: Open during a save is queued and marked', async () => {
  const s = seen();
  s.q.add([a1]);
  s.q.add([a2]);
  assert.strictEqual(s.calls.length, 1);
  s.calls[0].ok();
  await flush(); await flush();
  assert.strictEqual(s.calls[1].a.id, 2);
  s.calls[1].ok();
  await flush(); await flush();
  assert.deepStrictEqual(s.done, [[[1], []], [[2], []]]);
});
test('seen: the same alert again is not sent twice once saved, but is after a failure', async () => {
  const s = seen();
  s.q.add([a1]); s.q.add([a1]);
  s.calls[0].ok();
  await flush(); await flush();
  assert.strictEqual(s.calls.length, 1);
  assert.deepStrictEqual(s.busy, [true, false]);
  s.q.add([a2]); s.q.add([a2]);
  s.calls[1].no({ status: 500 });
  await flush(); await flush();
  assert.strictEqual(s.calls.length, 3);
});
test('seen: stop says nothing more', async () => {
  const s = seen();
  s.q.add([a1]); s.q.add([a2]);
  s.q.stop();
  s.calls[0].ok();
  await flush(); await flush();
  assert.deepStrictEqual(s.done, []);
  assert.strictEqual(s.calls.length, 1);
});
test('the error goes when its alert leaves the list', () => {
  assert.deepStrictEqual(g.keepFailed(['a', 'b'], ['b', 'c']), ['b']);
  assert.deepStrictEqual(g.keepFailed(['a'], ['c']), []);
  const same = ['a'];
  assert.strictEqual(g.keepFailed(same, ['a', 'z']), same);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed += 1; console.log(`FAIL  ${name}: ${e.message}`); }
  }
  console.log(`\n${tests.length - failed} of ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
