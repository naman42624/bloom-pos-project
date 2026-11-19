#!/usr/bin/env node
/**
 * Verification of the staff pay account (PR 4,
 * docs/superpowers/plans/2026-11-19-pay-account.md).
 *   Task 1: schema, pay-cycle.js dates, salary card and go-live.
 *   Task 2: computeCycle (pure checks) and loadCycle advance assignment.
 *   Task 3: cycle view, day marks and lines.
 *   Task 4: Pay (in parts, cash, shopping money, km) and Lock.
 * Later tasks add their own sections below; keep each section's checks
 * together and register anything they create in the created* lists so
 * cleanup() removes it.
 * Uses throwaway VerifyPA users only, created and removed by this run.
 * Usage: cd server && node scripts/verify-pay-account.js
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');
const { todayStr } = require('../utils/time');

const TEST_LOCATION_ID = 4; // Test Loc
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const checks = [];
const createdUserIds = [];
function check(name, fn) { checks.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const eq = (a, b, what) => assert(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
// Required lazily so a missing module fails its own checks, not the run.
const pc = () => require('../utils/pay-cycle');

function assertLocalTarget() {
  if (process.env.DISABLE_PUSH !== '1') { console.error('Refusing to run: set DISABLE_PUSH=1 here AND start the dev API with DISABLE_PUSH=1, or real pushes reach the shop owner.'); process.exit(1); }
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('Refusing to run: DATABASE_URL not local.'); process.exit(1); }
}

const tok = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
async function api(method, path, userId, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(userId ? { Authorization: `Bearer ${tok(userId)}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

async function makeUser(db, { role, name, location = TEST_LOCATION_ID }) {
  const phone = 'pa' + Date.now() + Math.floor(Math.random() * 1e6);
  const row = await db.prepare(
    'INSERT INTO users (phone, password, name, role, is_active) VALUES (?, ?, ?, ?, 1) RETURNING id'
  ).get(phone, 'x', name, role);
  createdUserIds.push(row.id);
  if (location) await db.prepare('INSERT INTO user_locations (user_id, location_id) VALUES (?, ?)').run(row.id, location);
  return row.id;
}
// updated_by is NOT NULL on the dev DB (schema drift), so always set it.
async function makeSalary(db, userId, monthly, type = 'monthly', by = cast && cast.owner) {
  await db.prepare('INSERT INTO employee_salaries (user_id, monthly_salary, salary_type, updated_by) VALUES (?, ?, ?, ?)').run(userId, monthly, type, by);
}
async function makeAdvance(db, userId, { amount, repaid = 0, status = 'approved', date }) {
  const r = await db.prepare(
    'INSERT INTO salary_advances (user_id, amount, repaid_amount, status, date) VALUES (?, ?, ?, ?, CAST(? AS date)) RETURNING id'
  ).get(userId, amount, repaid, status, date);
  return Number(r.id);
}

// Shared cast for the live Task 1 checks, made once on first use.
let cast = null;
async function getCast() {
  if (cast) return cast;
  const db = await getDb();
  const owner = await makeUser(db, { role: 'owner', name: 'VerifyPA Owner', location: null });
  const counter = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Counter' });
  const manager = await makeUser(db, { role: 'manager', name: 'VerifyPA Manager' });
  const emp = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Emp' });
  cast = { owner, counter, manager, emp };
  await makeSalary(db, emp, 6000);
  return cast;
}

// ══ Task 1: schema ══
check('schema: new employee_salaries columns', async () => {
  const db = await getDb();
  const rows = await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_name = 'employee_salaries'").all();
  const have = rows.map((r) => r.column_name);
  for (const c of ['paid_leaves_per_month', 'cycle_start_day', 'payday', 'pay_start_date', 'pay_end_date',
    'pay_account_from', 'next_monthly_salary', 'next_salary_from']) assert(have.includes(c), 'missing employee_salaries.' + c);
});

check('schema: pay_lines, pay_cycles, pay_day_marks and index', async () => {
  const db = await getDb();
  for (const t of ['pay_lines', 'pay_cycles', 'pay_day_marks']) {
    const r = await db.prepare('SELECT to_regclass(?) AS r').get('public.' + t);
    assert(r.r, 'missing table ' + t);
  }
  const idx = await db.prepare("SELECT indexname FROM pg_indexes WHERE tablename = 'pay_lines'").all();
  assert(idx.some((i) => i.indexname === 'idx_pay_lines_user_cycle'), 'missing idx_pay_lines_user_cycle');
});

// ══ Task 1: pay-cycle.js ══
check('cycleFor', async () => {
  eq(pc().cycleFor('2026-11-19', 1), { start: '2026-11-01', end: '2026-11-30' }, 'day 1');
  eq(pc().cycleFor('2026-11-03', 5), { start: '2026-10-05', end: '2026-11-04' }, 'day 5 before start');
  eq(pc().cycleFor('2026-03-01', 28), { start: '2026-02-28', end: '2026-03-27' }, 'day 28 across Feb');
  eq(pc().cycleFor('2026-11-05', 5), { start: '2026-11-05', end: '2026-12-04' }, 'on the start day');
  eq(pc().cycleFor('2027-01-02', 10), { start: '2026-12-10', end: '2027-01-09' }, 'across the year');
});

check('nextCycleStart', async () => {
  eq(pc().nextCycleStart('2026-11-01', 1), '2026-12-01', 'day 1');
  eq(pc().nextCycleStart('2026-12-05', 5), '2027-01-05', 'across the year');
});

// Pay is after the month (final review I5): the first date after the cycle end with that day.
check('paydayFor', async () => {
  eq(pc().paydayFor({ start: '2026-11-05', end: '2026-12-04' }, 1, 5), '2027-01-01', 'payday 1, cycle day 5');
  eq(pc().paydayFor({ start: '2026-11-05', end: '2026-12-04' }, null, 5), '2026-12-05', 'null payday = start day');
  eq(pc().paydayFor({ start: '2026-11-01', end: '2026-11-30' }, 7, 1), '2026-12-07', 'payday 7, cycle day 1');
  eq(pc().paydayFor({ start: '2026-11-01', end: '2026-11-30' }, 1, 1), '2026-12-01', 'payday 1 = the day after the end');
  eq(pc().paydayFor({ start: '2026-12-10', end: '2027-01-09' }, 9, 10), '2027-02-09', 'the end day itself is not after the end');
  eq(pc().paydayFor({ start: '2026-12-10', end: '2027-01-09' }, 15, 10), '2027-01-15', 'across the year');
});

check('daysBetween and isSunday', async () => {
  eq(pc().daysBetween('2026-11-01', '2026-11-30'), 30, 'November');
  eq(pc().daysBetween('2026-02-28', '2026-03-27'), 28, 'Feb to Mar');
  eq(pc().daysBetween('2026-11-19', '2026-11-19'), 1, 'one day');
  eq(pc().isSunday('2026-11-22'), true, '22 Nov 2026');
  eq(pc().isSunday('2026-11-21'), false, '21 Nov 2026');
});

// ══ Task 1: salary card and go-live (live API) ══
const CARD_INPUT = 'Check the highlighted box and try again.';
const MONTHLY_ONLY = 'Only monthly salaries can use the pay account.';
const START_FROM = 'Pick the first day of a pay month that has already started.';

check('card PUT sets the fields and GET returns them', async () => {
  const c = await getCast();
  const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, {
    paid_leaves_per_month: 2, cycle_start_day: 1, payday: 7, pay_start_date: '2026-01-10', pay_end_date: null,
  });
  eq(r.status, 200, 'PUT ' + JSON.stringify(r.body));
  const g = await api('GET', `/pay/card/${c.emp}`, c.owner);
  eq(g.status, 200, 'GET ' + JSON.stringify(g.body));
  const d = g.body.data;
  eq(d.paid_leaves_per_month, 2, 'leaves');
  eq(d.cycle_start_day, 1, 'cycle day');
  eq(d.payday, 7, 'payday');
  eq(d.pay_start_date, '2026-01-10', 'start date');
  eq(d.pay_end_date, null, 'end date');
  eq(d.monthly_salary, 6000, 'salary');
  eq(d.on_account, false, 'not on the account yet');
  const cur = pc().cycleFor(todayStr(), 1);
  eq(d.current_cycle, { ...cur, payday: pc().paydayFor(cur, 7, 1) }, 'current cycle');
  const audit = await (await getDb()).prepare("SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity_type = 'pay_card' AND entity_id = ? AND action = 'pay_card_set'").get(c.emp);
  assert(audit.n >= 1, 'pay_card_set audit written');
});

check('bad inputs: 400 with field', async () => {
  const c = await getCast();
  const cases = [
    [{ cycle_start_day: 29 }, 'cycle_start_day'],
    [{ payday: 0 }, 'payday'],
    [{ paid_leaves_per_month: 32 }, 'paid_leaves_per_month'],
    [{ paid_leaves_per_month: 1.5 }, 'paid_leaves_per_month'],
    [{ pay_start_date: '2026-13-01' }, 'pay_start_date'],
    [{ pay_start_date: '2026-05-10', pay_end_date: '2026-05-01' }, 'pay_end_date'],
    [{ monthly_salary: 0 }, 'monthly_salary'],
  ];
  for (const [body, field] of cases) {
    const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, body);
    eq(r.status, 400, JSON.stringify(body));
    eq(r.body && r.body.message, CARD_INPUT, 'message for ' + field);
    eq(r.body && r.body.field, field, 'field for ' + JSON.stringify(body));
  }
});

check('non-owner gets 403', async () => {
  const c = await getCast();
  for (const who of [c.counter, c.manager]) {
    eq((await api('GET', `/pay/card/${c.emp}`, who)).status, 403, 'GET');
    eq((await api('PUT', `/pay/card/${c.emp}`, who, { paid_leaves_per_month: 1 })).status, 403, 'PUT');
  }
});

check('daily salary cannot join', async () => {
  const c = await getCast();
  const db = await getDb();
  const daily = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Daily' });
  await makeSalary(db, daily, 500, 'daily');
  const r = await api('PUT', `/pay/card/${daily}`, c.owner, { paid_leaves_per_month: 1 });
  eq(r.status, 400, 'status');
  eq(r.body && r.body.message, MONTHLY_ONLY, 'message');
});

check('go-live: bad start_from refused', async () => {
  const c = await getCast();
  const cur = pc().cycleFor(todayStr(), 1).start;
  const next = pc().nextCycleStart(cur, 1);
  for (const bad of ['2026-11-02', next, 'soon']) {
    const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, { start_from: bad });
    eq(r.status, 400, 'start_from ' + bad);
    eq(r.body && r.body.message, START_FROM, 'message for ' + bad);
  }
  const s = await (await getDb()).prepare('SELECT pay_account_from FROM employee_salaries WHERE user_id = ?').get(c.emp);
  eq(s.pay_account_from, null, 'still not on the account');
});

check('go-live writes one carry line of unpaid advances', async () => {
  const c = await getCast();
  const db = await getDb();
  const start = pc().cycleFor(todayStr(), 1).start;
  // Dated 5 days before the cycle start: inside the previous cycle.
  const d = new Date(start + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 5);
  const oldDate = d.toISOString().slice(0, 10);
  const a1 = await makeAdvance(db, c.emp, { amount: 300, repaid: 100, date: oldDate });
  const a2 = await makeAdvance(db, c.emp, { amount: 200, date: oldDate });
  await makeAdvance(db, c.emp, { amount: 50, repaid: 50, status: 'repaid', date: oldDate });
  await makeAdvance(db, c.emp, { amount: 70, status: 'cancelled', date: oldDate });
  await makeAdvance(db, c.emp, { amount: 90, date: start }); // inside the cycle: not opening balance

  const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, { start_from: start });
  eq(r.status, 200, 'go-live ' + JSON.stringify(r.body));
  eq(r.body.data.on_account, true, 'on_account');
  eq(r.body.data.pay_account_from, start, 'pay_account_from');
  const lines = await db.prepare('SELECT * FROM pay_lines WHERE user_id = ?').all(c.emp);
  eq(lines.length, 1, 'one line');
  const l = lines[0];
  eq(l.kind, 'carry', 'kind');
  eq(Number(l.amount), -400, 'amount');
  eq(String(l.cycle_start).slice(0, 10), start, 'cycle_start');
  eq(JSON.parse(l.advance_ids).map(Number).sort((x, y) => x - y), [a1, a2].sort((x, y) => x - y), 'advance ids');
  eq(l.reason, 'Advances given before the pay account started', 'reason');
  eq(Number(l.created_by), c.owner, 'created_by');
});

check('second go-live: 409', async () => {
  const c = await getCast();
  const start = pc().cycleFor(todayStr(), 1).start;
  const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, { start_from: start });
  eq(r.status, 409, 'status');
  eq(r.body && r.body.message, 'VerifyPA Emp is already on the pay account.', 'message');
  const n = await (await getDb()).prepare('SELECT COUNT(*)::int AS n FROM pay_lines WHERE user_id = ?').get(c.emp);
  eq(n.n, 1, 'still one carry line');
});

check('go-live with no unpaid advances writes no line', async () => {
  const c = await getCast();
  const db = await getDb();
  const e2 = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Clean' });
  await makeSalary(db, e2, 5000);
  const start = pc().cycleFor(todayStr(), 1).start;
  const r = await api('PUT', `/pay/card/${e2}`, c.owner, { start_from: start });
  eq(r.status, 200, 'go-live ' + JSON.stringify(r.body));
  const n = await db.prepare('SELECT COUNT(*)::int AS n FROM pay_lines WHERE user_id = ?').get(e2);
  eq(n.n, 0, 'no lines');
});

check('salary change after go-live waits for the next cycle', async () => {
  const c = await getCast();
  const db = await getDb();
  const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, { monthly_salary: 7000 });
  eq(r.status, 200, 'PUT ' + JSON.stringify(r.body));
  const s = await db.prepare('SELECT monthly_salary, next_monthly_salary, next_salary_from FROM employee_salaries WHERE user_id = ?').get(c.emp);
  eq(Number(s.monthly_salary), 6000, 'monthly_salary unchanged');
  eq(Number(s.next_monthly_salary), 7000, 'next_monthly_salary');
  const nextStart = pc().nextCycleStart(pc().cycleFor(todayStr(), 1).start, 1);
  eq(String(s.next_salary_from).slice(0, 10), nextStart, 'next_salary_from');
  const h = await db.prepare('SELECT old_salary, new_salary, reason FROM salary_history WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(c.emp);
  eq([Number(h.old_salary), Number(h.new_salary)], [6000, 7000], 'history amounts');
  const dt = new Date(nextStart + 'T00:00:00Z');
  const label = `From ${dt.getUTCDate()} ${dt.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`;
  eq(h.reason, label, 'history reason');
});

check('salary change before go-live applies now', async () => {
  const c = await getCast();
  const db = await getDb();
  const e3 = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Now' });
  await makeSalary(db, e3, 4000);
  const r = await api('PUT', `/pay/card/${e3}`, c.owner, { monthly_salary: 4500 });
  eq(r.status, 200, 'PUT ' + JSON.stringify(r.body));
  const s = await db.prepare('SELECT monthly_salary, next_monthly_salary FROM employee_salaries WHERE user_id = ?').get(e3);
  eq(Number(s.monthly_salary), 4500, 'monthly_salary');
  eq(s.next_monthly_salary, null, 'no next salary');
  const h = await db.prepare('SELECT old_salary, new_salary FROM salary_history WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(e3);
  eq([Number(h.old_salary), Number(h.new_salary)], [4000, 4500], 'history');
});

// ══ Task 1 review fixes ══
const CYCLE_DAY_LOCKED = "The pay month start day can't change once someone is on the pay account.";

check('payday 29: 400 with field', async () => {
  const c = await getCast();
  const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, { payday: 29 });
  eq(r.status, 400, 'status');
  eq(r.body && r.body.field, 'payday', 'field');
  eq(r.body && r.body.message, CARD_INPUT, 'message');
});

check('on the account: cycle day change refused, same value fine', async () => {
  const c = await getCast(); // c.emp went live above with cycle day 1
  const r = await api('PUT', `/pay/card/${c.emp}`, c.owner, { cycle_start_day: 5 });
  eq(r.status, 400, 'status ' + JSON.stringify(r.body));
  eq(r.body && r.body.field, 'cycle_start_day', 'field');
  eq(r.body && r.body.message, CYCLE_DAY_LOCKED, 'message');
  const same = await api('PUT', `/pay/card/${c.emp}`, c.owner, { cycle_start_day: 1, paid_leaves_per_month: 3 });
  eq(same.status, 200, 'same value ' + JSON.stringify(same.body));
  const s = await (await getDb()).prepare('SELECT cycle_start_day, paid_leaves_per_month FROM employee_salaries WHERE user_id = ?').get(c.emp);
  eq([Number(s.cycle_start_day), Number(s.paid_leaves_per_month)], [1, 3], 'saved');
});

check('go-live from a past cycle start works', async () => {
  const c = await getCast();
  const db = await getDb();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Past' });
  await makeSalary(db, e, 5000);
  const cur = pc().cycleFor(todayStr(), 1).start;
  const prev = pc().cycleFor(pc().addDays(cur, -1), 1).start;
  // Payroll paid up to the cycle before prev: prev itself is still allowed.
  const prevEnd = pc().addDays(prev, -1);
  const prevStart = pc().cycleFor(prevEnd, 1).start;
  await db.prepare("INSERT INTO salary_payments (user_id, period_start, period_end, net_amount, status) VALUES (?, CAST(? AS date), CAST(? AS date), 100, 'paid')").run(e, prevStart, prevEnd);
  const r = await api('PUT', `/pay/card/${e}`, c.owner, { start_from: prev });
  eq(r.status, 200, 'go-live ' + JSON.stringify(r.body));
  eq(r.body.data.pay_account_from, prev, 'pay_account_from');
});

check('go-live on or before the last salary paid: 400', async () => {
  const c = await getCast();
  const db = await getDb();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Paid' });
  await makeSalary(db, e, 5000);
  const cur = pc().cycleFor(todayStr(), 1);
  const prev = pc().cycleFor(pc().addDays(cur.start, -1), 1);
  // A cancelled payment for the current cycle is ignored; the paid one for prev counts.
  await db.prepare("INSERT INTO salary_payments (user_id, period_start, period_end, net_amount, status) VALUES (?, CAST(? AS date), CAST(? AS date), 100, 'cancelled')").run(e, cur.start, cur.end);
  await db.prepare("INSERT INTO salary_payments (user_id, period_start, period_end, net_amount, status) VALUES (?, CAST(? AS date), CAST(? AS date), 100, 'paid')").run(e, prev.start, prev.end);
  const r = await api('PUT', `/pay/card/${e}`, c.owner, { start_from: prev.start });
  eq(r.status, 400, 'status');
  eq(r.body && r.body.field, 'start_from', 'field');
  eq(r.body && r.body.message, `Pick a pay month after the last salary paid (${pc().dayMonth(prev.end)}).`, 'message');
  const ok = await api('PUT', `/pay/card/${e}`, c.owner, { start_from: cur.start });
  eq(ok.status, 200, 'current cycle after the paid one ' + JSON.stringify(ok.body));
});

check('inactive person: refused like a non-staff person', async () => {
  const c = await getCast();
  const db = await getDb();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Gone' });
  await makeSalary(db, e, 5000);
  await db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(e);
  const own = await api('PUT', `/pay/card/${c.owner}`, c.owner, { paid_leaves_per_month: 1 });
  const r = await api('PUT', `/pay/card/${e}`, c.owner, { paid_leaves_per_month: 1 });
  eq(r.status, own.status, 'same status as the owner (not staff)');
  eq(r.body && r.body.message, own.body && own.body.message, 'same message');
  eq((await api('GET', `/pay/card/${e}`, c.owner)).status, own.status, 'GET too');
});

// ══ Task 2: computeCycleFromData (pure), values from spec §10 and §13.10 ══
const pa = () => require('../utils/pay-account');
// Every date from a to b, both included.
function datesFrom(a, b) {
  const out = [];
  for (let d = a; d <= b; d = pc().addDays(d, 1)) out.push(d);
  return out;
}
const NOV = { start: '2026-11-01', end: '2026-11-30' };
const NOV_DAYS = datesFrom(NOV.start, NOV.end);
// A ₹5,000 card on the account, a 30-day November, today after the end.
function baseInput(over = {}) {
  const { card, ...rest } = over;
  return {
    card: {
      monthly_salary: 5000, next_monthly_salary: null, next_salary_from: null,
      paid_leaves_per_month: 0, cycle_start_day: 1, payday: null,
      pay_start_date: null, pay_end_date: null, pay_account_from: '2026-10-01',
      ...(card || {}),
    },
    cycle: NOV, today: '2026-12-05', presentDates: NOV_DAYS, partialDates: [], marks: {},
    leaveCarriedIn: 0, carriedIn: 0, advances: [], lines: [], leaveChoice: 'lapse',
    ...rest,
  };
}
const without = (...ds) => NOV_DAYS.filter((d) => !ds.includes(d));

check('cycle: full month, no leave = salary', async () => {
  const r = pa().computeCycleFromData(baseInput());
  eq(r.salary, 5000, 'salary');
  eq(r.day_rate, 166.67, 'day_rate');
  eq(r.stay, { from: '2026-11-01', to: '2026-11-30', full: true, days: 30 }, 'stay');
  eq(r.days.length, 30, 'days listed');
  eq(r.days[0], { date: '2026-11-01', kind: 'present', marked: null, partial_candidate: false }, 'day shape');
  eq(r.days_off, 0, 'days_off');
  eq(r.days_cut, 0, 'days_cut');
  eq(r.earned, 5000, 'earned');
  eq(r.earned_to_date, 5000, 'earned_to_date');
  eq(r.due, 5000, 'due');
});

check('cycle: 2 paid leaves, 4 days off (2 Sundays) = 2 days cut', async () => {
  // 8 and 15 Nov 2026 are Sundays.
  const r = pa().computeCycleFromData(baseInput({ card: { paid_leaves_per_month: 2 }, presentDates: without('2026-11-08', '2026-11-15', '2026-11-10', '2026-11-11') }));
  eq(r.days_off, 4, 'days_off');
  eq(r.paid_leave_available, 2, 'paid_leave_available');
  eq(r.days_cut, 2, 'days_cut');
  eq(r.earned, 4666.67, 'earned');
  eq(r.unused_leave, 0, 'unused_leave');
  eq(r.days.find((d) => d.date === '2026-11-08').kind, 'off', 'Sunday off');
});

check('cycle: a half day marked half = 0.5 day cut; an unmarked candidate stays present', async () => {
  const r = pa().computeCycleFromData(baseInput({ marks: { '2026-11-10': 'half' }, partialDates: ['2026-11-10', '2026-11-12'] }));
  eq(r.half_days, 1, 'half_days');
  eq(r.days_off, 0, 'days_off');
  eq(r.days_cut, 0.5, 'days_cut');
  eq(r.earned, 4916.67, 'earned'); // 500000 - round(500000 x 0.5 / 30)
  eq(r.days.find((d) => d.date === '2026-11-10'), { date: '2026-11-10', kind: 'half', marked: 'half', partial_candidate: true }, 'marked day');
  eq(r.days.find((d) => d.date === '2026-11-12'), { date: '2026-11-12', kind: 'present', marked: null, partial_candidate: true }, 'candidate day');
});

check('cycle: marks win; leave and absent are both off', async () => {
  const r = pa().computeCycleFromData(baseInput({
    presentDates: without('2026-11-03'),
    marks: { '2026-11-03': 'present', '2026-11-04': 'leave', '2026-11-05': 'absent' },
  }));
  eq(r.days.find((d) => d.date === '2026-11-03').kind, 'present', 'present mark on a day with no attendance');
  eq(r.days.find((d) => d.date === '2026-11-04').kind, 'off', 'leave');
  eq(r.days.find((d) => d.date === '2026-11-05').kind, 'off', 'absent');
  eq(r.days_off, 2, 'days_off');
});

check('cycle: joiner on the 16th, 4 leaves, 13 present, 2 Sundays off = 2166.67 (§13.10)', async () => {
  // 22 and 29 Nov 2026 are Sundays.
  const present = datesFrom('2026-11-16', '2026-11-30').filter((d) => d !== '2026-11-22' && d !== '2026-11-29');
  const r = pa().computeCycleFromData(baseInput({ card: { paid_leaves_per_month: 4, pay_start_date: '2026-11-16' }, presentDates: present, leaveCarriedIn: 1 }));
  eq(r.stay, { from: '2026-11-16', to: '2026-11-30', full: false, days: 15 }, 'stay');
  eq(r.paid_leave_available, 0, 'no paid leave in a partial stay');
  eq(r.days_off, 2, 'days_off');
  eq(r.earned, 2166.67, 'earned');
  eq(r.unused_leave, 0, 'unused_leave');
  eq(r.days.find((d) => d.date === '2026-11-15').kind, 'outside', 'before joining');
  eq(r.due, 2166.67, 'due');
});

check('cycle: leaver on the 10th, present to then = 10 days', async () => {
  const r = pa().computeCycleFromData(baseInput({ card: { pay_end_date: '2026-11-10' } }));
  eq(r.stay, { from: '2026-11-01', to: '2026-11-10', full: false, days: 10 }, 'stay');
  eq(r.earned, 1666.67, 'earned');
  eq(r.days.find((d) => d.date === '2026-11-11').kind, 'outside', 'after leaving');
  eq(r.days.filter((d) => d.kind === 'outside').length, 20, 'outside days');
});

check('cycle: partial stay, a half day counts 0.5 present', async () => {
  const r = pa().computeCycleFromData(baseInput({ card: { pay_end_date: '2026-11-10' }, marks: { '2026-11-02': 'half' } }));
  eq(r.earned, 1583.33, 'earned'); // round(500000 x 9.5 / 30)
});

check('cycle: carried-in leave, 2 + 1 carried and 3 days off = 0 cut', async () => {
  const r = pa().computeCycleFromData(baseInput({ card: { paid_leaves_per_month: 2 }, leaveCarriedIn: 1, presentDates: without('2026-11-10', '2026-11-11', '2026-11-12') }));
  eq(r.paid_leave_available, 3, 'paid_leave_available');
  eq(r.days_cut, 0, 'days_cut');
  eq(r.earned, 5000, 'earned');
});

check('cycle: unused leave, lapse / carry / pay', async () => {
  const inp = (leaveChoice) => baseInput({ card: { paid_leaves_per_month: 2 }, leaveChoice });
  const pay = pa().computeCycleFromData(inp('pay'));
  eq(pay.unused_leave, 2, 'unused');
  eq(pay.leave_pay, 333.33, 'leave_pay');
  eq(pay.due, 5333.33, 'due with leave pay');
  eq(pay.leave_carried_out, 0, 'not carried');
  const carry = pa().computeCycleFromData(inp('carry'));
  eq([carry.leave_pay, carry.leave_carried_out, carry.due], [0, 2, 5000], 'carry');
  const lapse = pa().computeCycleFromData(inp('lapse'));
  eq([lapse.leave_pay, lapse.leave_carried_out, lapse.due], [0, 0, 5000], 'lapse');
  const dflt = pa().computeCycleFromData({ ...inp('lapse'), leaveChoice: undefined });
  eq([dflt.leave_pay, dflt.leave_carried_out], [0, 0], 'default is lapse');
});

check('cycle: a Sunday off with 0 leaves is cut', async () => {
  const r = pa().computeCycleFromData(baseInput({ presentDates: without('2026-11-08') }));
  eq(r.days_cut, 1, 'days_cut');
  eq(r.earned, 4833.33, 'earned');
});

check('cycle: ₹5,000 and an advance of 500 = due 4500', async () => {
  const r = pa().computeCycleFromData(baseInput({ advances: [{ id: 7, date: '2026-11-04', amount: '500.00', source: 'old_expense', given_by_name: 'Owner' }] }));
  eq(r.given_total, 500, 'given_total');
  eq(r.given.length, 1, 'given');
  eq([r.given[0].id, r.given[0].date, r.given[0].amount], [7, '2026-11-04', 500], 'given line');
  assert(typeof r.given[0].label === 'string' && r.given[0].label.length > 0, 'given label');
  eq(r.due, 4500, 'due');
});

check('cycle: overpaid, earned 5000 and paid 5300 = due -300', async () => {
  const r = pa().computeCycleFromData(baseInput({ lines: [
    { id: 1, kind: 'salary', amount: '3000.00', method: 'upi', created_at: '2026-11-30 10:00:00' },
    { id: 2, kind: 'salary', amount: 2300, method: 'cash', created_at: '2026-12-01 10:00:00' },
  ] }));
  eq(r.paid_total, 5300, 'paid_total');
  eq(r.paid, [
    { id: 1, amount: 3000, method: 'upi', created_at: '2026-11-30 10:00:00' },
    { id: 2, amount: 2300, method: 'cash', created_at: '2026-12-01 10:00:00' },
  ], 'paid');
  eq(r.due, -300, 'due');
});

check('cycle: bonus, fine, correction, carry, km and leave pay lines', async () => {
  const r = pa().computeCycleFromData(baseInput({ carriedIn: -100, lines: [
    { id: 1, kind: 'bonus', amount: 200 }, { id: 2, kind: 'fine', amount: -100 },
    { id: 3, kind: 'correction', amount: -50 }, { id: 4, kind: 'correction', amount: 20 },
    { id: 5, kind: 'carry', amount: -400, advance_ids: '[1,2]' }, { id: 6, kind: 'km_carry', amount: 30.5 },
  ] }));
  eq([r.bonus, r.fine, r.corrections, r.carried, r.km_carry], [200, 100, -30, -500, 30.5], 'line totals');
  eq(r.due, 5000 + 200 - 100 - 30 - 500 + 30.5, 'due');
  // A recorded leave_pay line (written at Lock) is the leave pay; never counted twice.
  const lp = pa().computeCycleFromData(baseInput({ card: { paid_leaves_per_month: 2 }, leaveChoice: 'pay', lines: [{ id: 9, kind: 'leave_pay', amount: 333.33 }] }));
  eq([lp.leave_pay, lp.due], [333.33, 5333.33], 'leave_pay line not doubled');
});

check('cycle: mid-cycle preview, today 10 Nov = earned 5000, to date 1666.67', async () => {
  const r = pa().computeCycleFromData(baseInput({ today: '2026-11-10', presentDates: datesFrom('2026-11-01', '2026-11-10') }));
  eq(r.earned, 5000, 'earned');
  eq(r.earned_to_date, 1666.67, 'earned_to_date');
  eq(r.days_off, 0, 'future days are not off');
  eq(r.days.find((d) => d.date === '2026-11-11').kind, 'future', 'future kind');
  eq(r.due, 5000, 'due');
});

check('cycle: mid-cycle, a day off so far is cut in earned_to_date too', async () => {
  const present = datesFrom('2026-11-01', '2026-11-10').filter((d) => d !== '2026-11-09');
  const r = pa().computeCycleFromData(baseInput({ today: '2026-11-10', presentDates: present }));
  eq(r.days_cut, 1, 'days_cut');
  eq(r.earned, 4833.33, 'earned');
  eq(r.earned_to_date, 1500, 'earned_to_date'); // round(500000 x (10 - 1) / 30)
});

check('cycle: today with no attendance yet counts as not yet, not off (review focus 1)', async () => {
  const r = pa().computeCycleFromData(baseInput({ today: '2026-11-10', presentDates: datesFrom('2026-11-01', '2026-11-09') }));
  eq(r.days.find((d) => d.date === '2026-11-10').kind, 'future', 'today kind');
  eq(r.days_cut, 0, 'days_cut');
  eq(r.due, 5000, 'due');
  eq(r.earned_to_date, 1500, 'earned_to_date'); // round(500000 x 9 / 30)
});

check('cycle: a finished 28-day cycle, all present = earned_to_date 5000', async () => {
  const feb = { start: '2026-02-01', end: '2026-02-28' };
  const r = pa().computeCycleFromData(baseInput({ cycle: feb, today: '2026-03-05', presentDates: datesFrom(feb.start, feb.end) }));
  eq(r.earned, 5000, 'earned');
  eq(r.earned_to_date, 5000, 'earned_to_date');
});

check('cycle: next salary applies from its cycle only', async () => {
  const card = { next_monthly_salary: '6000.00', next_salary_from: '2026-12-01' };
  const nov = pa().computeCycleFromData(baseInput({ card }));
  eq(nov.salary, 5000, 'Nov salary');
  const dec = { start: '2026-12-01', end: '2026-12-31' };
  const r = pa().computeCycleFromData(baseInput({ card, cycle: dec, today: '2027-01-05', presentDates: datesFrom(dec.start, dec.end) }));
  eq(r.salary, 6000, 'Dec salary');
  eq(r.earned, 6000, 'a full 31-day cycle earns exactly the salary');
  eq(r.earned_to_date, 6000, 'earned_to_date capped at earned');
});

// ══ Task 2: loadCycle advance assignment (live DB) ══
async function makeAccountEmp(db) {
  const c = await getCast();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Cycle' });
  await makeSalary(db, e, 5000);
  await db.prepare("UPDATE employee_salaries SET cycle_start_day = 1, pay_account_from = '2026-10-01' WHERE user_id = ?").run(e);
  return { c, e };
}
const ids = (input) => input.advances.map((a) => Number(a.id)).sort((x, y) => x - y);

check('loadCycle: an advance in an open October lands in October', async () => {
  const db = await getDb();
  const { e } = await makeAccountEmp(db);
  const a = await makeAdvance(db, e, { amount: 500, date: '2026-10-15' });
  await makeAdvance(db, e, { amount: 80, status: 'pending', date: '2026-10-16' });
  // Dated before the account and not in the opening carry: counted in the go-live cycle.
  const early = await makeAdvance(db, e, { amount: 90, date: '2026-09-20' });
  const oct = await pa().loadCycle(db, e, '2026-10-01');
  eq(oct.locked, false, 'October open');
  eq(ids(oct.input), [a, early].sort((x, y) => x - y), 'October advances');
  eq(Number(oct.input.advances.find((x) => x.id === a).amount), 500, 'amount');
  const nov = await pa().loadCycle(db, e, '2026-11-01');
  eq(ids(nov.input), [], 'November advances');
  // October open: November carries October computed due (no attendance: all off, earned 0, minus 590).
  eq(nov.input.carriedIn, -590, 'carriedIn from the open October');
  const before = await pa().loadCycle(db, e, '2026-09-01');
  eq(before.input.carriedIn, 0, 'nothing carried before the account');
  const res = await pa().computeCycle(db, e, '2026-10-01');
  eq([res.locked, res.given_total, res.due], [false, 590, -590], 'computeCycle October');
});

check('loadCycle: an advance dated in a locked October lands in November', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const snap = { due: 123, counted_advance_ids: [], marker: 'frozen' };
  await db.prepare(
    "INSERT INTO pay_cycles (user_id, cycle_start, cycle_end, locked_at, locked_by, leave_choice, leave_carried, closing_balance, snapshot) VALUES (?, '2026-10-01', '2026-10-31', CURRENT_TIMESTAMP, ?, 'carry', 1.5, 123, ?)"
  ).run(e, c.owner, JSON.stringify(snap));
  const a = await makeAdvance(db, e, { amount: 500, date: '2026-10-15' });
  const counted = await makeAdvance(db, e, { amount: 40, date: '2026-11-03' });
  const carried = await makeAdvance(db, e, { amount: 60, date: '2026-11-04' });
  await db.prepare("UPDATE pay_cycles SET snapshot = ? WHERE user_id = ? AND cycle_start = '2026-10-01'")
    .run(JSON.stringify({ ...snap, counted_advance_ids: [counted] }), e);
  await db.prepare("INSERT INTO pay_lines (user_id, cycle_start, kind, amount, advance_ids, created_by) VALUES (?, '2026-11-01', 'carry', -60, ?, ?)")
    .run(e, JSON.stringify([carried]), c.owner);
  const oct = await pa().loadCycle(db, e, '2026-10-01');
  eq(oct.locked, true, 'October locked');
  eq(ids(oct.input), [], 'October gets nothing new');
  const nov = await pa().loadCycle(db, e, '2026-11-01');
  eq(ids(nov.input), [a], 'November gets the October advance, not counted or carried ones');
  eq(nov.input.carriedIn, 123, 'carriedIn = closing balance');
  eq(nov.input.leaveCarriedIn, 1.5, 'leaveCarriedIn');
  const frozen = await pa().computeCycle(db, e, '2026-10-01');
  eq([frozen.locked, frozen.marker, frozen.due], [true, 'frozen', 123], 'locked cycle returns the snapshot');
});

check('loadCycle: only what is still owed on an advance counts (no double cut)', async () => {
  const db = await getDb();
  const { e } = await makeAccountEmp(db);
  await makeAdvance(db, e, { amount: 500, repaid: 500, status: 'repaid', date: '2026-10-20' }); // taken by old Payroll
  await makeAdvance(db, e, { amount: 400, repaid: 400, status: 'approved', date: '2026-10-22' });
  const part = await makeAdvance(db, e, { amount: 500, repaid: 300, date: '2026-10-21' });
  const oct = await pa().loadCycle(db, e, '2026-10-01');
  eq(ids(oct.input), [part], 'only the part-repaid advance');
  eq(Number(oct.input.advances[0].amount), 200, 'outstanding amount');
  const res = await pa().computeCycle(db, e, '2026-10-01');
  eq(res.given_total, 200, 'given_total');
  eq(res.given[0].amount, 200, 'given line');
});

check('loadCycle: an advance dated before go-live, approved later, counts in the go-live cycle', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const inCarry = await makeAdvance(db, e, { amount: 70, date: '2026-09-05' });
  await db.prepare("INSERT INTO pay_lines (user_id, cycle_start, kind, amount, advance_ids, created_by) VALUES (?, '2026-10-01', 'carry', -70, ?, ?)")
    .run(e, JSON.stringify([inCarry]), c.owner);
  const late = await makeAdvance(db, e, { amount: 150, status: 'pending', date: '2026-09-10' });
  await db.prepare("UPDATE salary_advances SET status = 'approved' WHERE id = ?").run(late); // approved after go-live
  const sep = await pa().loadCycle(db, e, '2026-09-01');
  eq(ids(sep.input), [], 'nothing in the cycle before go-live');
  const oct = await pa().loadCycle(db, e, '2026-10-01');
  eq(ids(oct.input), [late], 'go-live cycle gets it; the carried one stays out');
});

check('computeCycle: walking back too far throws instead of carrying 0', async () => {
  const db = await getDb();
  const { e } = await makeAccountEmp(db);
  await db.prepare("UPDATE employee_salaries SET pay_account_from = '2026-01-01' WHERE user_id = ?").run(e);
  let err = null;
  try { await pa().computeCycle(db, e, '2026-11-01', { maxWalkBack: 3 }); } catch (x) { err = x; }
  assert(err && err.message === 'pay account walk-back limit reached', 'expected the walk-back error, got ' + (err && err.message));
  const ok = await pa().computeCycle(db, e, '2026-11-01');
  eq(ok.locked, false, 'default limit is enough');
});

// ══ Task 3: cycle view, day marks, lines (live API) ══
const LOCKED_MSG = "This month's pay is closed. Add a correction on next month's pay instead.";
const LINE_INPUT = 'Type an amount and a reason.';

check('cycle GET matches computeCycle', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  await makeAdvance(db, e, { amount: 300, date: '2026-11-02' });
  const cyc = pc().cycleFor(todayStr(), 1);
  const r = await api('GET', `/pay/${e}/cycle`, c.owner);
  eq(r.status, 200, 'GET ' + JSON.stringify(r.body));
  const d = r.body.data;
  eq(d.cycle, cyc, 'cycle');
  eq(d.person.id, e, 'person');
  const direct = await pa().computeCycle(db, e, cyc.start);
  eq(d.result.due, direct.due, 'due');
  eq(d.result.days_cut, direct.days_cut, 'days_cut');
  eq([d.locked, d.can_lock, d.next_start, d.prev_start], [false, false, pc().nextCycleStart(cyc.start, 1), pc().cycleFor(pc().addDays(cyc.start, -1), 1).start], 'flags and neighbours');
  const old = await api('GET', `/pay/${e}/cycle?start=2026-10-01`, c.owner);
  eq([old.body.data.can_lock, old.body.data.prev_start], [true, null], 'October can lock; nothing before go-live');
  const before = await api('GET', `/pay/${e}/cycle?start=2026-09-01`, c.owner);
  eq(before.status, 400, 'before go-live');
  eq(before.body.message, 'This month is before VerifyPA Cycle joined the pay account. See Payroll History for older pay.', 'message');
  const badStart = await api('GET', `/pay/${e}/cycle?start=nope`, c.owner);
  eq([badStart.status, badStart.body.message], [400, 'Pick a month to view.'], 'invalid start');
  const denied = await api('GET', `/pay/${e}/cycle`, c.manager);
  eq(denied.status, 403, 'owner only');
});

check('marks: half changes days_cut by 0.5; clearing restores', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const cyc = pc().cycleFor(todayStr(), 1);
  const get = async () => (await api('GET', `/pay/${e}/cycle`, c.owner)).body.data.result;
  const base = await get();
  const set = await api('PUT', `/pay/${e}/marks`, c.owner, { date: cyc.end, mark: 'half' });
  eq(set.status, 200, 'PUT ' + JSON.stringify(set.body));
  const half = await get();
  eq(half.days_cut, base.days_cut + 0.5, 'half adds 0.5 days cut');
  const clr = await api('PUT', `/pay/${e}/marks`, c.owner, { date: cyc.end, mark: null });
  eq(clr.status, 200, 'clear');
  eq((await get()).days_cut, base.days_cut, 'restored');
  const bad = await api('PUT', `/pay/${e}/marks`, c.owner, { date: cyc.end, mark: 'weird' });
  eq(bad.status, 400, 'bad mark');
  const audits = await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'pay_day_mark' AND entity_id = ?").get(e);
  eq(Number(audits.n), 2, 'two audits');
  const early = await api('PUT', `/pay/${e}/marks`, c.owner, { date: '2026-09-15', mark: 'half' });
  eq(early.status, 400, 'before go-live');
});

check('lines: bonus, fine, correction move due; delete restores', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const cyc = pc().cycleFor(todayStr(), 1);
  const due = async () => (await api('GET', `/pay/${e}/cycle`, c.owner)).body.data.result.due;
  const d0 = await due();
  const add = (kind, amount, reason = 'because') => api('POST', `/pay/${e}/lines`, c.owner, { cycle_start: cyc.start, kind, amount, reason });
  const b = await add('bonus', 200);
  eq(b.status, 200, 'bonus ' + JSON.stringify(b.body));
  eq(await due(), d0 + 200, 'bonus +200');
  eq((await add('fine', '100')).status, 200, 'fine');
  eq(await due(), d0 + 100, 'fine -100');
  eq((await add('correction', -50)).status, 200, 'correction');
  eq(await due(), d0 + 50, 'correction -50');
  const lineId = (await db.prepare("SELECT id, amount FROM pay_lines WHERE user_id = ? AND kind = 'fine'").get(e));
  eq(Number(lineId.amount), -100, 'fine stored negative');
  const del = await api('DELETE', `/pay/lines/${b.body.data.id}`, c.owner);
  eq(del.status, 200, 'delete ' + JSON.stringify(del.body));
  eq(await due(), d0 - 150, 'bonus removed');
  const again = await api('DELETE', `/pay/lines/${b.body.data.id}`, c.owner);
  eq([again.status, again.body.message], [404, 'That line was already removed.'], 'second delete');
  const carry = await db.prepare("INSERT INTO pay_lines (user_id, cycle_start, kind, amount, created_by) VALUES (?, CAST(? AS date), 'carry', -5, ?) RETURNING id").get(e, cyc.start, c.owner);
  const dc = await api('DELETE', `/pay/lines/${carry.id}`, c.owner);
  eq([dc.status, dc.body.message], [400, 'Only bonus, fine and correction lines can be removed.'], 'carry not removable');
  const n = await db.prepare("SELECT action FROM audit_logs WHERE action IN ('pay_line_add','pay_line_remove') AND user_id = ?").all(c.owner);
  assert(n.filter((x) => x.action === 'pay_line_add').length >= 3 && n.some((x) => x.action === 'pay_line_remove'), 'audits written');
});

check('lines: bad input is refused', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const cyc = pc().cycleFor(todayStr(), 1);
  const post = (body) => api('POST', `/pay/${e}/lines`, c.owner, { cycle_start: cyc.start, kind: 'bonus', amount: 10, reason: 'ok', ...body });
  for (const [what, body] of [
    ['no reason', { reason: '' }], ['blank reason', { reason: '   ' }], ['long reason', { reason: 'x'.repeat(201) }],
    ['zero bonus', { amount: 0 }], ['negative bonus', { amount: -5 }], ['negative fine', { kind: 'fine', amount: -5 }],
    ['zero correction', { kind: 'correction', amount: 0 }], ['3 decimals', { amount: '1.234' }], ['too big', { amount: 10000001 }],
    ['text amount', { amount: 'abc' }], ['bad kind', { kind: 'carry' }], ]) {
    const r = await post(body);
    eq([what, r.status, r.body.message], [what, 400, LINE_INPUT], what);
  }
  for (const [what, body] of [['not a cycle start', { cycle_start: pc().addDays(cyc.start, 1) }], ['not a date', { cycle_start: 'soon' }]]) {
    const r = await post(body);
    eq([what, r.status, r.body.message], [what, 400, 'Pick a month to add this to.'], what);
  }
  const noacct = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA NoAcct' });
  await makeSalary(db, noacct, 4000);
  const r = await api('POST', `/pay/${noacct}/lines`, c.owner, { cycle_start: cyc.start, kind: 'bonus', amount: 10, reason: 'ok' });
  eq([r.status, r.body.message], [400, 'This person is not on the pay account yet.'], 'not on account');
  const early = await post({ cycle_start: '2026-09-01' });
  eq(early.status, 400, 'before go-live');
  eq(early.body.message, 'This month is before VerifyPA Cycle joined the pay account. See Payroll History for older pay.', 'before msg');
});

check('writes to a locked cycle are refused with 409', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  await db.prepare(
    "INSERT INTO pay_cycles (user_id, cycle_start, cycle_end, locked_at, locked_by, leave_choice, leave_carried, closing_balance, snapshot) VALUES (?, '2026-10-01', '2026-10-31', CURRENT_TIMESTAMP, ?, 'lapse', 0, 0, '{}')"
  ).run(e, c.owner);
  const line = await db.prepare("INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, created_by) VALUES (?, '2026-10-01', 'bonus', 10, 'x', ?) RETURNING id").get(e, c.owner);
  const m = await api('PUT', `/pay/${e}/marks`, c.owner, { date: '2026-10-10', mark: 'present' });
  eq([m.status, m.body.message], [409, LOCKED_MSG], 'mark');
  const l = await api('POST', `/pay/${e}/lines`, c.owner, { cycle_start: '2026-10-01', kind: 'bonus', amount: 10, reason: 'x' });
  eq([l.status, l.body.message], [409, LOCKED_MSG], 'line');
  const d = await api('DELETE', `/pay/lines/${line.id}`, c.owner);
  eq([d.status, d.body.message], [409, LOCKED_MSG], 'delete');
  const still = await db.prepare('SELECT id FROM pay_lines WHERE id = ?').get(line.id);
  assert(still, 'line still there');
});

check('marks: a past day with no attendance can be set half or present', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const cyc = pc().cycleFor(todayStr(), 1);
  const get = async () => (await api('GET', `/pay/${e}/cycle?start=2026-10-01`, c.owner)).body.data.result;
  const base = await get();
  const past = '2026-10-14'; // a Tuesday, October is open and past
  eq((await api('PUT', `/pay/${e}/marks`, c.owner, { date: past, mark: 'half' })).status, 200, 'half');
  const half = await get();
  eq(half.days_off, base.days_off - 1, 'off day became a half day');
  eq(half.days_cut, base.days_cut - 0.5, 'net cut -0.5');
  const sunday = '2026-10-11';
  assert(pc().isSunday(sunday), 'is a Sunday');
  eq((await api('PUT', `/pay/${e}/marks`, c.owner, { date: sunday, mark: 'present' })).status, 200, 'present');
  eq((await get()).days_off, half.days_off - 1, 'Sunday no longer off');
  assert(cyc.start, 'cycle');
});

check('people list: one failing person does not fail the list', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  await db.prepare("UPDATE employee_salaries SET pay_account_from = '2000-01-01' WHERE user_id = ?").run(e); // walks back past the limit
  const r = await api('GET', '/pay/people', c.owner);
  eq(r.status, 200, 'list still answers');
  const row = r.body.data.find((x) => x.user_id === e);
  eq([row.due, row.error], [null, true], 'failed row');
});

check('people list: due only for people on the account', async () => {
  const db = await getDb();
  const { c, e } = await makeAccountEmp(db);
  const off = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Off' });
  await makeSalary(db, off, 4000);
  const r = await api('GET', '/pay/people', c.owner);
  eq(r.status, 200, 'GET ' + JSON.stringify(r.body));
  const on = r.body.data.find((x) => x.user_id === e);
  const no = r.body.data.find((x) => x.user_id === off);
  assert(on && no, 'both listed');
  eq([on.on_account, typeof on.due, on.locked, on.name, on.role, on.salary_type], [true, 'number', false, 'VerifyPA Cycle', 'counter_staff', 'monthly'], 'on account row');
  assert(on.cycle.start && on.cycle.end && 'payday' in on, 'cycle and payday');
  eq(no.on_account, false, 'off account');
  assert(!('due' in no) || no.due === undefined || no.due === null, 'no due off account');
  eq((await api('GET', '/pay/people', c.manager)).status, 403, 'owner only');
});

// ══ Task 4: Pay and Lock (live API) ══
const DUE_CHANGED = 'Pay changed since you opened it. Check the amount and tap Pay again.';
const PAY_AMOUNT = 'Pay an amount up to what is due.';
const REGISTER_CLOSED = "Register isn't open — open it before taking a cash payment.";
const OCT = '2026-10-01';
const createdRegisterIds = [];
function skip(msg) { const e = new Error(msg); e.skip = true; return e; }

// A person on the account from October (cycle day 1), every October day marked present.
async function makePayEmp(db, { name = 'VerifyPA Pay', salary = 5000, role = 'counter_staff', leaves = 0, from = OCT, location = TEST_LOCATION_ID } = {}) {
  const c = await getCast();
  const e = await makeUser(db, { role, name, location });
  await makeSalary(db, e, salary);
  await db.prepare('UPDATE employee_salaries SET cycle_start_day = 1, paid_leaves_per_month = ?, pay_account_from = CAST(? AS date) WHERE user_id = ?').run(leaves, from, e);
  await db.prepare(`
    INSERT INTO pay_day_marks (user_id, date, mark, set_by)
    SELECT ?, d::date, 'present', ? FROM generate_series(CAST('2026-10-01' AS date), CAST('2026-10-31' AS date), interval '1 day') d
  `).run(e, c.owner);
  return { c, e };
}
const cycleOf = async (c, e, start = OCT) => {
  const r = await api('GET', `/pay/${e}/cycle?start=${start}`, c.owner);
  assert(r.status === 200, `cycle GET ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
};
const pay = (c, e, body) => api('POST', `/pay/${e}/pay`, c.owner, { cycle_start: OCT, method: 'upi', ...body });
const lock = (c, e, body) => api('POST', `/pay/${e}/lock`, c.owner, { cycle_start: OCT, leave_choice: 'lapse', ...body });
const rowsOf = async (sql, ...p) => (await getDb()).prepare(sql).all(...p);

// Old figures: a second person NOT on the account, with old Payroll rows.
let oldGuy = null;
async function oldFigures() {
  return {
    sp: await rowsOf('SELECT * FROM salary_payments WHERE user_id = ? ORDER BY id', oldGuy),
    adv: await rowsOf('SELECT * FROM salary_advances WHERE user_id = ? ORDER BY id', oldGuy),
    exp: await rowsOf('SELECT * FROM expenses WHERE employee_id = ? ORDER BY id', oldGuy),
  };
}
let oldBefore = null;
check('pay: snapshot a second person not on the account (old figures)', async () => {
  const db = await getDb();
  const c = await getCast();
  oldGuy = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Old' });
  await makeSalary(db, oldGuy, 7000);
  const ex = await db.prepare(`INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id)
    VALUES (?, 'salary', 3000, 'old salary', 'upi', '2026-10-31', ?, ?) RETURNING id`).get(TEST_LOCATION_ID, c.owner, oldGuy);
  await db.prepare(`INSERT INTO salary_payments (user_id, period_start, period_end, base_salary, net_amount, payment_method, status, paid_by, expense_id)
    VALUES (?, '2026-10-01', '2026-10-31', 7000, 3000, 'upi', 'paid', ?, ?)`).run(oldGuy, c.owner, ex.id);
  await makeAdvance(db, oldGuy, { amount: 400, date: '2026-11-05' });
  await makeAdvance(db, oldGuy, { amount: 300, repaid: 300, status: 'repaid', date: '2026-10-05' });
  oldBefore = JSON.stringify(await oldFigures());
});

check('pay: the 500 case end to end (UPI)', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const a = await makeAdvance(db, e, { amount: 500, date: '2026-10-10' });
  eq((await cycleOf(c, e)).result.due, 4500, 'due before');
  const r = await pay(c, e, { amount: 4500, expected_due: 4500 });
  eq(r.status, 201, 'pay ' + JSON.stringify(r.body));
  eq(r.body.data.due_after, 0, 'due_after');
  const after = (await cycleOf(c, e)).result;
  eq([after.due, after.paid_total, after.paid.length], [0, 4500, 1], 'cycle after');
  const ex = await rowsOf("SELECT * FROM expenses WHERE employee_id = ? AND category = 'salary'", e);
  eq(ex.length, 1, 'one salary expense');
  eq([Number(ex[0].amount), ex[0].description, ex[0].payment_method, ex[0].register_id, Number(ex[0].location_id)],
    [4500, 'Salary — VerifyPA Pay (1 Oct–31 Oct)', 'upi', null, TEST_LOCATION_ID], 'expense');
  const sp = await rowsOf('SELECT *, to_char(period_start, \'YYYY-MM-DD\') AS ps, to_char(period_end, \'YYYY-MM-DD\') AS pe FROM salary_payments WHERE user_id = ?', e);
  eq(sp.length, 1, 'one salary_payments row');
  eq([sp[0].ps, sp[0].pe, Number(sp[0].net_amount), sp[0].status, Number(sp[0].advances_deducted), Number(sp[0].base_salary), Number(sp[0].expense_id)],
    ['2026-10-01', '2026-10-31', 4500, 'paid', 0, 5000, Number(ex[0].id)], 'salary_payments row');
  const lines = await rowsOf("SELECT * FROM pay_lines WHERE user_id = ? AND kind = 'salary'", e);
  eq(lines.length, 1, 'one salary line');
  eq([Number(lines[0].amount), lines[0].method, Number(lines[0].expense_id), Number(lines[0].salary_payment_id), lines[0].register_id],
    [4500, 'upi', Number(ex[0].id), Number(sp[0].id), null], 'salary line');
  const adv = (await rowsOf('SELECT status, repaid_amount FROM salary_advances WHERE id = ?', a))[0];
  eq([adv.status, Number(adv.repaid_amount)], ['approved', 0], 'advance untouched until Lock');
  const audit = await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'pay_salary_paid' AND entity_id = ?", Number(lines[0].id));
  eq(audit.length, 1, 'audited');
});

check('pay: in parts, 2000 then 2500 leaves due 0; nothing more can be paid', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  await makeAdvance(db, e, { amount: 500, date: '2026-10-10' });
  const p1 = await pay(c, e, { amount: 2000, expected_due: 4500 });
  eq([p1.status, p1.body.data && p1.body.data.due_after], [201, 2500], 'first part ' + JSON.stringify(p1.body));
  eq((await cycleOf(c, e)).result.due, 2500, 'due after first part');
  const p2 = await pay(c, e, { amount: '2500', expected_due: 2500 });
  eq([p2.status, p2.body.data && p2.body.data.due_after], [201, 0], 'second part ' + JSON.stringify(p2.body));
  const p3 = await pay(c, e, { amount: 1, expected_due: 0 });
  eq([p3.status, p3.body.message], [400, PAY_AMOUNT], 'nothing due');
  for (const amount of [0, -5, 'abc', '1.234']) {
    const r = await pay(c, e, { amount, expected_due: 0 });
    eq([String(amount), r.status, r.body.message], [String(amount), 400, PAY_AMOUNT], 'bad amount');
  }
  eq((await rowsOf("SELECT id FROM pay_lines WHERE user_id = ? AND kind = 'salary'", e)).length, 2, 'two salary lines');
  eq((await rowsOf('SELECT id FROM salary_payments WHERE user_id = ?', e)).length, 2, 'two salary_payments rows');
});

check('pay: two taps at once, exactly one goes through', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const [x, y] = await Promise.all([
    pay(c, e, { amount: 1000, expected_due: 5000 }),
    pay(c, e, { amount: 1000, expected_due: 5000 }),
  ]);
  eq([x.status, y.status].sort(), [201, 409], 'one 201 and one 409');
  const loser = x.status === 409 ? x : y;
  eq(loser.body.message, DUE_CHANGED, 'second gets the due-changed message');
  eq((await rowsOf("SELECT id FROM pay_lines WHERE user_id = ? AND kind = 'salary'", e)).length, 1, 'one salary line');
  eq((await rowsOf("SELECT id FROM expenses WHERE employee_id = ?", e)).length, 1, 'one expense');
  eq((await cycleOf(c, e)).result.due, 4000, 'due 4000');
});

check('pay: a stale expected_due is refused and writes nothing', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const r = await pay(c, e, { amount: 100, expected_due: 4999.99 });
  eq([r.status, r.body.message], [409, DUE_CHANGED], 'stale');
  const missing = await pay(c, e, { amount: 100 });
  eq([missing.status, missing.body.message], [409, DUE_CHANGED], 'no expected_due');
  eq((await rowsOf('SELECT id FROM pay_lines WHERE user_id = ?', e)).length, 0, 'no lines');
  eq((await rowsOf('SELECT id FROM salary_payments WHERE user_id = ?', e)).length, 0, 'no salary_payments');
  eq((await rowsOf('SELECT id FROM expenses WHERE employee_id = ?', e)).length, 0, 'no expense');
  const bad = await pay(c, e, { amount: 100, expected_due: 5000, method: 'card' });
  eq(bad.status, 400, 'bad method');
  const notStart = await pay(c, e, { amount: 100, expected_due: 5000, cycle_start: '2026-10-02' });
  eq(notStart.status, 400, 'not a cycle start');
  const future = await pay(c, e, { amount: 100, expected_due: 0, cycle_start: '2026-12-01' });
  eq(future.status, 400, 'a month not started yet');
  eq((await api('POST', `/pay/${e}/pay`, c.manager, { cycle_start: OCT, amount: 1, method: 'upi', expected_due: 5000 })).status, 403, 'owner only');
});

async function testLocRegister() {
  return (await getDb()).prepare('SELECT id, expected_cash FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(TEST_LOCATION_ID);
}
check('pay: cash needs an open register; the drawer goes down by the amount', async () => {
  const db = await getDb();
  const open = await testLocRegister();
  if (open) throw skip(`Test Loc register #${open.id} is open and is not this run's; skipped.`);
  const { c, e } = await makePayEmp(db);
  const closed = await pay(c, e, { amount: 1000, expected_due: 5000, method: 'cash' });
  eq([closed.status, closed.body.message], [400, REGISTER_CLOSED], 'no open register');
  const op = await api('POST', '/sales/register/open', c.owner, { location_id: TEST_LOCATION_ID, opening_balance: 5000 });
  assert(op.status === 201, `open ${op.status} ${JSON.stringify(op.body)}`);
  const reg = Number(op.body.data.id);
  createdRegisterIds.push(reg);
  try {
    const before = Number((await rowsOf('SELECT expected_cash FROM cash_registers WHERE id = ?', reg))[0].expected_cash);
    const r = await pay(c, e, { amount: 1000, expected_due: 5000, method: 'cash', location_id: TEST_LOCATION_ID });
    eq(r.status, 201, 'cash pay ' + JSON.stringify(r.body));
    const afterCash = Number((await rowsOf('SELECT expected_cash FROM cash_registers WHERE id = ?', reg))[0].expected_cash);
    eq(afterCash, before - 1000, 'expected_cash down by 1000');
    const ex = await rowsOf('SELECT register_id, payment_method FROM expenses WHERE employee_id = ?', e);
    eq([Number(ex[0].register_id), ex[0].payment_method], [reg, 'cash'], 'expense on the register');
    const line = await rowsOf("SELECT register_id, location_id FROM pay_lines WHERE user_id = ? AND kind = 'salary'", e);
    eq([Number(line[0].register_id), Number(line[0].location_id)], [reg, TEST_LOCATION_ID], 'line on the register');
  } finally {
    const now = await testLocRegister();
    if (now && Number(now.id) === reg) {
      const cl = await api('PUT', '/sales/register/close', c.owner, { location_id: TEST_LOCATION_ID, actual_cash: Math.max(0, Number(now.expected_cash) || 0) });
      assert(cl.status === 200, `close ${cl.status} ${JSON.stringify(cl.body)}`);
    }
  }
});

check('pay: overpay refused; shopping money taken from pay lowers the limit', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  await makeAdvance(db, e, { amount: 500, date: '2026-10-10' });
  const over = await pay(c, e, { amount: 4500.01, expected_due: 4500 });
  eq([over.status, over.body.message], [400, PAY_AMOUNT], 'more than due');
  const mo = await db.prepare(`INSERT INTO staff_money_out (location_id, user_id, amount, payment_method, given_by, status)
    VALUES (?, ?, 300, 'upi', ?, 'open') RETURNING id`).get(TEST_LOCATION_ID, e, c.owner);
  const stale = await pay(c, e, { amount: 4200, expected_due: 4500, take_shopping: { expected_total: 250 } });
  eq([stale.status, stale.body.message], [409, 'Shopping money changed since you calculated — tap Calculate again.'], 'stale take');
  // Limit = due - take = 4200: handing over 4500 with a 300 take would overpay.
  const overTake = await pay(c, e, { amount: 4500, expected_due: 4500, take_shopping: { expected_total: 300 } });
  eq([overTake.status, overTake.body.message], [400, PAY_AMOUNT], 'amount over due - take');
  eq((await rowsOf('SELECT status FROM staff_money_out WHERE id = ?', mo.id))[0].status, 'open', 'refused take writes nothing');
  const r = await pay(c, e, { amount: 4200, expected_due: 4500, take_shopping: { expected_total: 300 } });
  eq(r.status, 201, 'pay with take ' + JSON.stringify(r.body));
  eq(r.body.data.due_after, 0, 'due after = due - take - amount');
  const line = (await rowsOf('SELECT status FROM staff_money_out WHERE id = ?', mo.id))[0];
  eq(line.status, 'to_salary', 'shopping line taken');
  const sa = await rowsOf("SELECT to_char(date, 'YYYY-MM-DD') AS d, amount, status FROM salary_advances WHERE user_id = ? AND source = 'shopping_money'", e);
  eq([sa.length, sa[0].d, Number(sa[0].amount), sa[0].status], [1, '2026-10-31', 300, 'approved'], 'shopping money advance in this month');
});

check('lock: an overpaid month carries minus into the next', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  eq((await pay(c, e, { amount: 5000, expected_due: 5000 })).status, 201, 'paid in full');
  // An advance given after the full pay, dated in October: October is overpaid by 300.
  await makeAdvance(db, e, { amount: 300, date: '2026-10-25' });
  eq((await cycleOf(c, e)).result.due, -300, 'October due -300');
  const lk = await lock(c, e);
  eq(lk.status, 200, 'lock ' + JSON.stringify(lk.body));
  eq(Number((await rowsOf('SELECT closing_balance FROM pay_cycles WHERE user_id = ?', e))[0].closing_balance), -300, 'closing -300');
  eq((await cycleOf(c, e, '2026-11-01')).result.carried, -300, 'November carried -300');
});

// Task 8: what the owner Pay account screen needs beside the cycle figures.
check('cycle GET: owner extras (lines, earliest open month, shop, shopping, closed on)', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db, { name: 'VerifyPA Extras' });
  const add = await api('POST', `/pay/${e}/lines`, c.owner, { cycle_start: OCT, kind: 'bonus', amount: 200, reason: 'Diwali' });
  eq(add.status, 200, 'bonus ' + JSON.stringify(add.body));
  const nov = await cycleOf(c, e, '2026-11-01');
  eq([nov.earliest_open_start, nov.primary_location_id, nov.shopping_total, nov.km, nov.closed_on, nov.lines],
    [OCT, TEST_LOCATION_ID, 0, null, null, []], 'November extras');
  const oct = await cycleOf(c, e);
  eq(oct.lines.map((l) => [typeof l.id, l.kind, l.amount, l.reason]), [['number', 'bonus', 200, 'Diwali']], 'October lines');
  eq((await pay(c, e, { amount: 5200, expected_due: 5200 })).status, 201, 'paid');
  eq((await lock(c, e)).status, 200, 'locked');
  const after = await cycleOf(c, e);
  eq([after.locked, after.closed_on, after.lines.length], [true, todayStr(), 1], 'October closed today, lines kept');
  const mineLocked = await api('GET', `/pay/mine?start=${OCT}`, e);
  eq([mineLocked.status, mineLocked.body.data.locked, mineLocked.body.data.closed_on], [200, true, todayStr()], 'payslip of a locked month has closed_on');
  eq((await cycleOf(c, e, '2026-11-01')).earliest_open_start, '2026-11-01', 'November is now the earliest open month');
  const self = await api('GET', `/pay/${e}/payslip?start=${OCT}`, c.owner);
  eq([self.status, 'lines' in self.body.data, 'shopping_total' in self.body.data], [200, false, false], 'payslip unchanged');
  const rider = await makePayEmp(db, { name: 'VerifyPA ExtrasRider', role: 'delivery_partner' });
  const rk = (await cycleOf(rider.c, rider.e)).km;
  eq([rk && rk.carried_paise, rk && typeof rk.unsettled], [0, 'boolean'], 'rider km balance');
});

check('pay: only the earliest open month can be paid', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const nov = await cycleOf(c, e, '2026-11-01');
  assert((await cycleOf(c, e)).result.due > 0, 'October has something due');
  const r = await api('POST', `/pay/${e}/pay`, c.owner, { cycle_start: '2026-11-01', method: 'upi', amount: 100, expected_due: nov.result.due });
  eq([r.status, r.body.message], [400, "Pay 1 Oct's month first, then lock it."], 'November refused');
  eq((await rowsOf('SELECT id FROM pay_lines WHERE user_id = ?', e)).length, 0, 'nothing written');
  eq((await pay(c, e, { amount: 100, expected_due: 5000 })).status, 201, 'October ok');
  eq((await lock(c, e)).status, 200, 'lock October');
  const nov2 = await cycleOf(c, e, '2026-11-01');
  const ok = await api('POST', `/pay/${e}/pay`, c.owner, { cycle_start: '2026-11-01', method: 'upi', amount: 100, expected_due: nov2.result.due });
  eq(ok.status, 201, 'November once October is locked ' + JSON.stringify(ok.body));
});

check('pay: a payment needs a shop', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db, { location: null, name: 'VerifyPA NoShop' });
  const r = await pay(c, e, { amount: 100, expected_due: 5000 });
  eq([r.status, r.body.message], [400, 'Pick a shop for this payment.'], 'no shop');
  const bad = await pay(c, e, { amount: 100, expected_due: 5000, location_id: 99999999 });
  eq([bad.status, bad.body.message], [400, 'Pick a shop for this payment.'], 'unknown shop');
  const picked = await pay(c, e, { amount: 100, expected_due: 5000, location_id: TEST_LOCATION_ID });
  eq(picked.status, 201, 'picked shop ' + JSON.stringify(picked.body));
  eq((await rowsOf('SELECT location_id FROM expenses WHERE employee_id = ?', e)).map((x) => Number(x.location_id)), [TEST_LOCATION_ID], 'expense in the book');
});

check('lock: early 400, past month locks, advance repaid, next carries, again 409', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const a = await makeAdvance(db, e, { amount: 500, date: '2026-10-10' });
  eq((await pay(c, e, { amount: 4000, expected_due: 4500 })).status, 201, 'part pay');
  const early = await lock(c, e, { cycle_start: '2026-11-01' });
  eq([early.status, early.body.message], [400, 'You can lock this month after 30 Nov.'], 'early');
  const bad = await lock(c, e, { leave_choice: 'maybe' });
  eq(bad.status, 400, 'bad leave choice');
  const r = await lock(c, e);
  eq(r.status, 200, 'lock ' + JSON.stringify(r.body));
  const row = (await rowsOf("SELECT *, to_char(cycle_end, 'YYYY-MM-DD') AS ce FROM pay_cycles WHERE user_id = ?", e))[0];
  assert(row && row.locked_at, 'pay_cycles row locked');
  eq([row.ce, row.leave_choice, Number(row.closing_balance), Number(row.leave_carried), Number(row.locked_by)], ['2026-10-31', 'lapse', 500, 0, c.owner], 'pay_cycles row');
  const snap = JSON.parse(row.snapshot);
  eq([snap.due, snap.counted_advance_ids, snap.counted_advances], [500, [a], [{ id: a, amount: 500 }]], 'snapshot');
  const adv = (await rowsOf('SELECT status, repaid_amount FROM salary_advances WHERE id = ?', a))[0];
  eq([adv.status, Number(adv.repaid_amount)], ['repaid', 500], 'advance repaid');
  const oct = await cycleOf(c, e);
  eq([oct.locked, oct.result.due, oct.can_lock], [true, 500, false], 'October locked');
  eq((await cycleOf(c, e, '2026-11-01')).result.carried, 500, 'November carried = closing balance');
  const again = await lock(c, e);
  eq([again.status, again.body.message], [409, LOCKED_MSG], 'locked twice');
  const payLocked = await pay(c, e, { amount: 1, expected_due: 500 });
  eq([payLocked.status, payLocked.body.message], [409, LOCKED_MSG], 'pay into a locked month');
  const audit = await rowsOf("SELECT new_state FROM audit_logs WHERE action = 'pay_cycle_locked' AND entity_id = ?", e);
  eq(audit.length, 1, 'audited once');
  const ns = typeof audit[0].new_state === 'string' ? JSON.parse(audit[0].new_state) : audit[0].new_state;
  eq(ns.advance_ids, [a], 'audit lists the advance');
});

check('lock: months lock in order', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db, { from: '2026-09-01' });
  const r = await lock(c, e);
  eq([r.status, r.body.message], [400, 'Lock the month from 1 Sep first.'], 'September still open');
  eq((await lock(c, e, { cycle_start: '2026-09-01' })).status, 200, 'September');
  eq((await lock(c, e)).status, 200, 'then October');
});

check('lock: carry-line advances are marked repaid too', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const old = await makeAdvance(db, e, { amount: 70, date: '2026-09-05' });
  await db.prepare("INSERT INTO pay_lines (user_id, cycle_start, kind, amount, advance_ids, created_by) VALUES (?, '2026-10-01', 'carry', -70, ?, ?)")
    .run(e, JSON.stringify([old]), c.owner);
  eq((await lock(c, e)).status, 200, 'lock');
  const adv = (await rowsOf('SELECT status, repaid_amount FROM salary_advances WHERE id = ?', old))[0];
  eq([adv.status, Number(adv.repaid_amount)], ['repaid', 70], 'carry advance repaid');
  eq(Number((await rowsOf('SELECT closing_balance FROM pay_cycles WHERE user_id = ?', e))[0].closing_balance), 4930, 'closing');
});

check('lock: leave choice pay writes a leave_pay line; carry carries the leave', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db, { leaves: 2 });
  const r = await lock(c, e, { leave_choice: 'pay' });
  eq(r.status, 200, 'lock ' + JSON.stringify(r.body));
  const lp = await rowsOf("SELECT amount FROM pay_lines WHERE user_id = ? AND kind = 'leave_pay'", e);
  eq(lp.map((l) => Number(l.amount)), [333.33], 'one leave_pay line, 2 days');
  const row = (await rowsOf('SELECT * FROM pay_cycles WHERE user_id = ?', e))[0];
  eq([Number(row.closing_balance), Number(row.leave_carried), row.leave_choice], [5333.33, 0, 'pay'], 'closing counts leave pay once');
  const { e: e2 } = await makePayEmp(db, { leaves: 2, name: 'VerifyPA Carry' });
  eq((await lock(c, e2, { leave_choice: 'carry' })).status, 200, 'carry lock');
  const row2 = (await rowsOf('SELECT * FROM pay_cycles WHERE user_id = ?', e2))[0];
  eq([Number(row2.closing_balance), Number(row2.leave_carried)], [5000, 2], 'carry');
  eq((await cycleOf(c, e2, '2026-11-01')).result.paid_leave_available, 4, 'November has 2 + 2 leaves');
});

check('lock: the locked snapshot never changes; a new advance lands in the next open month', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  await makeAdvance(db, e, { amount: 500, date: '2026-10-10' });
  eq((await lock(c, e)).status, 200, 'lock');
  const before = JSON.stringify((await cycleOf(c, e)).result);
  const late = await makeAdvance(db, e, { amount: 250, date: '2026-10-20' });
  await db.prepare("INSERT INTO pay_day_marks (user_id, date, mark, set_by) VALUES (?, '2026-10-02', 'absent', ?) ON CONFLICT (user_id, date) DO UPDATE SET mark = 'absent'").run(e, c.owner);
  eq(JSON.stringify((await cycleOf(c, e)).result), before, 'October unchanged');
  const nov = (await cycleOf(c, e, '2026-11-01')).result;
  assert(nov.given.some((g) => g.id === late && g.amount === 250), 'November counts the late advance');
});

check('disburse: refused for a person on the pay account', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const r = await api('POST', '/staff/payroll/disburse', c.owner, {
    user_id: e, period_start: '2026-10-01', period_end: '2026-10-31', base_salary: 5000, net_amount: 5000, payment_method: 'upi',
  });
  eq([r.status, r.body.message], [409, 'VerifyPA Pay is on the new pay account. Pay from Pay account → VerifyPA Pay.'], 'refused');
  eq((await rowsOf('SELECT id FROM salary_payments WHERE user_id = ?', e)).length, 0, 'nothing written');
  eq((await rowsOf('SELECT id FROM expenses WHERE employee_id = ?', e)).length, 0, 'no expense');
});

check('expenses: an advance expense in a locked month cannot be edited or removed', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db);
  const ex = await db.prepare(`INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id)
    VALUES (?, 'salary', 200, 'advance', 'upi', '2026-10-12', ?, ?) RETURNING id`).get(TEST_LOCATION_ID, c.owner, e);
  const a = await db.prepare(`INSERT INTO salary_advances (user_id, amount, status, date, expense_id, payment_method, given_by, approved_by, location_id)
    VALUES (?, 200, 'approved', '2026-10-12', ?, 'upi', ?, ?, ?) RETURNING id`).get(e, ex.id, c.owner, c.owner, TEST_LOCATION_ID);
  eq((await lock(c, e)).status, 200, 'lock');
  const snap = JSON.parse((await rowsOf('SELECT snapshot FROM pay_cycles WHERE user_id = ?', e))[0].snapshot);
  assert(snap.counted_advance_ids.includes(Number(a.id)), 'counted');
  const put = await api('PUT', `/expenses/${ex.id}`, c.owner, { description: 'changed' });
  eq([put.status, put.body.message], [409, LOCKED_MSG], 'edit');
  const del = await api('DELETE', `/expenses/${ex.id}`, c.owner);
  eq([del.status, del.body.message], [409, LOCKED_MSG], 'remove');
  eq((await rowsOf('SELECT description FROM expenses WHERE id = ?', ex.id))[0].description, 'advance', 'unchanged');
});

check('pay: rider km balance applied to the pay', async () => {
  const db = await getDb();
  const { c, e } = await makePayEmp(db, { role: 'delivery_partner', name: 'VerifyPA Rider' });
  await db.prepare("INSERT INTO rider_km_settlements (user_id, location_id, cutoff_reading_id, action, carry_out, created_by) VALUES (?, ?, NULL, 'zero', 200, ?)")
    .run(e, TEST_LOCATION_ID, c.owner);
  const stale = await pay(c, e, { amount: 5200, expected_due: 5000, apply_km: { expected_paise: 10000 } });
  eq([stale.status, stale.body.code], [409, 'CHANGED'], 'km moved');
  const tooMuch = await pay(c, e, { amount: 5200.01, expected_due: 5000, apply_km: { expected_paise: 20000 } });
  eq([tooMuch.status, tooMuch.body.message], [400, PAY_AMOUNT], 'more than due + km');
  const r = await pay(c, e, { amount: 5200, expected_due: 5000, apply_km: { expected_paise: 20000 } });
  eq(r.status, 201, 'pay with km ' + JSON.stringify(r.body));
  eq(r.body.data.due_after, 0, 'due 0');
  const km = await rowsOf("SELECT amount, salary_payment_id FROM pay_lines WHERE user_id = ? AND kind = 'km_carry'", e);
  eq(km.map((l) => Number(l.amount)), [200], 'km_carry line +200 (shop owed the rider)');
  const ex = await rowsOf('SELECT amount FROM expenses WHERE employee_id = ?', e);
  eq(ex.map((x) => Number(x.amount)), [5000], 'salary expense holds only the salary part');
  const sp = (await rowsOf('SELECT id, net_amount FROM salary_payments WHERE user_id = ?', e))[0];
  eq(Number(sp.net_amount), 5200, 'salary_payments net = handed over');
  const set = await rowsOf("SELECT action, carry_out, salary_payment_id FROM rider_km_settlements WHERE user_id = ? ORDER BY id DESC LIMIT 1", e);
  eq([set[0].action, Number(set[0].carry_out), Number(set[0].salary_payment_id)], ['salary', 0, Number(sp.id)], 'km settled through the pay');
  const { e: notRider } = await makePayEmp(db, { name: 'VerifyPA NotRider' });
  const nr = await pay(c, notRider, { amount: 100, expected_due: 5000, apply_km: { expected_paise: 0 } });
  eq([nr.status, nr.body.message], [400, 'The km balance is only for riders. Untick it and pay again.'], 'riders only');
});

check('pay: old figures of a person not on the account are byte-identical', async () => {
  assert(oldBefore, 'snapshot taken');
  eq(JSON.stringify(await oldFigures()), oldBefore, 'old rows');
});

// ══ Task 5: ran-ahead notice, payday reminders, payslip ══
const notesFor = async (userId, type, about) => (await rowsOf('SELECT * FROM notifications WHERE user_id = ? AND type = ? ORDER BY id', userId, type))
  .filter((n) => { try { return Number(JSON.parse(n.data).userId) === Number(about); } catch { return false; } });
// A person on the account from this month, who started today (earns one day, 100 a day on 3000), today marked present.
async function makeTodayEmp(db, name) {
  const c = await getCast();
  const e = await makeUser(db, { role: 'counter_staff', name });
  await makeSalary(db, e, 3000);
  const today = require('../utils/time').todayStr();
  const start = pc().cycleFor(today, 1).start;
  await db.prepare('UPDATE employee_salaries SET cycle_start_day = 1, pay_account_from = CAST(? AS date), pay_start_date = CAST(? AS date) WHERE user_id = ?').run(start, today, e);
  await db.prepare("INSERT INTO pay_day_marks (user_id, date, mark, set_by) VALUES (?, CAST(? AS date), 'present', ?)").run(e, today, c.owner);
  return e;
}
const advanceFrom = (giver, userId, amount) => api('POST', '/staff-money/advance', giver, { location_id: TEST_LOCATION_ID, user_id: userId, amount, payment_method: 'upi' });

let ranE = null;
check('ran ahead: an advance past earned so far tells the owner, not the giver', async () => {
  const db = await getDb();
  const c = await getCast();
  ranE = await makeTodayEmp(db, 'VerifyPA RanAhead');
  const view = await api('GET', `/pay/${ranE}/cycle`, c.owner);
  eq(view.body.data.result.earned_to_date, 100, 'earned so far');
  const r = await advanceFrom(c.counter, ranE, 500);
  assert(r.status === 201, `advance ${r.status} ${JSON.stringify(r.body)}`);
  eq(Object.keys(r.body.data).sort(), ['advance_id', 'expense_id'].concat(r.body.data.unpaid_after !== undefined ? ['unpaid_after'] : []).sort(), 'response shape unchanged');
  const owner = await notesFor(c.owner, 'pay_ran_ahead', ranE);
  eq(owner.length, 1, 'one note for the owner');
  eq([owner[0].title, owner[0].body], ['Advance ahead of pay', 'VerifyPA RanAhead has been given ₹400 more than earned so far this month.'], 'copy');
  eq((await notesFor(c.counter, 'pay_ran_ahead', ranE)).length, 0, 'none for the giver');
  eq(JSON.parse(owner[0].data).cycle_start, pc().cycleFor(require('../utils/time').todayStr(), 1).start, 'cycle_start in the note');
});

check('ran ahead: an advance under earned so far creates no note', async () => {
  const db = await getDb();
  const c = await getCast();
  const e = await makeTodayEmp(db, 'VerifyPA UnderPace');
  const r = await advanceFrom(c.counter, e, 50);
  assert(r.status === 201, `advance ${r.status} ${JSON.stringify(r.body)}`);
  eq((await notesFor(c.owner, 'pay_ran_ahead', e)).length, 0, 'no note');
});

check('ran ahead: a person not on the account creates no note', async () => {
  const db = await getDb();
  const c = await getCast();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Plain' });
  await makeSalary(db, e, 3000);
  const r = await advanceFrom(c.counter, e, 50);
  assert(r.status === 201, `advance ${r.status} ${JSON.stringify(r.body)}`);
  eq((await notesFor(c.owner, 'pay_ran_ahead', e)).length, 0, 'no note');
});

let remE = null;
check('reminders: tomorrow and today, each once however often it runs', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA Reminder' });
  remE = e;
  await db.prepare('UPDATE employee_salaries SET payday = 7 WHERE user_id = ?').run(e);
  const { runPayReminders } = require('../utils/pay-reminders');
  const only = { userIds: [e] };
  // October's pay is after October: payday 7 is 7 Nov.
  eq(await runPayReminders(db, '2026-10-06', only), 0, 'not inside the month itself');
  eq(await runPayReminders(db, '2026-11-05', only), 0, 'two days before');
  eq(await runPayReminders(db, '2026-11-06', only), 1, 'tomorrow, first run');
  eq(await runPayReminders(db, '2026-11-06', only), 0, 'tomorrow, second run');
  let notes = await notesFor(c.owner, 'pay_reminder', e);
  eq(notes.map((n) => n.body), ["VerifyPA Reminder's pay is due tomorrow"], 'tomorrow copy');
  eq(await runPayReminders(db, '2026-11-07', only), 1, 'today, first run');
  eq(await runPayReminders(db, '2026-11-07', only), 0, 'today, second run');
  notes = await notesFor(c.owner, 'pay_reminder', e);
  eq(notes.length, 2, 'two notes in all');
  assert(/^VerifyPA Reminder's pay is due today: ₹[\d,.]+$/.test(notes[1].body), 'today copy ' + notes[1].body);
  const audits = await rowsOf("SELECT action FROM audit_logs WHERE entity_type = 'pay_reminder' AND entity_id = ? ORDER BY id", e);
  eq(audits.map((a) => a.action), ['tomorrow:2026-10-01', 'today:2026-10-01'], 'audit rows');
});

check('reminders: a locked month sends nothing', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA ReminderLocked' });
  await db.prepare('UPDATE employee_salaries SET payday = 7 WHERE user_id = ?').run(e);
  const l = await lock(c, e);
  assert(l.status === 200, `lock ${l.status} ${JSON.stringify(l.body)}`);
  const { runPayReminders } = require('../utils/pay-reminders');
  eq(await runPayReminders(db, '2026-11-07', { userIds: [e] }), 0, 'nothing');
});

check('reminders: tomorrow is not sent for a locked month', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA ReminderLockedTmrw' });
  await db.prepare('UPDATE employee_salaries SET payday = 7 WHERE user_id = ?').run(e);
  const l = await lock(c, e);
  assert(l.status === 200, `lock ${l.status} ${JSON.stringify(l.body)}`);
  const { runPayReminders } = require('../utils/pay-reminders');
  eq(await runPayReminders(db, '2026-11-06', { userIds: [e] }), 0, 'nothing');
});

check('reminders: only the earliest open month is reminded', async () => {
  const db = await getDb();
  const { e } = await makePayEmp(db, { name: 'VerifyPA ReminderOrder', from: '2026-09-01' });
  await db.prepare('UPDATE employee_salaries SET payday = 7 WHERE user_id = ?').run(e);
  const { runPayReminders } = require('../utils/pay-reminders');
  eq(await runPayReminders(db, '2026-11-06', { userIds: [e] }), 0, 'October is not the earliest open month');
  eq(await runPayReminders(db, '2026-10-06', { userIds: [e] }), 1, 'September is (paid 7 Oct)');
});

check('reminders: two runs at once send once', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA ReminderRace' });
  await db.prepare('UPDATE employee_salaries SET payday = 7 WHERE user_id = ?').run(e);
  const { runPayReminders } = require('../utils/pay-reminders');
  const out = await Promise.all([runPayReminders(db, '2026-11-06', { userIds: [e] }), runPayReminders(db, '2026-11-06', { userIds: [e] })]);
  eq(out[0] + out[1], 1, 'sent once');
  eq((await notesFor(c.owner, 'pay_reminder', e)).length, 1, 'one note');
});

check('payslip: /pay/mine returns only the caller own cycle', async () => {
  const c = await getCast();
  const mine = await api('GET', '/pay/mine', ranE);
  eq(mine.status, 200, 'status');
  const d = mine.body.data;
  eq([d.on_account, d.person.id], [true, ranE], 'own data');
  assert(Array.isArray(d.cycles) && d.cycles.length >= 1, 'cycles list');
  eq(Object.keys(d.cycles[0]).sort(), ['due', 'end', 'locked', 'paid_total', 'start'], 'cycle keys');
  assert(!JSON.stringify(d).includes('VerifyPA Counter'), 'giver name hidden');
  assert(!('can_lock' in d), 'no can_lock for the person');
  assert(!('advance_limit' in d) && !JSON.stringify(d).includes('advance_limit'), 'no advance limit');
  const other = await api('GET', '/pay/mine', c.counter);
  eq([other.status, other.body.data], [200, { on_account: false }], 'someone not on the account');
  const back = await api('GET', '/pay/mine?start=2020-01-01', ranE);
  eq(back.status, 400, 'before go-live');
});

check('payslip: owner route works for anyone, other roles get 403', async () => {
  const c = await getCast();
  const r = await api('GET', `/pay/${ranE}/payslip`, c.owner);
  eq([r.status, r.body.data.on_account, r.body.data.person.id], [200, true, ranE], 'owner read');
  assert(JSON.stringify(r.body.data).includes('given by VerifyPA Counter'), 'owner still sees who gave');
  eq((await api('GET', `/pay/${ranE}/payslip`, c.counter)).status, 403, 'counter');
  eq((await api('GET', `/pay/${ranE}/payslip`, ranE)).status, 403, 'the person themself via the owner route');
  eq((await api('GET', `/pay/${c.counter}/payslip`, c.owner)).body.data, { on_account: false }, 'not on account');
});

// ══ Final review fixes (C1, I2-I6, M7, M11) ══
const { withMoneyTx } = require('../config/database-async');
const ON_ACCOUNT_ADVANCE = (n) => `This advance is on ${n}'s pay account. Add a correction there instead.`;
const PAY_SALARY_EXPENSE = 'This is a salary payment on the pay account. Add a correction there instead.';
const ON_ACCOUNT_SALARY = 'This person is on the pay account. Change their salary on the salary card.';
const salaryOf = async (e, start, today = '2027-02-05') => (await pa().computeCycle(await getDb(), e, start, { today })).salary;
const stepsOf = async (e) => (await rowsOf("SELECT to_char(from_date, 'YYYY-MM-DD') AS f, monthly_salary FROM pay_salary_steps WHERE user_id = ? ORDER BY from_date", e))
  .map((r) => [r.f, Number(r.monthly_salary)]);
const historyCount = async (e) => (await rowsOf('SELECT id FROM salary_history WHERE user_id = ?', e)).length;
const changeSalary = (e, newSalary, today) => withMoneyTx(async (tx) => {
  const c = await getCast();
  const row = await tx.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1 FOR UPDATE').get(e);
  return pa().applySalaryChange(tx, { userId: e, row, newSalary, today, ownerId: c.owner });
});

check('C1: schema pay_salary_steps', async () => {
  const r = await (await getDb()).prepare('SELECT to_regclass(?) AS r').get('public.pay_salary_steps');
  assert(r.r, 'missing table pay_salary_steps');
});

check('C1: pure, the latest step on or before the cycle start wins', async () => {
  const card = {
    next_monthly_salary: '7000.00', next_salary_from: '2027-01-01',
    salary_steps: [{ from_date: '2026-12-01', monthly_salary: '6000.00' }, { from_date: '2027-01-01', monthly_salary: '7000.00' }],
  };
  eq(pa().computeCycleFromData(baseInput({ card })).salary, 5000, 'Nov');
  eq(pa().computeCycleFromData(baseInput({ card, cycle: { start: '2026-12-01', end: '2026-12-31' } })).salary, 6000, 'Dec');
  eq(pa().computeCycleFromData(baseInput({ card, cycle: { start: '2027-01-01', end: '2027-01-31' } })).salary, 7000, 'Jan');
});

check('C1: 5000 -> 6000 from Dec -> (in Dec) 7000 from Jan; retyping 6000 in Dec writes nothing', async () => {
  const db = await getDb();
  const { e } = await makePayEmp(db, { name: 'VerifyPA Steps' });
  const r1 = await changeSalary(e, 6000, '2026-11-20');
  eq(r1.changed, true, 'Nov change');
  eq(await stepsOf(e), [['2026-12-01', 6000]], 'one step');
  const h1 = await historyCount(e);
  const r2 = await changeSalary(e, 6000, '2026-12-05');
  eq(r2.changed, false, 'retyping 6000 in Dec is no change');
  eq(await stepsOf(e), [['2026-12-01', 6000]], 'still one step');
  eq(await historyCount(e), h1, 'no history noise');
  const r3 = await changeSalary(e, 7000, '2026-12-05');
  eq(r3.changed, true, 'Dec change');
  eq(await stepsOf(e), [['2026-12-01', 6000], ['2027-01-01', 7000]], 'two steps');
  const s = (await rowsOf("SELECT monthly_salary, next_monthly_salary, to_char(next_salary_from, 'YYYY-MM-DD') AS f FROM employee_salaries WHERE user_id = ?", e))[0];
  eq([Number(s.monthly_salary), Number(s.next_monthly_salary), s.f], [5000, 7000, '2027-01-01'], 'compat columns hold the latest future step');
  eq([await salaryOf(e, '2026-11-01'), await salaryOf(e, '2026-12-01'), await salaryOf(e, '2027-01-01')], [5000, 6000, 7000], 'Nov, Dec, Jan salary');
  const due = await pa().computeCycle(db, e, '2026-12-01', { today: '2027-02-05' });
  eq(due.salary, 6000, 'Dec due is worked out at 6000');
  // A pending step for the same month is replaced, not added to.
  const r4 = await changeSalary(e, 7500, '2026-12-06');
  eq(r4.changed, true, 'replace pending');
  eq(await stepsOf(e), [['2026-12-01', 6000], ['2027-01-01', 7500]], 'pending Jan step replaced');
});

check('C1: a salary change made before this fix (no steps) keeps its month', async () => {
  const db = await getDb();
  const { e } = await makePayEmp(db, { name: 'VerifyPA LegacyStep' });
  await db.prepare("UPDATE employee_salaries SET next_monthly_salary = 6000, next_salary_from = '2026-12-01' WHERE user_id = ?").run(e);
  eq(await salaryOf(e, '2026-12-01'), 6000, 'Dec from the old columns');
  await changeSalary(e, 7000, '2026-12-05');
  eq([await salaryOf(e, '2026-11-01'), await salaryOf(e, '2026-12-01'), await salaryOf(e, '2027-01-01')], [5000, 6000, 7000], 'Nov, Dec, Jan salary');
});

check('C1: card and people show the salary in effect now', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA SalaryNow' });
  const cur = pc().cycleFor(todayStr(), 1).start;
  await db.prepare('INSERT INTO pay_salary_steps (user_id, from_date, monthly_salary, created_by) VALUES (?, CAST(? AS date), 5500, ?)').run(e, cur, c.owner);
  const g = await api('GET', `/pay/card/${e}`, c.owner);
  eq([g.status, g.body.data.salary_now], [200, 5500], 'card salary_now');
  const p = await api('GET', '/pay/people', c.owner);
  eq(p.body.data.find((x) => x.user_id === e).salary_now, 5500, 'people salary_now');
  // Typing the salary in effect for next month changes nothing.
  const before = await historyCount(e);
  const r = await api('PUT', `/pay/card/${e}`, c.owner, { monthly_salary: 5500 });
  eq(r.status, 200, 'PUT ' + JSON.stringify(r.body));
  eq([await historyCount(e), (await stepsOf(e)).length], [before, 1], 'no new step or history');
});

// I2: an advance on an opening carry line, or any advance of a person on the account.
async function makeLinkedAdvance(db, e, { amount, date }) {
  const c = await getCast();
  const ex = await db.prepare(`INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id, given_to_user_id)
    VALUES (?, 'salary', ?, 'advance', 'upi', CAST(? AS date), ?, ?, ?) RETURNING id`).get(TEST_LOCATION_ID, amount, date, c.owner, e, e);
  const a = await db.prepare(`INSERT INTO salary_advances (user_id, amount, repaid_amount, status, date, expense_id, payment_method)
    VALUES (?, ?, 0, 'approved', CAST(? AS date), ?, 'upi') RETURNING id`).get(e, amount, date, ex.id);
  return { expenseId: Number(ex.id), advanceId: Number(a.id) };
}
check('I2: an advance on the opening carry cannot be edited, removed or repaid', async () => {
  const db = await getDb();
  const c = await getCast();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Carried' });
  await makeSalary(db, e, 5000);
  const start = pc().cycleFor(todayStr(), 1).start;
  const { expenseId, advanceId } = await makeLinkedAdvance(db, e, { amount: 300, date: pc().addDays(start, -3) });
  const g = await api('PUT', `/pay/card/${e}`, c.owner, { start_from: start });
  eq(g.status, 200, 'go-live ' + JSON.stringify(g.body));
  const edit = await api('PUT', `/expenses/${expenseId}`, c.owner, { amount: 250 });
  eq([edit.status, edit.body && edit.body.message], [409, ON_ACCOUNT_ADVANCE('VerifyPA Carried')], 'edit');
  const del = await api('DELETE', `/expenses/${expenseId}`, c.owner);
  eq([del.status, del.body && del.body.message], [409, ON_ACCOUNT_ADVANCE('VerifyPA Carried')], 'delete');
  const rep = await api('PUT', `/attendance/salary-advance/${advanceId}/repay`, c.owner, { amount: 100 });
  eq([rep.status, rep.body && rep.body.message], [409, ON_ACCOUNT_ADVANCE('VerifyPA Carried')], 'repay');
  const a = (await rowsOf('SELECT amount, repaid_amount, status FROM salary_advances WHERE id = ?', advanceId))[0];
  eq([Number(a.amount), Number(a.repaid_amount), a.status], [300, 0, 'approved'], 'advance unchanged');
  eq((await rowsOf('SELECT id FROM expenses WHERE id = ?', expenseId)).length, 1, 'expense still there');
});

check('I2: repay refused for any advance of a person on the account; others still work', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA NoRepay' });
  const a = await makeAdvance(db, e, { amount: 200, date: '2026-10-10' });
  const rep = await api('PUT', `/attendance/salary-advance/${a}/repay`, c.owner, { amount: 50 });
  eq([rep.status, rep.body && rep.body.message], [409, ON_ACCOUNT_ADVANCE('VerifyPA NoRepay')], 'repay on the account');
  const plain = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA RepayOk' });
  await makeSalary(db, plain, 5000);
  const b = await makeAdvance(db, plain, { amount: 200, date: '2026-10-10' });
  const ok = await api('PUT', `/attendance/salary-advance/${b}/repay`, c.owner, { amount: 50 });
  eq(ok.status, 200, 'repay off the account ' + JSON.stringify(ok.body));
});

// I3: go-live must not strand last month's pay.
check('I3: go-live refused while last month is unpaid; previous month allowed', async () => {
  const db = await getDb();
  const c = await getCast();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA Strand' });
  await makeSalary(db, e, 5000);
  const cur = pc().cycleFor(todayStr(), 1);
  const prev = pc().cycleFor(pc().addDays(cur.start, -1), 1);
  const prev2 = pc().cycleFor(pc().addDays(prev.start, -1), 1);
  await db.prepare('UPDATE employee_salaries SET created_at = CAST(? AS date) - 20 WHERE user_id = ?').run(prev2.start, e);
  // The month before prev is paid by old Payroll; prev itself is not.
  await db.prepare("INSERT INTO salary_payments (user_id, period_start, period_end, net_amount, status) VALUES (?, CAST(? AS date), CAST(? AS date), 100, 'paid')").run(e, prev2.start, prev2.end);
  const card = await api('GET', `/pay/card/${e}`, c.owner);
  eq(card.body.data.prev_cycle_unpaid, true, 'card says last month is unpaid');
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(prev.start.slice(5, 7)) - 1];
  const r = await api('PUT', `/pay/card/${e}`, c.owner, { start_from: cur.start });
  eq([r.status, r.body && r.body.message, r.body && r.body.field], [400, `Pay ${mon} from Payroll first, or start the pay account from ${pc().dayMonth(prev.start)}.`, 'start_from'], 'refused');
  const ok = await api('PUT', `/pay/card/${e}`, c.owner, { start_from: prev.start });
  eq(ok.status, 200, 'from the previous month ' + JSON.stringify(ok.body));
  // A salary started this month has no last month to strand.
  const n = await makeUser(db, { role: 'counter_staff', name: 'VerifyPA NewJoin' });
  await makeSalary(db, n, 5000);
  eq((await api('GET', `/pay/card/${n}`, c.owner)).body.data.prev_cycle_unpaid, false, 'new salary');
  eq((await api('PUT', `/pay/card/${n}`, c.owner, { start_from: cur.start })).status, 200, 'new salary goes live now');
});

// I4: a person who left can still be paid and locked.
check('I4: a deactivated person on the account can be paid and locked; listed as left while due', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA Leaver' });
  await db.prepare("UPDATE employee_salaries SET pay_end_date = '2026-10-31' WHERE user_id = ?").run(e);
  await db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(e);
  let people = (await api('GET', '/pay/people', c.owner)).body.data;
  const row = people.find((x) => x.user_id === e);
  assert(row, 'listed while due');
  eq([row.left, row.on_account], [true, true], 'left tag');
  eq((await cycleOf(c, e)).result.due, 5000, 'cycle view works');
  const p = await pay(c, e, { amount: 5000, expected_due: 5000 });
  eq(p.status, 201, 'pay ' + JSON.stringify(p.body));
  const l = await lock(c, e);
  eq(l.status, 200, 'lock ' + JSON.stringify(l.body));
  eq((await api('GET', `/pay/${e}/payslip?start=${OCT}`, c.owner)).status, 200, 'owner payslip');
  people = (await api('GET', '/pay/people', c.owner)).body.data;
  eq(!!people.find((x) => x.user_id === e), false, 'gone once nothing is due');
  // Go-live still needs an active person.
  const g = await api('PUT', `/pay/card/${e}`, c.owner, { paid_leaves_per_month: 1 });
  eq(g.status, 404, 'card change refused');
});

// I5: people list payday is after the earliest open month.
check('I5: people payday is the payday after the earliest open month', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA Payday', from: '2026-09-01' });
  await db.prepare('UPDATE employee_salaries SET payday = 7 WHERE user_id = ?').run(e);
  const row = (await api('GET', '/pay/people', c.owner)).body.data.find((x) => x.user_id === e);
  eq(row.payday, '2026-10-07', 'September (the earliest open month) is paid on 7 Oct');
  eq((await cycleOf(c, e)).payday, '2026-11-07', 'cycle view payday');
});

// I6: the Salary expense a Pay wrote cannot be changed from the expense book.
check('I6: a pay-account salary expense cannot be edited or removed', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA PaidExp' });
  const p = await pay(c, e, { amount: 1000, expected_due: 5000 });
  eq(p.status, 201, 'pay ' + JSON.stringify(p.body));
  const exId = p.body.data.expense_id;
  const edit = await api('PUT', `/expenses/${exId}`, c.owner, { amount: 900 });
  eq([edit.status, edit.body && edit.body.message], [409, PAY_SALARY_EXPENSE], 'edit');
  const note = await api('PUT', `/expenses/${exId}`, c.owner, { note: 'x' });
  eq(note.status, 409, 'even a note');
  const del = await api('DELETE', `/expenses/${exId}`, c.owner);
  eq([del.status, del.body && del.body.message], [409, PAY_SALARY_EXPENSE], 'delete');
  const ex = (await rowsOf('SELECT amount FROM expenses WHERE id = ?', exId))[0];
  eq(Number(ex.amount), 1000, 'unchanged');
});

// M7: old salary route cannot change the salary of a person on the account.
check('M7: POST /staff/salaries refuses salary or type changes for a person on the account', async () => {
  const db = await getDb();
  const c = await getCast();
  const { e } = await makePayEmp(db, { name: 'VerifyPA OldRoute' });
  const r = await api('POST', '/staff/salaries', c.owner, { user_id: e, monthly_salary: 6000, salary_type: 'monthly' });
  eq([r.status, r.body && r.body.message], [409, ON_ACCOUNT_SALARY], 'amount');
  const t = await api('POST', '/staff/salaries', c.owner, { user_id: e, monthly_salary: 5000, salary_type: 'daily' });
  eq([t.status, t.body && t.body.message], [409, ON_ACCOUNT_SALARY], 'type');
  const s = (await rowsOf('SELECT monthly_salary, salary_type FROM employee_salaries WHERE user_id = ?', e))[0];
  eq([Number(s.monthly_salary), s.salary_type], [5000, 'monthly'], 'unchanged');
  const card = await api('PUT', `/pay/card/${e}`, c.owner, { monthly_salary: 6000 });
  eq(card.status, 200, 'the card path still works ' + JSON.stringify(card.body));
});

// M11: notes carry user_id and cycle_start for the app to open Pay account.
check('M11: pay notes carry user_id and cycle_start', async () => {
  const c = await getCast();
  const ran = await notesFor(c.owner, 'pay_ran_ahead', ranE);
  const d1 = JSON.parse(ran[0].data);
  eq([d1.screen, d1.user_id, typeof d1.cycle_start], ['PayAccount', ranE, 'string'], 'ran ahead');
  const rem = await notesFor(c.owner, 'pay_reminder', remE);
  const d2 = JSON.parse(rem[0].data);
  eq([d2.screen, d2.user_id, d2.cycle_start, d2.name], ['PayAccount', remE, '2026-10-01', 'VerifyPA Reminder'], 'reminder');
});

async function cleanup() {
  const db = await getDb();
  const del = async (label, sql, ...p) => { try { await db.prepare(sql).run(...p); } catch (e) { console.error(`cleanup ${label}: ${e.message}`); } };
  // Task 4 rows first: they point at advances, expenses and registers.
  for (const id of createdUserIds) {
    await del('km settlements', 'DELETE FROM rider_km_settlements WHERE user_id = ?', id);
    await del('shopping audits', "DELETE FROM audit_logs WHERE entity_type = 'staff_money_out' AND entity_id IN (SELECT id FROM staff_money_out WHERE user_id = ?)", id);
    await del('money out', 'DELETE FROM staff_money_out WHERE user_id = ?', id);
    await del('salary payments', 'DELETE FROM salary_payments WHERE user_id = ?', id);
    await del('advance audits', "DELETE FROM audit_logs WHERE entity_type = 'salary_advance' AND entity_id IN (SELECT id FROM salary_advances WHERE user_id = ?)", id);
    await del('advances', 'DELETE FROM salary_advances WHERE user_id = ?', id);
  }
  for (const id of createdUserIds) {
    await del('expense audits', "DELETE FROM audit_logs WHERE entity_type = 'expense' AND entity_id IN (SELECT id FROM expenses WHERE employee_id = ? OR created_by = ?)", id, id);
    await del('expenses', 'DELETE FROM expenses WHERE employee_id = ? OR created_by = ?', id, id);
  }
  for (const id of createdRegisterIds) {
    await del('register audits', "DELETE FROM audit_logs WHERE entity_type = 'cash_register' AND entity_id = ?", id);
    await del('register ' + id, 'DELETE FROM cash_registers WHERE id = ?', id);
  }
  for (const id of createdUserIds) {
    await del('pay notifications', "DELETE FROM notifications WHERE type IN ('pay_ran_ahead', 'pay_reminder') AND CAST(data AS text) ~ ?", '\"userId\":' + id + '[,}]');
    await del('reminder audits', "DELETE FROM audit_logs WHERE entity_type = 'pay_reminder' AND entity_id = ?", id);
    await del('own notifications', 'DELETE FROM notifications WHERE user_id = ?', id);
  }
  for (const id of createdUserIds) {
    await del('salary steps', 'DELETE FROM pay_salary_steps WHERE user_id = ?', id);
    await del('pay lines', 'DELETE FROM pay_lines WHERE user_id = ?', id);
    await del('pay cycles', 'DELETE FROM pay_cycles WHERE user_id = ?', id);
    await del('day marks', 'DELETE FROM pay_day_marks WHERE user_id = ?', id);
    await del('card audits', "DELETE FROM audit_logs WHERE entity_type = 'pay_card' AND entity_id = ?", id);
    await del('salary history', 'DELETE FROM salary_history WHERE user_id = ? OR changed_by = ?', id, id);
    await del('salary config', 'DELETE FROM employee_salaries WHERE user_id = ?', id);
    await del('advances', 'DELETE FROM salary_advances WHERE user_id = ?', id);
    await del('salary payments', 'DELETE FROM salary_payments WHERE user_id = ?', id);
    await del('audits by user', 'DELETE FROM audit_logs WHERE user_id = ?', id);
  }
  for (const id of createdUserIds) {
    await del('links', 'DELETE FROM user_locations WHERE user_id = ?', id);
    await del('user ' + id, 'DELETE FROM users WHERE id = ?', id);
  }
}

// A just-restarted server may not answer yet: wait up to ~20 s.
async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`${API_BASE}/health`); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  console.error(`Server at ${API_BASE} did not answer /health within 20 s.`);
  process.exit(1);
}

async function main() {
  assertLocalTarget();
  await waitForServer();
  let pass = 0, fail = 0, skipped = 0;
  try {
    for (const { name, fn } of checks) {
      try { await fn(); console.log(`PASS ${name}`); pass++; }
      catch (err) {
        if (err.skip) { console.log(`SKIP ${name}\n   ${err.message}`); skipped++; continue; }
        console.log(`FAIL ${name}\n   ${err.message}`); fail++;
      }
    }
  } finally { await cleanup(); }
  console.log(`\n${pass}/${pass + fail} checks passed${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(fail > 0 ? 1 : 0);
}
main();
