// Plain-node tests for src/utils/latestRequest.js. Run: node scripts/test-latest-request.js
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

const { makeLatest, isServerOrNetworkError } = loadModule(path.join(__dirname, '../src/utils/latestRequest.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('an older request is not current once a newer one starts', () => {
  const g = makeLatest();
  const a = g.begin();
  const b = g.begin();
  assert.strictEqual(g.current(a), false);
  assert.strictEqual(g.current(b), true);
});
test('a newer quiet request replaces an older quiet one', () => {
  const g = makeLatest();
  const a = g.begin(true);
  const b = g.begin(true);
  assert.strictEqual(g.current(a), false);
  assert.strictEqual(g.current(b), true);
});
test('a user request replaces a quiet one', () => {
  const g = makeLatest();
  const q = g.begin(true);
  const u = g.begin();
  assert.strictEqual(g.current(q), false);
  assert.strictEqual(g.current(u), true);
});
test('a quiet request waits for a user request, then is asked for once', () => {
  const g = makeLatest();
  const u = g.begin();
  assert.strictEqual(g.begin(true), 0);
  assert.strictEqual(g.begin(true), 0);
  assert.strictEqual(g.current(u), true);
  assert.strictEqual(g.end(u), true);
  const q = g.begin(true);
  assert.ok(q);
  assert.strictEqual(g.end(q), false);
});
test('nothing is asked for when no quiet request waited', () => {
  const g = makeLatest();
  assert.strictEqual(g.end(g.begin()), false);
});
test('an older user request ending does not let a quiet one in before the newer ends', () => {
  const g = makeLatest();
  const a = g.begin();
  const b = g.begin();
  assert.strictEqual(g.end(a), false);
  assert.strictEqual(g.begin(true), 0);
  assert.strictEqual(g.end(b), true);
});
test('only network and server errors stop a quiet reload', () => {
  for (const s of [0, undefined, 500, 503]) assert.strictEqual(isServerOrNetworkError({ status: s }), true, String(s));
  for (const s of [400, 401, 403, 404, 409]) assert.strictEqual(isServerOrNetworkError({ status: s }), false, String(s));
  assert.strictEqual(isServerOrNetworkError(undefined), true);
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('PASS', t.name); } catch (e) { failed++; console.log('FAIL', t.name, '\n  ', e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
