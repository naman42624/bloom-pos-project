// Plain-node tests for the shift pass app rules: src/utils/shiftGate.js and
// src/utils/deviceIdentity.js. Run: node scripts/test-shift-gate.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

const PRESET = require.resolve('babel-preset-expo', { paths: [path.join(__dirname, '..')] });
function loadModule(file) {
  const { code } = babel.transformFileSync(file, { presets: [PRESET], babelrc: false, configFile: false });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(code, file);
  return m.exports;
}

const g = loadModule(path.join(__dirname, '../src/utils/shiftGate.js'));
const d = loadModule(path.join(__dirname, '../src/utils/deviceIdentity.js'));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ─── shiftCardFor ────────────────────────────────────────────
test('403 OFF_SHIFT -> off_shift card', () => {
  assert.strictEqual(g.shiftCardFor({ status: 403, code: 'OFF_SHIFT', message: 'x' }), 'off_shift');
});
test('403 OFF_WIFI -> off_wifi card', () => {
  assert.strictEqual(g.shiftCardFor({ status: 403, code: 'OFF_WIFI' }), 'off_wifi');
});
test('other errors -> no card', () => {
  assert.strictEqual(g.shiftCardFor({ status: 403, message: 'You do not have permission to perform this action.' }), null);
  assert.strictEqual(g.shiftCardFor({ status: 401, code: 'OFF_SHIFT' }), null);
  assert.strictEqual(g.shiftCardFor({ status: 409, code: 'COUNT_LOCKED' }), null);
  assert.strictEqual(g.shiftCardFor({ status: 0 }), null);
  assert.strictEqual(g.shiftCardFor(null), null);
  assert.strictEqual(g.shiftCardFor(undefined), null);
});

// ─── cardForStatus (GET /shift/status) ───────────────────────
test('status state -> card', () => {
  assert.strictEqual(g.cardForStatus({ state: 'off' }), 'off_shift');
  assert.strictEqual(g.cardForStatus({ state: 'off_wifi' }), 'off_wifi');
  assert.strictEqual(g.cardForStatus({ state: 'on' }), null);
  assert.strictEqual(g.cardForStatus({ state: 'shop_device' }), null);
  assert.strictEqual(g.cardForStatus({ state: 'not_gated' }), null);
  assert.strictEqual(g.cardForStatus(null), null);
});

// ─── parseShiftQr ────────────────────────────────────────────
test('valid code', () => {
  assert.deepStrictEqual(g.parseShiftQr('petal-shift:4:012345'), { locationId: 4, code: '012345' });
  assert.deepStrictEqual(g.parseShiftQr(' petal-shift:12:999999\n'), { locationId: 12, code: '999999' });
});
test('wrong prefix', () => {
  assert.strictEqual(g.parseShiftQr('petal-shifts:4:012345'), null);
  assert.strictEqual(g.parseShiftQr('https://shop.example/p/ABCDEFGH'), null);
  assert.strictEqual(g.parseShiftQr('{"product_id":3}'), null);
});
test('5 digits / 7 digits', () => {
  assert.strictEqual(g.parseShiftQr('petal-shift:4:01234'), null);
  assert.strictEqual(g.parseShiftQr('petal-shift:4:0123456'), null);
});
test('extra text', () => {
  assert.strictEqual(g.parseShiftQr('petal-shift:4:012345 hello'), null);
  assert.strictEqual(g.parseShiftQr('xpetal-shift:4:012345'), null);
  assert.strictEqual(g.parseShiftQr('petal-shift:4:012345:7'), null);
});
test('bad location', () => {
  assert.strictEqual(g.parseShiftQr('petal-shift:0:012345'), null);
  assert.strictEqual(g.parseShiftQr('petal-shift::012345'), null);
  assert.strictEqual(g.parseShiftQr('petal-shift:a:012345'), null);
});
test('not a string', () => {
  assert.strictEqual(g.parseShiftQr(null), null);
  assert.strictEqual(g.parseShiftQr(42), null);
});

// ─── typed code ──────────────────────────────────────────────
test('typed code keeps digits only, at most 6', () => {
  assert.strictEqual(g.cleanTypedCode('12 34-56'), '123456');
  assert.strictEqual(g.cleanTypedCode('1234567'), '123456');
  assert.strictEqual(g.cleanTypedCode('ab'), '');
  assert.strictEqual(g.cleanTypedCode(undefined), '');
});

