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
const sm = loadModule(path.join(__dirname, '../src/utils/staffMoney.js'));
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
t('salaryTargetId never uses the salary row id', () => {
  assert.strictEqual(sm.salaryTargetId({ id: 99, user_id: 7 }), 7);
  assert.strictEqual(sm.salaryTargetId({ id: 5 }), 5);
});
t('previous and next cycle start', () => {
  assert.strictEqual(h.previousCycleStart('2026-11-01'), '2026-10-01');
  assert.strictEqual(h.previousCycleStart('2026-01-15'), '2025-12-15');
  assert.strictEqual(h.nextCycleStart('2026-12-05'), '2027-01-05');
  assert.strictEqual(h.nextCycleStart('2026-11-28'), '2026-12-28');
  assert.strictEqual(h.previousCycleStart(''), '');
});
t('startFromChoices current first then previous', () => {
  assert.deepStrictEqual(h.startFromChoices({ current_cycle: { start: '2026-11-01' } }),
    [{ value: '2026-11-01', label: '1 Nov' }, { value: '2026-10-01', label: '1 Oct' }]);
  assert.deepStrictEqual(h.startFromChoices(null), []);
});
t('wholeInRange', () => {
  assert.strictEqual(h.wholeInRange('28', 1, 28), 28);
  assert.strictEqual(h.wholeInRange('29', 1, 28), null);
  assert.strictEqual(h.wholeInRange('0', 1, 28), null);
  assert.strictEqual(h.wholeInRange('1.5', 1, 28), null);
  assert.strictEqual(h.wholeInRange('', 0, 31), null);
});
t('buildCardBody defaults and blanks', () => {
  const r = h.buildCardBody({ leaves: '', startDay: '', payday: '', startedOn: '', lastDay: '' });
  assert.deepStrictEqual(r.body, { paid_leaves_per_month: 0, cycle_start_day: 1, payday: null, pay_start_date: null, pay_end_date: null });
});
t('buildCardBody typed values, salary and start_from', () => {
  const r = h.buildCardBody({ leaves: '2', startDay: '5', payday: '10', startedOn: '2026-01-02', lastDay: '', monthlySalary: 6000, startFrom: '2026-11-05' });
  assert.deepStrictEqual(r.body, { paid_leaves_per_month: 2, cycle_start_day: 5, payday: 10, pay_start_date: '2026-01-02', pay_end_date: null, monthly_salary: 6000, start_from: '2026-11-05' });
});
t('buildCardBody points at the bad box', () => {
  assert.strictEqual(h.buildCardBody({ leaves: '40', startDay: '1', payday: '' }).field, 'paid_leaves_per_month');
  assert.strictEqual(h.buildCardBody({ leaves: '0', startDay: '31', payday: '' }).field, 'cycle_start_day');
  assert.strictEqual(h.buildCardBody({ leaves: '0', startDay: '1', payday: '29' }).field, 'payday');
});
t('goLiveConfirm copy', () => {
  assert.strictEqual(h.goLiveConfirm('Asha', '2026-11-01'), "From 1 Nov, Asha's pay is worked out on the pay account. Old Payroll stays as it is. Continue?");
});
t('salaryFromLine and onAccountLine', () => {
  assert.strictEqual(h.salaryFromLine(6000, '2026-12-01'), '₹6,000 from 1 Dec (current pay stays until then)');
  assert.strictEqual(h.alreadySetLine({ next_monthly_salary: 7000, next_salary_from: '2026-12-01' }), 'Already set: ₹7,000 from 1 Dec');
  assert.strictEqual(h.alreadySetLine({ next_monthly_salary: null }), '');
  assert.strictEqual(h.partialSaveMessage('Boom'), 'Salary saved. Pay account not changed: Boom');
  assert.strictEqual(h.onAccountLine({ payday: '2026-11-10' }), 'On pay account · payday 10');
  assert.strictEqual(h.onAccountLine({}), 'On pay account');
});
t('errorField reads body.field', () => {
  assert.strictEqual(h.errorField({ body: { field: 'payday' } }), 'payday');
  assert.strictEqual(h.errorField({ field: 'start_from' }), 'start_from');
  assert.strictEqual(h.errorField({ body: { field: 'zzz' } }), null);
  assert.strictEqual(h.errorText({ body: { message: 'A' }, message: 'B' }, 'C'), 'A');
});
console.log(`${n}/${n} passed`);
