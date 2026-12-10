// Plain-node tests for src/utils/ownerBook.js. Run: NODE_PATH="$PWD/node_modules" node scripts/test-owner-book.js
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

const b = loadModule(path.join(__dirname, '../src/utils/ownerBook.js'));
const tests = [];
const test = (n, f) => tests.push({ n, f });

const statement = {
  party: { name: 'Rose Vendor', kind: 'vendor', vendor_id: 3 },
  from: '2026-04-01',
  to: '2027-03-31',
  rows: [
    { sale_id: 1, date: '2026-12-10', invoice_number: 'INV-12', sale_number: 'S-1', vendor_order_ref: '556', items_short: 'Bunch of red roses, white lilies', total: 1000, paid: 0, left: 1000 },
    { sale_id: 2, date: '2026-12-11', invoice_number: null, sale_number: 'S-2', vendor_order_ref: null, items_short: '<b>Bold</b> & co', total: 125000, paid: 125000, left: 0 },
  ],
  totals: { total: 126000, paid: 125000, left: 1000 },
};

test('financialYear: December and February fall in the same April-March year', () => {
  assert.deepStrictEqual(b.financialYear('2026-12-10'), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepStrictEqual(b.financialYear('2027-02-01'), { from: '2026-04-01', to: '2027-03-31' });
});
test('financialYear: 31 March and 1 April edges', () => {
  assert.deepStrictEqual(b.financialYear('2027-03-31'), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepStrictEqual(b.financialYear('2027-04-01'), { from: '2027-04-01', to: '2028-03-31' });
  assert.strictEqual(b.financialYear('nope'), null);
});
test('previousFinancialYear and label', () => {
  assert.deepStrictEqual(b.previousFinancialYear('2026-12-10'), { from: '2025-04-01', to: '2026-03-31' });
  assert.strictEqual(b.financialYearLabel({ from: '2026-04-01', to: '2027-03-31' }), '2026-27');
});
test('formatRupees uses Indian grouping', () => {
  assert.strictEqual(b.formatRupees(125000), '₹1,25,000');
  assert.strictEqual(b.formatRupees(1000), '₹1,000');
  assert.strictEqual(b.formatRupees(999), '₹999');
  assert.strictEqual(b.formatRupees(12345678), '₹1,23,45,678');
  assert.strictEqual(b.formatRupees(1000.5), '₹1,000.50');
  assert.strictEqual(b.formatRupees(0), '₹0');
  assert.strictEqual(b.formatRupees('abc'), '₹0');
});
test('statementText: row shape and totals line at the end', () => {
  const t = b.statementText(statement);
  const lines = t.split('\n');
  assert.strictEqual(lines[lines.length - 1], 'Total ₹1,26,000 · Paid ₹1,25,000 · Left ₹1,000');
  assert.ok(lines.includes('10 Dec · #INV-12 (their 556) · Bunch of red roses, whi… · ₹1,000 · left ₹1,000'), t);
  assert.ok(lines.includes('11 Dec · #S-2 · <b>Bold</b> & co · ₹1,25,000 · paid'), t);
  assert.strictEqual(lines[0], 'Rose Vendor');
});
test('statementText: empty statement still ends with totals', () => {
  const t = b.statementText({ party: { name: 'X' }, rows: [], totals: { total: 0, paid: 0, left: 0 } });
  assert.ok(t.endsWith('Total ₹0 · Paid ₹0 · Left ₹0'));
  assert.ok(t.includes('No orders in these dates.'));
});
test('statementHtml escapes typed text', () => {
  const h = b.statementHtml(statement, 'Shop <i>Name</i>');
  assert.ok(!h.includes('<b>Bold</b>'));
  assert.ok(h.includes('&lt;b&gt;Bold&lt;/b&gt; &amp; co'));
  assert.ok(h.includes('Shop &lt;i&gt;Name&lt;/i&gt;'));
  assert.ok(h.includes('INV-12') && h.includes('S-2'));
  assert.ok(h.includes('₹1,26,000'));
});
test('orderNo falls back to sale_number', () => {
  assert.strictEqual(b.orderNo({ invoice_number: '', sale_number: 'S-9' }), 'S-9');
  assert.strictEqual(b.orderNo({ invoice_number: 'INV-1', sale_number: 'S-9' }), 'INV-1');
});
test('statementParams per group kind', () => {
  assert.deepStrictEqual(b.statementParams({ kind: 'vendor', vendor_id: 4, name: 'A' }), { vendor_id: 4 });
  assert.deepStrictEqual(b.statementParams({ kind: 'vendor', vendor_id: null, name: 'Old Name' }), { vendor_name: 'Old Name' });
  assert.deepStrictEqual(b.statementParams({ kind: 'customer', vendor_id: null, customer_id: 9 }), { customer_id: 9 });
  assert.strictEqual(b.statementParams({ kind: 'customer', vendor_id: null, customer_id: null }), null);
});
test('selectedDue sums only picked orders, never below 0', () => {
  const orders = [{ id: 1, left: 500 }, { id: 2, left: -20 }, { id: 3, left: 250.5 }];
  assert.strictEqual(b.selectedDue(orders, [1, 2, 3]), 750.5);
  assert.strictEqual(b.selectedDue(orders, [3]), 250.5);
});
test('markPaidMessage does not assume marked + skipped = sent', () => {
  assert.strictEqual(b.markPaidMessage({ marked: 2, amount: 12400, skipped: 0 }), 'Marked 2 orders paid, ₹12,400.');
  assert.strictEqual(b.markPaidMessage({ marked: 1, amount: 500, skipped: 1 }), 'Marked 1 order paid, ₹500. 1 could not be marked. Pull down to see the latest.');
  assert.strictEqual(b.markPaidMessage({ marked: 0, amount: 0, skipped: 0 }), 'Nothing was left to pay on these orders.');
  assert.strictEqual(b.markPaidMessage({ marked: 0, amount: 0, skipped: 2 }), '2 could not be marked. Pull down to see the latest.');
});

let failed = 0;
for (const t of tests) {
  try { t.f(); console.log(`PASS ${t.n}`); } catch (e) { failed++; console.log(`FAIL ${t.n}\n  ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