// ─── shift ended line ────────────────────────────────────────
test('ended line for closing / clock-out / manager, none for logout', () => {
  const fmt = () => '10:00 PM';
  assert.strictEqual(g.shiftEndedLine({ ended_reason: 'closing', ended_at: '2026-12-23T16:30:00Z' }, fmt), 'Your shift ended at 10:00 PM.');
  assert.strictEqual(g.shiftEndedLine({ ended_reason: 'clock_out', ended_at: '2026-12-23T16:30:00Z' }, fmt), 'Your shift ended at 10:00 PM.');
  assert.strictEqual(g.shiftEndedLine({ ended_reason: 'ended_by_manager', ended_at: '2026-12-23T16:30:00Z' }, fmt), 'Your shift ended at 10:00 PM.');
  assert.strictEqual(g.shiftEndedLine({ ended_reason: 'logout', ended_at: '2026-12-23T16:30:00Z' }, fmt), null);
  assert.strictEqual(g.shiftEndedLine({ ended_reason: 'closing', ended_at: null }, fmt), null);
  assert.strictEqual(g.shiftEndedLine(null, fmt), null);
});

// ─── Wi-Fi help line ─────────────────────────────────────────
test('manager hint only after 2 failed tries', () => {
  assert.strictEqual(g.showWifiManagerHint(0), false);
  assert.strictEqual(g.showWifiManagerHint(1), false);
  assert.strictEqual(g.showWifiManagerHint(2), true);
  assert.strictEqual(g.showWifiManagerHint(5), true);
});

// ─── deviceIdentity ──────────────────────────────────────────
function memStore() {
  const map = new Map();
  return {
    map,
    getItem: async (k) => (map.has(k) ? map.get(k) : null),
    setItem: async (k, v) => { map.set(k, v); },
    removeItem: async (k) => { map.delete(k); },
  };
}
function memSecure() {
  const map = new Map();
  return {
    map,
    getItemAsync: async (k) => (map.has(k) ? map.get(k) : null),
    setItemAsync: async (k, v) => { map.set(k, v); },
    deleteItemAsync: async (k) => { map.delete(k); },
  };
}

const asyncTests = [];
const atest = (name, fn) => asyncTests.push({ name, fn });

atest('device id: 24 safe chars, made once, kept', async () => {
  const plain = memStore();
  const ident = d.createDeviceIdentity({ plain, isPhone: false });
  const [a, b] = await Promise.all([ident.getDeviceId(), ident.getDeviceId()]);
  assert.strictEqual(a, b, 'two calls at once share one id');
  assert.ok(/^[A-Za-z0-9_-]{24}$/.test(a), a);
  const again = d.createDeviceIdentity({ plain, isPhone: false });
  assert.strictEqual(await again.getDeviceId(), a, 'a new run reads the stored id');
});
atest('device id on a phone lives in secure storage', async () => {
  const plain = memStore();
  const secure = memSecure();
  const ident = d.createDeviceIdentity({ plain, secure, isPhone: true });
  const id = await ident.getDeviceId();
  assert.strictEqual([...secure.map.values()].includes(id), true);
  assert.strictEqual([...plain.map.values()].includes(id), false);
});
atest('device id still works when storage fails', async () => {
  const broken = { getItem: async () => { throw new Error('x'); }, setItem: async () => { throw new Error('x'); }, removeItem: async () => {} };
  const ident = d.createDeviceIdentity({ plain: broken, isPhone: false });
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    const a = await ident.getDeviceId();
    assert.ok(/^[A-Za-z0-9_-]{24}$/.test(a));
    assert.strictEqual(await ident.getDeviceId(), a, 'same id for the rest of this run');
  } finally {
    console.warn = realWarn;
  }
  assert.strictEqual(warned.length, 2, 'read and save failures are logged');
  assert.ok(warned.every((w) => !/[A-Za-z0-9_-]{24}/.test(w)), 'the id is never logged');
});
atest('deviceHeaders omits X-Shop-Device when no key', async () => {
  const ident = d.createDeviceIdentity({ plain: memStore(), isPhone: false });
  const h = await ident.deviceHeaders();
  assert.ok(h['X-Device-Id']);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(h, 'X-Shop-Device'), false);
});
atest('deviceHeaders carries the shop key once set, and drops it when cleared', async () => {
  const plain = memStore();
  const ident = d.createDeviceIdentity({ plain, isPhone: false });
  await ident.setShopDeviceKey('k_abc');
  assert.strictEqual((await ident.deviceHeaders())['X-Shop-Device'], 'k_abc');
  assert.strictEqual(await d.createDeviceIdentity({ plain, isPhone: false }).getShopDeviceKey(), 'k_abc', 'kept across runs');
  await ident.clearShopDeviceKey();
  assert.strictEqual(Object.prototype.hasOwnProperty.call(await ident.deviceHeaders(), 'X-Shop-Device'), false);
  assert.strictEqual(await d.createDeviceIdentity({ plain, isPhone: false }).getShopDeviceKey(), null);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { t.fn(); } catch (e) { failed++; console.log('FAIL', t.name, '-', e.message); }
  }
  for (const t of asyncTests) {
    try { await t.fn(); } catch (e) { failed++; console.log('FAIL', t.name, '-', e.message); }
  }
  const total = tests.length + asyncTests.length;
  console.log(`${total - failed}/${total} checks passed`);
  process.exit(failed ? 1 : 0);
})();
