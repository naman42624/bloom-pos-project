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
const T = '2026-11-29';
const sale = (o = {}) => ({ status: 'completed', has_bill: false, bill_day: T, ...o });

test('owner + yesterday -> show', () =>
  assert.deepStrictEqual(b.canGenerateBill({ role: 'owner', sale: sale({ bill_day: '2026-11-28' }), today: T }), { show: true, reason: '' }));
test('counter_staff + today -> show', () =>
  assert.deepStrictEqual(b.canGenerateBill({ role: 'counter_staff', sale: sale(), today: T }), { show: true, reason: '' }));
test('counter_staff + yesterday -> earlier_day', () =>
  assert.deepStrictEqual(b.canGenerateBill({ role: 'counter_staff', sale: sale({ bill_day: '2026-11-28' }), today: T }), { show: false, reason: 'earlier_day' }));
test('manager and employee today -> show', () => {
  assert.strictEqual(b.canGenerateBill({ role: 'manager', sale: sale(), today: T }).show, true);
  assert.strictEqual(b.canGenerateBill({ role: 'employee', sale: sale(), today: T }).show, true);
});
test('florist_staff -> no', () =>
  assert.deepStrictEqual(b.canGenerateBill({ role: 'florist_staff', sale: sale(), today: T }), { show: false, reason: '' }));
test('helper, customer, missing role -> no', () => {
  ['helper', 'customer', undefined].forEach((role) =>
    assert.strictEqual(b.canGenerateBill({ role, sale: sale(), today: T }).show, false));
});
test('has_bill -> no', () =>
  assert.deepStrictEqual(b.canGenerateBill({ role: 'owner', sale: sale({ has_bill: true }), today: T }), { show: false, reason: '' }));
test('cancelled -> no', () =>
  assert.deepStrictEqual(b.canGenerateBill({ role: 'owner', sale: sale({ status: 'cancelled' }), today: T }), { show: false, reason: '' }));
test('no sale -> no', () =>
  assert.strictEqual(b.canGenerateBill({ role: 'owner', sale: null, today: T }).show, false));
test('billed sale locks items unless fully refunded', () => {
  assert.strictEqual(b.billLocksItems({ has_bill: true }), true);
  assert.strictEqual(b.billLocksItems({ has_bill: false }), false);
  assert.strictEqual(b.billLocksItems(null), false);
});
test('cleanBillPrefix: upper-case, letters/digits, 5 chars', () =>
  assert.strictEqual(b.cleanBillPrefix('ab-c 12345'), 'ABC12'));
test('cleanGstin: upper-case, 15 chars', () =>
  assert.strictEqual(b.cleanGstin('29abcde1234f1z5xx'), '29ABCDE1234F1Z5'));
test('shopToday: YYYY-MM-DD in Asia/Kolkata', () => {
  // 2026-11-29 20:00 UTC is already 30 Nov 01:30 in India
  assert.strictEqual(b.shopToday(new Date('2026-11-29T20:00:00Z')), '2026-11-30');
  assert.strictEqual(b.shopToday(new Date('2026-11-29T10:00:00Z')), '2026-11-29');
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('PASS', t.name); } catch (e) { failed++; console.log('FAIL', t.name, '-', e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
