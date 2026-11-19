// Plain-node tests for src/utils/payAccount.js. Run: node scripts/test-pay-account.js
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
const h = loadModule(path.join(__dirname, '../src/utils/payAccount.js'));
let n = 0;
const t = (name, fn) => { fn(); n += 1; console.log('ok', name); };

t('cycleLabel', () => assert.strictEqual(h.cycleLabel({ start: '2026-11-01', end: '2026-11-30' }), '1 Nov – 30 Nov'));
t('dueLine due', () => assert.deepStrictEqual(h.dueLine(4500), { text: '₹4,500 to pay', tone: 'due' }));
t('dueLine zero', () => assert.deepStrictEqual(h.dueLine(0), { text: 'All paid', tone: 'zero' }));
t('dueLine tiny float is zero', () => assert.strictEqual(h.dueLine(0.001).tone, 'zero'));
t('dueLine over', () => assert.deepStrictEqual(h.dueLine(-300), { text: 'Paid ₹300 extra — taken off next month', tone: 'over' }));
t('dayKindLabel', () => {
  assert.deepStrictEqual(['present', 'half', 'off', 'future', 'outside'].map(h.dayKindLabel),
    ['Present', 'Half day', 'Day off', 'Not yet', 'Not working here']);
});
t('nextMark cycle', () => {
  assert.strictEqual(h.nextMark('present'), 'half');
  assert.strictEqual(h.nextMark('half'), 'leave');
  assert.strictEqual(h.nextMark('leave'), 'absent');
  assert.strictEqual(h.nextMark('absent'), 'present');
  assert.strictEqual(h.nextMark('off'), 'present');
  assert.strictEqual(h.nextMark(null), 'present');
});
t('breakdownRows skips zeros', () => {
  const rows = h.breakdownRows({ earned: 5000, leave_pay: 0, bonus: 0, fine: 0, corrections: 0, carried: 0, km_carry: 0, given_total: 0, paid_total: 0, due: 5000 });
  assert.deepStrictEqual(rows.map((r) => r.label), ['Earned', 'Due']);
  const z = h.breakdownRows({ earned: 0, due: 0 });
  assert.deepStrictEqual(z.map((r) => r.label), ['Earned', 'Due']);
});
t('breakdownRows order and signs', () => {
  const rows = h.breakdownRows({ earned: 5000, leave_pay: 100, bonus: 200, fine: 50, corrections: -30, carried: -300, km_carry: 40, given_total: 1000, paid_total: 2000, due: 1960 });
  assert.deepStrictEqual(rows.map((r) => r.label + r.sign + r.amount),
    ['Earned+5000', 'Leave pay+100', 'Bonus+200', 'Fine-50', 'Corrections-30', 'Carried-300', 'Rider km+40', 'Given-1000', 'Paid-2000', 'Due=1960']);
});
t('breakdownRows negative km adds up to Due', () => {
  const r = { earned: 5000, km_carry: -200, given_total: 1000, due: 3800 };
  const rows = h.breakdownRows(r);
  assert.deepStrictEqual(rows.map((x) => x.label + x.sign + x.amount), ['Earned+5000', 'Rider km-200', 'Given-1000', 'Due=3800']);
  const sum = rows.filter((x) => x.sign !== '=').reduce((a, x) => a + (x.sign === '+' ? x.amount : -x.amount), 0);
  assert.strictEqual(sum, 3800);
});
t('nextMark leave and absent follow the cycle', () => {
  assert.strictEqual(h.nextMark('leave'), 'absent');
  assert.strictEqual(h.nextMark('absent'), 'present');
});
t('dayKindLabel unknown is empty', () => assert.strictEqual(h.dayKindLabel('zzz'), ''));
console.log(`${n}/${n} passed`);
