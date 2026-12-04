// Plain-node tests for src/components/AppErrorBoundary.js. Run: node scripts/test-error-boundary.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

const rnStub = {
  View: 'View', Text: 'Text', TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (s) => s },
};
function loadModule(file) {
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const plain = m.require.bind(m);
  m.require = (id) => (id === 'react-native' ? rnStub : plain(id));
  m._compile(code, file);
  return m.exports;
}

const mod = loadModule(path.join(__dirname, '../src/components/AppErrorBoundary.js'));
const Boundary = mod.default || mod;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Build an instance whose setState applies synchronously.
function make(children = 'kids') {
  const inst = new Boundary({ children });
  inst.setState = (s) => { inst.state = { ...inst.state, ...(typeof s === 'function' ? s(inst.state) : s) }; };
  return inst;
}
function hasText(node, text) {
  if (node == null || typeof node === 'boolean') return false;
  if (typeof node === 'string') return node.includes(text);
  if (Array.isArray(node)) return node.some((n) => hasText(n, text));
  return hasText(node.props && node.props.children, text);
}

test('getDerivedStateFromError stores the error', () => {
  const err = new Error('boom');
  assert.strictEqual(Boundary.getDerivedStateFromError(err).error, err);
});
test('retry clears the error and bumps attempt', () => {
  const inst = make();
  inst.state = { ...inst.state, ...Boundary.getDerivedStateFromError(new Error('x')) };
  const before = inst.state.attempt;
  inst.retry();
  assert.strictEqual(inst.state.error, null);
  assert.strictEqual(inst.state.attempt, before + 1);
});
test('a second crash shows the screen again', () => {
  const inst = make();
  inst.state = { ...inst.state, ...Boundary.getDerivedStateFromError(new Error('1')) };
  inst.retry();
  inst.state = { ...inst.state, ...Boundary.getDerivedStateFromError(new Error('2')) };
  const out = inst.render();
  assert.ok(hasText(out, 'Something went wrong.'));
  assert.ok(hasText(out, 'Tap to try again'));
});
test('render without error returns children under key attempt', () => {
  const inst = make('kids');
  const out = inst.render();
  assert.strictEqual(String(out.key), String(inst.state.attempt));
  assert.strictEqual(out.props.children, 'kids');
  inst.retry();
  assert.strictEqual(String(inst.render().key), String(inst.state.attempt));
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('ok   -', t.name); } catch (e) { failed++; console.log('FAIL -', t.name, '\n    ', e.message); }
  }
  console.log(failed ? `${failed} failed` : `all ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
