// Plain-node tests for src/utils/gallery.js. Run: node scripts/test-gallery.js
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

const g = loadModule(path.join(__dirname, '../src/utils/gallery.js'));
const tests = [];
const test = (n, f) => tests.push({ n, f });

test('role lists match the server', () => {
  assert.deepStrictEqual(g.GALLERY_ROLES.BROWSE, ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff']);
  assert.deepStrictEqual(g.GALLERY_ROLES.SELL, ['owner', 'manager', 'employee', 'counter_staff']);
  assert.deepStrictEqual(g.GALLERY_ROLES.EDIT, ['owner', 'manager']);
});
test('askPriceUrl keeps digits only and encodes the apostrophe message', () => {
  const u = g.askPriceUrl('+91 98765-43210', 'TR-142');
  assert.ok(u.startsWith('https://wa.me/919876543210?text='));
  const text = decodeURIComponent(u.split('?text=')[1]);
  assert.strictEqual(text, "Hi, what's the price for TR-142?");
  assert.ok(!/\s/.test(u));
});
test('uploadSummary exact copy and zero parts left out', () => {
  assert.strictEqual(g.uploadSummary({ added: 46, duplicate: 2, failed: 1 }),
    '✓ 46 added · ⟲ 2 already in gallery (skipped) · ✗ 1 failed — Retry');
  assert.strictEqual(g.uploadSummary({ added: 3 }), '✓ 3 added');
  assert.strictEqual(g.uploadSummary({ duplicate: 2 }), '⟲ 2 already in gallery (skipped)');
});
test('formatPriceGuide four cases', () => {
  assert.strictEqual(g.formatPriceGuide({ min: 1200, max: 1800 }), '₹1,200 – ₹1,800');
  assert.strictEqual(g.formatPriceGuide({ min: 1200, max: null }), 'From ₹1,200');
  assert.strictEqual(g.formatPriceGuide({ min: null, max: 1800 }), 'Up to ₹1,800');
  assert.strictEqual(g.formatPriceGuide({ min: null, max: null }), '');
});
test('toggleSelection adds and removes without mutating', () => {
  const a = new Set([1]);
  const b = g.toggleSelection(a, 2);
  assert.deepStrictEqual([...b].sort(), [1, 2]);
  assert.deepStrictEqual([...a], [1]);
  const c = g.toggleSelection(b, 1);
  assert.deepStrictEqual([...c], [2]);
});
test('mediaUrl joins an origin and leaves full urls alone', () => {
  assert.strictEqual(g.mediaUrl('/uploads/a.jpg', 'https://x.test'), 'https://x.test/uploads/a.jpg');
  assert.strictEqual(g.mediaUrl('https://y.test/a.jpg', 'https://x.test'), 'https://y.test/a.jpg');
  assert.strictEqual(g.mediaUrl(null, 'https://x.test'), null);
});

let failed = 0;
for (const t of tests) {
  try { t.f(); console.log('PASS', t.n); } catch (e) { failed++; console.log('FAIL', t.n, '-', e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
