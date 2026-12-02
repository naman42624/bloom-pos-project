// Plain-node tests for src/utils/liveRefreshRules.js. Run: node scripts/test-live-refresh.js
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

const r = loadModule(path.join(__dirname, '../src/utils/liveRefreshRules.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const S = (o = {}) => ({ focused: true, enabled: true, stale: false, kinds: ['order'], ...o });

test('constants', () => {
  assert.strictEqual(r.DEBOUNCE_MS, 800);
  assert.strictEqual(r.SAFETY_MS, 60000);
});
test('matching change while focused and enabled is debounced', () => {
  const out = r.liveStep(S(), { type: 'change', kinds: ['order', 'delivery'] });
  assert.strictEqual(out.reload, 'debounced');
  assert.strictEqual(out.state.stale, false);
});
test('non-matching change does nothing', () => {
  const out = r.liveStep(S(), { type: 'change', kinds: ['production'] });
  assert.strictEqual(out.reload, null);
  assert.strictEqual(out.state.stale, false);
});
test('change while unfocused marks stale, focus reloads once', () => {
  let out = r.liveStep(S({ focused: false }), { type: 'change', kinds: ['order'] });
  assert.strictEqual(out.reload, null);
  assert.strictEqual(out.state.stale, true);
  out = r.liveStep(out.state, { type: 'focus' });
  assert.strictEqual(out.reload, 'now');
  assert.strictEqual(out.state.stale, false);
  assert.strictEqual(out.state.focused, true);
});
test('change while disabled marks stale, enable reloads now', () => {
  let out = r.liveStep(S({ enabled: false }), { type: 'change', kinds: ['order'] });
  assert.strictEqual(out.reload, null);
  assert.strictEqual(out.state.stale, true);
  out = r.liveStep(out.state, { type: 'enable' });
  assert.strictEqual(out.reload, 'now');
  assert.strictEqual(out.state.stale, false);
  assert.strictEqual(out.state.enabled, true);
});
test('enable reloads only when stale; unfocused enable leaves stale unchanged', () => {
  let out = r.liveStep(S({ enabled: false }), 'enable');
  assert.strictEqual(out.reload, null);
  out = r.liveStep(S({ focused: false, enabled: false, stale: true }), 'enable');
  assert.strictEqual(out.reload, null);
  assert.strictEqual(out.state.stale, true);
  out = r.liveStep(S({ focused: false, enabled: false, stale: false }), 'enable');
  assert.strictEqual(out.state.stale, false);
});
test('pending debounce cancelled by disable: no reload, then enable reloads now', () => {
  const timers = new Map(); let id = 0;
  const d = r.makeDebouncer(800, (fn) => { timers.set(++id, fn); return id; }, (h) => timers.delete(h));
  let calls = 0;
  let st = S();
  const out = r.liveStep(st, { type: 'change', kinds: ['order'] });
  assert.strictEqual(out.reload, 'debounced');
  d.schedule(() => { calls += 1; });
  assert.strictEqual(d.pending(), true);
  // what the hook does on disable
  d.cancel(); st = { ...out.state, stale: true };
  st = r.liveStep(st, 'disable').state;
  timers.forEach((fn) => fn());
  assert.strictEqual(calls, 0);
  assert.strictEqual(r.liveStep(st, 'enable').reload, 'now');
});
test('disable turns enabled off', () => {
  const out = r.liveStep(S(), 'disable');
  assert.strictEqual(out.state.enabled, false);
  assert.strictEqual(out.reload, null);
});
test('reconnect, visible, tick reload now when focused and enabled', () => {
  for (const ev of ['reconnect', 'visible', 'tick']) {
    const out = r.liveStep(S(), ev);
    assert.strictEqual(out.reload, 'now', ev);
  }
});
test('reconnect, visible, tick while unfocused or disabled set stale', () => {
  for (const ev of ['reconnect', 'visible', 'tick']) {
    for (const st of [S({ focused: false }), S({ enabled: false })]) {
      const out = r.liveStep(st, ev);
      assert.strictEqual(out.reload, null, ev);
      assert.strictEqual(out.state.stale, true, ev);
    }
  }
});
test('focus with stale false does not reload', () => {
  const out = r.liveStep(S({ focused: false }), 'focus');
  assert.strictEqual(out.reload, null);
  assert.strictEqual(out.state.focused, true);
});
test('blur marks unfocused', () => {
  const out = r.liveStep(S(), 'blur');
  assert.strictEqual(out.state.focused, false);
  assert.strictEqual(out.reload, null);
});
test('input state is not mutated', () => {
  const s = S({ focused: false });
  r.liveStep(s, { type: 'change', kinds: ['order'] });
  assert.strictEqual(s.stale, false);
});
test('refused socket waits 2, 5, 15, 30 then 60 s, and stays at 60', () => {
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 50].map(r.socketRetryDelay), [2000, 5000, 15000, 30000, 60000, 60000, 60000]);
  assert.strictEqual(r.socketRetryDelay(-1), 2000);
  assert.strictEqual(r.socketRetryDelay(undefined), 2000);
});
test('10 changes within 500 ms give exactly one reload, 800 ms after the last', () => {
  let now = 0;
  const timers = new Map();
  let id = 0;
  const setT = (fn, ms) => { id += 1; timers.set(id, { fn, at: now + ms }); return id; };
  const clearT = (h) => timers.delete(h);
  const advance = (to) => {
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = to;
  };
  let calls = 0;
  const d = r.makeDebouncer(r.DEBOUNCE_MS, setT, clearT);
  for (let i = 0; i < 10; i++) { advance(i * 50); d.schedule(() => { calls += 1; }); }
  advance(450 + 799);
  assert.strictEqual(calls, 0);
  advance(450 + 800);
  assert.strictEqual(calls, 1);
  advance(5000);
  assert.strictEqual(calls, 1);
  d.schedule(() => { calls += 1; });
  d.cancel();
  advance(10000);
  assert.strictEqual(calls, 1);
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('PASS', t.name); } catch (e) { failed++; console.log('FAIL', t.name, '\n  ', e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
