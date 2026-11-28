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
t('startFromChoices: previous month first when it is unpaid', () => {
  assert.deepStrictEqual(h.startFromChoices({ current_cycle: { start: '2026-11-01' }, prev_cycle_unpaid: true }),
    [{ value: '2026-10-01', label: '1 Oct' }, { value: '2026-11-01', label: '1 Nov' }]);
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
  assert.strictEqual(h.goLiveConfirm('Asha', '2026-11-01'), "From 1 Nov, Asha's pay is worked out on the pay account. Old Payroll stays as it is.\nSundays and days off past the paid leave are cut from pay.\nContinue?");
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
t('salaryShown: the salary in effect now, else the saved one', () => {
  assert.strictEqual(h.salaryShown({ monthly_salary: 5000 }, { salary_now: 6000 }), 6000);
  assert.strictEqual(h.salaryShown({ monthly_salary: 5000 }, null), 5000);
  assert.strictEqual(h.salaryShown({ monthly_salary: 5000 }, { salary_now: null }), 5000);
});
t('salaryChangeToSend: only a salary the owner typed, and not the one already coming', () => {
  const card = { on_account: true, salary_now: 6000, salary_next: 7000 };
  assert.strictEqual(h.salaryChangeToSend(card, '6000', false), null);
  assert.strictEqual(h.salaryChangeToSend(card, '8000', true), 8000);
  assert.strictEqual(h.salaryChangeToSend(card, '7000', true), null);
  assert.strictEqual(h.salaryChangeToSend(card, '6000', true), 6000);
  assert.strictEqual(h.salaryChangeToSend(card, '', true), null);
});
t('kmBalanceHint: only when the shop owes km and nothing is due', () => {
  assert.strictEqual(h.kmBalanceHint({ carried_paise: 5000 }, 0), 'Pay the km balance from Rider km.');
  assert.strictEqual(h.kmBalanceHint({ carried_paise: 5000 }, -10), 'Pay the km balance from Rider km.');
  assert.strictEqual(h.kmBalanceHint({ carried_paise: 5000 }, 100), '');
  assert.strictEqual(h.kmBalanceHint({ carried_paise: -5000 }, 0), '');
  assert.strictEqual(h.kmBalanceHint(null, 0), '');
});
t('payNoteTarget: pay notes open Pay account, owner only', () => {
  const data = { screen: 'PayAccount', user_id: 7, name: 'Asha', cycle_start: '2026-10-01' };
  assert.deepStrictEqual(h.payNoteTarget(data, 'owner'), { userId: 7, name: 'Asha' });
  assert.deepStrictEqual(h.payNoteTarget({ screen: 'PayAccount', userId: 7 }, 'owner'), { userId: 7, name: '' });
  assert.strictEqual(h.payNoteTarget(data, 'manager'), null);
  assert.strictEqual(h.payNoteTarget({ screen: 'SaleDetail', saleId: 1 }, 'owner'), null);
  assert.strictEqual(h.payNoteTarget({ screen: 'PayAccount' }, 'owner'), null);
});
// ─── Task 8: Pay account screen helpers ───
t('sortPeople: on the account by payday then name; others by name', () => {
  const r = h.sortPeople([
    { user_id: 1, name: 'Zed', on_account: true, payday: '2026-12-05' },
    { user_id: 2, name: 'Asha', on_account: true, payday: '2026-12-10' },
    { user_id: 3, name: 'Bina', on_account: true, payday: '2026-12-05' },
    { user_id: 4, name: 'Om', on_account: false, payday: '2026-12-01' },
    { user_id: 5, name: 'Ali', on_account: false },
  ]);
  assert.deepStrictEqual(r.onAccount.map((p) => p.name), ['Bina', 'Zed', 'Asha']);
  assert.deepStrictEqual(r.notOn.map((p) => p.name), ['Ali', 'Om']);
  assert.deepStrictEqual(h.sortPeople(null), { onAccount: [], notOn: [] });
});
t('daysToShow: off, half, short and marked days only; all when asked', () => {
  const days = [
    { date: '2026-11-01', kind: 'present', marked: null, partial_candidate: false },
    { date: '2026-11-02', kind: 'off', marked: null, partial_candidate: false },
    { date: '2026-11-03', kind: 'half', marked: 'half', partial_candidate: false },
    { date: '2026-11-04', kind: 'present', marked: null, partial_candidate: true },
    { date: '2026-11-05', kind: 'present', marked: 'present', partial_candidate: false },
    { date: '2026-11-06', kind: 'future', marked: null, partial_candidate: false },
    { date: '2026-11-07', kind: 'outside', marked: null, partial_candidate: false },
  ];
  assert.deepStrictEqual(h.daysToShow(days, false).map((d) => d.date.slice(8)), ['02', '03', '04', '05']);
  assert.strictEqual(h.daysToShow(days, true).length, 7);
  assert.deepStrictEqual(h.daysToShow(null, false), []);
});
t('dayRowLabel uses the mark, then the kind, and flags short days', () => {
  assert.strictEqual(h.dayRowLabel({ kind: 'off', marked: 'leave' }), 'Leave');
  assert.strictEqual(h.dayRowLabel({ kind: 'off', marked: 'absent' }), 'Absent');
  assert.strictEqual(h.dayRowLabel({ kind: 'off', marked: null }), 'Day off');
  assert.strictEqual(h.dayRowLabel({ kind: 'present', marked: null, partial_candidate: true }), 'Present · came late or left early');
  assert.strictEqual(h.dayRowLabel({ kind: 'half', marked: 'half', partial_candidate: true }), 'Half day');
});
t('dayName: weekday and day without a timezone shift', () => {
  assert.strictEqual(h.dayName('2026-11-01'), 'Sun 1 Nov');
  assert.strictEqual(h.dayName('2026-11-30'), 'Mon 30 Nov');
  assert.strictEqual(h.dayName(''), '');
});
t('markName', () => {
  assert.deepStrictEqual(['present', 'half', 'leave', 'absent'].map(h.markName), ['Present', 'Half day', 'Leave', 'Absent']);
});
t('payAmountDefault: due + km applied - shopping taken, in paise', () => {
  assert.strictEqual(h.payAmountDefault({ due: 5000.1, shoppingTotal: 200.2, take: true, kmPaise: 4000, applyKm: true }), 483990);
  assert.strictEqual(h.payAmountDefault({ due: 5000, shoppingTotal: 200, take: false, kmPaise: -4000, applyKm: false }), 500000);
  assert.strictEqual(h.payAmountDefault({ due: 5000, kmPaise: -4000, applyKm: true }), 496000);
});
t('checkPayAmount: typed rupees up to the most, never only the km part', () => {
  const base = { due: 5000, shoppingTotal: 0, take: false, kmPaise: 0, applyKm: false };
  assert.deepStrictEqual(h.checkPayAmount('2000', base), { paise: 200000 });
  assert.deepStrictEqual(h.checkPayAmount('5000.00', base), { paise: 500000 });
  assert.strictEqual(h.checkPayAmount('5000.01', base).error, 'Pay up to ₹5,000. That is all that is due.');
  assert.strictEqual(h.checkPayAmount('0', base).error, 'Type the amount you are paying, like 2000.');
  assert.strictEqual(h.checkPayAmount('12.345', base).error, 'Type the amount you are paying, like 2000.');
  assert.strictEqual(h.checkPayAmount('abc', base).error, 'Type the amount you are paying, like 2000.');
  const km = { ...base, kmPaise: 30000, applyKm: true };
  assert.strictEqual(h.checkPayAmount('300', km).error, 'Pay more than the km balance (₹300), or untick Apply km balance.');
  assert.deepStrictEqual(h.checkPayAmount('5300', km), { paise: 530000 });
});
t('dueAfterPaise and canPayAndLock', () => {
  const p = { due: 5000, shoppingTotal: 100, take: true, kmPaise: 0, applyKm: false };
  assert.strictEqual(h.dueAfterPaise(490000, p), 0);
  assert.strictEqual(h.dueAfterPaise(200000, p), 290000);
  assert.strictEqual(h.canPayAndLock(490000, p, true), true);
  assert.strictEqual(h.canPayAndLock(490000, p, false), false);
  assert.strictEqual(h.canPayAndLock(200000, p, true), false);
});
t('buildPayBody', () => {
  const b = h.buildPayBody({ cycleStart: '2026-10-01', paise: 490000, method: 'upi', due: 5000, locationId: 4, take: true, shoppingTotal: 100, applyKm: false, kmPaise: 0 });
  assert.deepStrictEqual(b, { cycle_start: '2026-10-01', amount: '4900.00', method: 'upi', expected_due: '5000.00', location_id: 4, take_shopping: { expected_total: '100.00' } });
  const k = h.buildPayBody({ cycleStart: '2026-10-01', paise: 100, method: 'cash', due: 0.5, locationId: 4, take: true, shoppingTotal: 0, applyKm: true, kmPaise: -250 });
  assert.deepStrictEqual(k, { cycle_start: '2026-10-01', amount: '1.00', method: 'cash', expected_due: '0.50', location_id: 4, apply_km: { expected_paise: -250 } });
});
t('buildLineBody: bonus, fine, correction with a sign', () => {
  assert.deepStrictEqual(h.buildLineBody({ kind: 'bonus', amountText: '500', reason: ' Diwali ', cycleStart: '2026-10-01' }),
    { body: { cycle_start: '2026-10-01', kind: 'bonus', amount: '500.00', reason: 'Diwali' } });
  assert.deepStrictEqual(h.buildLineBody({ kind: 'correction', amountText: '20.5', reason: 'x', minus: true, cycleStart: '2026-10-01' }).body.amount, '-20.50');
  assert.deepStrictEqual(h.buildLineBody({ kind: 'fine', amountText: '50', reason: 'late', minus: true, cycleStart: '2026-10-01' }).body.amount, '50.00');
  assert.strictEqual(h.buildLineBody({ kind: 'bonus', amountText: '0', reason: 'x', cycleStart: 'c' }).error, 'Type an amount, like 500.');
  assert.strictEqual(h.buildLineBody({ kind: 'bonus', amountText: '5', reason: '  ', cycleStart: 'c' }).error, 'Type a reason, like Diwali bonus.');
  assert.strictEqual(h.buildLineBody({ kind: 'bonus', amountText: '5', reason: 'x'.repeat(201), cycleStart: 'c' }).error, 'Keep the reason under 200 letters.');
});
t('lineText: kind and signed amount', () => {
  assert.strictEqual(h.lineText({ kind: 'bonus', amount: 500 }), 'Bonus +₹500');
  assert.strictEqual(h.lineText({ kind: 'fine', amount: -50 }), 'Fine −₹50');
  assert.strictEqual(h.lineText({ kind: 'correction', amount: -20.5 }), 'Correction −₹20.5');
});
t('leavePayPaise rounds once: salary x days / 30', () => {
  assert.strictEqual(h.leavePayPaise(5000, 13), 216667);
  assert.strictEqual(h.leavePayPaise(6000, 0), 0);
  assert.strictEqual(h.leavePayPaise(5000, 1.5), 25000);
});
t('leaveChoices copy', () => {
  assert.deepStrictEqual(h.leaveChoices({ salary: 6000, unused_leave: 2 }).map((c) => [c.value, c.label]),
    [['lapse', 'Lapse'], ['carry', 'Carry to next month'], ['pay', 'Pay ₹400']]);
  assert.deepStrictEqual(h.leaveChoices({ salary: 6000, unused_leave: 0 }), []);
});
t('pickShop: primary, then active, then the only one', () => {
  const locs = [{ id: 4, name: 'A' }, { id: 7, name: 'B' }];
  assert.strictEqual(h.pickShop(locs, 7, 4), 7);
  assert.strictEqual(h.pickShop(locs, 99, 4), 4);
  assert.strictEqual(h.pickShop(locs, null, null), 4);
  assert.strictEqual(h.pickShop([], 7, null), 7);
  assert.strictEqual(h.pickShop([], null, null), null);
});
t('isRegisterClosed matches the server copy', () => {
  assert.strictEqual(h.isRegisterClosed("Register isn't open — open it before taking a cash payment."), true);
  assert.strictEqual(h.isRegisterClosed('Pick a shop for this payment.'), false);
});
t('payOrderNote: only the earliest open month takes pay', () => {
  assert.strictEqual(h.payOrderNote({ cycle: { start: '2026-11-01' }, locked: false, earliest_open_start: '2026-10-01' }),
    "Pay 1 Oct's month first, then lock it.");
  assert.strictEqual(h.payOrderNote({ cycle: { start: '2026-10-01' }, locked: false, earliest_open_start: '2026-10-01' }), '');
  assert.strictEqual(h.payOrderNote({ cycle: { start: '2026-09-01' }, locked: true, earliest_open_start: '2026-10-01' }), '');
});
t('serverWords: server copy, else the plain network message', () => {
  assert.strictEqual(h.serverWords({ body: { message: 'Pick a shop for this payment.' }, message: 'x' }, 'f'), 'Pick a shop for this payment.');
  assert.strictEqual(h.serverWords({ status: 0, raw_message: 'TypeError: Failed to fetch', message: 'No internet.' }, 'f'), 'No internet.');
  assert.strictEqual(h.serverWords(null, 'f'), 'f');
});
t('shoppingFits and its line', () => {
  assert.strictEqual(h.shoppingFits(500, 500, 0), true);
  assert.strictEqual(h.shoppingFits(500.01, 500, 0), false);
  assert.strictEqual(h.shoppingFits(600, 500, 10000), true);
  assert.strictEqual(h.shoppingFits(600, 500, -100), false);
  assert.strictEqual(h.shoppingFits(0, 500, 0), false);
  assert.strictEqual(h.shoppingTooBigLine(1200), 'Shopping money ₹1,200 is more than what is due. It stays open.');
});
t('isOnPayAccountRefusal: only the exact 409', () => {
  const msg = 'Asha is on the new pay account. Pay from Pay account → Asha.';
  assert.strictEqual(h.isOnPayAccountRefusal({ status: 409, body: { message: msg } }), true);
  assert.strictEqual(h.isOnPayAccountRefusal({ status: 409, raw_message: msg }), true);
  assert.strictEqual(h.isOnPayAccountRefusal({ status: 400, body: { message: msg } }), false);
  assert.strictEqual(h.isOnPayAccountRefusal({ status: 409, body: { message: 'Shopping money changed' } }), false);
  assert.strictEqual(h.isOnPayAccountRefusal(null), false);
});
t('payslipNeighbours: only the person own months', () => {
  const cycles = [{ start: '2026-11-01' }, { start: '2026-10-01' }, { start: '2026-09-01' }];
  assert.deepStrictEqual(h.payslipNeighbours(cycles, '2026-10-01'), { prev: '2026-09-01', next: '2026-11-01' });
  assert.deepStrictEqual(h.payslipNeighbours(cycles, '2026-09-01'), { prev: null, next: '2026-10-01' });
  assert.deepStrictEqual(h.payslipNeighbours(cycles, '2026-11-01'), { prev: '2026-10-01', next: null });
  assert.deepStrictEqual(h.payslipNeighbours(cycles, '2026-08-01'), { prev: null, next: null });
  assert.deepStrictEqual(h.payslipNeighbours(undefined, '2026-08-01'), { prev: null, next: null });
});
t('rowSignText', () => {
  assert.strictEqual(h.rowSignText({ sign: '+' }, 100), '+');
  assert.strictEqual(h.rowSignText({ sign: '-' }, 100), '−');
  assert.strictEqual(h.rowSignText({ sign: '=' }, -5), '−');
  assert.strictEqual(h.rowSignText({ sign: '=' }, 5), '');
});
// ─── Loans (staff pay PR 5, Task 4) ───
t('loanCutLine: instalment and what is left', () => {
  assert.strictEqual(h.loanCutLine({ amount: 1000, left_after: 9000 }), 'Cut this month ₹1,000 · ₹9,000 left after this');
  assert.strictEqual(h.loanCutLine({ amount: 126.67, instalment: 500, left_after: 873.33, edited: false }), 'Cut this month ₹126.67 (usually ₹500, not enough pay left) · ₹873.33 left after this');
  assert.strictEqual(h.loanCutLine({ amount: 200, instalment: 500, left_after: 800, edited: true }), 'Cut this month ₹200 · ₹800 left after this');
  assert.strictEqual(h.loanCutLine({ amount: 300, instalment: 500, left_after: 0, edited: false }), 'Cut this month ₹300 · ₹0 left after this');
  assert.strictEqual(h.loanCutLine({ amount: 0, instalment: 100, left_after: 200, edited: false }), 'Nothing cut this month, no pay left · ₹200 left');
  assert.strictEqual(h.loanCutLine({ amount: 0, instalment: 100, left_after: 200, edited: true }), 'Skipped this month · ₹200 left');
});
t('loanCutLine: a skipped month', () => {
  assert.strictEqual(h.loanCutLine({ amount: 0, left_after: 9000 }), 'Skipped this month · ₹9,000 left');
});
t('checkCutAmount: over what is left uses the server words', () => {
  const r = h.checkCutAmount('9000.01', { amount: 1000, left_before: 9000 }, 5000);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.message, 'Only ₹9,000 is left on this loan. Cut that or less.');
});
t('checkCutAmount: 0 skips', () => {
  assert.deepStrictEqual(h.checkCutAmount('0', { amount: 1000, left_before: 9000 }, 5000), { ok: true, paise: 0, message: '' });
});
t('checkCutAmount: over what this month can take', () => {
  // current cut 1000 + due 500 = at most 1500
  assert.strictEqual(h.checkCutAmount('1500', { amount: 1000, left_before: 9000 }, 500).ok, true);
  const r = h.checkCutAmount('1500.50', { amount: 1000, left_before: 9000 }, 500);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.message, "Cut at most ₹1,500 this month — the rest of this month's pay is already paid.");
  // a negative due adds nothing: max is the current cut
  assert.strictEqual(h.checkCutAmount('1000.01', { amount: 1000, left_before: 9000 }, -200).ok, false);
});
t('checkCutAmount: blank, words and 3 decimals are refused', () => {
  for (const v of ['', 'abc', '-5', '10.123']) {
    const r = h.checkCutAmount(v, { amount: 1000, left_before: 9000 }, 5000);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.message, 'Type how much to cut this month.');
  }
});
t('breakdownRows: Loan cut sits after Given, before Paid', () => {
  const rows = h.breakdownRows({ earned: 5000, given_total: 500, loan_cut_total: 1000, paid_total: 2000, due: 1500 });
  assert.deepStrictEqual(rows.map((r) => r.label + r.sign + r.amount), ['Earned+5000', 'Given-500', 'Loan cut-1000', 'Paid-2000', 'Due=1500']);
  assert.ok(!h.breakdownRows({ earned: 5000, due: 5000 }).some((r) => r.label === 'Loan cut'));
});
t('buildLoanBody: amounts as strings, client_ref carried', () => {
  const r = h.buildLoanBody({ amountText: '10000', instalmentText: '1000', method: 'upi', locationId: 3, firstStart: '2026-11-01', clientRef: 'abc' });
  assert.deepStrictEqual(r.body, { amount: '10000.00', instalment: '1000.00', method: 'upi', location_id: 3, first_cycle_start: '2026-11-01', client_ref: 'abc' });
});
t('buildLoanBody: refuses bad input in plain words', () => {
  const base = { amountText: '10000', instalmentText: '1000', method: 'upi', locationId: 3, firstStart: '2026-11-01', clientRef: 'abc' };
  assert.ok(h.buildLoanBody({ ...base, amountText: '' }).error);
  assert.ok(h.buildLoanBody({ ...base, instalmentText: '0' }).error);
  assert.strictEqual(h.buildLoanBody({ ...base, instalmentText: '10000.01' }).error, 'Type the loan amount and a monthly cut no bigger than the loan.');
  assert.ok(h.buildLoanBody({ ...base, locationId: null }).error);
});
t('buildFromAdvanceBody', () => {
  assert.deepStrictEqual(h.buildFromAdvanceBody({ advanceId: 7, instalmentText: '500', firstStart: '2026-11-01', owedAmount: 3000 }).body,
    { advance_id: 7, instalment: '500.00', first_cycle_start: '2026-11-01' });
  assert.ok(h.buildFromAdvanceBody({ advanceId: 7, instalmentText: '3000.01', firstStart: 'x', owedAmount: 3000 }).error);
});
t('buildCutBody', () => {
  assert.deepStrictEqual(h.buildCutBody({ cycleStart: '2026-11-01', paise: 50000, due: 1500 }), { cycle_start: '2026-11-01', amount: '500.00', expected_due: '1500.00' });
});
t('firstMonthChoices: this month then next', () => {
  assert.deepStrictEqual(h.firstMonthChoices({ cycle: { start: '2026-11-01' } }), [
    { label: 'This month', start: '2026-11-01' }, { label: 'Next month', start: '2026-12-01' }]);
});
t('loanLeftTotal sums left_after; missing loan_cuts is none', () => {
  assert.strictEqual(h.loanLeftTotal({ loan_cuts: [{ left_after: 9000 }, { left_after: 500.5 }] }), 9500.5);
  assert.strictEqual(h.loanLeftTotal({}), 0);
});
t('closeLoanConfirm', () => {
  assert.strictEqual(h.closeLoanConfirm(6000, 'Asha', 'cash'), '₹6,000 back from Asha by Cash');
});
t('personHasLeft: left flag, or last pay day before the day given', () => {
  assert.strictEqual(h.personHasLeft({ person: { left: true } }, '2026-11-01'), true);
  assert.strictEqual(h.personHasLeft({ person: {}, pay_end_date: '2026-10-31' }, '2026-11-01'), true);
  assert.strictEqual(h.personHasLeft({ person: {}, pay_end_date: '2026-11-01' }, '2026-11-01'), false);
  assert.strictEqual(h.personHasLeft({ person: {}, pay_end_date: null }, '2026-11-01'), false);
});
t('loanStillOwed: leaver on any view, or the locked final month; never with nothing left', () => {
  const cycle = { start: '2026-11-01' };
  const loan = { left: 6000 };
  assert.strictEqual(h.loanStillOwed({ person: {}, cycle, pay_end_date: '2026-09-20' }, {}, loan), true);
  assert.strictEqual(h.loanStillOwed({ person: { left: true }, cycle }, {}, loan), true);
  assert.strictEqual(h.loanStillOwed({ person: {}, cycle, locked: true }, { final_month: true }, loan), true);
  assert.strictEqual(h.loanStillOwed({ person: {}, cycle, locked: false }, { final_month: true }, loan), false);
  assert.strictEqual(h.loanStillOwed({ person: {}, cycle, pay_end_date: '2026-09-20' }, {}, { left: 0 }), false);
});
t('canMakeLoan: not shopping money', () => {
  assert.strictEqual(h.canMakeLoan({ source: 'shopping_money' }), false);
  assert.strictEqual(h.canMakeLoan({ source: null }), true);
  assert.strictEqual(h.canMakeLoan({ source: 'cash' }), true);
});
t('makeLoanConfirm: first cut this month says so', () => {
  assert.strictEqual(h.makeLoanConfirm(3000, 500, '2026-11-01', '2026-11-01'), "This ₹3,000 advance becomes a loan. ₹500 of it is cut from this month's pay.");
  assert.strictEqual(h.makeLoanConfirm(3000, 500, '2026-12-01', '2026-11-01'), "This ₹3,000 advance becomes a loan. It is no longer cut from this month's pay.");
});
t('closeLoanConfirmFull: adds the pay rise only when this month cuts the loan', () => {
  assert.strictEqual(h.closeLoanConfirmFull(6000, 'Asha', 'cash', 0), '₹6,000 back from Asha by Cash');
  assert.strictEqual(h.closeLoanConfirmFull(6000, 'Asha', 'cash', 1000), "₹6,000 back from Asha by Cash. This month's pay goes up by ₹1,000.");
});
t('todayIso is YYYY-MM-DD', () => { assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(h.todayIso())); });
console.log(`${n}/${n} passed`);
