#!/usr/bin/env node
/**
 * Verification of changing one attendance day from the Payroll tab, and of
 * Calculate reading the saved status.
 * Throwaway users named VerifyAttEdit only; the test signs its own JWTs.
 * Local DB only. Cleans up every row it creates.
 * Usage: API_BASE_URL=http://localhost:3002/api node server/scripts/verify-payroll-attendance-edit.js
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { getDb, closeDb } = require('../config/database-async');
const {
  DAY_INPUT_MESSAGE, DAY_TODAY_MESSAGE, DAY_TIMES_MESSAGE, DAY_PAID_MESSAGE, DAY_SESSIONS_MESSAGE,
} = require('../utils/attendance-edit');
const { todayStr } = require('../utils/time');

const API = process.env.API_BASE_URL || 'http://localhost:3001/api';
const TEST_LOCATION_ID = 4;
const checks = [];
const check = (name, fn) => checks.push({ name, fn });
function assert(c, m) { if (!c) throw new Error(m); }
const eq = (a, b, w) => assert(a === b, `${w}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const near = (a, b, w) => assert(Math.abs(a - b) < 0.005, `${w}: expected ${b}, got ${a}`);

const createdUsers = [];
const paymentIds = [];
let db; let ownerTok; let staffTok;
const ctx = {};

function assertLocalTarget() {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('Refusing to run: DATABASE_URL not local.'); process.exit(1); }
}

async function api(method, path, body, tok) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok || ownerTok}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* none */ }
  return { status: res.status, json };
}

async function makeUser(name, role) {
  const phone = 'vae' + Date.now() + Math.floor(Math.random() * 1e6);
  const row = await db.prepare(
    'INSERT INTO users (phone, password, name, role, is_active) VALUES (?, ?, ?, ?, 1) RETURNING id'
  ).get(phone, 'x', name, role);
  createdUsers.push(row.id);
  await db.prepare('INSERT INTO user_locations (user_id, location_id, is_primary) VALUES (?, ?, 1)').run(row.id, TEST_LOCATION_ID);
  return row.id;
}

async function makeSalary(userId, type, amount) {
  await db.prepare('INSERT INTO employee_salaries (user_id, monthly_salary, salary_type, updated_by) VALUES (?, ?, ?, ?)')
    .run(userId, amount, type, ctx.ownerId);
}

async function seed(userId, date, inUtc, outUtc, hours, extra = {}) {
  const r = await db.prepare(`
    INSERT INTO attendance (user_id, location_id, date, clock_in, clock_out, clock_in_method, clock_out_method,
      total_hours, effective_hours, status, late_arrival)
    VALUES (?, ?, ?, ?, ?, 'manual', 'manual', ?, ?, 'present', ?) RETURNING id
  `).get(userId, TEST_LOCATION_ID, date, inUtc, outUtc, hours, hours, extra.late || 0);
  return r.id;
}

const calc = async (userId, confirmed) => {
  const r = await api('POST', '/staff/payroll/calculate', {
    user_id: userId, period_start: ctx.start, period_end: ctx.end,
    ...(confirmed ? { confirmed_half_day_dates: confirmed } : {}),
  });
  assert(r.status === 200, 'calculate ' + r.status + ' ' + JSON.stringify(r.json));
  return r.json.data;
};
const edit = (userId, date, status, extra = {}, tok) =>
  api('PUT', '/staff/payroll/attendance-day', { user_id: userId, date, status, ...extra }, tok);
const rowsOn = (userId, date) => db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ? ORDER BY id').all(userId, date);
const utcHm = (d) => (d ? new Date(d).toISOString().slice(11, 19) : null);

