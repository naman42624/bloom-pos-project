// Plain-node tests for src/utils/geofenceRule.js. Run: node scripts/test-geofence-rule.js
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

const { findContainingLocation, nextGeofenceEvents, canAutoClockIn } =
  loadModule(path.join(__dirname, '../src/utils/geofenceRule.js'));

const shopA = { id: 1, type: 'shop', latitude: '12.9716', longitude: '77.5946', geofence_radius: 100 };
const shopB = { id: 2, type: 'shop', latitude: '12.9816', longitude: '77.5946', geofence_radius: 100 };
const at = (lat, lon) => ({ latitude: lat, longitude: lon });
// ~0.000009 degrees latitude is about 1 metre
const inA = at(12.9716, 77.5946);
const nearA = at(12.9716 + 0.00089, 77.5946); // about 99 m
const farA = at(12.9716 + 0.00092, 77.5946); // about 102 m
const inB = at(12.9816, 77.5946);
const away = at(13.5, 78);

let passed = 0;
function t(name, fn) { fn(); passed += 1; console.log('ok -', name); }

t('inside the radius', () => {
  assert.strictEqual(findContainingLocation(inA, [shopA]), shopA);
  assert.strictEqual(findContainingLocation(nearA, [shopA]), shopA);
});
t('just outside the radius is null', () => {
  assert.strictEqual(findContainingLocation(farA, [shopA]), null);
});
t('radius defaults to 100', () => {
  const s = { id: 3, type: 'shop', latitude: '12.9716', longitude: '77.5946' };
  assert.strictEqual(findContainingLocation(nearA, [s]), s);
  assert.strictEqual(findContainingLocation(farA, [s]), null);
});
t('non-shop and missing coordinates ignored', () => {
  const warehouse = { id: 4, type: 'warehouse', latitude: '12.9716', longitude: '77.5946', geofence_radius: 100 };
  const noCoords = { id: 5, type: 'shop', latitude: null, longitude: null };
  assert.strictEqual(findContainingLocation(inA, [warehouse, noCoords]), null);
  assert.strictEqual(findContainingLocation(at(null, 77), [shopA]), null);
  assert.strictEqual(findContainingLocation(inA, []), null);
});
t('nearest of two overlapping shops wins', () => {
  const near = { id: 6, type: 'shop', latitude: '12.97165', longitude: '77.5946', geofence_radius: 500 };
  const far = { id: 7, type: 'shop', latitude: '12.9720', longitude: '77.5946', geofence_radius: 500 };
  assert.strictEqual(findContainingLocation(inA, [far, near]), near);
});
t('outside to inside gives one enter', () => {
  const r = nextGeofenceEvents(null, inA, [shopA, shopB]);
  assert.strictEqual(r.insideId, 1);
  assert.deepStrictEqual(r.events.map((e) => [e.location.id, e.event_type]), [[1, 'enter']]);
});
t('staying inside gives nothing', () => {
  const first = nextGeofenceEvents(null, inA, [shopA]);
  const second = nextGeofenceEvents(first.insideId, inA, [shopA]);
  assert.strictEqual(second.insideId, 1);
  assert.deepStrictEqual(second.events, []);
});
t('A to B gives exit A then enter B', () => {
  const r = nextGeofenceEvents(1, inB, [shopA, shopB]);
  assert.strictEqual(r.insideId, 2);
  assert.deepStrictEqual(r.events.map((e) => [e.location.id, e.event_type]), [[1, 'exit'], [2, 'enter']]);
});
t('inside to outside gives exit', () => {
  const r = nextGeofenceEvents(1, away, [shopA, shopB]);
  assert.strictEqual(r.insideId, null);
  assert.deepStrictEqual(r.events.map((e) => [e.location.id, e.event_type]), [[1, 'exit']]);
});
t('outside staying outside gives nothing', () => {
  const r = nextGeofenceEvents(null, away, [shopA]);
  assert.strictEqual(r.insideId, null);
  assert.deepStrictEqual(r.events, []);
});
t('roles', () => {
  const expected = { owner: false, manager: true, employee: true, counter_staff: false,
    florist_staff: true, delivery_partner: true, customer: false, helper: false };
  Object.keys(expected).forEach((role) => assert.strictEqual(canAutoClockIn(role), expected[role], role));
  assert.strictEqual(canAutoClockIn(undefined), false);
});
console.log(`${passed} passed`);
