#!/usr/bin/env node
/**
 * Verification of the staff pay account (PR 4,
 * docs/superpowers/plans/2026-11-19-pay-account.md).
 *   Task 1: schema, pay-cycle.js dates, salary card and go-live.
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
