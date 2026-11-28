// Plain-node tests for src/utils/payrollDays.js. Run: node scripts/test-payroll-days.js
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
const f = loadModule(path.join(__dirname, '../src/utils/payrollDays.js'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const d = (o) => Object.assign({ date: '2026-11-03', status: 'present', clock_in: '09:00', clock_out: '18:00', sessions: 1, edited: false }, o);

test('dayLabel present', () => assert.strictEqual(f.dayLabel(d()), 'Present 09:00–18:00'));
test('dayLabel half day', () => assert.strictEqual(f.dayLabel(d({ status: 'half_day', clock_in: '10:00', clock_out: '14:00' })), 'Half day 10:00–14:00'));
test('dayLabel leave', () => assert.strictEqual(f.dayLabel(d({ status: 'on_leave' })), 'Leave'));
test('dayLabel absent', () => assert.strictEqual(f.dayLabel(d({ status: 'absent' })), 'Absent'));
test('dayLabel none', () => assert.strictEqual(f.dayLabel(d({ status: 'none', clock_in: null, clock_out: null, sessions: 0 })), 'No record — counts as absent'));
test('dayLabel multi session', () => assert.strictEqual(f.dayLabel(d({ sessions: 2 })), 'Present · 2 clock-ins'));
test('dayLabel changed', () => assert.strictEqual(f.dayLabel(d({ edited: true })), 'Present 09:00–18:00 · changed'));
test('dayLabel present without out time', () => assert.strictEqual(f.dayLabel(d({ clock_out: null })), 'Present 09:00'));

test('daysToShow hides plain present', () => {
  const days = [d({ date: 'a' }), d({ date: 'b', status: 'none' }), d({ date: 'c', status: 'absent' }), d({ date: 'e', status: 'half_day' }), d({ date: 'g', sessions: 2 })];
  assert.deepStrictEqual(f.daysToShow(days, false).map((x) => x.date), ['b', 'c', 'e', 'g']);
  assert.strictEqual(f.daysToShow(days, true).length, 5);
});
test('daysToShow keeps a changed present day', () => {
  assert.strictEqual(f.daysToShow([d({ edited: true })], false).length, 1);
});

test('checkTimes bad order', () => assert.strictEqual(f.checkTimes('18:00', '09:00').ok, false));
test('checkTimes equal', () => assert.strictEqual(f.checkTimes('09:00', '09:00').ok, false));
test('checkTimes message', () => assert.strictEqual(f.checkTimes('', '').message, 'Type a start and end time, with the end after the start.'));
test('checkTimes good', () => assert.strictEqual(f.checkTimes('9:00', '18:30').ok, true));
test('checkTimes junk', () => assert.strictEqual(f.checkTimes('25:00', '26:00').ok, false));

test('buildDayBody present with times', () => {
  assert.deepStrictEqual(f.buildDayBody({ userId: 5, date: '2026-11-03', status: 'present', inText: '9:00', outText: '18:00', sessions: 1 }),
    { user_id: 5, date: '2026-11-03', status: 'present', clock_in: '09:00', clock_out: '18:00' });
});
test('buildDayBody sessions 2 sends no times', () => {
  const b = f.buildDayBody({ userId: 5, date: 'x', status: 'half_day', inText: '09:00', outText: '18:00', sessions: 2 });
  assert.ok(!('clock_in' in b) && !('clock_out' in b));
});
test('buildDayBody leave / absent send no times', () => {
  for (const s of ['on_leave', 'absent']) {
    const b = f.buildDayBody({ userId: 5, date: 'x', status: s, inText: '09:00', outText: '18:00', sessions: 1 });
    assert.ok(!('clock_in' in b) && !('clock_out' in b));
  }
});

test('isEditable', () => {
  assert.strictEqual(f.isEditable({ date: '2026-11-27' }, '2026-11-28'), true);
  assert.strictEqual(f.isEditable({ date: '2026-11-28' }, '2026-11-28'), false);
  assert.strictEqual(f.isEditable({ date: '2026-11-29' }, '2026-11-28'), false);
});

test('chipFor / startingTimes', () => {
  assert.strictEqual(f.chipFor(d({ status: 'none' })), 'present');
  assert.strictEqual(f.chipFor(d({ status: 'absent' })), 'absent');
  assert.deepStrictEqual(f.startingTimes(d({ clock_in: null, clock_out: null }), { clock_in: '09:30', clock_out: '17:30' }), { inText: '09:30', outText: '17:30' });
  assert.deepStrictEqual(f.startingTimes(d(), { clock_in: '09:30', clock_out: '17:30' }), { inText: '09:00', outText: '18:00' });
});
test('isNoChange', () => {
  const day = d();
  assert.strictEqual(f.isNoChange(day, { status: 'present', inText: '09:00', outText: '18:00' }), true);
  assert.strictEqual(f.isNoChange(day, { status: 'half_day', inText: '09:00', outText: '18:00' }), false);
  assert.strictEqual(f.isNoChange(d({ status: 'none', clock_in: null, clock_out: null, sessions: 0 }), { status: 'absent' }), true);
  assert.strictEqual(f.isNoChange(day, { status: 'present', inText: '09:30', outText: '18:00' }), false);
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('PASS', t.name); } catch (e) { failed++; console.log('FAIL', t.name, '-', e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
