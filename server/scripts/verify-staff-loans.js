#!/usr/bin/env node
/**
 * Verification of staff loans (staff pay PR 5,
 * docs/superpowers/plans/2026-11-28-staff-loans.md).
 *   Task 1: schema and loan cuts in the calculation.
 *   Task 2: give a loan, advance to loan, cut, Lock.
 *   Task 3: close a loan as collected or written off.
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
const createdRegisterIds = [];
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
  eq(r.loan_cuts, [{ loan_id: 1, amount: 1000, instalment: 1000, left_before: 9000, left_after: 8000, edited: false }], 'cut');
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

// Pay months relative to today, so the suite keeps passing next month.
const { todayStr } = require('../utils/time');
function months() {
  const today = todayStr();
  const cur = pc().cycleFor(today, 1);
  const prev = pc().cycleFor(pc().addDays(cur.start, -1), 1);
  const prev2 = pc().cycleFor(pc().addDays(prev.start, -1), 1);
  const next = pc().cycleFor(pc().addDays(cur.end, 1), 1);
  const two = pc().cycleFor(pc().addDays(next.end, 1), 1);
  return { today, cur: cur.start, curEnd: cur.end, prev: prev.start, prevEnd: prev.end, prev2: prev2.start, next: next.start, two: two.start };
}

check('spec 10: an advance turned into a loan leaves this month, the instalment starts next month', async () => {
  const c = await getCast();
  const db = await getDb();
  const M = months();
  const e = await makeUser(db, { role: 'counter_staff', name: 'VerifyLoan Spec10' });
  await makeSalary(db, e, 5000, 'monthly', c.owner);
  await db.prepare('UPDATE employee_salaries SET cycle_start_day = 1, pay_account_from = CAST(? AS date) WHERE user_id = ?').run(M.prev2, e);
  await db.prepare(`
    INSERT INTO pay_day_marks (user_id, date, mark, set_by)
    SELECT ?, d::date, 'present', ? FROM generate_series(CAST(? AS date), CAST(? AS date), interval '1 day') d
  `).run(e, c.owner, M.prev2, M.curEnd);
  const view = async (start) => (await api('GET', `/pay/${e}/cycle?start=${start}`, c.owner)).body.data.result;
  const before = await view(M.prev);
  const adv = await makeAdvance(db, e, { amount: 10000, status: 'approved', date: pc().addDays(M.prev, 9) });
  const during = await view(M.prev);
  eq(during.given_total, 10000, 'the advance counts while it is only an advance');
  await db.prepare("UPDATE salary_advances SET loan_id = 1, status = 'repaid', repaid_amount = amount WHERE id = ?").run(adv);
  const loan = await db.prepare(
    'INSERT INTO staff_loans (user_id, amount, instalment, start_cycle, created_by) VALUES (?, 10000, 1000, CAST(? AS date), ?) RETURNING id'
  ).get(e, M.cur, c.owner);
  await db.prepare('UPDATE salary_advances SET loan_id = ? WHERE id = ?').run(loan.id, adv);
  const mPrev = await view(M.prev);
  eq([mPrev.given_total, mPrev.due, mPrev.loan_cuts], [0, before.due, []], 'last month excludes the advance and has no cut');
  const mCur = await view(M.cur);
  eq(mCur.loan_cuts, [{ loan_id: Number(loan.id), amount: 1000, instalment: 1000, left_before: 10000, left_after: 9000, edited: false }], 'this month cut');
});


// ══ Task 2: give a loan, advance to loan, cut, Lock ══
const REGISTER_CLOSED = require('../utils/register-guard').REGISTER_CLOSED_MESSAGE;
const LOCKED = "This month's pay is closed. Add a correction on next month's pay instead.";
const LOAN_INPUT = 'Type the loan amount and a monthly cut no bigger than the loan.';
const LOAN_FIRST = 'Pick this month or next month for the first cut.';
const ADVANCE_LOAN = 'This advance is already a loan or already taken from pay. Refresh and check.';
const DUE_CHANGED = 'Pay changed since you opened it. Check the amount and tap Pay again.';
const LOAN_EXPENSE = 'This is a staff loan on the pay account. Change it there.';
const inr = (x) => '₹' + Number(x).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const rowsOf = async (sql, ...p) => (await getDb()).prepare(sql).all(...p);

// A person on the account since last month, present every day of last month
// and this month, salary 5000, at Test Loc.
async function makeLoanEmp(db, { name = 'VerifyLoan Emp', salary = 5000 } = {}) {
  const c = await getCast();
  const M = months();
  const e = await makeUser(db, { role: 'counter_staff', name });
  await makeSalary(db, e, salary, 'monthly', c.owner);
  await db.prepare('UPDATE employee_salaries SET cycle_start_day = 1, pay_account_from = CAST(? AS date) WHERE user_id = ?').run(M.prev, e);
  await db.prepare(`
    INSERT INTO pay_day_marks (user_id, date, mark, set_by)
    SELECT ?, d::date, 'present', ? FROM generate_series(CAST(? AS date), CAST(? AS date), interval '1 day') d
  `).run(e, c.owner, M.prev, M.curEnd);
  return { c, e, M };
}
const cycleOf = async (c, e, start) => {
  const r = await api('GET', `/pay/${e}/cycle?start=${start}`, c.owner);
  assert(r.status === 200, `cycle GET ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
};
let refSeq = 0;
const give = (c, e, body) => api('POST', `/pay/${e}/loans`, c.owner, { method: 'upi', location_id: TEST_LOCATION_ID, client_ref: `vl-${Date.now()}-${++refSeq}`, ...body });
const putCut = (c, loanId, body) => api('PUT', `/pay/loans/${loanId}/cut`, c.owner, body);
const payIt = (c, e, cycle, body) => api('POST', `/pay/${e}/pay`, c.owner, { cycle_start: cycle, method: 'upi', ...body });
const lockIt = (c, e, cycle) => api('POST', `/pay/${e}/lock`, c.owner, { cycle_start: cycle, leave_choice: 'lapse' });
const loanRow = async (id) => (await rowsOf('SELECT * FROM staff_loans WHERE id = ?', id))[0];

check('schema: client_ref column and its unique index', async () => {
  const col = await rowsOf("SELECT 1 FROM information_schema.columns WHERE table_name = 'staff_loans' AND column_name = 'client_ref'");
  assert(col.length === 1, 'missing staff_loans.client_ref');
  const idx = await rowsOf("SELECT indexdef FROM pg_indexes WHERE tablename = 'staff_loans' AND indexname = 'idx_staff_loans_client_ref'");
  assert(idx.length === 1 && /UNIQUE/.test(idx[0].indexdef), 'missing unique client_ref index');
});

check('give a loan (UPI): expense, no register change, cut shown, loans[] left; repeat with client_ref writes nothing (RF2)', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Give' });
  const before = (await cycleOf(c, e, M.prev)).result.due;
  eq(before, 5000, 'due before');
  const body = { amount: 10000, instalment: 1000, first_cycle_start: M.prev, client_ref: `vl-rf2-${Date.now()}` };
  const r = await give(c, e, body);
  eq(r.status, 201, 'give ' + JSON.stringify(r.body));
  const d = r.body.data;
  eq([typeof d.loan_id, d.register_id], ['number', null], 'ids');
  const ex = await rowsOf("SELECT * FROM expenses WHERE employee_id = ? AND category = 'salary'", e);
  eq(ex.length, 1, 'one salary expense');
  eq([Number(ex[0].amount), ex[0].description, ex[0].payment_method, ex[0].register_id, Number(ex[0].location_id), Number(ex[0].id)],
    [10000, 'Loan — VerifyLoan Give', 'upi', null, TEST_LOCATION_ID, d.expense_id], 'expense');
  const view = await cycleOf(c, e, M.prev);
  eq(view.result.loan_cuts.map((x) => [x.loan_id, x.amount]), [[d.loan_id, 1000]], 'cut line shown');
  eq(view.result.due, before - 1000, 'due reduced');
  eq([view.loans.length, view.loans[0].id, view.loans[0].amount, view.loans[0].instalment, view.loans[0].left, view.loans[0].start_cycle, view.loans[0].method, view.loans[0].from_advance_id],
    [1, d.loan_id, 10000, 1000, 10000, M.prev, 'upi', null], 'loans[0]');
  const a = await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_given' AND entity_type = 'staff_loan' AND entity_id = ?", d.loan_id);
  eq(a.length, 1, 'audited');
  const again = await give(c, e, body);
  eq([again.status, again.body.data.repeat, again.body.data.loan_id, again.body.data.expense_id], [200, true, d.loan_id, d.expense_id], 'repeat answers the first');
  eq((await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, 1, 'still one loan');
  eq((await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ? AND category = 'salary'", e)).length, 1, 'still one expense');
});

async function testLocRegister() {
  return (await getDb()).prepare('SELECT id, expected_cash FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(TEST_LOCATION_ID);
}
check('give a loan (cash): needs an open register, the drawer goes down by the amount', async () => {
  const db = await getDb();
  const open = await testLocRegister();
  if (open) { const e = new Error(`Test Loc register #${open.id} is open and is not this run's; skipped.`); e.skip = true; throw e; }
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Cash' });
  const closed = await give(c, e, { amount: 2000, instalment: 500, method: 'cash', first_cycle_start: M.prev });
  eq([closed.status, closed.body.message], [400, REGISTER_CLOSED], 'no open register');
  eq([(await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, (await rowsOf('SELECT 1 FROM expenses WHERE employee_id = ?', e)).length], [0, 0], 'nothing written');
  const op = await api('POST', '/sales/register/open', c.owner, { location_id: TEST_LOCATION_ID, opening_balance: 5000 });
  assert(op.status === 201, `open ${op.status} ${JSON.stringify(op.body)}`);
  const reg = Number(op.body.data.id);
  createdRegisterIds.push(reg);
  const exp = async () => Number((await rowsOf('SELECT expected_cash FROM cash_registers WHERE id = ?', reg))[0].expected_cash);
  const was = await exp();
  const r = await give(c, e, { amount: 2000, instalment: 500, method: 'cash', first_cycle_start: M.prev });
  eq(r.status, 201, 'cash loan ' + JSON.stringify(r.body));
  eq(await exp(), was - 2000, 'expected_cash down by the loan');
  eq(r.body.data.register_id, reg, 'register id returned');
  const ex = (await rowsOf('SELECT register_id, payment_method FROM expenses WHERE id = ?', r.body.data.expense_id))[0];
  eq([Number(ex.register_id), ex.payment_method], [reg, 'cash'], 'expense on the register');
});

check('give a loan: bad input, first month and a leaver are refused in plain words', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Input' });
  for (const [amount, instalment] of [[1000, 0], [1000, 1000.01], [0, 100], ['abc', 10]]) {
    const r = await give(c, e, { amount, instalment, first_cycle_start: M.prev });
    eq([r.status, r.body.message], [400, LOAN_INPUT], `amount ${amount} instalment ${instalment}`);
  }
  for (const first of [M.two, M.next, pc().addDays(M.prev, 4), null]) {
    const r = await give(c, e, { amount: 1000, instalment: 100, first_cycle_start: first });
    eq([r.status, r.body.message], [400, LOAN_FIRST], 'first month ' + first);
  }
  const ok = await give(c, e, { amount: 1000, instalment: 100, first_cycle_start: M.cur });
  eq(ok.status, 201, 'next month is allowed ' + JSON.stringify(ok.body));
  eq((await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, 1, 'only the good one written');
  const bad = await api('POST', `/pay/${e}/loans`, c.owner, { amount: 1000, instalment: 100, method: 'xyz', location_id: TEST_LOCATION_ID, first_cycle_start: M.prev });
  eq(bad.status, 400, 'bad method');
  const left = await makeLoanEmp(db, { name: 'VerifyLoan Leaver' });
  await db.prepare('UPDATE employee_salaries SET pay_end_date = CAST(? AS date) WHERE user_id = ?').run(pc().addDays(left.M.today, -1), left.e);
  const lr = await give(left.c, left.e, { amount: 1000, instalment: 100, first_cycle_start: left.M.prev });
  eq([lr.status, lr.body.message], [400, "VerifyLoan Leaver has left, so a new loan can't be given."], 'leaver');
});

check('RF1: turn an advance into a loan after a part Pay: Due rises by exactly the advance', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Adv' });
  const adv = await makeAdvance(db, e, { amount: 3000, date: pc().addDays(M.prev, 9) });
  eq((await cycleOf(c, e, M.prev)).result.due, 2000, 'due with the advance');
  const p = await payIt(c, e, M.prev, { amount: 1000, expected_due: 2000 });
  eq(p.status, 201, 'part pay ' + JSON.stringify(p.body));
  const mid = (await cycleOf(c, e, M.prev)).result.due;
  eq(mid, 1000, 'due after part pay');
  const r = await api('POST', `/pay/${e}/loans/from-advance`, c.owner, { advance_id: adv, instalment: 500, first_cycle_start: M.cur });
  eq(r.status, 201, 'from advance ' + JSON.stringify(r.body));
  eq(r.body.data.amount, 3000, 'loan amount');
  eq((await cycleOf(c, e, M.prev)).result.due, mid + 3000, 'due rose by exactly 3000');
  const a = (await rowsOf('SELECT status, repaid_amount, loan_id FROM salary_advances WHERE id = ?', adv))[0];
  eq([a.status, Number(a.repaid_amount), Number(a.loan_id)], ['repaid', 3000, r.body.data.loan_id], 'advance settled and linked');
  const l = await loanRow(r.body.data.loan_id);
  eq([Number(l.amount), Number(l.instalment), Number(l.from_advance_id), l.expense_id, l.method], [3000, 500, adv, null, null], 'loan row');
  const cur = await cycleOf(c, e, M.cur);
  eq(cur.result.loan_cuts.map((x) => [x.amount, x.left_before]), [[500, 3000]], 'cut starts next month');
  const again = await api('POST', `/pay/${e}/loans/from-advance`, c.owner, { advance_id: adv, instalment: 500, first_cycle_start: M.cur });
  eq([again.status, again.body.message], [409, ADVANCE_LOAN], 'second tap');
  eq((await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, 1, 'one loan');
  const aud = await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_from_advance' AND entity_id = ?", r.body.data.loan_id);
  eq(aud.length, 1, 'audited');
});

check('from advance: an advance in a locked month is refused; a settled one too', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan AdvLocked' });
  const adv = await makeAdvance(db, e, { amount: 1000, date: pc().addDays(M.prev, 4) });
  const settled = await makeAdvance(db, e, { amount: 700, repaid: 700, status: 'repaid', date: pc().addDays(M.prev, 5) });
  const lk = await lockIt(c, e, M.prev);
  eq(lk.status, 200, 'lock ' + JSON.stringify(lk.body));
  const r = await api('POST', `/pay/${e}/loans/from-advance`, c.owner, { advance_id: adv, instalment: 100, first_cycle_start: M.cur });
  eq([r.status, r.body.message], [409, LOCKED], 'locked snapshot');
  const s2 = await api('POST', `/pay/${e}/loans/from-advance`, c.owner, { advance_id: settled, instalment: 100, first_cycle_start: M.cur });
  eq([s2.status, s2.body.message], [409, ADVANCE_LOAN], 'nothing owed');
  eq((await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, 0, 'no loan');
});

check('RF3: cut edits at the edges', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Cut' });
  const g = await give(c, e, { amount: 3000, instalment: 1000, first_cycle_start: M.prev });
  eq(g.status, 201, 'give');
  const id = g.body.data.loan_id;
  const due = async () => (await cycleOf(c, e, M.prev)).result.due;
  eq(await due(), 4000, 'due with default cut');
  const zero = await putCut(c, id, { cycle_start: M.prev, amount: 0, expected_due: 4000 });
  eq([zero.status, zero.body.data.amount, zero.body.data.due_after], [200, 0, 5000], 'cut 0 ' + JSON.stringify(zero.body));
  eq(await due(), 5000, 'skip raises due by the instalment');
  eq((await rowsOf("SELECT amount FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut' AND loan_id = ?", e, id)).map((r) => Number(r.amount)), [0], 'a zero line');
  const full = await putCut(c, id, { cycle_start: M.prev, amount: 3000, expected_due: 5000 });
  eq([full.status, full.body.data.due_after], [200, 2000], 'cut = left accepted ' + JSON.stringify(full.body));
  eq((await rowsOf("SELECT 1 FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut' AND loan_id = ?", e, id)).length, 1, 'line replaced, not added');
  const over = await putCut(c, id, { cycle_start: M.prev, amount: 3000.01, expected_due: 2000 });
  eq([over.status, over.body.message], [400, `Only ${inr(3000)} is left on this loan. Cut that or less.`], 'left + 0.01');
  const neg = await putCut(c, id, { cycle_start: M.prev, amount: -1, expected_due: 2000 });
  eq([neg.status, neg.body.message], [400, 'Type how much to cut this month.'], 'below 0');
  const stale = await putCut(c, id, { cycle_start: M.prev, amount: 100, expected_due: 1234 });
  eq([stale.status, stale.body.message], [409, DUE_CHANGED], 'stale expected_due');
  const notEarliest = await putCut(c, id, { cycle_start: M.cur, amount: 100, expected_due: 2000 });
  eq(notEarliest.status, 400, 'only the earliest open month');
  eq(notEarliest.body.message, `Pay ${pc().dayMonth(M.prev)}'s month first, then lock it.`, 'earliest message');
  const p = await payIt(c, e, M.prev, { amount: 2000, expected_due: 2000 });
  eq(p.status, 201, 'pay in full ' + JSON.stringify(p.body));
  const raise = await putCut(c, id, { cycle_start: M.prev, amount: 3000 - 0, expected_due: 0 });
  eq(raise.status, 200, 'same cut again is fine');
  const lower = await putCut(c, id, { cycle_start: M.prev, amount: 1000, expected_due: 0 });
  eq([lower.status, lower.body.data.due_after], [200, 2000], 'lowering the cut after Pay is allowed (more is due)');
  const p2 = await payIt(c, e, M.prev, { amount: 2000, expected_due: 2000 });
  eq(p2.status, 201, 'pay it all again');
  const tooMuch = await putCut(c, id, { cycle_start: M.prev, amount: 1001, expected_due: 0 });
  eq([tooMuch.status, tooMuch.body.message], [400, `Cut at most ${inr(1000)} this month — the rest of this month's pay is already paid.`], 'cut that makes due negative');
  const aud = await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_cut_set' AND entity_id = ?", id);
  assert(aud.length >= 3, 'cut edits audited');
});

check('Lock: previewed cut becomes one loan_cut line, snapshot carries it, loanLeft agrees with the walk', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Lock' });
  const g = await give(c, e, { amount: 10000, instalment: 1000, first_cycle_start: M.prev });
  const id = g.body.data.loan_id;
  const lk = await lockIt(c, e, M.prev);
  eq(lk.status, 200, 'lock ' + JSON.stringify(lk.body));
  const lines = await rowsOf("SELECT amount, reason, loan_id FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut'", e);
  eq(lines.map((l) => [Number(l.amount), l.reason, Number(l.loan_id)]), [[1000, 'Loan instalment', id]], 'one line');
  const snap = JSON.parse((await rowsOf('SELECT snapshot FROM pay_cycles WHERE user_id = ?', e))[0].snapshot);
  eq(snap.loan_cuts.map((x) => [x.loan_id, x.amount, x.left_after]), [[id, 1000, 9000]], 'snapshot loan_cuts');
  eq((await loanRow(id)).status, 'open', 'still open');
  eq(await sl().loanLeft(db, id), 900000, 'loanLeft (paise) = amount - locked cuts');
  const cur = await cycleOf(c, e, M.cur);
  eq(cur.result.loan_cuts[0].left_before, 9000, 'next open month left_before agrees');
  eq(cur.loans[0].left, 9000, 'loans[0].left');
  const late = await give(c, e, { amount: 1000, instalment: 100, first_cycle_start: M.prev });
  eq([late.status, late.body.message], [400, LOAN_FIRST], 'a locked month cannot be a first month');
  const cutLocked = await putCut(c, id, { cycle_start: M.prev, amount: 0, expected_due: snap.due });
  eq(cutLocked.status, 409, 'cut on a locked month refused');
});

check('Lock: a skipped month writes a 0 cut and keeps the balance; the last instalment closes the loan', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Close' });
  const g1 = await give(c, e, { amount: 1000, instalment: 1000, first_cycle_start: M.prev });
  const g2 = await give(c, e, { amount: 4000, instalment: 1000, first_cycle_start: M.prev });
  const skip = await putCut(c, g2.body.data.loan_id, { cycle_start: M.prev, amount: 0, expected_due: 3000 });
  eq(skip.status, 200, 'skip ' + JSON.stringify(skip.body));
  const lk = await lockIt(c, e, M.prev);
  eq(lk.status, 200, 'lock ' + JSON.stringify(lk.body));
  const l1 = await loanRow(g1.body.data.loan_id);
  eq([l1.status, l1.close_how, !!l1.closed_at, Number(l1.closed_by)], ['repaid', 'cut', true, c.owner], 'paid off by the cut');
  const l2 = await loanRow(g2.body.data.loan_id);
  eq([l2.status, l2.close_how], ['open', null], 'skipped loan stays open');
  eq(await sl().loanLeft(db, g2.body.data.loan_id), 400000, 'balance untouched by the skipped month');
  eq((await rowsOf("SELECT 1 FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut'", e)).length, 2, 'one line each (the zero line kept)');
  const snap = JSON.parse((await rowsOf('SELECT snapshot FROM pay_cycles WHERE user_id = ?', e))[0].snapshot);
  eq(snap.loan_cuts.map((x) => x.amount), [1000, 0], 'snapshot cuts');
  eq((await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_repaid' AND entity_id = ?", g1.body.data.loan_id)).length, 1, 'repaid audited');
});

check('final month where an advance is bigger than earnings: default cut 0, raising it is refused', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Neg' });
  const g = await give(c, e, { amount: 5000, instalment: 1000, first_cycle_start: M.prev });
  await db.prepare('UPDATE employee_salaries SET pay_end_date = CAST(? AS date) WHERE user_id = ?').run(M.prevEnd, e);
  await makeAdvance(db, e, { amount: 6000, date: pc().addDays(M.prev, 9) });
  const v = (await cycleOf(c, e, M.prev)).result;
  eq([v.final_month, v.due, v.loan_cut_total, v.loan_cuts[0].amount], [true, -1000, 0, 0], 'negative before loans, no cut');
  const r = await putCut(c, g.body.data.loan_id, { cycle_start: M.prev, amount: 100, expected_due: -1000 });
  eq([r.status, r.body.message], [400, `Cut at most ${inr(0)} this month — the rest of this month's pay is already paid.`], 'cannot cut below 0');
});

check('expense book: the loan expense and a loan-made advance expense cannot be changed or removed', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Book' });
  const g = await give(c, e, { amount: 800, instalment: 100, first_cycle_start: M.prev });
  const exId = g.body.data.expense_id;
  const put = await api('PUT', `/expenses/${exId}`, c.owner, { description: 'changed' });
  eq([put.status, put.body.message], [409, LOAN_EXPENSE], 'PUT loan expense');
  const del = await api('DELETE', `/expenses/${exId}`, c.owner);
  eq([del.status, del.body.message], [409, LOAN_EXPENSE], 'DELETE loan expense');
  const ex2 = await db.prepare(
    "INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id) VALUES (?, 'salary', 500, 'Advance', 'upi', CAST(? AS date), ?, ?) RETURNING id"
  ).get(TEST_LOCATION_ID, M.today, c.owner, e);
  const adv = await makeAdvance(db, e, { amount: 500, date: pc().addDays(M.prev, 9) });
  await db.prepare('UPDATE salary_advances SET expense_id = ? WHERE id = ?').run(ex2.id, adv);
  const fa = await api('POST', `/pay/${e}/loans/from-advance`, c.owner, { advance_id: adv, instalment: 100, first_cycle_start: M.prev });
  eq(fa.status, 201, 'from advance ' + JSON.stringify(fa.body));
  const msg = "This advance is now a loan on VerifyLoan Book's pay account.";
  const p2 = await api('PUT', `/expenses/${ex2.id}`, c.owner, { description: 'changed' });
  eq([p2.status, p2.body.message], [409, msg], 'PUT advance expense');
  const d2 = await api('DELETE', `/expenses/${ex2.id}`, c.owner);
  eq([d2.status, d2.body.message], [409, msg], 'DELETE advance expense');
});

check('double tap: two gives with one client_ref and two from-advance taps make one loan', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Double' });
  const body = { amount: 900, instalment: 100, first_cycle_start: M.prev, client_ref: `vl-dbl-${Date.now()}` };
  const [a, b] = await Promise.all([give(c, e, body), give(c, e, body)]);
  eq([a.status, b.status].sort(), [200, 201], 'one made it, one repeated');
  eq((await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, 1, 'one loan');
  eq((await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ? AND category = 'salary'", e)).length, 1, 'one expense');
  const adv = await makeAdvance(db, e, { amount: 400, date: pc().addDays(M.prev, 9) });
  const fb = { advance_id: adv, instalment: 100, first_cycle_start: M.cur };
  const [x, y] = await Promise.all([api('POST', `/pay/${e}/loans/from-advance`, c.owner, fb), api('POST', `/pay/${e}/loans/from-advance`, c.owner, fb)]);
  eq([x.status, y.status].sort(), [201, 409], 'one made it, one refused');
  eq((await rowsOf('SELECT 1 FROM staff_loans WHERE user_id = ?', e)).length, 2, 'two loans in all');
});

check('only the owner can use the loan routes', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Auth' });
  const other = await makeUser(db, { role: 'counter_staff', name: 'VerifyLoan Other' });
  const a = await api('POST', `/pay/${e}/loans`, other, { amount: 100, instalment: 10, method: 'upi', location_id: TEST_LOCATION_ID, first_cycle_start: M.prev });
  const b = await api('PUT', '/pay/loans/1/cut', other, { cycle_start: M.prev, amount: 0, expected_due: 0 });
  const d = await api('POST', `/pay/${e}/loans/from-advance`, other, { advance_id: 1, instalment: 10, first_cycle_start: M.prev });
  eq([a.status, b.status, d.status], [403, 403, 403], 'staff refused');
});

// ══ Task 3: close a loan, Collected or Written off ══
const LOAN_CLOSED = 'This loan is already closed. Refresh to see it.';
const LOAN_CHANGED = 'The loan changed since you opened it. Check what is left and try again.';
const WRITE_OFF_REASON = 'Type why this loan is written off.';
const NO_SHOP = 'Pick a shop for this payment.';
const closeIt = (c, loanId, body) => api('POST', `/pay/loans/${loanId}/close`, c.owner, body);
const expOf = async (reg) => Number((await rowsOf('SELECT expected_cash FROM cash_registers WHERE id = ?', reg))[0].expected_cash);

check('Task 3 RF4: leaver, final month cut then Collected by cash needs an open register, second close refused (RF2)', async () => {
  const db = await getDb();
  const M = months();
  const { c, e } = await makeLoanEmp(db, { name: 'VerifyLoan Leaver4', salary: 6000 });
  const liveOpen = await testLocRegister();
  if (liveOpen && !createdRegisterIds.includes(Number(liveOpen.id))) { const x = new Error(`Test Loc register #${liveOpen.id} is open and is not this run's; skipped.`); x.skip = true; throw x; }
  if (liveOpen) {
    const cl = await api('PUT', '/sales/register/close', c.owner, { location_id: TEST_LOCATION_ID, actual_cash: Number(liveOpen.expected_cash) });
    assert(cl.status === 200, `close earlier test register ${cl.status} ${JSON.stringify(cl.body)}`);
  }
  const g = await give(c, e, { amount: 9000, instalment: 1000, first_cycle_start: M.prev });
  eq(g.status, 201, 'give ' + JSON.stringify(g.body));
  await db.prepare('UPDATE employee_salaries SET pay_end_date = CAST(? AS date) WHERE user_id = ?').run(pc().addDays(M.prev, 14), e);
  const id = g.body.data.loan_id;
  const v = (await cycleOf(c, e, M.prev)).result;
  eq([v.loan_cuts[0].amount, v.due, v.final_month], [3000, 0, true], 'final month cut 3000, due 0');
  const lk = await lockIt(c, e, M.prev);
  eq(lk.status, 200, 'lock ' + JSON.stringify(lk.body));
  eq(await sl().loanLeft(db, id), 600000, 'left 6000 after lock');
  const exBefore = (await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ? AND category = 'salary'", e)).length;
  const shut = await closeIt(c, id, { how: 'collected', expected_left: 6000, method: 'cash', location_id: TEST_LOCATION_ID });
  eq([shut.status, shut.body.message], [400, REGISTER_CLOSED], 'no open register');
  eq([(await loanRow(id)).status, (await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ? AND category = 'salary'", e)).length], ['open', exBefore], 'nothing written');
  const op = await api('POST', '/sales/register/open', c.owner, { location_id: TEST_LOCATION_ID, opening_balance: 5000 });
  assert(op.status === 201, `open ${op.status} ${JSON.stringify(op.body)}`);
  const reg = Number(op.body.data.id);
  createdRegisterIds.push(reg);
  const was = await expOf(reg);
  const r = await closeIt(c, id, { how: 'collected', expected_left: 6000, method: 'cash', location_id: TEST_LOCATION_ID });
  eq(r.status, 200, 'collected ' + JSON.stringify(r.body));
  eq([r.body.data.loan_id, r.body.data.how, r.body.data.amount, typeof r.body.data.expense_id], [id, 'collected', 6000, 'number'], 'response');
  eq(await expOf(reg), was + 6000, 'expected_cash up by 6000');
  const ex = (await rowsOf('SELECT * FROM expenses WHERE id = ?', r.body.data.expense_id))[0];
  eq([ex.category, Number(ex.is_return), Number(ex.amount), ex.description, Number(ex.employee_id), Number(ex.register_id), ex.payment_method, Number(ex.location_id)],
    ['salary', 1, 6000, 'Loan paid back — VerifyLoan Leaver4', e, reg, 'cash', TEST_LOCATION_ID], 'money-back expense');
  const l = await loanRow(id);
  eq([l.status, l.close_how, Number(l.close_amount), Number(l.close_expense_id), Number(l.closed_by), !!l.closed_at], ['repaid', 'collected', 6000, r.body.data.expense_id, c.owner, true], 'loan row');
  eq((await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_collected' AND entity_id = ?", id)).length, 1, 'audited');
  const pv = await api('PUT', '/sales/register/close', c.owner, { location_id: TEST_LOCATION_ID, actual_cash: await expOf(reg), preview: true });
  eq(pv.status, 200, 'preview ' + JSON.stringify(pv.body));
  eq(Number(pv.body.data.expected_cash), await expOf(reg), 'preview expected equals running expected_cash (counts the 6000)');
  eq(Number(pv.body.data.expected_cash), was + 6000, 'and it is the 6000 more');
  const again = await closeIt(c, id, { how: 'collected', expected_left: 6000, method: 'cash', location_id: TEST_LOCATION_ID });
  eq([again.status, again.body.message], [409, LOAN_CLOSED], 'second close');
  eq(await expOf(reg), was + 6000, 'drawer moved once');
  eq((await rowsOf('SELECT 1 FROM expenses WHERE is_return = 1 AND employee_id = ?', e)).length, 1, 'one money-back expense');
  const put = await api('PUT', `/expenses/${r.body.data.expense_id}`, c.owner, { description: 'changed' });
  eq([put.status, put.body.message], [409, LOAN_EXPENSE], 'close_expense_id PUT refused');
  const del = await api('DELETE', `/expenses/${r.body.data.expense_id}`, c.owner);
  eq([del.status, del.body.message], [409, LOAN_EXPENSE], 'close_expense_id DELETE refused');
});

check('Task 3: written off needs a reason of 1 to 200 characters, moves no money', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan WO' });
  const g = await give(c, e, { amount: 3000, instalment: 1000, first_cycle_start: M.cur });
  const id = g.body.data.loan_id;
  const exN = async () => (await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ?", e)).length;
  const n0 = await exN();
  for (const reason of [undefined, '', '   ', 'x'.repeat(201)]) {
    const r = await closeIt(c, id, { how: 'written_off', expected_left: 3000, reason });
    eq([r.status, r.body.message], [400, WRITE_OFF_REASON], 'reason ' + String(reason).length);
  }
  eq((await loanRow(id)).status, 'open', 'still open');
  const ok = await closeIt(c, id, { how: 'written_off', expected_left: 3000, reason: 'Left the city, agreed to forgive' });
  eq(ok.status, 200, 'written off ' + JSON.stringify(ok.body));
  eq([ok.body.data.how, ok.body.data.amount, ok.body.data.expense_id], ['written_off', 3000, null], 'response');
  const l = await loanRow(id);
  eq([l.status, l.close_how, Number(l.close_amount), l.close_reason, l.close_expense_id], ['written_off', 'written_off', 3000, 'Left the city, agreed to forgive', null], 'loan row');
  eq(await exN(), n0, 'no expense written');
  eq((await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_written_off' AND entity_id = ?", id)).length, 1, 'audited');
  const bad = await closeIt(c, id, { how: 'nonsense', expected_left: 3000 });
  eq(bad.status, 409, 'closed loan answers closed first');
});

check('Task 3 RF5: locked month is untouched; open month cut line goes and Due no longer subtracts it', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan RF5' });
  const g = await give(c, e, { amount: 9000, instalment: 1000, first_cycle_start: M.prev });
  const id = g.body.data.loan_id;
  eq((await lockIt(c, e, M.prev)).status, 200, 'lock prev');
  const cur0 = await cycleOf(c, e, M.cur);
  const set = await putCut(c, id, { cycle_start: M.cur, amount: 700, expected_due: cur0.result.due });
  eq(set.status, 200, 'cut cur ' + JSON.stringify(set.body));
  const dueWith = (await cycleOf(c, e, M.cur)).result;
  eq(dueWith.loan_cut_total, 700, 'cut in cur');
  const snapOf = async () => (await rowsOf('SELECT snapshot, locked_at FROM pay_cycles WHERE user_id = ? AND cycle_start = CAST(? AS date)', e, M.prev))[0];
  const linesOf = async (start) => (await rowsOf("SELECT id, amount, reason, loan_id, cycle_start::text AS cs FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut' AND cycle_start = CAST(? AS date) ORDER BY id", e, start));
  const snapBefore = JSON.stringify(await snapOf());
  const prevLinesBefore = JSON.stringify(await linesOf(M.prev));
  const stale = await closeIt(c, id, { how: 'written_off', expected_left: 8000.5, reason: 'x' });
  eq([stale.status, stale.body.message], [409, LOAN_CHANGED], 'stale expected_left');
  const noNum = await closeIt(c, id, { how: 'written_off', expected_left: 'abc', reason: 'x' });
  eq([noNum.status, noNum.body.message], [409, LOAN_CHANGED], 'no number');
  eq((await loanRow(id)).status, 'open', 'stale close wrote nothing');
  eq((await linesOf(M.cur)).length, 1, 'cur line kept after a refusal');
  const r = await closeIt(c, id, { how: 'written_off', expected_left: 8000, reason: 'Forgiven' });
  eq(r.status, 200, 'close ' + JSON.stringify(r.body));
  eq(JSON.stringify(await snapOf()), snapBefore, 'locked snapshot byte-identical');
  eq(JSON.stringify(await linesOf(M.prev)), prevLinesBefore, 'locked loan_cut lines byte-identical');
  eq((await linesOf(M.cur)).length, 0, 'open month cut line gone');
  const after = (await cycleOf(c, e, M.cur)).result;
  eq([after.loan_cut_total, after.due], [0, dueWith.due + 700], 'Due no longer subtracts the cut');
});

check('Task 3: UPI collected needs no register, writes a UPI money-back expense; needs a shop; bad method refused', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Upi' });
  const g = await give(c, e, { amount: 1500, instalment: 500, first_cycle_start: M.cur });
  const id = g.body.data.loan_id;
  const badM = await closeIt(c, id, { how: 'collected', expected_left: 1500, method: 'card', location_id: TEST_LOCATION_ID });
  eq([badM.status, badM.body.message], [400, 'Pick Cash, UPI or Bank.'], 'bad method');
  const noM = await closeIt(c, id, { how: 'collected', expected_left: 1500 });
  eq(noM.status, 400, 'no method');
  const badHow = await closeIt(c, id, { how: 'nonsense', expected_left: 1500 });
  eq(badHow.status, 400, 'bad how');
  await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(e);
  const noShop = await closeIt(c, id, { how: 'collected', expected_left: 1500, method: 'upi' });
  eq([noShop.status, noShop.body.message], [400, NO_SHOP], 'no shop anywhere');
  await db.prepare('INSERT INTO user_locations (user_id, location_id, is_primary) VALUES (?, ?, 1)').run(e, TEST_LOCATION_ID);
  const [a, b] = await Promise.all([
    closeIt(c, id, { how: 'collected', expected_left: 1500, method: 'upi' }),
    closeIt(c, id, { how: 'collected', expected_left: 1500, method: 'upi' }),
  ]);
  eq([a.status, b.status].sort(), [200, 409], 'double tap: one closes, one refused');
  const ex = await rowsOf('SELECT register_id, payment_method, location_id FROM expenses WHERE is_return = 1 AND employee_id = ?', e);
  eq(ex.length, 1, 'one money-back expense');
  eq([ex[0].register_id, ex[0].payment_method, Number(ex[0].location_id)], [null, 'upi', TEST_LOCATION_ID], 'UPI, primary shop, no register');
});

check('Task 3: only the owner can close a loan', async () => {
  const db = await getDb();
  const other = await makeUser(db, { role: 'counter_staff', name: 'VerifyLoan Other3' });
  const r = await api('POST', '/pay/loans/1/close', other, { how: 'written_off', expected_left: 1, reason: 'x' });
  eq(r.status, 403, 'staff refused');
});

// ══ Final review fixes ══
check('FF I1: a month where earnings are below the instalment cuts only up to Due', async () => {
  const r = pa().computeCycleFromData(baseInput({
    advances: [{ id: 9, date: '2026-11-03', amount: 4500, source: 'cash' }],
    loans: [{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: null }, { id: 2, instalment: 1000, left_before: 9000, explicit_cut: null }],
  }));
  eq([r.loan_cuts.map((x) => x.amount), r.due], [[500, 0], 0], 'first loan takes the 500 due, second 0');
  eq(r.given[0].source, 'cash', 'given carries source');
});

check('FF I1: two months after pay_end_date with an open loan: cut 0, Due 0', async () => {
  const r = pa().computeCycleFromData(baseInput({
    card: { pay_end_date: '2026-09-20' }, presentDates: [],
    loans: [{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: null }],
  }));
  eq([r.loan_cuts[0].amount, r.due, r.final_month], [0, 0, false], 'nothing earned, nothing cut');
});

check('FF I1: leaver with an open loan stays on /people; a post-leave month cuts 0 and Lock writes no loan_cut line', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Gone', salary: 6000 });
  await db.prepare('UPDATE employee_salaries SET pay_account_from = CAST(? AS date) WHERE user_id = ?').run(M.prev2, e);
  await db.prepare(`
    INSERT INTO pay_day_marks (user_id, date, mark, set_by)
    SELECT ?, d::date, 'present', ? FROM generate_series(CAST(? AS date), CAST(? AS date) - 1, interval '1 day') d
  `).run(e, c.owner, M.prev2, M.prev);
  const g = await give(c, e, { amount: 9000, instalment: 1000, first_cycle_start: M.prev2 });
  eq(g.status, 201, 'give ' + JSON.stringify(g.body));
  const id = g.body.data.loan_id;
  await db.prepare('UPDATE employee_salaries SET pay_end_date = CAST(? AS date) WHERE user_id = ?').run(pc().addDays(M.prev2, 14), e);
  eq((await lockIt(c, e, M.prev2)).status, 200, 'lock the final month');
  await db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(e);
  const people = await api('GET', '/pay/people', c.owner);
  const me = (people.body.data || []).find((x) => Number(x.user_id) === e);
  assert(me && me.left === true, 'leaver with an open loan is listed ' + JSON.stringify(me));
  const post = (await cycleOf(c, e, M.prev)).result;
  eq([post.loan_cuts[0].amount, post.due], [0, 0], 'post-leave month: cut 0, due 0');
  const lk = await lockIt(c, e, M.prev);
  eq(lk.status, 200, 'lock post-leave month ' + JSON.stringify(lk.body));
  eq((await rowsOf("SELECT 1 FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut' AND cycle_start = CAST(? AS date)", e, M.prev)).length, 0, 'no loan_cut line');
  eq((await loanRow(id)).status, 'open', 'loan still open to close by hand');
  const left = await sl().loanLeft(db, id) / 100;
  const w = await closeIt(c, id, { how: 'written_off', expected_left: left, reason: 'Left' });
  eq(w.status, 200, 'written off ' + JSON.stringify(w.body));
  const after = await api('GET', '/pay/people', c.owner);
  assert(!(after.body.data || []).find((x) => Number(x.user_id) === e), 'leaver drops off once nothing is owed');
});

check('FF m1: Collected with nothing left closes the loan as paid by cuts, no expense, no drawer move', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Zero' });
  const g = await give(c, e, { amount: 2000, instalment: 1000, first_cycle_start: M.prev });
  const id = g.body.data.loan_id;
  eq((await lockIt(c, e, M.prev)).status, 200, 'lock');
  await db.prepare('UPDATE staff_loans SET amount = 1000 WHERE id = ?').run(id);
  eq(await sl().loanLeft(db, id), 0, 'left 0');
  const n0 = (await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ? AND is_return = 1", e)).length;
  const r = await closeIt(c, id, { how: 'collected', expected_left: 0, method: 'cash', location_id: TEST_LOCATION_ID });
  eq(r.status, 200, 'collected ' + JSON.stringify(r.body));
  eq([r.body.data.amount, r.body.data.expense_id], [0, null], 'response');
  const l = await loanRow(id);
  eq([l.status, l.close_how, l.close_expense_id], ['repaid', 'cut', null], 'loan row');
  eq((await rowsOf("SELECT 1 FROM expenses WHERE employee_id = ? AND is_return = 1", e)).length, n0, 'no expense');
  eq((await rowsOf("SELECT 1 FROM audit_logs WHERE action = 'staff_loan_repaid' AND entity_id = ?", id)).length >= 1, true, 'audited');
});

check('FF re-review: an open month that earns less than the instalment hands its left_after to the next month', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Walk' });
  await db.prepare('UPDATE employee_salaries SET pay_account_from = CAST(? AS date) WHERE user_id = ?').run(M.prev2, e);
  await db.prepare(`
    INSERT INTO pay_day_marks (user_id, date, mark, set_by)
    SELECT ?, d::date, 'present', ? FROM generate_series(CAST(? AS date), CAST(? AS date) + 2, interval '1 day') d
  `).run(e, c.owner, M.prev2, M.prev2);
  const g = await give(c, e, { amount: 9000, instalment: 1000, first_cycle_start: M.prev2 });
  eq(g.status, 201, 'give ' + JSON.stringify(g.body));
  const first = (await cycleOf(c, e, M.prev2)).result;
  const second = (await cycleOf(c, e, M.prev)).result;
  const third = (await cycleOf(c, e, M.cur)).result;
  const cut1 = Number(first.loan_cuts[0].amount);
  assert(cut1 < 1000, 'first month cut is below the instalment: ' + cut1);
  eq(Number(first.due), 0, 'first month due 0 (cut capped at Due)');
  eq(second.loan_cuts[0].left_before, first.loan_cuts[0].left_after, 'second left_before = first left_after');
  eq(third.loan_cuts[0].left_before, second.loan_cuts[0].left_after, 'third left_before = second left_after');
  eq(second.carried, first.due, 'carried agrees with first month due');
  eq(Number(second.due), Math.round((Number(second.earned) + Number(second.carried) - Number(second.loan_cut_total)) * 100) / 100, 'second Due adds up');
});

check('FF re-review 2: a small loan with a short first month is still listed in the 3rd open month, and an explicit cut there counts', async () => {
  const db = await getDb();
  const { c, e, M } = await makeLoanEmp(db, { name: 'VerifyLoan Small' });
  await db.prepare('UPDATE employee_salaries SET pay_account_from = CAST(? AS date) WHERE user_id = ?').run(M.prev2, e);
  await db.prepare(`
    INSERT INTO pay_day_marks (user_id, date, mark, set_by)
    SELECT ?, d::date, 'present', ? FROM generate_series(CAST(? AS date), CAST(? AS date) + 2, interval '1 day') d
  `).run(e, c.owner, M.prev2, M.prev2);
  const g = await give(c, e, { amount: 2000, instalment: 1000, first_cycle_start: M.prev2 });
  eq(g.status, 201, 'give ' + JSON.stringify(g.body));
  const id = g.body.data.loan_id;
  const first = (await cycleOf(c, e, M.prev2)).result;
  const second = (await cycleOf(c, e, M.prev)).result;
  assert(Number(first.loan_cuts[0].amount) < 1000, 'short first month');
  const third = (await cycleOf(c, e, M.cur)).result;
  eq(third.loan_cuts.length, 1, 'loan still listed in the 3rd month');
  eq(third.loan_cuts[0].left_before, second.loan_cuts[0].left_after, '3rd left_before = 2nd left_after');
  assert(Number(third.loan_cuts[0].left_before) > 0, 'money still owed');
  await db.prepare("INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, loan_id, created_by) VALUES (?, CAST(? AS date), 'loan_cut', 0, 'Loan instalment', ?, ?)").run(e, M.cur, id, c.owner);
  const skipped = (await cycleOf(c, e, M.cur)).result;
  eq([skipped.loan_cuts[0].amount, skipped.loan_cuts[0].edited], [0, true], 'explicit cut in the 3rd month honoured');
});

async function cleanup() {
  const db = await getDb();
  const del = async (label, sql, ...p) => { try { await db.prepare(sql).run(...p); } catch (e) { console.error(`cleanup ${label}: ${e.message}`); } };
  // Close any register this run opened (only ones still open).
  for (const rid of createdRegisterIds) {
    try {
      const r = await db.prepare('SELECT expected_cash, closed_at FROM cash_registers WHERE id = ?').get(rid);
      if (r && !r.closed_at && cast) await api('PUT', '/sales/register/close', cast.owner, { location_id: TEST_LOCATION_ID, actual_cash: Math.max(0, Number(r.expected_cash) || 0) });
    } catch (e) { console.error(`cleanup register ${rid}: ${e.message}`); }
  }
  for (const id of createdUserIds) {
    await del('pay lines', 'DELETE FROM pay_lines WHERE user_id = ?', id);
    await del('loans', 'DELETE FROM staff_loans WHERE user_id = ?', id);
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