check('setup: throwaway people, shift and a period in last month', async () => {
  db = await getDb();
  ctx.ownerId = await makeUser('VerifyAttEdit Owner', 'owner');
  ctx.staffId = await makeUser('VerifyAttEdit Staff', 'employee');
  ctx.counterId = await makeUser('VerifyAttEdit Counter', 'counter_staff');
  ctx.dailyId = await makeUser('VerifyAttEdit Daily', 'employee');
  ctx.hourlyId = await makeUser('VerifyAttEdit Hourly', 'employee');
  ownerTok = jwt.sign({ id: ctx.ownerId }, process.env.JWT_SECRET);
  staffTok = jwt.sign({ id: ctx.counterId }, process.env.JWT_SECRET);
  await makeSalary(ctx.staffId, 'monthly', 6000);
  await makeSalary(ctx.dailyId, 'daily', 300);
  await makeSalary(ctx.hourlyId, 'hourly', 100);
  await db.prepare(`INSERT INTO employee_shifts (user_id, location_id, shift_start, shift_end, shift_segments, is_active, created_by)
    VALUES (?, ?, '10:00', '19:00', ?, 1, ?)`)
    .run(ctx.staffId, TEST_LOCATION_ID, JSON.stringify([{ start: '10:00', end: '14:00' }, { start: '15:00', end: '19:00' }]), ctx.ownerId);
  const t = todayStr();
  const [y, m] = t.split('-').map(Number);
  const py = m === 1 ? y - 1 : y; const pm = m === 1 ? 12 : m - 1;
  const pad = (n) => String(n).padStart(2, '0');
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  ctx.start = `${py}-${pad(pm)}-01`; ctx.end = `${py}-${pad(pm)}-${pad(last)}`; ctx.dim = last;
  ctx.d = (n) => `${py}-${pad(pm)}-${pad(n)}`;
  // Local day 02: one full day 10:00-19:00 local = 04:30-13:30 UTC
  await seed(ctx.staffId, ctx.d(2), `${ctx.d(2)} 04:30:00`, `${ctx.d(2)} 13:30:00`, 9);
  // Day 03: split shift, two clock-ins (10-14 and 15-19 local)
  await seed(ctx.staffId, ctx.d(3), `${ctx.d(3)} 04:30:00`, `${ctx.d(3)} 08:30:00`, 4);
  await seed(ctx.staffId, ctx.d(3), `${ctx.d(3)} 09:30:00`, `${ctx.d(3)} 13:30:00`, 4);
  // Day 04: partial-day candidate, only the first segment, late
  await seed(ctx.staffId, ctx.d(4), `${ctx.d(4)} 04:30:00`, `${ctx.d(4)} 08:30:00`, 4, { late: 1 });
  // daily and hourly people: two worked days each
  ctx.dailyRow = await seed(ctx.dailyId, ctx.d(2), `${ctx.d(2)} 04:30:00`, `${ctx.d(2)} 13:30:00`, 9);
  await seed(ctx.dailyId, ctx.d(3), `${ctx.d(3)} 04:30:00`, `${ctx.d(3)} 13:30:00`, 9);
  await seed(ctx.hourlyId, ctx.d(2), `${ctx.d(2)} 04:30:00`, `${ctx.d(2)} 13:30:00`, 9);
  await seed(ctx.hourlyId, ctx.d(3), `${ctx.d(3)} 04:30:00`, `${ctx.d(3)} 11:30:00`, 7);
});

check('RF2: calculate with nothing edited keeps every existing figure', async () => {
  const c = await calc(ctx.staffId);
  const s = c.attendance_summary;
  eq(s.days_worked, 3, 'days_worked'); eq(s.half_days, 0, 'half_days');
  eq(s.absent_days, ctx.dim - 3, 'absent_days'); eq(s.late_days, 1, 'late_days');
  eq(s.leave_days, 0, 'leave_days'); near(s.total_hours, 21, 'total_hours');
  near(c.calculation.base_pay, 6000, 'base_pay'); near(c.calculation.deductions, 200 * (ctx.dim - 3), 'deductions');
  eq(c.partial_days.length, 2, 'two partial candidates (day 2 first segment only, day 4)'); eq(c.partial_days[1].date, ctx.d(4), 'candidate date');
  const c2 = await calc(ctx.staffId, [ctx.d(4)]);
  eq(c2.attendance_summary.half_days, 1, 'confirmed half');
  near(c2.calculation.deductions, 200 * (ctx.dim - 3) + 100, 'confirmed deduction');
  eq(c.days.length, ctx.dim, 'days list covers the period');
  const split = c.days.find((x) => x.date === ctx.d(3));
  eq(split.sessions, 2, 'split sessions'); eq(split.clock_in, '10:00', 'split first in'); eq(split.clock_out, '19:00', 'split last out');
  eq(c.days.find((x) => x.date === ctx.d(2)).edited, false, 'not edited');
  eq(c.days.find((x) => x.date === ctx.d(5)).status, 'none', 'empty day');
  eq(c.default_times.clock_in, '10:00', 'default in'); eq(c.default_times.clock_out, '19:00', 'default out');
  ctx.base = c;
});

