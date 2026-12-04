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

const { createLocationTaskHandler, shouldStopSharing, shouldRunForUser, sharingPersonMatches } =
  loadModule(path.join(__dirname, '../src/utils/riderSharing.js'));

const loc = (lat, lng, speed = 0) => ({ coords: { latitude: lat, longitude: lng, accuracy: 5, speed, heading: 90 } });

// answers: list of { status, body } or Error, used in order
const RIDER = { id: 13855, role: 'delivery_partner' };
function harness({ token = 't', answers = [], sharingId = 13855, signedIn = RIDER, store } = {}) {
  const calls = { posts: [], stops: 0, logs: [] };
  const queue = answers.slice();
  const handler = createLocationTaskHandler({
    readToken: async () => token,
    readSharingUserId: async () => sharingId,
    readSignedInUser: async () => signedIn,
    post: async (tok, body) => {
      calls.posts.push({ tok, body });
      const next = queue.shift() || { status: 200, body: { success: true } };
      if (next instanceof Error) throw next;
      return next;
    },
    stop: async () => { calls.stops++; },
    log: (...a) => { calls.logs.push(a); },
    ...(store ? {
      readSawActive: async () => store.sawActive,
      writeSawActive: async (on) => { store.sawActive = on; store.writes.push(on); },
    } : {}),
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
test('a new run starting at 0 does not stop after an earlier run stopped', async () => {
  const { handler, calls } = harness({ answers: [
    { status: 200, body: { active_deliveries: 1 } },
    { status: 200, body: { active_deliveries: 0 } },
    { status: 200, body: { active_deliveries: 0 } },
  ] });
  await handler({ data: { locations: [loc(1, 2)] } });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
  handler.reset(); // what Start does before the service begins
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
});
test('a stop resets the run even without reset()', async () => {
  const { handler, calls } = harness({ answers: [
    { status: 200, body: { active_deliveries: 1 } },
    { status: 200, body: { active_deliveries: 0 } },
    { status: 200, body: { active_deliveries: 0 } },
  ] });
  await handler({ data: { locations: [loc(1, 2)] } });
  await handler({ data: { locations: [loc(1, 2)] } });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
});
test('same person posts', async () => {
  const { handler, calls } = harness({ sharingId: '13855', signedIn: RIDER });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.posts.length, 1);
  assert.strictEqual(calls.stops, 0);
});
test('a different signed-in person stops without posting', async () => {
  const { handler, calls } = harness({ signedIn: { id: 999, role: 'delivery_partner' } });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.posts.length, 0);
  assert.strictEqual(calls.stops, 1);
});
test('nobody signed in stops without posting', async () => {
  const { handler, calls } = harness({ signedIn: null });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.posts.length, 0);
  assert.strictEqual(calls.stops, 1);
});
test('no saved sharing person stops without posting', async () => {
  const { handler, calls } = harness({ sharingId: null });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.posts.length, 0);
  assert.strictEqual(calls.stops, 1);
});
// Kept on the phone between runs of the JS runtime (Android restarts the service).
const phoneStore = (sawActive = false) => ({ sawActive, writes: [] });
test('restart after an active answer, then 0, stops', async () => {
  const store = phoneStore();
  const first = harness({ store, answers: [{ status: 200, body: { active_deliveries: 2 } }] });
  await first.handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(first.calls.stops, 0);
  assert.strictEqual(store.sawActive, true);
  // process restart: a brand-new handler with fresh memory, same phone storage
  const second = harness({ store, answers: [{ status: 200, body: { active_deliveries: 0 } }] });
  await second.handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(second.calls.stops, 1);
  assert.strictEqual(store.sawActive, false);
});
test('a fresh handler with nothing saved does not stop at 0', async () => {
  const store = phoneStore(false);
  const { handler, calls } = harness({ store, answers: [{ status: 200, body: { active_deliveries: 0 } }] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
  assert.strictEqual(store.sawActive, false);
});
test('Start (reset) clears the saved state', async () => {
  const store = phoneStore(true); // left from an earlier run
  const { handler, calls } = harness({ store, answers: [{ status: 200, body: { active_deliveries: 0 } }] });
  await handler.reset();
  assert.strictEqual(store.sawActive, false);
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
});
test('saved state is written once when it turns on', async () => {
  const store = phoneStore();
  const { handler } = harness({ store, answers: [
    { status: 200, body: { active_deliveries: 1 } },
    { status: 200, body: { active_deliveries: 3 } },
  ] });
  await handler({ data: { locations: [loc(1, 2)] } });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.deepStrictEqual(store.writes, [true]);
});
test('a stop for another reason clears the saved state', async () => {
  const store = phoneStore(true);
  const { handler, calls } = harness({ store, answers: [{ status: 401, body: {} }] });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 1);
  assert.strictEqual(store.sawActive, false);
});
test('a failed read of the saved state never stops', async () => {
  const calls = { stops: 0 };
  const handler = createLocationTaskHandler({
    readToken: async () => 't', readSharingUserId: async () => 13855, readSignedInUser: async () => RIDER,
    post: async () => ({ status: 200, body: { active_deliveries: 0 } }),
    stop: async () => { calls.stops++; },
    readSawActive: async () => { throw new Error('disk'); },
  });
  await handler({ data: { locations: [loc(1, 2)] } });
  assert.strictEqual(calls.stops, 0);
});
test('sharingPersonMatches', () => {
  assert.strictEqual(sharingPersonMatches(13855, RIDER), true);
  assert.strictEqual(sharingPersonMatches('13855', RIDER), true);
  assert.strictEqual(sharingPersonMatches(13855, { id: 13855, role: 'counter_staff' }), false);
  assert.strictEqual(sharingPersonMatches(13855, { id: 1, role: 'delivery_partner' }), false);
  assert.strictEqual(sharingPersonMatches(null, RIDER), false);
  assert.strictEqual(sharingPersonMatches(13855, null), false);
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
