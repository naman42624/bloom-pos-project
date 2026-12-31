// Plain-node tests for src/utils/stockRules.js. Run: node scripts/test-stock-rules.js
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
const r = loadModule(path.join(__dirname, '../src/utils/stockRules.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('counts show whole numbers plainly and keep halves', () => {
  assert.strictEqual(r.fmtQty(12), '12');
  assert.strictEqual(r.fmtQty(12.5), '12.5');
  assert.strictEqual(r.fmtQty(-2), '−2');
  assert.strictEqual(r.fmtQty(null), '0');
});
test('status says it in words, not only colour', () => {
  assert.deepStrictEqual(r.stockStatus({ qty: -2, low_at: 5 }), { key: 'count', label: 'Count needed' });
  assert.deepStrictEqual(r.stockStatus({ qty: 3, low_at: 5 }), { key: 'low', label: 'Low' });
  assert.deepStrictEqual(r.stockStatus({ qty: 5, low_at: 5 }), { key: 'low', label: 'Low' });
  assert.strictEqual(r.stockStatus({ qty: 6, low_at: 5 }), null);
  assert.strictEqual(r.stockStatus({ qty: 0, low_at: null }), null);
});
test('packs become pieces', () => {
  assert.strictEqual(r.piecesFrom('5', '20'), 100);
  assert.strictEqual(r.piecesFrom('2.5', '10'), 25);
  assert.strictEqual(r.piecesFrom('', '20'), null);
  assert.strictEqual(r.piecesFrom('3', ''), 3);
  assert.strictEqual(r.piecesFrom('0', '20'), null);
  assert.strictEqual(r.piecesFrom('abc', '20'), null);
});
test('price per piece from price per pack', () => {
  assert.strictEqual(r.perPiece('400', '20'), 20);
  assert.strictEqual(r.perPiece('', '20'), null);
});
test('a variant is named with its item, Standard shows the item alone', () => {
  assert.strictEqual(r.variantName({ name: 'Teddy' }, { label: 'Brown · Medium', is_default: false }), 'Teddy · Brown · Medium');
  assert.strictEqual(r.variantName({ name: 'Ribbon' }, { label: 'Standard', is_default: true }), 'Ribbon');
});
test('picker rows: recent first, then by name; Standard hidden when the item has kinds and none in stock', () => {
  const items = [
    { material_id: 1, name: 'Teddy', variants: [{ id: 10, label: 'Standard', is_default: true, qty: 0 }, { id: 11, label: 'Brown', is_default: false, qty: 2 }, { id: 12, label: 'White', is_default: false, qty: 0 }] },
    { material_id: 2, name: 'Ribbon', variants: [{ id: 20, label: 'Standard', is_default: true, qty: 4 }] },
    { material_id: 3, name: 'Rose', variants: [{ id: 30, label: 'Standard', is_default: true, qty: 5 }, { id: 31, label: 'Red', is_default: false, qty: 1 }] },
  ];
  const rows = r.pickerRows(items, [12]);
  assert.deepStrictEqual(rows.map((x) => x.variant.id), [12, 20, 30, 31, 11]);
  assert.strictEqual(rows[0].title, 'Teddy · White');
  assert.strictEqual(rows[0].recent, true);
});
test('picker search matches item or kind, any case', () => {
  const items = [{ material_id: 1, name: 'Teddy', variants: [{ id: 11, label: 'Brown · Medium', is_default: false, qty: 2 }] }, { material_id: 2, name: 'Korean sheet', variants: [{ id: 21, label: 'Black floral', is_default: false, qty: 9 }] }];
  assert.deepStrictEqual(r.pickerRows(items, [], 'brown').map((x) => x.variant.id), [11]);
  assert.deepStrictEqual(r.pickerRows(items, [], 'KOREAN').map((x) => x.variant.id), [21]);
});
test('remembering recent picks keeps the newest first, no repeats, at most 8', () => {
  let list = [];
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 3]) list = r.rememberRecent(list, id);
  assert.deepStrictEqual(list, [3, 9, 8, 7, 6, 5, 4, 2]);
});
test('count lines: only typed boxes are sent, as numbers', () => {
  assert.deepStrictEqual(r.countLines({ 11: '4', 12: '', 13: '0', 14: ' 7 ' }), [{ variant_id: 11, counted: 4 }, { variant_id: 13, counted: 0 }, { variant_id: 14, counted: 7 }]);
});
test('count box problems in plain words', () => {
  assert.strictEqual(r.countProblem('-1'), 'Type 0 or more.');
  assert.strictEqual(r.countProblem('x'), 'Type a number.');
  assert.strictEqual(r.countProblem(''), '');
  assert.strictEqual(r.countProblem('3'), '');
});
test('a count difference is said in words', () => {
  assert.strictEqual(r.diffWords(-3), '3 fewer than the app had');
  assert.strictEqual(r.diffWords(2), '2 more than the app had');
  assert.strictEqual(r.diffWords(0), 'Same as the app');
});