check('Present on a day with no row: times, audit, pay', async () => {
  const r = await edit(ctx.staffId, ctx.d(5), 'present', { clock_in: '09:00', clock_out: '18:00' });
  eq(r.status, 200, 'status ' + JSON.stringify(r.json));
  const rows = await rowsOn(ctx.staffId, ctx.d(5));
  eq(rows.length, 1, 'one row'); eq(rows[0].status, 'present', 'status'); eq(rows[0].clock_in_method, 'manual', 'method');
  near(Number(rows[0].effective_hours), 9, 'effective'); eq(utcHm(rows[0].clock_in), '03:30:00', 'in UTC'); eq(utcHm(rows[0].clock_out), '12:30:00', 'out UTC');
  eq(rows[0].location_id, TEST_LOCATION_ID, 'location'); eq(rows[0].edit_note, 'Changed in Payroll', 'note');
  eq(rows[0].edited_by, ctx.ownerId, 'edited_by');
  eq(r.json.data.rows[0].clock_in, '09:00', 'response in'); eq(r.json.data.rows[0].clock_out, '18:00', 'response out');
  const c = await calc(ctx.staffId);
  const day = c.days.find((x) => x.date === ctx.d(5));
  eq(day.clock_in, '09:00', 'day in'); eq(day.clock_out, '18:00', 'day out'); eq(day.edited, true, 'edited');
  eq(c.attendance_summary.days_worked, 4, 'days_worked');
  near(c.calculation.deductions, 200 * (ctx.dim - 4), 'deductions lower by 200');
  const a = await db.prepare("SELECT * FROM audit_logs WHERE entity_type = 'attendance' AND action = 'attendance_day_edited' AND entity_id = ?").get(rows[0].id);
  assert(a, 'audit row');
});

check('RF3: same edit twice and two parallel PUTs keep one row; Absent then Present', async () => {
  let r = await edit(ctx.staffId, ctx.d(5), 'present', { clock_in: '09:00', clock_out: '18:00' });
  eq(r.status, 200, 'second'); eq((await rowsOn(ctx.staffId, ctx.d(5))).length, 1, 'still one');
  const body = { clock_in: '10:00', clock_out: '14:00' };
  const [a, b] = await Promise.all([edit(ctx.staffId, ctx.d(9), 'present', body), edit(ctx.staffId, ctx.d(9), 'present', body)]);
  eq(a.status, 200, 'parallel a'); eq(b.status, 200, 'parallel b');
  eq((await rowsOn(ctx.staffId, ctx.d(9))).length, 1, 'parallel one row');
  await db.prepare('DELETE FROM attendance WHERE user_id = ? AND date = ?').run(ctx.staffId, ctx.d(9));
  const before = await rowsOn(ctx.staffId, ctx.d(5));
  r = await edit(ctx.staffId, ctx.d(5), 'absent');
  eq(r.status, 200, 'absent'); const after = await rowsOn(ctx.staffId, ctx.d(5));
  eq(after.length, 1, 'same row'); eq(after[0].id, before[0].id, 'same id'); eq(after[0].status, 'absent', 'absent'); eq(utcHm(after[0].clock_in), '03:30:00', 'times kept');
  eq((await calc(ctx.staffId)).attendance_summary.days_worked, 3, 'days_worked back');
  r = await edit(ctx.staffId, ctx.d(5), 'present');
  eq(r.status, 200, 'present again ' + JSON.stringify(r.json)); const again = await rowsOn(ctx.staffId, ctx.d(5));
  eq(again.length, 1, 'still one'); eq(again[0].status, 'present', 'present');
});

