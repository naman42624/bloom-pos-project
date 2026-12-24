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


// ─── Task 9: shop device, code tile, Shift pass settings ─────
const gal = loadModule(path.join(__dirname, '../src/utils/gallery.js'));

test('exact copy for the shift pass switch and the Wi-Fi note', () => {
  assert.strictEqual(g.NEED_SHOP_DEVICE, "Approve the counter computer as a shop device first, or staff can't start a shift.");
  assert.strictEqual(g.WIFI_CHECK_OFF_NOTE, 'If this is off, anyone with a started shift can work from anywhere until closing.');
  assert.strictEqual(g.CODE_REFRESH_MS, 5000);
  assert.strictEqual(g.SHOP_PING_MS, 300000);
});
test('shift pass can be turned on only with a shop device for this shop', () => {
  const devices = [{ id: 1, location_id: 4 }, { id: 2, location_id: '7' }];
  assert.strictEqual(g.hasShopDeviceFor(devices, 4), true);
  assert.strictEqual(g.hasShopDeviceFor(devices, '7'), true);
  assert.strictEqual(g.hasShopDeviceFor(devices, 5), false);
  assert.strictEqual(g.hasShopDeviceFor([], 4), false);
  assert.strictEqual(g.hasShopDeviceFor(null, 4), false);
  assert.strictEqual(g.hasShopDeviceFor(devices, null), false);
});
test('code is shown as two groups of three', () => {
  assert.strictEqual(g.formatShiftCode('012345'), '012 345');
  assert.strictEqual(g.formatShiftCode('12345'), '12345');
  assert.strictEqual(g.formatShiftCode(null), '');
});
test('seconds left count down locally and never go below 0 or above 30', () => {
  assert.strictEqual(g.secondsLeftNow(20, 1000, 1000), 20);
  assert.strictEqual(g.secondsLeftNow(20, 1000, 4999), 17);
  assert.strictEqual(g.secondsLeftNow(3, 0, 9000), 0);
  assert.strictEqual(g.secondsLeftNow(99, 0, 0), 30);
  assert.strictEqual(g.secondsLeftNow(10, 5000, 1000), 10, 'clock going back');
  assert.strictEqual(g.secondsLeftNow('x', 0, 0), 0);
  assert.strictEqual(g.secondsLeftLabel(1), 'New code in 1 second');
  assert.strictEqual(g.secondsLeftLabel(12), 'New code in 12 seconds');
});
test('code tile problems are plain and say what to do', () => {
  assert.ok(/no longer a shop device/.test(g.shiftCodeProblem({ status: 401 })));
  assert.ok(/Settings → Shift pass/.test(g.shiftCodeProblem({ status: 401 })));
  assert.strictEqual(g.shiftCodeProblem({ status: 0 }), "Can't reach the shop server. Check the internet.");
  assert.strictEqual(g.shiftCodeProblem({ status: 500, message: 'Try again.' }), 'Try again.');
  assert.ok(g.shiftCodeProblem(null));
});
test('last seen label', () => {
  assert.strictEqual(g.lastSeenLabel(null, () => 'x'), 'Not seen yet');
  assert.strictEqual(g.lastSeenLabel('2026-12-24T10:00:00Z', () => '24 Dec, 3:30 pm'), 'Last seen 24 Dec, 3:30 pm');
});

// ─── Task 9: gallery helpers ─────────────────────────────────
test('gallery role ticks: default when unset, canonical order, toggle', () => {
  assert.deepStrictEqual(gal.parseGalleryRoles(undefined), ['manager', 'counter_staff', 'employee']);
  assert.deepStrictEqual(gal.parseGalleryRoles(''), [], 'owner unticked everyone');
  assert.deepStrictEqual(gal.parseGalleryRoles('florist_staff, manager,bogus'), ['manager', 'florist_staff']);
  assert.strictEqual(gal.toggleGalleryRole('manager,counter_staff,employee', 'florist_staff'), 'manager,counter_staff,employee,florist_staff');
  assert.strictEqual(gal.toggleGalleryRole('florist_staff,manager', 'manager'), 'florist_staff');
  assert.strictEqual(gal.toggleGalleryRole(undefined, 'employee'), 'manager,counter_staff');
});
test('view log action labels', () => {
  assert.strictEqual(gal.viewActionLabel('open'), 'Opened');
  assert.strictEqual(gal.viewActionLabel('screenshot'), 'Took a screenshot');
  assert.strictEqual(gal.viewActionLabel('original'), 'Downloaded the original');
  assert.strictEqual(gal.viewActionLabel('show_customer'), 'Showed a customer');
  assert.strictEqual(gal.viewActionLabel('share'), 'Shared');
});
test('empty share says why: video not ready, or no photo', () => {
  assert.strictEqual(gal.shareEmptyCopy({ videoUnavailable: true }).title, 'Video not ready');
  assert.ok(/This video isn't ready/.test(gal.shareEmptyCopy({ videoUnavailable: true }).message));
  assert.ok(/These videos/.test(gal.shareEmptyCopy({ videoUnavailable: true, many: true }).message));
  assert.deepStrictEqual(gal.shareEmptyCopy({}), { title: 'Nothing to share', message: 'This design has no photo yet.' });
  assert.strictEqual(gal.VIDEO_NOT_AVAILABLE, 'Video not available');
});
asyncTests.push({ name: 'link refresher: reloads once on a failed picture after links age, never in a loop', fn: async () => {
  let t = 0;
  let calls = 0;
  let release;
  const r = gal.createLinkRefresher({ refresh: () => { calls += 1; return new Promise((res) => { release = res; }); }, minAgeMs: 60000, now: () => t });
  assert.strictEqual(r.onImageError(), false, 'fresh links: a failure is not expiry');
  t = 61000;
  assert.strictEqual(r.onImageError(), true);
  assert.strictEqual(r.onImageError(), false, 'second failure while reloading');
  await Promise.resolve();
  assert.strictEqual(calls, 1);
  release();
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(r.onImageError(), false, 'just reloaded');
  t = 130000;
  assert.strictEqual(r.onImageError(), true);
  await new Promise((res) => setImmediate(res));
  r.markLoaded();
  assert.strictEqual(r.onImageError(), false, 'a normal load resets the age');
  // A failed refresh must not leave it stuck.
  const bad = gal.createLinkRefresher({ refresh: () => Promise.reject(new Error('x')), minAgeMs: 0, now: () => t });
  assert.strictEqual(bad.onImageError(), true);
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(bad.onImageError(), true);
} });

test('shop device ping: at once when a key appears, then every 5 minutes; never without a key', () => {
  const M = g.SHOP_PING_MS;
  assert.strictEqual(g.shouldShopPing({ hasKey: false, hadKey: false, lastPingAt: 0, now: 1e6 }), false);
  assert.strictEqual(g.shouldShopPing({ hasKey: true, hadKey: false, lastPingAt: 1e6, now: 1e6 + 1000 }), true, 'a key just approved');
  assert.strictEqual(g.shouldShopPing({ hasKey: true, hadKey: true, lastPingAt: 1e6, now: 1e6 + M - 1 }), false);
  assert.strictEqual(g.shouldShopPing({ hasKey: true, hadKey: true, lastPingAt: 1e6, now: 1e6 + M }), true);
  assert.strictEqual(g.shouldShopPing({ hasKey: false, hadKey: true, lastPingAt: 0, now: 1e9 }), false, 'key removed');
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