test('history lines say what happened in words, with a sign when known', () => {
  assert.deepStrictEqual(r.historyLine({ type: 'arrived', quantity: 100, qty_before: 0, qty_after: 100 }), { what: 'Came in', change: '+100' });
  assert.deepStrictEqual(r.historyLine({ type: 'usage', quantity: 12 }), { what: 'Sold or used', change: '−12' });
  assert.deepStrictEqual(r.historyLine({ type: 'counted', quantity: 9, qty_before: 13, qty_after: 4 }), { what: 'Counted: 4 on the shelf', change: '−9' });
  assert.deepStrictEqual(r.historyLine({ type: 'counted', quantity: 0, qty_before: 4, qty_after: 4 }), { what: 'Counted: 4 on the shelf', change: '0' });
  assert.deepStrictEqual(r.historyLine({ type: 'thrown_away', quantity: 3, reason: 'Wilted' }), { what: 'Thrown away (Wilted)', change: '−3' });
  assert.deepStrictEqual(r.historyLine({ type: 'adjustment', quantity: 5 }), { what: 'Changed by hand', change: '5' });
  assert.deepStrictEqual(r.historyLine({ type: 'purchase', quantity: 20 }), { what: 'Came in (purchase order)', change: '+20' });
  assert.deepStrictEqual(r.historyLine({ type: 'something_new', quantity: 2 }), { what: 'something new', change: '2' });
});

test('history time: a date-only value shows the date alone, never a made-up hour', () => {
  assert.strictEqual(r.fmtWhen('2026-12-30'), '30 Dec');
  assert.strictEqual(r.fmtWhen('2026-12-30 14:05:00'), '30 Dec, 2:05 pm');
  assert.strictEqual(r.fmtWhen(''), '');
  assert.strictEqual(r.fmtWhen('rubbish'), 'rubbish');
});

test('a sale and its undo read in plain words', () => {
  assert.deepStrictEqual(r.historyLine({ type: 'sold', quantity: '3.00' }), { what: 'Sold', change: '−3' });
  assert.deepStrictEqual(r.historyLine({ type: 'return', quantity: '2.00' }), { what: 'Given back (sale undone)', change: '+2' });
});

test('the checkout picker shows only sold-as-is kinds with a price', () => {
  const items = [
    { material_id: 1, name: 'Teddy', sold_as_is: true, variants: [{ id: 10, label: 'Standard', is_default: 1, qty: 0 }, { id: 11, label: 'Brown', is_default: 0, qty: 2, selling_price: 450 }, { id: 12, label: 'White', is_default: 0, qty: 1, selling_price: null }] },
    { material_id: 2, name: 'Rose', sold_as_is: false, variants: [{ id: 20, label: 'Standard', is_default: 1, qty: 50, selling_price: 30 }] },
  ];
  assert.deepStrictEqual(r.pickerRows(items, [], '', { sellable: true }).map((r) => r.variant.id), [11]);
  assert.deepStrictEqual(r.pickerRows(items, [], '').map((r) => r.variant.id).sort(), [11, 12, 20]);
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log(`  ok   ${t.name}`); } catch (e) { failed += 1; console.log(`  FAIL ${t.name}\n       ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