check('Leave on an empty day; Absent on an empty day saves nothing', async () => {
  const b = await calc(ctx.staffId);
  let r = await edit(ctx.staffId, ctx.d(6), 'on_leave');
  eq(r.status, 200, 'leave'); const rows = await rowsOn(ctx.staffId, ctx.d(6));
  eq(rows.length, 1, 'row'); eq(rows[0].status, 'on_leave', 'status'); eq(rows[0].clock_in, null, 'no clock in');
  const afterLeave = await calc(ctx.staffId);
  eq(afterLeave.attendance_summary.leave_days, b.attendance_summary.leave_days + 1, 'leave_days');
  near(b.calculation.deductions - afterLeave.calculation.deductions, 200, 'Leave lowers the deduction by exactly 200');
  r = await edit(ctx.staffId, ctx.d(7), 'absent');
  eq(r.status, 200, 'absent empty'); eq((await rowsOn(ctx.staffId, ctx.d(7))).length, 0, 'no row');
});

check('Refusals', async () => {
  let r = await edit(ctx.staffId, todayStr(), 'absent');
  eq(r.status, 400, 'today'); eq(r.json.message, DAY_TODAY_MESSAGE, 'today msg');
  r = await edit(ctx.staffId, ctx.d(10), 'present', { clock_in: '18:00', clock_out: '09:00' });
  eq(r.status, 400, 'times'); eq(r.json.message, DAY_TIMES_MESSAGE, 'times msg');
  r = await edit(ctx.staffId, ctx.d(10), 'present', { clock_in: '09:00', clock_out: '09:00' });
  eq(r.json.message, DAY_TIMES_MESSAGE, 'equal times');
  r = await edit(ctx.staffId, ctx.d(10), 'present');
  eq(r.status, 400, 'no times on empty day'); eq(r.json.message, DAY_TIMES_MESSAGE, 'no times msg');
  r = await edit(ctx.staffId, ctx.d(10), 'holiday');
  eq(r.status, 400, 'bad status'); eq(r.json.message, DAY_INPUT_MESSAGE, 'bad status msg');
  r = await edit(ctx.staffId, ctx.d(3), 'present', { clock_in: '10:00', clock_out: '19:00' });
  eq(r.status, 400, 'split with times'); eq(r.json.message, DAY_SESSIONS_MESSAGE(2), 'split msg');
  eq(r.json.message, "This day has 2 clock-ins, so its times can't be changed here. You can still pick Present, Half day, Leave or Absent.", 'split msg wording');
  r = await edit(ctx.staffId, ctx.d(3), 'on_leave');
  eq(r.status, 200, 'split status only'); const rows = await rowsOn(ctx.staffId, ctx.d(3));
  eq(rows.length, 2, 'two rows'); assert(rows.every((x) => x.status === 'on_leave'), 'both changed');
  const pay = await db.prepare(`INSERT INTO salary_payments (user_id, period_start, period_end, net_amount, status)
    VALUES (?, ?, ?, 100, 'paid') RETURNING id`).get(ctx.dailyId, ctx.d(1), ctx.d(15));
  paymentIds.push(pay.id);
  r = await edit(ctx.dailyId, ctx.d(2), 'absent');
  eq(r.status, 409, 'paid'); eq(r.json.message, DAY_PAID_MESSAGE(pay.id), 'paid msg');
  r = await edit(ctx.staffId, ctx.d(10), 'absent', {}, staffTok);
  eq(r.status, 403, 'non-owner');
});

