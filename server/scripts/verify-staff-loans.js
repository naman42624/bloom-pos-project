#!/usr/bin/env node
/**
 * Verification of staff loans (staff pay PR 5,
 * docs/superpowers/plans/2026-11-28-staff-loans.md).
 *   Task 1: schema and loan cuts in the calculation.
 * Later tasks add their own sections below; register anything they create in
 * the created* lists so cleanup() removes it.
 * Uses throwaway VerifyLoan users only, created and removed by this run.
 * Usage: cd server && DISABLE_PUSH=1 node scripts/verify-staff-loans.js
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');

const TEST_LOCATION_ID = 4; // Test Loc
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const checks = [];
const createdUserIds = [];
function check(name, fn) { checks.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const eq = (a, b, what) => assert(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const pc = () => require('../utils/pay-cycle');
const pa = () => require('../utils/pay-account');
const sl = () => require('../utils/staff-loans');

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
  const phone = 'vl' + Date.now() + Math.floor(Math.random() * 1e6);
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

let cast = null;
async function getCast() {
  if (cast) return cast;
  const db = await getDb();
  const owner = await makeUser(db, { role: 'owner', name: 'VerifyLoan Owner', location: null });
  cast = { owner };
  return cast;
}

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
// ══ Task 1: loanStateForCycle (pure) ══
const L = (over = {}) => ({ id: 1, amount: 10000, instalment: 1000, start_cycle: '2026-10-01', ...over });
const never = () => false;

check('loanStateForCycle: locked month takes its line, open month previews the instalment', async () => {
  const lockedOct = (m) => m === '2026-10-01';
  const r = sl().loanStateForCycle({
    loans: [L()], cycleStart: '2026-12-01', startDay: 1, isLocked: lockedOct,
    cutLines: [{ loan_id: 1, cycle_start: '2026-10-01', amount: 1000 }],
  });
  eq(r, [{ id: 1, instalment: 1000, left_before: 8000, explicit_cut: null }], 'Oct locked, Nov previewed');
});

check('loanStateForCycle: an explicit zero in an open month wins', async () => {
  const r = sl().loanStateForCycle({
    loans: [L()], cycleStart: '2026-12-01', startDay: 1, isLocked: (m) => m === '2026-10-01',
    cutLines: [{ loan_id: 1, cycle_start: '2026-10-01', amount: 1000 }, { loan_id: 1, cycle_start: '2026-11-01', amount: 0 }],
  });
  eq(r[0].left_before, 9000, 'Nov skipped');
});

check('loanStateForCycle: explicit_cut for the asked month, and not-started or finished loans left out', async () => {
  const r = sl().loanStateForCycle({
    loans: [L(), L({ id: 2, start_cycle: '2027-01-01' }), L({ id: 3, amount: 1500, instalment: 1000 })],
    cycleStart: '2026-12-01', startDay: 1, isLocked: never,
    cutLines: [{ loan_id: 1, cycle_start: '2026-12-01', amount: 250.5 }],
  });
  eq(r.map((x) => x.id), [1], 'loan 2 not started, loan 3 paid off by Oct+Nov previews');
  eq([r[0].left_before, r[0].explicit_cut], [8000, 250.5], 'Oct and Nov previewed, Dec explicit');
});

// ══ Task 1: computeCycleFromData with loans ══
check('compute: a normal instalment is cut from Due', async () => {
  const r = pa().computeCycleFromData(baseInput({ loans: [{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: null }] }));
  eq([r.loan_cut_total, r.due, r.final_month], [1000, 4000, false], 'total, due, final');
  eq(r.loan_cuts, [{ loan_id: 1, amount: 1000, left_before: 9000, left_after: 8000, edited: false }], 'cut');
});

check('compute: explicit 0 skips, a small balance caps the cut', async () => {
  const skip = pa().computeCycleFromData(baseInput({ loans: [{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: 0 }] }));
  eq([skip.due, skip.loan_cuts[0].amount, skip.loan_cuts[0].edited], [5000, 0, true], 'skipped');
  const small = pa().computeCycleFromData(baseInput({ loans: [{ id: 1, instalment: 1000, left_before: 400, explicit_cut: null }] }));
  eq([small.loan_cuts[0].amount, small.loan_cuts[0].left_after, small.due], [400, 0, 4600], 'capped at what is left');
});

check('compute: no loans changes nothing', async () => {
  const r = pa().computeCycleFromData(baseInput());
  eq([r.loan_cuts, r.loan_cut_total, r.due], [[], 0, 5000], 'none');
});

check('compute: the final month cuts as much as due allows', async () => {
  const input = (loans) => baseInput({ card: { monthly_salary: 6000, pay_end_date: '2026-11-15' }, loans });
  const one = pa().computeCycleFromData(input([{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: null }]));
  eq([one.earned, one.final_month, one.loan_cut_total, one.due], [3000, true, 3000, 0], 'one loan');
  const two = pa().computeCycleFromData(input([
    { id: 1, instalment: 1000, left_before: 2000, explicit_cut: null },
    { id: 2, instalment: 1000, left_before: 5000, explicit_cut: null },
  ]));
  eq(two.loan_cuts.map((c) => c.amount), [2000, 1000], 'two loans in id order');
  eq(two.due, 0, 'due');
});

check('compute: an explicit cut in the final month wins', async () => {
  const r = pa().computeCycleFromData(baseInput({
    card: { monthly_salary: 6000, pay_end_date: '2026-11-15' },
    loans: [{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: 500 }],
  }));
  eq([r.loan_cut_total, r.due], [500, 2500], 'explicit');
});

// ══ Task 1: schema and the database path ══
check('schema: staff_loans and the new columns', async () => {
  const db = await getDb();
  const t = await db.prepare("SELECT to_regclass('public.staff_loans') AS r").get();
  assert(t.r, 'missing staff_loans');
  const cols = (await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_name = 'staff_loans'").all()).map((r) => r.column_name);
  for (const c of ['user_id', 'amount', 'instalment', 'start_cycle', 'status', 'from_advance_id', 'method', 'expense_id', 'register_id',
    'location_id', 'created_by', 'created_at', 'closed_at', 'closed_by', 'close_how', 'close_amount', 'close_expense_id', 'close_reason']) assert(cols.includes(c), 'missing staff_loans.' + c);
  for (const [tb, c] of [['pay_lines', 'loan_id'], ['salary_advances', 'loan_id']]) {
    const r = await db.prepare('SELECT 1 AS x FROM information_schema.columns WHERE table_name = ? AND column_name = ?').get(tb, c);
    assert(r, `missing ${tb}.${c}`);
  }
  const idx = await db.prepare("SELECT indexname FROM pg_indexes WHERE tablename = 'staff_loans'").all();
  assert(idx.some((i) => i.indexname === 'idx_staff_loans_user'), 'missing idx_staff_loans_user');
});

check('spec 10: an advance turned into a loan leaves this month, the instalment starts next month', async () => {
  const c = await getCast();
  const db = await getDb();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyLoan Spec10' });
  await makeSalary(db, e, 5000, 'monthly', c.owner);
  await db.prepare("UPDATE employee_salaries SET cycle_start_day = 1, pay_account_from = '2026-09-01' WHERE user_id = ?").run(e);
  const view = async (start) => (await api('GET', `/pay/${e}/cycle?start=${start}`, c.owner)).body.data.result;
  const before = await view('2026-10-01');
  const adv = await makeAdvance(db, e, { amount: 10000, status: 'approved', date: '2026-10-10' });
  const during = await view('2026-10-01');
  eq(during.given_total, 10000, 'the advance counts while it is only an advance');
  await db.prepare("UPDATE salary_advances SET loan_id = 1, status = 'repaid', repaid_amount = amount WHERE id = ?").run(adv);
  const loan = await db.prepare(
    "INSERT INTO staff_loans (user_id, amount, instalment, start_cycle, created_by) VALUES (?, 10000, 1000, '2026-11-01', ?) RETURNING id"
  ).get(e, c.owner);
  await db.prepare('UPDATE salary_advances SET loan_id = ? WHERE id = ?').run(loan.id, adv);
  const oct = await view('2026-10-01');
  eq([oct.given_total, oct.due, oct.loan_cuts], [0, before.due, []], 'Oct excludes the advance and has no cut');
  const nov = await view('2026-11-01');
  eq(nov.loan_cuts, [{ loan_id: Number(loan.id), amount: 1000, left_before: 10000, left_after: 9000, edited: false }], 'Nov cut');
});

async function cleanup() {
  const db = await getDb();
  const del = async (label, sql, ...p) => { try { await db.prepare(sql).run(...p); } catch (e) { console.error(`cleanup ${label}: ${e.message}`); } };
  for (const id of createdUserIds) {
    await del('loans', 'DELETE FROM staff_loans WHERE user_id = ?', id);
    await del('advances', 'DELETE FROM salary_advances WHERE user_id = ?', id);
    await del('pay lines', 'DELETE FROM pay_lines WHERE user_id = ?', id);
    await del('pay cycles', 'DELETE FROM pay_cycles WHERE user_id = ?', id);
    await del('day marks', 'DELETE FROM pay_day_marks WHERE user_id = ?', id);
    await del('salary steps', 'DELETE FROM pay_salary_steps WHERE user_id = ?', id);
    await del('salary history', 'DELETE FROM salary_history WHERE user_id = ? OR changed_by = ?', id, id);
    await del('salary config', 'DELETE FROM employee_salaries WHERE user_id = ?', id);
    await del('audits by user', 'DELETE FROM audit_logs WHERE user_id = ?', id);
    await del('own notifications', 'DELETE FROM notifications WHERE user_id = ?', id);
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
