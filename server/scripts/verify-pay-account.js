#!/usr/bin/env node
/**
 * Verification of the staff pay account (PR 4,
 * docs/superpowers/plans/2026-11-19-pay-account.md).
 *   Task 1: schema, pay-cycle.js dates, salary card and go-live.
 *   Task 2: computeCycle (pure checks) and loadCycle advance assignment.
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

check('paydayFor', async () => {
  eq(pc().paydayFor({ start: '2026-11-05', end: '2026-12-04' }, 1, 5), '2026-12-01', 'payday 1, cycle day 5');
  eq(pc().paydayFor({ start: '2026-11-05', end: '2026-12-04' }, null, 5), '2026-11-05', 'null payday = start day');
  eq(pc().paydayFor({ start: '2026-11-01', end: '2026-11-30' }, 7, 1), '2026-11-07', 'payday 7, cycle day 1');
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

async function cleanup() {
  const db = await getDb();
  const del = async (label, sql, ...p) => { try { await db.prepare(sql).run(...p); } catch (e) { console.error(`cleanup ${label}: ${e.message}`); } };
  for (const id of createdUserIds) {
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
  let pass = 0, fail = 0;
  try {
    for (const { name, fn } of checks) {
      try { await fn(); console.log(`PASS ${name}`); pass++; }
      catch (err) { console.log(`FAIL ${name}\n   ${err.message}`); fail++; }
    }
  } finally { await cleanup(); }
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail > 0 ? 1 : 0);
}
main();