check('RF4: half day saved and also confirmed counts once', async () => {
  const b = await calc(ctx.staffId);
  eq(b.attendance_summary.half_days, 0, 'before');
  const r = await edit(ctx.staffId, ctx.d(4), 'half_day');
  eq(r.status, 200, 'edit');
  const c = await calc(ctx.staffId, [ctx.d(4)]);
  eq(c.attendance_summary.half_days, 1, 'half_days');
  near(c.calculation.deductions - b.calculation.deductions, 100, 'one half-day deduction');
  const plain = await calc(ctx.staffId);
  eq(plain.attendance_summary.half_days, 1, 'half_days without confirm');
  near(plain.calculation.deductions, c.calculation.deductions, 'same deduction');
});

check('RF5: daily pay and hourly hours drop when a worked day is marked Absent', async () => {
  await db.prepare("DELETE FROM salary_payments WHERE id = ?").run(paymentIds[0]);
  const d0 = await calc(ctx.dailyId);
  near(d0.calculation.base_pay, 600, 'daily before');
  let r = await edit(ctx.dailyId, ctx.d(2), 'absent'); eq(r.status, 200, 'daily edit');
  const d1 = await calc(ctx.dailyId);
  near(d0.calculation.base_pay - d1.calculation.base_pay, 300, 'base_pay falls by 300');
  const h0 = await calc(ctx.hourlyId);
  near(h0.attendance_summary.total_hours, 16, 'hourly before');
  r = await edit(ctx.hourlyId, ctx.d(3), 'absent'); eq(r.status, 200, 'hourly edit');
  const h1 = await calc(ctx.hourlyId);
  near(h0.attendance_summary.total_hours - h1.attendance_summary.total_hours, 7, 'hours fall by 7');
});

check('Absent on a worked day raises the deduction by exactly 200', async () => {
  const b = await calc(ctx.staffId);
  const r = await edit(ctx.staffId, ctx.d(2), 'absent'); eq(r.status, 200, 'absent');
  const a = await calc(ctx.staffId);
  near(a.calculation.deductions - b.calculation.deductions, 200, 'deduction up by 200');
});

check('I2: Absent or Leave on a confirmed half day carries no half-day cut', async () => {
  const day = ctx.d(4);
  let r = await edit(ctx.staffId, day, 'present'); eq(r.status, 200, 'back to present');
  const full = await calc(ctx.staffId, [day]);
  eq(full.attendance_summary.half_days, 1, 'confirmed half day counts while Present');
  r = await edit(ctx.staffId, day, 'absent'); eq(r.status, 200, 'absent');
  const withConfirm = await calc(ctx.staffId, [day]);
  const plain = await calc(ctx.staffId);
  eq(withConfirm.attendance_summary.half_days, 0, 'absent: no half day');
  near(withConfirm.calculation.deductions, plain.calculation.deductions, 'absent: confirm changes nothing');
  near(withConfirm.calculation.deductions - full.calculation.deductions, 100, 'absent costs a day (200) instead of a half day (100)');
  r = await edit(ctx.staffId, day, 'on_leave'); eq(r.status, 200, 'leave');
  const lv = await calc(ctx.staffId, [day]);
  eq(lv.attendance_summary.half_days, 0, 'leave: no half day');
  near(lv.calculation.deductions, (await calc(ctx.staffId)).calculation.deductions, 'leave: confirm changes nothing');
  assert(lv.partial_days.every((p) => p.date !== day), 'leave day is not a partial candidate');
});

async function cleanup() {
  try {
    if (!db) return;
    for (const id of paymentIds) await db.prepare('DELETE FROM salary_payments WHERE id = ?').run(id);
    for (const id of createdUsers) {
      await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'attendance' AND user_id = ?").run(id);
      await db.prepare('DELETE FROM attendance WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM employee_shifts WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM employee_salaries WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    }
  } catch (e) { console.error('cleanup failed:', e.message); }
}

(async () => {
  assertLocalTarget();
  let pass = 0; let fail = 0;
  for (const c of checks) {
    try { await c.fn(); pass += 1; console.log('PASS ' + c.name); } catch (e) { fail += 1; console.log('FAIL ' + c.name + ' -> ' + e.message); }
  }
  await cleanup();
  console.log(`\n${pass}/${checks.length} passed`);
  try { await closeDb(); } catch (_) { /* ignore */ }
  process.exit(fail ? 1 : 0);
})();
