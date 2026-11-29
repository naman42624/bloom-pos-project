// Plain-node tests for src/utils/billRules.js. Run: node scripts/test-bill-rules.js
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
const b = loadModule(path.join(__dirname, '../src/utils/billRules.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const flags = (show, reason, extra = {}) => ({ status: 'completed', can_bill: { show, reason }, bill_locked: false, ...extra });

test('server says show -> show', () =>
  assert.deepStrictEqual(b.canGenerateBill(flags(true, '')), { show: true, reason: '' }));
test('server reasons pass through', () => {
  ['earlier_day', 'no_gstin', 'refunded', 'cancelled', 'billed'].forEach((reason) =>
    assert.deepStrictEqual(b.canGenerateBill(flags(false, reason)), { show: false, reason }));
});
test('no can_bill flag (old server, missing sale) -> no button', () => {
  assert.deepStrictEqual(b.canGenerateBill({ status: 'completed' }), { show: false, reason: '' });
  assert.deepStrictEqual(b.canGenerateBill(null), { show: false, reason: '' });
});
test('show wins over a stray reason', () =>
  assert.deepStrictEqual(b.canGenerateBill(flags(true, 'billed')), { show: true, reason: '' }));
test('hint: earlier day for every role', () => {
  ['counter_staff', 'manager', 'owner'].forEach((role) =>
    assert.strictEqual(b.billHint({ role, sale: flags(false, 'earlier_day') }), 'Ask the owner for a bill on an earlier day'));
});
test('hint: no shop GSTIN tells the owner only', () => {
  assert.strictEqual(b.billHint({ role: 'owner', sale: flags(false, 'no_gstin') }), 'Add the shop GSTIN in Settings → Bill first');
  assert.strictEqual(b.billHint({ role: 'counter_staff', sale: flags(false, 'no_gstin') }), '');
  assert.strictEqual(b.billHint({ role: 'manager', sale: flags(false, 'no_gstin') }), '');
});
test('hint: none when the button shows or for billed/refunded/cancelled', () => {
  assert.strictEqual(b.billHint({ role: 'owner', sale: flags(true, '') }), '');
  ['billed', 'refunded', 'cancelled', ''].forEach((reason) =>
    assert.strictEqual(b.billHint({ role: 'owner', sale: flags(false, reason) }), ''));
});
test('items lock follows the server bill_locked flag only', () => {
  assert.strictEqual(b.billLocksItems({ has_bill: true, bill_locked: true }), true);
  // an old auto-numbered sale, or a bill with all paid refunded, is not locked
  assert.strictEqual(b.billLocksItems({ has_bill: true, bill_locked: false }), false);
  assert.strictEqual(b.billLocksItems({ has_bill: false }), false);
  assert.strictEqual(b.billLocksItems(null), false);
});
test('refund shown for a locked billed sale that is not finished and has no refund', () => {
  assert.strictEqual(b.showBilledRefund({ bill_locked: true, status: 'pending' }), true);
  assert.strictEqual(b.showBilledRefund({ bill_locked: true, status: 'ready' }), true);
  assert.strictEqual(b.showBilledRefund({ bill_locked: true, status: 'completed' }), false); // completed has its own Refund
  assert.strictEqual(b.showBilledRefund({ bill_locked: true, status: 'cancelled' }), false);
  assert.strictEqual(b.showBilledRefund({ bill_locked: true, status: 'preparing', refund: { amount: 10 } }), false);
  assert.strictEqual(b.showBilledRefund({ bill_locked: false, status: 'pending' }), false);
});
test('cleanBillPrefix: upper-case, letters/digits, 5 chars', () =>
  assert.strictEqual(b.cleanBillPrefix('ab-c 12345'), 'ABC12'));
test('cleanGstin: upper-case, 15 chars', () =>
  assert.strictEqual(b.cleanGstin('29abcde1234f1z5xx'), '29ABCDE1234F1Z5'));
let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('PASS', t.name); } catch (e) { failed++; console.log('FAIL', t.name, '-', e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
