// Plain-node tests for src/utils/riderSharing.js. Run: node scripts/test-rider-sharing.js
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

const { createLocationTaskHandler, shouldStopSharing, shouldRunForUser } =
  loadModule(path.join(__dirname, '../src/utils/riderSharing.js'));

const loc = (lat, lng, speed = 0) => ({ coords: { latitude: lat, longitude: lng, accuracy: 5, speed, heading: 90 } });

// answers: list of { status, body } or Error, used in order
function harness({ token = 't', answers = [] } = {}) {
  const calls = { posts: [], stops: 0, logs: [] };
  const queue = answers.slice();
  const handler = createLocationTaskHandler({
    readToken: async () => token,
    post: async (tok, body) => {
      calls.posts.push({ tok, body });
      const next = queue.shift() || { status: 200, body: { success: true } };
      if (next instanceof Error) throw next;
      return next;
    },
    stop: async () => { calls.stops++; },
    log: (...a) => { calls.logs.push(a); },
  });
  return { handler, calls };
}

const tests = [];
const test = (n, f) => tests.push([n, f]);

test('no token stops', async () => {
  const { handler, calls } = harness({ token: null });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
  assert.strictEqual(calls.posts.length, 0);
});
test('401 stops', async () => {
  const { handler, calls } = harness({ answers: [{ status: 401, body: {} }] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
});
test('403 stops', async () => {
  const { handler, calls } = harness({ answers: [{ status: 403, body: {} }] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
});
test('network error does not stop', async () => {
  const { handler, calls } = harness({ answers: [new Error('Network request failed')] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
  assert.ok(calls.logs.length >= 1);
});
test('a 500 does not stop', async () => {
  const { handler, calls } = harness({ answers: [{ status: 500, body: {} }] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
});
test('a task error does not post or stop', async () => {
  const { handler, calls } = harness();
  await handler({ error: new Error('x'), data: null });
  assert.strictEqual(calls.posts.length, 0);
  assert.strictEqual(calls.stops, 0);
});
test('posts the latest of several locations', async () => {
  const { handler, calls } = harness();
  await handler({ data: { locations: [loc(1, 1), loc(2, 2), loc(3, 4, 2)] } });
  assert.strictEqual(calls.posts.length, 1);
  const { tok, body } = calls.posts[0];
  assert.strictEqual(tok, 't');
  assert.strictEqual(body.latitude, 3);
  assert.strictEqual(body.longitude, 4);
  assert.strictEqual(body.is_moving, 1);
});
test('active then zero stops', async () => {
  const { handler, calls } = harness({ answers: [
    { status: 200, body: { success: true, active_deliveries: 2 } },
    { status: 200, body: { success: true, active_deliveries: 0 } },
  ] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
});
test('zero from the start does not stop', async () => {
  const { handler, calls } = harness({ answers: [
    { status: 200, body: { success: true, active_deliveries: 0 } },
    { status: 200, body: { success: true, active_deliveries: 0 } },
  ] });
  await handler({ data: { locations: [loc(1, 2)] } });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
});
test('missing field never stops', () => {
  let r = shouldStopSharing({ sawActive: true }, { success: true });
  assert.strictEqual(r.stop, false);
  assert.strictEqual(r.state.sawActive, true);
  r = shouldStopSharing({ sawActive: true }, null);
  assert.strictEqual(r.stop, false);
  r = shouldStopSharing({ sawActive: false }, { active_deliveries: 3 });
  assert.deepStrictEqual(r, { stop: false, state: { sawActive: true } });
  r = shouldStopSharing(r.state, { active_deliveries: 0 });
  assert.strictEqual(r.stop, true);
});
test('stops when the signed-in person is not a rider', () => {
  assert.strictEqual(shouldRunForUser({ id: 1, role: 'delivery_partner' }), true);
  for (const role of ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'helper', 'customer']) {
    assert.strictEqual(shouldRunForUser({ id: 2, role }), false, role);
  }
  assert.strictEqual(shouldRunForUser(null), false);
  assert.strictEqual(shouldRunForUser(undefined), false);
});

(async () => {
  let bad = 0;
  for (const [n, fn] of tests) {
    try { await fn(); console.log('ok   ' + n); } catch (e) { bad++; console.log('FAIL ' + n + ': ' + e.message); }
  }
  console.log(`${tests.length - bad}/${tests.length}`);
  process.exit(bad ? 1 : 0);
})();
