// Plain-node tests for src/utils/pasteCheckout.js. Run: NODE_PATH="$PWD/node_modules" node scripts/test-paste-checkout.js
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
const x = loadModule(path.join(__dirname, '../src/utils/pasteCheckout.js'));
const eq = assert.strictEqual, deq = assert.deepStrictEqual;
const tests = [];
const test = (n, f) => tests.push({ n, f });
const base = { pasted: false, paymentMode: 'pay_now', isOwner: true, advance: null, paidInFull: false, grandTotal: 900, vendorId: null, vendorRef: '', rush: false };

test('typed order sends nothing extra', () => {
  deq(x.pasteSaleExtras({ ...base }), {});
  deq(x.pasteSaleExtras({ ...base, paymentMode: 'later', isOwner: false, vendorId: 3, vendorRef: 'V1' }), {});
});
test('open + owner advance + vendor + rush', () => {
  deq(x.pasteSaleExtras({ ...base, pasted: true, paymentMode: 'open', advance: { amount: 200, method: 'upi' }, vendorId: 3, vendorRef: 'V1', rush: true }),
    { balance_open: true, priority: 'rush', owner_advance: { amount: 200, method: 'upi' }, vendor_id: 3, vendor_order_ref: 'V1' });
});
test('paid in full uses the final total', () => {
  eq(x.pasteSaleExtras({ ...base, pasted: true, paymentMode: 'open', advance: { amount: 500, method: 'upi' }, paidInFull: true, grandTotal: 1250 }).owner_advance.amount, 1250);
});
test('paid in full with no typed advance still sends the total, method defaults to upi', () => {
  deq(x.pasteSaleExtras({ ...base, pasted: true, paymentMode: 'later', paidInFull: true }).owner_advance, { amount: 900, method: 'upi' });
});
test('non-owner never sends owner fields', () => {
  deq(x.pasteSaleExtras({ ...base, pasted: true, paymentMode: 'open', isOwner: false, advance: { amount: 200, method: 'upi' }, paidInFull: true, vendorId: 3, vendorRef: 'V1' }), { balance_open: true });
});
test('typed order: open and rush still work, owner fields never', () => {
  deq(x.pasteSaleExtras({ ...base, paymentMode: 'open', advance: { amount: 200, method: 'upi' }, vendorId: 3, rush: true }), { balance_open: true, priority: 'rush' });
});
test('rush off adds no priority; blank vendor ref and zero advance add nothing', () => {
  deq(x.pasteSaleExtras({ ...base, pasted: true, paymentMode: 'later', advance: { amount: 0, method: 'cash' }, vendorRef: '  ' }), {});
});
test('pasted delivery needs only address and an item', () => {
  deq(x.pasteValidation({ pasted: true, needsDelivery: true, address: 'MG road', itemCount: 1 }), []);
  deq(x.pasteValidation({ pasted: true, needsDelivery: true, address: '', itemCount: 0 }), ['Delivery address is required.', 'Add at least one item.']);
  deq(x.pasteValidation({ pasted: true, needsDelivery: false, address: '', itemCount: 1 }), []);
});
test('parseAdvance reads amounts and refuses the rest', () => {
  eq(x.parseAdvance('200'), 200); eq(x.parseAdvance('₹1,200'), 1200); eq(x.parseAdvance(' ₹ 99.5 '), 99.5);
  for (const bad of ['abc', '-200', '₹', '0', '', '  ', '12abc', '1.2.3', null, undefined]) eq(x.parseAdvance(bad), null);
});
test('amountLeft takes the owner advance off the total', () => {
  eq(x.amountLeft(1800, '500', false), 1300); eq(x.amountLeft(1800, '', false), 1800); eq(x.amountLeft(1800, 'abc', false), 1800);
  eq(x.amountLeft(1800, '500', true), 0); eq(x.amountLeft(300, '500', false), 0);
});

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log('ok   ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n  ' + e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
