// Staff pay account (PR 4, plan docs/superpowers/plans/2026-11-19-pay-account.md,
// spec 2026-11-16-staff-pay-account-design.md §7 and §13).
// Task 1: the salary card and go-live. Later tasks add the cycle view, day
// marks, lines, Pay/Lock and payslips here; keep each part in its own
// section. Async DB layer only. Every route is owner-only for now (managers
// get pay access in a follow-up, once #49 is merged), except the payslip
// routes a later task adds.
const express = require('express');
const { getDb, withMoneyTx } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { todayStr, parseServerDate } = require('../utils/time');
const pc = require('../utils/pay-cycle');
const pa = require('../utils/pay-account');

const router = express.Router();
router.use(authenticate);

const CARD_INPUT_MESSAGE = 'Check the highlighted box and try again.';
const MONTHLY_ONLY_MESSAGE = 'Only monthly salaries can use the pay account.';
const START_FROM_MESSAGE = 'Pick the first day of a pay month that has already started.';
const ALREADY_ON_MESSAGE = (name) => `${name} is already on the pay account.`;
const CYCLE_DAY_LOCKED_MESSAGE = "The pay month start day can't change once someone is on the pay account.";
const AFTER_LAST_PAID_MESSAGE = (dm) => `Pick a pay month after the last salary paid (${dm}).`;
const PERSON_MESSAGE = 'This person was not found. Go back and pick them again.';
const STRANDED_MONTH_MESSAGE = (mon, dm) => `Pay ${mon} from Payroll first, or start the pay account from ${dm}.`;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const OPENING_CARRY_REASON = 'Advances given before the pay account started';
// Who can have a salary card (same as POST /staff/salaries: not the owner, not a customer).
const NOT_STAFF_ROLES = ['owner', 'customer'];

const toPaise = (n) => Math.round((Number(n) || 0) * 100);
const numOrNull = (v) => (v === null || v === undefined ? null : Number(v));
const dateOrNull = (v) => (v ? String(v).slice(0, 10) : null);

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function httpError(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.statusCode = status;
  Object.assign(e, extra || {});
  return e;
}
function sendError(res, next, err) {
  const status = err.statusCode || err.status;
  if (!status) return next(err);
  const body = { success: false, message: err.message };
  if (err.field) body.field = err.field;
  if (err.code_name) body.code = err.code_name;
  return res.status(status).json(body);
}
const badBox = (field) => httpError(400, CARD_INPUT_MESSAGE, { field });

// ─── Salary card ─────────────────────────────────────────────

// The card as the app sees it. Works on rows from either DB layer (the pool
// returns NUMERIC as strings, withMoneyTx as numbers).
// steps: the person's pay_salary_steps rows (salary_now / salary_next).
function shapeCard(user, s, today = todayStr(), steps = []) {
  const cycleDay = s ? (numOrNull(s.cycle_start_day) || 1) : 1;
  const payday = s ? numOrNull(s.payday) : null;
  const cycle = pc.cycleFor(today, cycleDay);
  const salaryCard = s ? { ...s, next_salary_from: dateOrNull(s.next_salary_from), salary_steps: steps } : null;
  return {
    user_id: Number(user.id),
    name: user.name,
    has_salary: !!s,
    salary_type: s ? s.salary_type : null,
    monthly_salary: s ? Number(s.monthly_salary) : null,
    next_monthly_salary: s ? numOrNull(s.next_monthly_salary) : null,
    next_salary_from: s ? dateOrNull(s.next_salary_from) : null,
    paid_leaves_per_month: s ? (numOrNull(s.paid_leaves_per_month) || 0) : 0,
    cycle_start_day: cycleDay,
    payday,
    pay_start_date: s ? dateOrNull(s.pay_start_date) : null,
    pay_end_date: s ? dateOrNull(s.pay_end_date) : null,
    pay_account_from: s ? dateOrNull(s.pay_account_from) : null,
    on_account: !!(s && s.pay_account_from),
    current_cycle: { ...cycle, payday: pc.paydayFor(cycle, payday, cycleDay) },
    // The salary for this pay month and the next one, with any salary steps.
    salary_now: salaryCard ? pa.salaryAt(salaryCard, cycle.start) : null,
    salary_next: salaryCard ? pa.salaryAt(salaryCard, pc.nextCycleStart(cycle.start, cycleDay)) : null,
  };
}
// The fields audited on pay_card_set.
const auditCard = (c) => ({
  monthly_salary: c.monthly_salary, next_monthly_salary: c.next_monthly_salary, next_salary_from: c.next_salary_from,
  paid_leaves_per_month: c.paid_leaves_per_month, cycle_start_day: c.cycle_start_day, payday: c.payday,
  pay_start_date: c.pay_start_date, pay_end_date: c.pay_end_date, pay_account_from: c.pay_account_from,
});

const isInt = (v, lo, hi) => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
// Accepts a number or a numeric string with at most 2 decimals, above 0.
function parseSalary(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const s = String(v).trim();
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(s)) return null;
  const paise = toPaise(s);
  return paise > 0 ? paise / 100 : null;
}

// Checks the PUT body. Only the keys present are changed. Returns
// { set: {column: value}, monthlySalary, startFrom }.
function readCardBody(body) {
  const b = body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const set = {};
  if (has('paid_leaves_per_month')) {
    if (!isInt(b.paid_leaves_per_month, 0, 31)) throw badBox('paid_leaves_per_month');
    set.paid_leaves_per_month = b.paid_leaves_per_month;
  }
  if (has('cycle_start_day')) {
    if (!isInt(b.cycle_start_day, 1, 28)) throw badBox('cycle_start_day');
    set.cycle_start_day = b.cycle_start_day;
  }
  if (has('payday')) {
    // NULL means the cycle start day.
    if (b.payday !== null && !isInt(b.payday, 1, 28)) throw badBox('payday');
    set.payday = b.payday;
  }
  for (const k of ['pay_start_date', 'pay_end_date']) {
    if (!has(k)) continue;
    if (b[k] !== null && b[k] !== '' && !pc.isIsoDate(b[k])) throw badBox(k);
    set[k] = b[k] || null;
  }
  let monthlySalary = null;
  if (has('monthly_salary')) {
    monthlySalary = parseSalary(b.monthly_salary);
    if (monthlySalary === null) throw badBox('monthly_salary');
  }
  const startFrom = has('start_from') && b.start_from !== null && b.start_from !== undefined ? b.start_from : null;
  return { set, monthlySalary, startFrom };
}

// Locks the employee_salaries row. There is no unique index on user_id on
// every database, so it reads the first row, as the payroll routes do.
async function lockSalaryRow(tx, userId) {
  return tx.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1 FOR UPDATE').get(userId);
}

// Active staff only, as POST /staff/salaries. With allowLeft, also a person
// who is no longer active but is on the pay account (they can still be
// paid and their months locked); such a person comes back with left: true.
async function loadStaff(db, userId, { allowLeft = false } = {}) {
  const u = await db.prepare('SELECT id, name, role, is_active FROM users WHERE id = ?').get(userId);
  if (!u || NOT_STAFF_ROLES.includes(u.role)) return null;
  if (Number(u.is_active) === 1) return u;
  if (!allowLeft) return null;
  const on = await db.prepare('SELECT 1 AS x FROM employee_salaries WHERE user_id = ? AND pay_account_from IS NOT NULL').get(userId);
  return on ? { ...u, left: true } : null;
}

// Go-live from start_from would leave the month before it unpaid (final
// review I3): that month is over, the person had a monthly salary then, and
// no salary payment covers its last day. Returns that month, or null.
async function strandedMonth(db, userId, row, startFrom, today) {
  if (!row || row.salary_type !== 'monthly') return null;
  const cycleDay = numOrNull(row.cycle_start_day) || 1;
  const prev = pc.cycleFor(pc.addDays(startFrom, -1), cycleDay);
  if (!(prev.end < today)) return null;
  const payStart = dateOrNull(row.pay_start_date);
  const payEnd = dateOrNull(row.pay_end_date);
  if ((payStart && payStart > prev.end) || (payEnd && payEnd < prev.start)) return null;
  const had = await db.prepare(`
    SELECT 1 AS x FROM employee_salaries
    WHERE id = ? AND (created_at IS NULL OR CAST(created_at AS date) <= CAST(? AS date))
  `).get(row.id, prev.end);
  if (!had) return null;
  const covered = await db.prepare(`
    SELECT 1 AS x FROM salary_payments
    WHERE user_id = ? AND COALESCE(status, '') <> 'cancelled'
      AND period_start <= CAST(? AS date) AND period_end >= CAST(? AS date)
    LIMIT 1
  `).get(userId, prev.end, prev.end);
  return covered ? null : prev;
}

// ─── GET /api/pay/card/:userId ───────────────────────────────
router.get('/card/:userId', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const s = await db.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1').get(userId);
    const today = todayStr();
    const card = shapeCard(user, s, today, s ? await pa.loadSalarySteps(db, userId) : []);
    // The month before this one is unpaid: the app offers that month as the go-live default.
    card.prev_cycle_unpaid = !!(s && !s.pay_account_from && await strandedMonth(db, userId, s, card.current_cycle.start, today));
    res.json({ success: true, data: card });
  } catch (err) { next(err); }
});

// ─── PUT /api/pay/card/:userId ───────────────────────────────
// Saves the salary card; with start_from, moves the person onto the pay
// account (once) and writes the opening carry of unpaid advances.
router.put('/card/:userId', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const input = readCardBody(req.body);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const today = todayStr();
    const ownerId = req.user.id;

    const card = await withMoneyTx(async (tx) => {
      let row = await lockSalaryRow(tx, userId);
      if (!row) {
        // No salary yet: a card can only be started with a monthly salary,
        // created as POST /staff/salaries does.
        if (input.monthlySalary === null) throw badBox('monthly_salary');
        await tx.prepare(`
          INSERT INTO employee_salaries (user_id, monthly_salary, salary_type, notes, updated_by)
          VALUES (?, ?, 'monthly', '', ?)
        `).run(userId, input.monthlySalary, ownerId);
        await tx.prepare(`
          INSERT INTO salary_history (user_id, old_salary, new_salary, salary_type, reason, changed_by)
          VALUES (?, 0, ?, 'monthly', 'Initial salary set', ?)
        `).run(userId, input.monthlySalary, ownerId);
        row = await lockSalaryRow(tx, userId);
        input.monthlySalary = null; // already applied
      }
      if (row.salary_type !== 'monthly') throw httpError(400, MONTHLY_ONLY_MESSAGE);
      const before = shapeCard(user, row, today);

      // The card after this save, for the cross-field checks.
      const merged = { ...before, ...input.set };
      if (merged.pay_start_date && merged.pay_end_date && merged.pay_end_date < merged.pay_start_date) {
        throw badBox('pay_end_date');
      }
      const cycleDay = merged.cycle_start_day;
      const alreadyOn = !!before.pay_account_from;
      // Cycles on the account are anchored to this day; moving it would
      // shift every cycle under the existing lines.
      if (alreadyOn && cycleDay !== before.cycle_start_day) {
        throw httpError(400, CYCLE_DAY_LOCKED_MESSAGE, { field: 'cycle_start_day' });
      }

      if (input.startFrom !== null) {
        if (alreadyOn) throw httpError(409, ALREADY_ON_MESSAGE(user.name));
        const sf = input.startFrom;
        const ok = pc.isIsoDate(sf)
          && pc.cycleFor(sf, cycleDay).start === sf
          && sf <= pc.cycleFor(today, cycleDay).start;
        if (!ok) throw httpError(400, START_FROM_MESSAGE);
        // Never start inside months that todays Payroll already paid.
        const paid = await tx.prepare(`
          SELECT MAX(period_end) AS last_end FROM salary_payments
          WHERE user_id = ? AND COALESCE(status, '') <> 'cancelled'
        `).get(userId);
        const lastEnd = paid && paid.last_end ? String(paid.last_end).slice(0, 10) : null;
        if (lastEnd && sf <= lastEnd) {
          throw httpError(400, AFTER_LAST_PAID_MESSAGE(pc.dayMonth(lastEnd)), { field: 'start_from' });
        }
        const stranded = await strandedMonth(tx, userId, { ...row, cycle_start_day: cycleDay }, sf, today);
        if (stranded) {
          const mon = MONTH_NAMES[Number(stranded.start.slice(5, 7)) - 1];
          throw httpError(400, STRANDED_MONTH_MESSAGE(mon, pc.dayMonth(stranded.start)), { field: 'start_from' });
        }
      }

      const set = { ...input.set };
      const history = [];
      if (input.monthlySalary !== null) {
        const newSalary = input.monthlySalary;
        if (alreadyOn) {
          // On the account: a change applies from the next cycle (spec §7.1),
          // as a salary step (it writes its own history row).
          await pa.applySalaryChange(tx, { userId, row, newSalary, today, ownerId });
        } else if (before.monthly_salary !== newSalary) {
          // Not on the account yet: as today's POST /staff/salaries.
          set.monthly_salary = newSalary;
          set.effective_from = today;
          history.push([before.monthly_salary, newSalary, '']);
        }
      }
      for (const [oldS, newS, reason] of history) {
        await tx.prepare(`
          INSERT INTO salary_history (user_id, old_salary, new_salary, salary_type, reason, changed_by)
          VALUES (?, ?, ?, 'monthly', ?, ?)
        `).run(userId, oldS, newS, reason, ownerId);
      }

      if (input.startFrom !== null) {
        const sf = input.startFrom;
        set.pay_account_from = sf;
        // Opening balance (spec §13.1): the unpaid part of every approved
        // advance dated before the start, locked while it is summed.
        const advances = await tx.prepare(`
          SELECT id, amount, COALESCE(repaid_amount, 0) AS repaid_amount FROM salary_advances
          WHERE user_id = ? AND status = 'approved' AND date < CAST(? AS date)
            AND COALESCE(repaid_amount, 0) < amount
          ORDER BY id FOR UPDATE
        `).all(userId, sf);
        const owedPaise = advances.reduce((t, a) => t + toPaise(a.amount) - toPaise(a.repaid_amount), 0);
        if (owedPaise > 0) {
          await tx.prepare(`
            INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, advance_ids, created_by)
            VALUES (?, CAST(? AS date), 'carry', ?, ?, ?, ?)
          `).run(userId, sf, -owedPaise / 100, OPENING_CARRY_REASON, JSON.stringify(advances.map((a) => Number(a.id))), ownerId);
        }
      }

      const cols = Object.keys(set);
      if (cols.length) {
        await tx.prepare(`
          UPDATE employee_salaries SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_by = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(...cols.map((c) => set[c]), ownerId, row.id);
      }
      const afterRow = await tx.prepare('SELECT * FROM employee_salaries WHERE id = ?').get(row.id);
      const after = shapeCard(user, afterRow, today, await pa.loadSalarySteps(tx, userId));
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_card', ?, ?, 'pay_card_set', ?, ?, CURRENT_TIMESTAMP)
      `).run(userId, ownerId, JSON.stringify(auditCard(before)), JSON.stringify(auditCard(after)));
      return after;
    });
    res.json({ success: true, data: card });
  } catch (err) { sendError(res, next, err); }
});

// ─── Cycle view, day marks and lines (Task 3) ────────────────

const LOCKED_MESSAGE = "This month's pay is closed. Add a correction on next month's pay instead.";
const BEFORE_ACCOUNT_MESSAGE = (name) => `This month is before ${name} joined the pay account. See Payroll History for older pay.`;
const NOT_ON_ACCOUNT_MESSAGE = 'This person is not on the pay account yet.';
const LINE_INPUT_MESSAGE = 'Type an amount and a reason.';
const PICK_MONTH_VIEW_MESSAGE = 'Pick a month to view.';
const PICK_MONTH_ADD_MESSAGE = 'Pick a month to add this to.';
const MARK_INPUT_MESSAGE = 'Pick a day and a mark.';
const LINE_GONE_MESSAGE = 'That line was already removed.';
const LINE_KIND_MESSAGE = 'Only bonus, fine and correction lines can be removed.';
const MARKS = ['present', 'half', 'leave', 'absent'];
const LINE_KINDS = ['bonus', 'fine', 'correction'];
const MAX_AMOUNT = 10000000;

// Signed amount from a number or numeric string, at most 2 decimals; null if invalid.
function parseLineAmount(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const s = String(v).trim();
  if (!/^-?\d{1,8}(\.\d{1,2})?$/.test(s)) return null;
  const n = toPaise(s) / 100;
  return Math.abs(n) <= MAX_AMOUNT ? n : null;
}

const isLockedCycle = async (db, userId, cycleStart) => !!(await db.prepare(
  'SELECT 1 AS x FROM pay_cycles WHERE user_id = ? AND cycle_start = CAST(? AS date) AND locked_at IS NOT NULL'
).get(userId, cycleStart));

// Inside a transaction: locks the salary row, then checks the cycle holding
// `date` is on the account and not locked. Pay and Lock take the same lock.
async function writableCycle(tx, userId, name, date) {
  const row = await lockSalaryRow(tx, userId);
  if (!row || !row.pay_account_from) throw httpError(400, NOT_ON_ACCOUNT_MESSAGE);
  const cycleDay = numOrNull(row.cycle_start_day) || 1;
  const cycle = pc.cycleFor(date, cycleDay);
  if (cycle.start < dateOrNull(row.pay_account_from)) throw httpError(400, BEFORE_ACCOUNT_MESSAGE(name));
  if (await isLockedCycle(tx, userId, cycle.start)) throw httpError(409, LOCKED_MESSAGE);
  return { row, cycle, cycleDay };
}

// The earliest month on the account that is not locked (the only one Pay
// and Lock accept), never later than the month holding today.
async function earliestOpenStart(db, userId, from, cycleDay, today = todayStr()) {
  const current = pc.cycleFor(today, cycleDay).start;
  let earliest = pc.cycleFor(from, cycleDay).start;
  while (earliest < current && await isLockedCycle(db, userId, earliest)) earliest = pc.nextCycleStart(earliest, cycleDay);
  return earliest;
}

// ─── GET /api/pay/people ─────────────────────────────────────
// Active staff, plus anyone who left while on the pay account and still has
// an open month with something due either way (left: true).
router.get('/people', authorize('owner'), async (req, res, next) => {
  try {
    const db = await getDb();
    const today = todayStr();
    const rows = await db.prepare(`
      SELECT u.id, u.name, u.role, u.is_active, s.salary_type, s.cycle_start_day, s.payday, s.pay_account_from
      FROM users u
      JOIN employee_salaries s ON s.id = (SELECT MIN(id) FROM employee_salaries WHERE user_id = u.id)
      WHERE (u.is_active = 1 OR s.pay_account_from IS NOT NULL) AND u.role NOT IN ('owner', 'customer')
      ORDER BY u.name, u.id
    `).all();
    const seen = new Set();
    const data = [];
    for (const r of rows) {
      if (seen.has(Number(r.id))) continue; // one row per person even if salary rows repeat
      seen.add(Number(r.id));
      const userId = Number(r.id);
      const left = Number(r.is_active) !== 1;
      const cycleDay = numOrNull(r.cycle_start_day) || 1;
      const cycle = pc.cycleFor(today, cycleDay);
      const item = {
        user_id: userId, name: r.name, role: r.role, on_account: !!r.pay_account_from,
        salary_type: r.salary_type, cycle, payday: pc.paydayFor(cycle, numOrNull(r.payday), cycleDay),
      };
      if (left) item.left = true;
      if (r.pay_account_from) {
        try {
          // Pay is after the month: the payday shown is the earliest open month's.
          const earliest = await earliestOpenStart(db, userId, dateOrNull(r.pay_account_from), cycleDay, today);
          item.payday = pc.paydayFor(pc.cycleFor(earliest, cycleDay), numOrNull(r.payday), cycleDay);
          const result = await pa.computeCycle(db, userId, cycle.start);
          item.due = result.due;
          item.locked = !!result.locked;
          item.salary_now = result.salary;
          if (left) {
            // Listed while an open month still has something due, or a loan is still open.
            let owed = !!(await db.prepare("SELECT 1 AS x FROM staff_loans WHERE user_id = ? AND status = 'open' LIMIT 1").get(userId));
            for (let c = earliest; c <= cycle.start && !owed; c = pc.nextCycleStart(c, cycleDay)) {
              const r2 = c === cycle.start ? result : await pa.computeCycle(db, userId, c);
              owed = !r2.locked && toPaise(r2.due) !== 0;
            }
            if (!owed) continue;
          }
        } catch (e) {
          console.error(`pay people: could not work out ${r.id}: ${e.message}`);
          item.due = null;
          item.locked = false;
          item.error = true;
        }
      } else if (left) {
        continue;
      }
      data.push(item);
    }
    res.json({ success: true, data });
  } catch (err) { sendError(res, next, err); }
});

// ─── GET /api/pay/:userId/cycle ──────────────────────────────
// Builds the cycle view shared by the owner cycle screen and the payslip
// routes. Throws 400 errors with plain copy.
async function buildCycleView(db, user, s, startQuery) {
  const from = dateOrNull(s.pay_account_from);
  if (!from) throw httpError(400, NOT_ON_ACCOUNT_MESSAGE);
  const cycleDay = numOrNull(s.cycle_start_day) || 1;
  const today = todayStr();
  let date = today;
  if (startQuery !== undefined && startQuery !== '') {
    if (!pc.isIsoDate(String(startQuery))) throw httpError(400, PICK_MONTH_VIEW_MESSAGE);
    date = String(startQuery);
  }
  const cycle = pc.cycleFor(date, cycleDay);
  if (cycle.start < from) throw httpError(400, BEFORE_ACCOUNT_MESSAGE(user.name));
  const result = await pa.computeCycle(db, Number(user.id), cycle.start);
  const prev = pc.cycleFor(pc.addDays(cycle.start, -1), cycleDay).start;
  return {
    person: { id: Number(user.id), name: user.name, role: user.role, ...(user.left ? { left: true } : {}) },
    cycle, locked: !!result.locked,
    payday: pc.paydayFor(cycle, numOrNull(s.payday), cycleDay),
    result,
    prev_start: prev >= from ? prev : null,
    next_start: pc.nextCycleStart(cycle.start, cycleDay),
    can_lock: cycle.end < today && !result.locked,
  };
}

// ─── GET /api/pay/:userId/cycle ──────────────────────────────
router.get('/:userId/cycle', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    const s = user ? await db.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1').get(userId) : null;
    if (!user || !s) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const data = await buildCycleView(db, user, s, req.query.start);
    res.json({ success: true, data: { ...data, ...(await ownerCycleExtras(db, user, s, data)) } });
  } catch (err) { sendError(res, next, err); }
});

// ─── Payslip ─────────────────────────────────────────────────
// The cycle view plus the list of the person's cycles since go-live. A person
// reads only their own (req.user.id, never a URL id); the self view drops
// the names of who gave each advance (they can be staff) and anything about
// audits or limits. The cycle list is capped to the latest 36 months.
const PAYSLIP_CYCLES_MAX = 36;
async function payslipFor(db, user, startQuery, self) {
  const s = await db.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1').get(Number(user.id));
  if (!s || !s.pay_account_from || s.salary_type !== 'monthly') return { on_account: false };
  const data = await buildCycleView(db, user, s, startQuery);
  const cycleDay = numOrNull(s.cycle_start_day) || 1;
  const from = dateOrNull(s.pay_account_from);
  const today = todayStr();
  const starts = [];
  let c = pc.cycleFor(today, cycleDay).start;
  while (c >= from && starts.length < PAYSLIP_CYCLES_MAX) {
    starts.push(c);
    c = pc.cycleFor(pc.addDays(c, -1), cycleDay).start;
  }
  const cycles = [];
  for (const start of starts) {
    const r = await pa.computeCycle(db, Number(user.id), start);
    const cy = pc.cycleFor(start, cycleDay);
    cycles.push({ start: cy.start, end: cy.end, locked: !!r.locked, due: r.due, paid_total: r.paid_total });
  }
  const out = { on_account: true, ...data, closed_on: await closedOnFor(db, Number(user.id), data.cycle.start), cycles };
  if (self) {
    out.result = { ...out.result, given: (out.result.given || []).map((g) => ({ ...g, label: String(g.label || '').replace(/, given by .*$/, '') })) };
    delete out.can_lock;
  }
  return out;
}

// ─── GET /api/pay/mine ───────────────────────────────────────
router.get('/mine', async (req, res, next) => {
  try {
    if (req.user.role === 'customer') return res.status(403).json({ success: false, message: 'This page is for staff.' });
    const db = await getDb();
    const user = await loadStaff(db, Number(req.user.id));
    if (!user) return res.json({ success: true, data: { on_account: false } });
    res.json({ success: true, data: await payslipFor(db, user, req.query.start, true) });
  } catch (err) { sendError(res, next, err); }
});

// ─── GET /api/pay/:userId/payslip (owner) ────────────────────
router.get('/:userId/payslip', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    res.json({ success: true, data: await payslipFor(db, user, req.query.start, false) });
  } catch (err) { sendError(res, next, err); }
});

// ─── PUT /api/pay/:userId/marks ──────────────────────────────
router.put('/:userId/marks', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    if (!pc.isIsoDate(b.date) || !(b.mark === null || MARKS.includes(b.mark))) throw httpError(400, MARK_INPUT_MESSAGE);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const ownerId = req.user.id;
    await withMoneyTx(async (tx) => {
      await writableCycle(tx, userId, user.name, b.date);
      const old = await tx.prepare('SELECT mark FROM pay_day_marks WHERE user_id = ? AND date = CAST(? AS date)').get(userId, b.date);
      if (b.mark === null) {
        await tx.prepare('DELETE FROM pay_day_marks WHERE user_id = ? AND date = CAST(? AS date)').run(userId, b.date);
      } else {
        await tx.prepare(`
          INSERT INTO pay_day_marks (user_id, date, mark, set_by) VALUES (?, CAST(? AS date), ?, ?)
          ON CONFLICT (user_id, date) DO UPDATE SET mark = EXCLUDED.mark, set_by = EXCLUDED.set_by, set_at = CURRENT_TIMESTAMP
        `).run(userId, b.date, b.mark, ownerId);
      }
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_day_mark', ?, ?, 'pay_day_mark', ?, ?, CURRENT_TIMESTAMP)
      `).run(userId, ownerId, JSON.stringify({ date: b.date, mark: old ? old.mark : null }), JSON.stringify({ date: b.date, mark: b.mark }));
    });
    res.json({ success: true, data: { date: b.date, mark: b.mark } });
  } catch (err) { sendError(res, next, err); }
});

// ─── POST /api/pay/:userId/lines ─────────────────────────────
router.post('/:userId/lines', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    const amount = parseLineAmount(b.amount);
    const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
    const okAmount = amount !== null && (b.kind === 'correction' ? amount !== 0 : amount > 0);
    if (!pc.isIsoDate(b.cycle_start)) throw httpError(400, PICK_MONTH_ADD_MESSAGE);
    if (!LINE_KINDS.includes(b.kind) || !okAmount || !reason || reason.length > 200) {
      throw httpError(400, LINE_INPUT_MESSAGE);
    }
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const ownerId = req.user.id;
    const line = await withMoneyTx(async (tx) => {
      const { cycle } = await writableCycle(tx, userId, user.name, b.cycle_start);
      if (cycle.start !== b.cycle_start) throw httpError(400, PICK_MONTH_ADD_MESSAGE);
      const signed = b.kind === 'fine' ? -amount : amount;
      const row = await tx.prepare(`
        INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, created_by)
        VALUES (?, CAST(? AS date), ?, ?, ?, ?)
      `).run(userId, cycle.start, b.kind, signed, reason, ownerId);
      const out = { id: Number(row.lastInsertRowid), user_id: userId, cycle_start: cycle.start, kind: b.kind, amount: signed, reason };
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_line', ?, ?, 'pay_line_add', NULL, ?, CURRENT_TIMESTAMP)
      `).run(out.id, ownerId, JSON.stringify(out));
      return out;
    });
    res.json({ success: true, data: line });
  } catch (err) { sendError(res, next, err); }
});

// ─── DELETE /api/pay/lines/:id ───────────────────────────────
router.delete('/lines/:id', authorize('owner'), async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, LINE_GONE_MESSAGE);
    const db = await getDb();
    const ownerId = req.user.id;
    const first = await db.prepare('SELECT user_id FROM pay_lines WHERE id = ?').get(id);
    if (!first) throw httpError(404, LINE_GONE_MESSAGE);
    await withMoneyTx(async (tx) => {
      // Same lock order as the other writes: salary row first, then the line.
      await lockSalaryRow(tx, first.user_id);
      const line = await tx.prepare(`
        SELECT id, user_id, kind, amount, reason, to_char(cycle_start, 'YYYY-MM-DD') AS cycle_start
        FROM pay_lines WHERE id = ? FOR UPDATE
      `).get(id);
      if (!line) throw httpError(404, LINE_GONE_MESSAGE);
      if (!LINE_KINDS.includes(line.kind)) throw httpError(400, LINE_KIND_MESSAGE);
      if (await isLockedCycle(tx, line.user_id, line.cycle_start)) throw httpError(409, LOCKED_MESSAGE);
      await tx.prepare('DELETE FROM pay_lines WHERE id = ?').run(id);
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_line', ?, ?, 'pay_line_remove', ?, NULL, CURRENT_TIMESTAMP)
      `).run(id, ownerId, JSON.stringify({ ...line, amount: Number(line.amount) }));
    });
    res.json({ success: true, data: { id } });
  } catch (err) { sendError(res, next, err); }
});

// ─── Pay and Lock (Task 4) ───────────────────────────────────
const { lockOpenRegister, moveSessionCash, REGISTER_CLOSED_MESSAGE } = require('../utils/register-guard');
const { payrollShopping } = require('../utils/staff-money');
const { lockCarryForPayroll, applyCarryAtPayroll, payrollKm, SETTLE_MSG: KM_MSG } = require('../utils/rider-km-data');
const staffManagement = require('./staff-management');
const { lockLoans, loanLeft } = require('../utils/staff-loans');

const PM = staffManagement.PAYROLL_MESSAGES;
const DUE_CHANGED_MESSAGE = 'Pay changed since you opened it. Check the amount and tap Pay again.';
const PAY_AMOUNT_MESSAGE = 'Pay an amount up to what is due.';
const LOCK_EARLY_MESSAGE = (dm) => `You can lock this month after ${dm}.`;
const LOCK_ORDER_MESSAGE = (dm) => `Lock the month from ${dm} first.`;
const PICK_MONTH_PAY_MESSAGE = 'Pick a month to pay.';
const PICK_MONTH_LOCK_MESSAGE = 'Pick a month to lock.';
const PAY_METHOD_MESSAGE = 'Pick Cash, UPI or Bank.';
const LEAVE_CHOICE_MESSAGE = 'Pick what happens to unused leave: Lapse, Carry or Pay.';
const NO_SHOP_MESSAGE = 'Pick a shop for this payment.';
const PAY_EARLIEST_MESSAGE = (dm) => `Pay ${dm}'s month first, then lock it.`;
const KM_PART_MESSAGE = 'Pay at least the km balance owed with this pay, or untick Apply to this pay.';
const PAY_METHODS = ['cash', 'upi', 'bank'];
const LEAVE_CHOICES = ['lapse', 'carry', 'pay'];

// A positive amount, at most 2 decimals, as paise; null if invalid.
function parsePayPaise(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const s = String(v).trim();
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(s)) return null;
  const p = toPaise(s);
  return p > 0 ? p : null;
}

// Inside the transaction, after the salary row lock: the cycle being paid or
// locked must be a real cycle start on the account and not locked.
async function openAccountCycle(tx, userId, name, cycleStart, pickMessage) {
  const row = await lockSalaryRow(tx, userId);
  if (!row || !row.pay_account_from) throw httpError(400, NOT_ON_ACCOUNT_MESSAGE);
  const cycleDay = numOrNull(row.cycle_start_day) || 1;
  const cycle = pc.cycleFor(cycleStart, cycleDay);
  if (cycle.start !== cycleStart) throw httpError(400, pickMessage);
  const from = dateOrNull(row.pay_account_from);
  if (cycle.start < from) throw httpError(400, BEFORE_ACCOUNT_MESSAGE(name));
  if (await isLockedCycle(tx, userId, cycle.start)) throw httpError(409, LOCKED_MESSAGE);
  return { row, cycle, cycleDay, from };
}

// Locks every advance of the person that still has something owed, in id
// order (as disburse does), so nothing moves under the figures read next.
async function lockOwedAdvances(tx, userId) {
  await tx.prepare(`
    SELECT id FROM salary_advances
    WHERE user_id = ? AND status IN ('approved', 'repaid') AND COALESCE(repaid_amount, 0) < amount
    ORDER BY id FOR UPDATE
  `).all(userId);
}

// Shop day a cycle was locked, or null. Shared by the owner cycle view and the payslip.
async function closedOnFor(db, userId, cycleStart) {
  const lockedRow = await db.prepare(`
    SELECT to_char(locked_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS at FROM pay_cycles
    WHERE user_id = ? AND cycle_start = CAST(? AS date) AND locked_at IS NOT NULL
  `).get(userId, cycleStart);
  return lockedRow ? todayStr(parseServerDate(lockedRow.at)) : null;
}

// What the owner cycle screen needs beside the figures (Task 8), read only:
//   lines                bonus, fine and correction lines (with ids, to remove);
//   closed_on            shop day the cycle was locked, else null;
//   earliest_open_start  the only month Pay and Lock accept (as /pay walks it);
//   primary_location_id  the shop a Pay defaults to (as /pay picks it);
//   shopping_total       open shopping money a Pay can take (rupees);
//   pay_end_date         the last pay day, else null;
//   km                   the rider km balance as Payroll calculate gives it, else null.
async function ownerCycleExtras(db, user, s, view) {
  const userId = Number(user.id);
  const cycleDay = numOrNull(s.cycle_start_day) || 1;
  const from = dateOrNull(s.pay_account_from);
  const lineRows = await db.prepare(`
    SELECT id, kind, amount, reason FROM pay_lines
    WHERE user_id = ? AND cycle_start = CAST(? AS date) AND kind IN ('bonus', 'fine', 'correction')
    ORDER BY created_at, id
  `).all(userId, view.cycle.start);
  const lines = lineRows.map((l) => ({ id: Number(l.id), kind: l.kind, amount: toPaise(l.amount) / 100, reason: l.reason || '' }));
  const closedOn = await closedOnFor(db, userId, view.cycle.start);
  const earliest = await earliestOpenStart(db, userId, from, cycleDay);
  const ul = await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1').get(userId);
  const shopping = await payrollShopping(db, { userId });
  const km = user.role === 'delivery_partner' ? await payrollKm(db, userId, user.name) : null;
  // Open loans, with what each has left after the locked months.
  const loanRows = await db.prepare(`
    SELECT id, amount, instalment, to_char(start_cycle, 'YYYY-MM-DD') AS start_cycle, from_advance_id, method,
           to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
    FROM staff_loans WHERE user_id = ? AND status = 'open' ORDER BY id
  `).all(userId);
  const loans = [];
  for (const l of loanRows) {
    loans.push({
      id: Number(l.id), amount: Number(l.amount), instalment: Number(l.instalment), start_cycle: l.start_cycle,
      left: (await loanLeft(db, Number(l.id))) / 100, from_advance_id: l.from_advance_id ? Number(l.from_advance_id) : null,
      created_at: l.created_at, method: l.method || null,
    });
  }
  return {
    loans,
    pay_end_date: dateOrNull(s.pay_end_date),
    lines,
    closed_on: closedOn,
    earliest_open_start: earliest,
    primary_location_id: ul ? Number(ul.location_id) : null,
    shopping_total: shopping.totalPaise / 100,
    km,
  };
}

// ─── POST /api/pay/:userId/pay ───────────────────────────────
// Pays all or part of a cycle due. Lock order: salary row (as every pay
// write), rider km lock, open shopping lines, owed advances, then the
// register; the due is worked out only after all of them are held, so a
// second tap waits here and then sees the first pay (409, due changed).
//
// Figures, in paise:
//   due      = the cycle due as the screen showed it (expected_due); checked.
//   carry    = the rider km balance when apply_km (+ shop owes the rider,
//              - the rider owes the shop), the same sign as
//              applyCarryAtPayroll and today's disburse. It is written as a
//              km_carry line with this signed amount, so it adds to due.
//   take     = open shopping money when take_shopping; it becomes an approved
//              shopping_money advance dated in this cycle, so it is given.
//   amount   = the money handed over (cash or transfer): 0 < amount <= due + carry - take.
//   due after = due + carry - take - amount (never below 0 from a Pay).
router.post('/:userId/pay', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    if (!pc.isIsoDate(b.cycle_start)) throw httpError(400, PICK_MONTH_PAY_MESSAGE);
    const amountP = parsePayPaise(b.amount);
    if (amountP === null) throw httpError(400, PAY_AMOUNT_MESSAGE);
    if (!PAY_METHODS.includes(b.method)) throw httpError(400, PAY_METHOD_MESSAGE);
    const expected = parseLineAmount(b.expected_due);
    if (expected === null) throw httpError(409, DUE_CHANGED_MESSAGE);
    const expectedP = toPaise(expected);

    let takeP = 0;
    const wantsTake = b.take_shopping !== undefined && b.take_shopping !== null;
    if (wantsTake) {
      const raw = typeof b.take_shopping === 'object' ? b.take_shopping.expected_total : undefined;
      const str = raw === undefined || raw === null || typeof raw === 'boolean' ? '' : String(raw).trim();
      if (!/^\d{1,8}(\.\d{1,2})?$/.test(str)) throw httpError(400, PM.BAD_TAKE_MESSAGE);
      takeP = toPaise(str);
    }

    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });

    const wantsKm = b.apply_km !== undefined && b.apply_km !== null;
    let expectedKmP = null;
    if (wantsKm) {
      if (user.role !== 'delivery_partner') throw httpError(400, PM.KM_RIDER_ONLY_MESSAGE);
      const raw = typeof b.apply_km === 'object' ? b.apply_km.expected_paise : undefined;
      if (raw === undefined || raw === null || typeof raw === 'boolean' || raw === '' || !Number.isInteger(Number(raw))) {
        throw httpError(409, KM_MSG.changed, { code_name: 'CHANGED' });
      }
      expectedKmP = Number(raw);
    }

    // The shop: the one picked, else the person primary shop (as disburse).
    let locationId = null;
    if (b.location_id !== undefined && b.location_id !== null && b.location_id !== '') {
      locationId = parseId(b.location_id);
      const loc = locationId ? await db.prepare('SELECT id FROM locations WHERE id = ?').get(locationId) : null;
      if (!loc) throw httpError(400, NO_SHOP_MESSAGE);
    } else {
      const ul = await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1').get(userId);
      locationId = ul ? Number(ul.location_id) : null;
    }
    // Every payment lands in the expense book as a Salary expense, so it needs a shop.
    if (!locationId) throw httpError(400, NO_SHOP_MESSAGE);

    const ownerId = req.user.id;
    const today = todayStr();
    const out = await withMoneyTx(async (tx) => {
      const { cycle, cycleDay, from } = await openAccountCycle(tx, userId, user.name, b.cycle_start, PICK_MONTH_PAY_MESSAGE);
      if (cycle.start > today) throw httpError(400, PICK_MONTH_PAY_MESSAGE);
      // Only the earliest unlocked month can be paid: a later one carries the
      // earlier month live due, so paying both would pay that due twice.
      let earliest = pc.cycleFor(from, cycleDay).start;
      while (earliest < cycle.start && await isLockedCycle(tx, userId, earliest)) earliest = pc.nextCycleStart(earliest, cycleDay);
      if (earliest !== cycle.start) throw httpError(400, PAY_EARLIEST_MESSAGE(pc.dayMonth(earliest)));

      const carryP = wantsKm ? await lockCarryForPayroll(tx, userId, expectedKmP) : 0;
      let takeLines = [];
      if (wantsTake) {
        const current = await payrollShopping(tx, { userId, forUpdate: true });
        if (current.totalPaise !== takeP) throw httpError(409, PM.STALE_TAKE_MESSAGE);
        takeLines = current.rows;
      }
      await lockOwedAdvances(tx, userId);
      const register = b.method === 'cash' ? await lockOpenRegister(tx, locationId) : null;
      if (b.method === 'cash' && !register) throw httpError(400, REGISTER_CLOSED_MESSAGE);

      const result = await pa.computeCycle(tx, userId, cycle.start);
      const dueP = toPaise(result.due);
      if (dueP !== expectedP) throw httpError(409, DUE_CHANGED_MESSAGE);
      if (amountP > dueP + carryP - takeP) throw httpError(400, PAY_AMOUNT_MESSAGE);
      // The salary expense holds the salary part only; the km part is booked
      // on the rider km settlement row (as disburse), which register close counts.
      const salaryPartP = amountP - carryP;
      if (salaryPartP <= 0) throw httpError(400, KM_PART_MESSAGE);
      const amount = amountP / 100;
      const registerId = register ? Number(register.id) : null;

      const ex = await tx.prepare(`
        INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id, register_id)
        VALUES (?, 'salary', ?, ?, ?, ?, ?, ?, ?)
      `).run(locationId, salaryPartP / 100, `Salary — ${user.name} (${pc.dayMonth(cycle.start)}–${pc.dayMonth(cycle.end)})`,
        b.method, today, ownerId, userId, registerId);
      const expenseId = Number(ex.lastInsertRowid);
      // All the cash handed over leaves the drawer (salary and km part).
      if (register) await moveSessionCash(tx, registerId, -amount);

      // Written so Payroll History keeps listing pay; its figures are for
      // reading only. advances_deducted is 0: the pay account (given lines
      // and Lock) does the cutting, not this row.
      const daysWorked = result.days.filter((d) => d.kind === 'present').length + 0.5 * (Number(result.half_days) || 0);
      const cutP = Math.max(0, toPaise(result.salary) - toPaise(result.earned));
      const sp = await tx.prepare(`
        INSERT INTO salary_payments (
          user_id, period_start, period_end, base_salary, days_worked, days_in_period,
          hours_worked, late_days, absent_days, leaves_taken, deductions,
          advances_deducted, bonus, net_amount, payment_method, payment_reference,
          status, paid_at, paid_by, notes, expense_id
        ) VALUES (?, CAST(? AS date), CAST(? AS date), ?, ?, ?, 0, 0, ?, 0, ?, 0, ?, ?, ?, '', 'paid', CURRENT_TIMESTAMP, ?, ?, ?)
      `).run(userId, cycle.start, cycle.end, result.salary, daysWorked, Number(result.stay && result.stay.days) || 0,
        Number(result.days_off) || 0, cutP / 100, result.bonus, amount, b.method, ownerId, 'Pay account', expenseId);
      const paymentId = Number(sp.lastInsertRowid);

      const line = await tx.prepare(`
        INSERT INTO pay_lines (user_id, cycle_start, kind, amount, method, expense_id, salary_payment_id, register_id, location_id, created_by)
        VALUES (?, CAST(? AS date), 'salary', ?, ?, ?, ?, ?, ?, ?)
      `).run(userId, cycle.start, amount, b.method, expenseId, paymentId, registerId, locationId, ownerId);
      const lineId = Number(line.lastInsertRowid);

      if (carryP !== 0) {
        await applyCarryAtPayroll(tx, {
          userId, locationId, actor: { id: ownerId }, carryPaise: carryP, salaryPaymentId: paymentId, registerId,
        });
        await tx.prepare(`
          INSERT INTO pay_lines (user_id, cycle_start, kind, amount, method, salary_payment_id, register_id, location_id, reason, created_by)
          VALUES (?, CAST(? AS date), 'km_carry', ?, ?, ?, ?, ?, ?, ?)
        `).run(userId, cycle.start, carryP / 100, b.method, paymentId, registerId, locationId, 'Km balance', ownerId);
      }
      let takeAdvanceId = null;
      if (takeP > 0) {
        // Dated inside the cycle being paid (today, or its last day when
        // paying an earlier month), so it is given in this cycle.
        takeAdvanceId = await staffManagement.takeShoppingFromPay(tx, {
          userId, lines: takeLines, totalPaise: takeP, paymentId, ownerId, date: cycle.end < today ? cycle.end : today,
        });
      }

      const after = await pa.computeCycle(tx, userId, cycle.start);
      const audit = {
        user_id: userId, cycle_start: cycle.start, amount, method: b.method, due_before: dueP / 100, due_after: after.due,
        km_carry: carryP / 100, shopping_taken: takeP / 100, take_advance_id: takeAdvanceId,
        expense_id: expenseId, salary_payment_id: paymentId, register_id: registerId, location_id: locationId,
      };
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_line', ?, ?, 'pay_salary_paid', NULL, ?, CURRENT_TIMESTAMP)
      `).run(lineId, ownerId, JSON.stringify(audit));
      return { pay_line_id: lineId, ...audit };
    });
    res.status(201).json({ success: true, data: out });
  } catch (err) { sendError(res, next, err); }
});

// ─── POST /api/pay/:userId/lock ──────────────────────────────
// Closes a finished cycle: freezes its figures (snapshot), carries the
// closing balance (and carried leave) into the next cycle, and marks the
// advances it counted repaid, as disburse does. The snapshot is built
// first: once an advance is repaid it has nothing owed and would drop out.
router.post('/:userId/lock', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    if (!pc.isIsoDate(b.cycle_start)) throw httpError(400, PICK_MONTH_LOCK_MESSAGE);
    if (!LEAVE_CHOICES.includes(b.leave_choice)) throw httpError(400, LEAVE_CHOICE_MESSAGE);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const ownerId = req.user.id;
    const today = todayStr();

    const out = await withMoneyTx(async (tx) => {
      const { cycle, cycleDay, from } = await openAccountCycle(tx, userId, user.name, b.cycle_start, PICK_MONTH_LOCK_MESSAGE);
      if (!(cycle.end < today)) throw httpError(400, LOCK_EARLY_MESSAGE(pc.dayMonth(cycle.end)));
      // In order: a later month locked over an open one would freeze a
      // carried figure that can still change.
      const prev = pc.cycleFor(pc.addDays(cycle.start, -1), cycleDay).start;
      if (prev >= from && !(await isLockedCycle(tx, userId, prev))) throw httpError(400, LOCK_ORDER_MESSAGE(pc.dayMonth(prev)));

      await lockOwedAdvances(tx, userId);
      const choice = b.leave_choice;
      if (choice === 'pay') {
        const preview = await pa.computeCycle(tx, userId, cycle.start, { leaveChoice: 'pay' });
        const have = await tx.prepare("SELECT 1 AS x FROM pay_lines WHERE user_id = ? AND cycle_start = CAST(? AS date) AND kind = 'leave_pay'").get(userId, cycle.start);
        if (!have && toPaise(preview.leave_pay) > 0) {
          await tx.prepare(`
            INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, created_by)
            VALUES (?, CAST(? AS date), 'leave_pay', ?, ?, ?)
          `).run(userId, cycle.start, preview.leave_pay, `Unused leave paid (${preview.unused_leave} days)`, ownerId);
        }
      }
      // With a leave_pay line present, computeCycle sums the line (no double count).
      const result = await pa.computeCycle(tx, userId, cycle.start, { leaveChoice: choice });
      const { locked: _ignored, ...figures } = result;
      // Loans: the cuts shown are written as lines (the ones the owner did not
      // already set), so the frozen month and its lines agree. The snapshot keeps
      // edited:false for default cuts written as lines here (deliberate; nothing reads it).
      await lockLoans(tx, userId);
      for (const cut of (figures.loan_cuts || [])) {
        if (cut.edited || !(toPaise(cut.amount) > 0)) continue;
        await tx.prepare(`
          INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, loan_id, created_by)
          VALUES (?, CAST(? AS date), 'loan_cut', ?, 'Loan instalment', ?, ?)
        `).run(userId, cycle.start, cut.amount, cut.loan_id, ownerId);
      }
      const carryLines = await tx.prepare("SELECT advance_ids FROM pay_lines WHERE user_id = ? AND cycle_start = CAST(? AS date) AND kind = 'carry'").all(userId, cycle.start);
      const carryIds = [];
      for (const l of carryLines) {
        let list = [];
        try { list = JSON.parse(l.advance_ids || '[]'); } catch { list = []; }
        for (const id of (Array.isArray(list) ? list : [])) carryIds.push(Number(id));
      }
      const snapshot = {
        ...figures,
        leave_choice: choice,
        counted_advance_ids: figures.given.map((g) => Number(g.id)),
        counted_advances: figures.given.map((g) => ({ id: Number(g.id), amount: g.amount })),
        carry_advance_ids: carryIds,
      };
      const leaveCarried = choice === 'carry' ? (Number(figures.unused_leave) || 0) : 0;
      await tx.prepare(`
        INSERT INTO pay_cycles (user_id, cycle_start, cycle_end, locked_at, locked_by, leave_choice, leave_carried, closing_balance, snapshot)
        VALUES (?, CAST(? AS date), CAST(? AS date), CURRENT_TIMESTAMP, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, cycle_start) DO UPDATE SET cycle_end = EXCLUDED.cycle_end, locked_at = EXCLUDED.locked_at,
          locked_by = EXCLUDED.locked_by, leave_choice = EXCLUDED.leave_choice, leave_carried = EXCLUDED.leave_carried,
          closing_balance = EXCLUDED.closing_balance, snapshot = EXCLUDED.snapshot
        WHERE pay_cycles.locked_at IS NULL
      `).run(userId, cycle.start, cycle.end, ownerId, choice, leaveCarried, figures.due, JSON.stringify(snapshot));

      // Marked repaid exactly as disburse does. Only approved or repaid
      // advances of this person; a cancelled one stays cancelled.
      const advanceIds = [...new Set([...snapshot.counted_advance_ids, ...carryIds])];
      for (const id of advanceIds) {
        await tx.prepare(`
          UPDATE salary_advances SET repaid_amount = amount, status = 'repaid'
          WHERE id = ? AND user_id = ? AND status IN ('approved', 'repaid')
        `).run(id, userId);
      }
      // A loan with nothing left after this month is paid off by its cuts.
      const repaidLoanIds = [];
      for (const cut of (figures.loan_cuts || [])) {
        if (toPaise(cut.left_after) !== 0) continue;
        const done = await tx.prepare(`
          UPDATE staff_loans SET status = 'repaid', close_how = 'cut', closed_at = CURRENT_TIMESTAMP, closed_by = ?
          WHERE id = ? AND user_id = ? AND status = 'open'
        `).run(ownerId, cut.loan_id, userId);
        if (done.changes === 0) continue;
        repaidLoanIds.push(cut.loan_id);
        await tx.prepare(`
          INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
          VALUES ('staff_loan', ?, ?, 'staff_loan_repaid', NULL, ?, CURRENT_TIMESTAMP)
        `).run(cut.loan_id, ownerId, JSON.stringify({ cycle_start: cycle.start, close_how: 'cut' }));
      }
      const audit = {
        cycle_start: cycle.start, cycle_end: cycle.end, leave_choice: choice, leave_carried: leaveCarried,
        closing_balance: figures.due, advance_ids: advanceIds,
        ...((figures.loan_cuts || []).length ? { loan_cuts: figures.loan_cuts, repaid_loan_ids: repaidLoanIds } : {}),
      };
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_cycle', ?, ?, 'pay_cycle_locked', NULL, ?, CURRENT_TIMESTAMP)
      `).run(userId, ownerId, JSON.stringify(audit));
      return { user_id: userId, ...audit };
    });
    res.json({ success: true, data: out });
  } catch (err) { sendError(res, next, err); }
});

// ─── Staff loans (staff pay PR 5, Task 2) ────────────────────
// Only the owner gives a loan, directly (money out, like an advance) or by
// turning an advance into one (no money moves). It is taken back by a
// loan_cut line in the pay month. Lock order as every pay write: salary row,
// owed advances, loan rows (id order), then the register.
const LOAN_INPUT_MESSAGE = 'Type the loan amount and a monthly cut no bigger than the loan.';
const LOAN_FIRST_MONTH_MESSAGE = 'Pick this month or next month for the first cut.';
const LOAN_LEFT_MESSAGE = (name) => `${name} has left, so a new loan can't be given.`;
const ADVANCE_LOAN_MESSAGE = 'This advance is already a loan or already taken from pay. Refresh and check.';
const inr = (x) => '₹' + Number(x).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const CUT_OVER_LEFT_MESSAGE = (left) => `Only ${inr(left)} is left on this loan. Cut that or less.`;
const CUT_OVER_DUE_MESSAGE = (max) => `Cut at most ${inr(max)} this month — the rest of this month's pay is already paid.`;
const CUT_INPUT_MESSAGE = 'Type how much to cut this month.';
const LOAN_NO_CUT_MESSAGE = 'This loan has nothing to cut this month. Refresh and check.';

// A positive amount as paise, at most MAX_AMOUNT; null if invalid.
function parseLoanPaise(v) {
  const p = parsePayPaise(v);
  return p !== null && p <= MAX_AMOUNT * 100 ? p : null;
}
// A cut: a number with at most 2 decimals, may be 0 or negative (refused
// later with the balance in the message); null if not a number.
function parseCutPaise(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const s = String(v).trim();
  if (!/^-?\d{1,8}(\.\d{1,2})?$/.test(s)) return null;
  return toPaise(s);
}

// The person for a new loan: on the account, monthly, not left. Inside the
// transaction, after the salary row lock. Returns the locked salary row.
async function loanPerson(tx, userId, name, today, afterLock) {
  const row = await lockSalaryRow(tx, userId);
  // A retried request is answered before any later check can refuse it.
  if (afterLock) { const early = await afterLock(); if (early) return { early }; }
  if (!row || !row.pay_account_from) throw httpError(400, NOT_ON_ACCOUNT_MESSAGE);
  if (row.salary_type !== 'monthly') throw httpError(400, MONTHLY_ONLY_MESSAGE);
  const end = dateOrNull(row.pay_end_date);
  if (end && end < today) throw httpError(400, LOAN_LEFT_MESSAGE(name));
  return row;
}
// The first cut month must be a real pay month start: the earliest open
// month or the one after it.
async function checkFirstMonth(tx, userId, row, first) {
  const cycleDay = numOrNull(row.cycle_start_day) || 1;
  if (!pc.isIsoDate(first) || pc.cycleFor(first, cycleDay).start !== first) throw httpError(400, LOAN_FIRST_MONTH_MESSAGE);
  const earliest = await earliestOpenStart(tx, userId, dateOrNull(row.pay_account_from), cycleDay);
  if (first !== earliest && first !== pc.nextCycleStart(earliest, cycleDay)) throw httpError(400, LOAN_FIRST_MONTH_MESSAGE);
}
const auditLoan = (tx, loanId, ownerId, action, before, after) => tx.prepare(`
  INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
  VALUES ('staff_loan', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
`).run(loanId, ownerId, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null);

// ─── POST /api/pay/:userId/loans ─────────────────────────────
router.post('/:userId/loans', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    const amountP = parseLoanPaise(b.amount);
    const instP = parseLoanPaise(b.instalment);
    if (amountP === null || instP === null || instP > amountP) throw httpError(400, LOAN_INPUT_MESSAGE);
    if (!PAY_METHODS.includes(b.method)) throw httpError(400, PAY_METHOD_MESSAGE);
    let clientRef = null;
    if (b.client_ref !== undefined && b.client_ref !== null) {
      clientRef = typeof b.client_ref === 'string' ? b.client_ref.trim() : '';
      if (!clientRef || clientRef.length > 64) throw httpError(400, LOAN_INPUT_MESSAGE);
    }
    if (!pc.isIsoDate(b.first_cycle_start)) throw httpError(400, LOAN_FIRST_MONTH_MESSAGE);

    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });

    let locationId = null;
    if (b.location_id !== undefined && b.location_id !== null && b.location_id !== '') {
      locationId = parseId(b.location_id);
      const loc = locationId ? await db.prepare('SELECT id FROM locations WHERE id = ?').get(locationId) : null;
      if (!loc) throw httpError(400, NO_SHOP_MESSAGE);
    } else {
      const ul = await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1').get(userId);
      locationId = ul ? Number(ul.location_id) : null;
    }
    if (!locationId) throw httpError(400, NO_SHOP_MESSAGE);

    const ownerId = req.user.id;
    const today = todayStr();
    const out = await withMoneyTx(async (tx) => {
      const row = await loanPerson(tx, userId, user.name, today, async () => {
        if (!clientRef) return null;
        const first = await tx.prepare('SELECT id, expense_id, register_id FROM staff_loans WHERE user_id = ? AND client_ref = ?').get(userId, clientRef);
        return first ? { loan_id: Number(first.id), expense_id: first.expense_id ? Number(first.expense_id) : null, register_id: first.register_id ? Number(first.register_id) : null, repeat: true } : null;
      });
      if (row.early) return row.early;
      if (user.left) throw httpError(400, LOAN_LEFT_MESSAGE(user.name));
      await checkFirstMonth(tx, userId, row, b.first_cycle_start);
      await lockOwedAdvances(tx, userId);
      await lockLoans(tx, userId);
      const register = b.method === 'cash' ? await lockOpenRegister(tx, locationId) : null;
      if (b.method === 'cash' && !register) throw httpError(400, REGISTER_CLOSED_MESSAGE);
      const registerId = register ? Number(register.id) : null;
      const amount = amountP / 100;

      const ex = await tx.prepare(`
        INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id, register_id)
        VALUES (?, 'salary', ?, ?, ?, ?, ?, ?, ?)
      `).run(locationId, amount, `Loan — ${user.name}`, b.method, today, ownerId, userId, registerId);
      const expenseId = Number(ex.lastInsertRowid);
      if (register) await moveSessionCash(tx, registerId, -amount);
      const ln = await tx.prepare(`
        INSERT INTO staff_loans (user_id, amount, instalment, start_cycle, method, expense_id, register_id, location_id, created_by, client_ref)
        VALUES (?, ?, ?, CAST(? AS date), ?, ?, ?, ?, ?, ?)
      `).run(userId, amount, instP / 100, b.first_cycle_start, b.method, expenseId, registerId, locationId, ownerId, clientRef);
      const loanId = Number(ln.lastInsertRowid);
      await auditLoan(tx, loanId, ownerId, 'staff_loan_given', null, {
        user_id: userId, amount, instalment: instP / 100, start_cycle: b.first_cycle_start, method: b.method,
        expense_id: expenseId, register_id: registerId, location_id: locationId,
      });
      return { loan_id: loanId, expense_id: expenseId, register_id: registerId };
    });
    if (out.repeat) return res.status(200).json({ success: true, data: out });
    res.status(201).json({ success: true, data: out });
  } catch (err) { sendError(res, next, err); }
});

// ─── POST /api/pay/:userId/loans/from-advance ────────────────
// Turns what is still owed on an advance into a loan. No money moves.
router.post('/:userId/loans/from-advance', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    const advanceId = parseId(b.advance_id);
    if (!advanceId) throw httpError(409, ADVANCE_LOAN_MESSAGE);
    const instP = parseLoanPaise(b.instalment);
    if (instP === null) throw httpError(400, LOAN_INPUT_MESSAGE);
    if (!pc.isIsoDate(b.first_cycle_start)) throw httpError(400, LOAN_FIRST_MONTH_MESSAGE);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId, { allowLeft: true }) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    if (user.left) throw httpError(400, LOAN_LEFT_MESSAGE(user.name));
    const ownerId = req.user.id;
    const today = todayStr();

    const out = await withMoneyTx(async (tx) => {
      const row = await loanPerson(tx, userId, user.name, today);
      await checkFirstMonth(tx, userId, row, b.first_cycle_start);
      await lockOwedAdvances(tx, userId);
      const adv = await tx.prepare('SELECT id, amount, repaid_amount, status, loan_id FROM salary_advances WHERE id = ? AND user_id = ? FOR UPDATE').get(advanceId, userId);
      await lockLoans(tx, userId);
      if (!adv || adv.loan_id) throw httpError(409, ADVANCE_LOAN_MESSAGE);
      // Listed in a locked month or an opening carry line: frozen there.
      const cycles = await tx.prepare('SELECT snapshot FROM pay_cycles WHERE user_id = ? AND locked_at IS NOT NULL').all(userId);
      const carries = await tx.prepare("SELECT advance_ids FROM pay_lines WHERE user_id = ? AND kind = 'carry'").all(userId);
      const listed = new Set();
      const read = (text) => { try { return JSON.parse(text || '{}'); } catch { return {}; } };
      for (const r of cycles) {
        const snap = read(r.snapshot);
        for (const id of [].concat(snap.counted_advance_ids || [], snap.carry_advance_ids || [])) listed.add(Number(id));
      }
      for (const l of carries) {
        let list = [];
        try { list = JSON.parse(l.advance_ids || '[]'); } catch { list = []; }
        for (const id of (Array.isArray(list) ? list : [])) listed.add(Number(id));
      }
      if (listed.has(advanceId)) throw httpError(409, LOCKED_MESSAGE);
      const owedP = toPaise(adv.amount) - toPaise(adv.repaid_amount);
      if (!['approved', 'repaid'].includes(adv.status) || owedP <= 0) throw httpError(409, ADVANCE_LOAN_MESSAGE);
      if (instP > owedP) throw httpError(400, LOAN_INPUT_MESSAGE);

      const ln = await tx.prepare(`
        INSERT INTO staff_loans (user_id, amount, instalment, start_cycle, from_advance_id, created_by)
        VALUES (?, ?, ?, CAST(? AS date), ?, ?)
      `).run(userId, owedP / 100, instP / 100, b.first_cycle_start, advanceId, ownerId);
      const loanId = Number(ln.lastInsertRowid);
      await tx.prepare("UPDATE salary_advances SET loan_id = ?, status = 'repaid', repaid_amount = amount WHERE id = ?").run(loanId, advanceId);
      await auditLoan(tx, loanId, ownerId, 'staff_loan_from_advance', { advance_id: advanceId, status: adv.status, repaid_amount: Number(adv.repaid_amount) }, {
        user_id: userId, amount: owedP / 100, instalment: instP / 100, start_cycle: b.first_cycle_start, advance_id: advanceId,
      });
      return { loan_id: loanId, amount: owedP / 100 };
    });
    res.status(201).json({ success: true, data: out });
  } catch (err) { sendError(res, next, err); }
});

// ─── PUT /api/pay/loans/:loanId/cut ──────────────────────────
// Sets this loan cut for the earliest open month (0 skips it). The pure
// calculation does not clamp an explicit cut, so the limits are held here:
// not below 0, not above what is left, and not so much that Due goes below 0.
router.put('/loans/:loanId/cut', authorize('owner'), async (req, res, next) => {
  try {
    const loanId = parseId(req.params.loanId);
    const b = req.body || {};
    if (!pc.isIsoDate(b.cycle_start)) throw httpError(400, PICK_MONTH_PAY_MESSAGE);
    const cutP = parseCutPaise(b.amount);
    if (cutP === null) throw httpError(400, CUT_INPUT_MESSAGE);
    const expected = parseLineAmount(b.expected_due);
    if (expected === null) throw httpError(409, DUE_CHANGED_MESSAGE);
    const db = await getDb();
    const first = loanId ? await db.prepare('SELECT user_id FROM staff_loans WHERE id = ?').get(loanId) : null;
    if (!first) return res.status(404).json({ success: false, message: LOAN_NO_CUT_MESSAGE });
    const userId = Number(first.user_id);
    const user = await loadStaff(db, userId, { allowLeft: true });
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const ownerId = req.user.id;

    const out = await withMoneyTx(async (tx) => {
      const { cycle, cycleDay, from } = await openAccountCycle(tx, userId, user.name, b.cycle_start, PICK_MONTH_PAY_MESSAGE);
      let earliest = pc.cycleFor(from, cycleDay).start;
      while (earliest < cycle.start && await isLockedCycle(tx, userId, earliest)) earliest = pc.nextCycleStart(earliest, cycleDay);
      if (earliest !== cycle.start || cycle.start > todayStr()) throw httpError(400, PAY_EARLIEST_MESSAGE(pc.dayMonth(earliest)));
      await lockOwedAdvances(tx, userId);
      await lockLoans(tx, userId);
      const loan = await tx.prepare("SELECT id FROM staff_loans WHERE id = ? AND user_id = ? AND status = 'open'").get(loanId, userId);
      if (!loan) throw httpError(409, LOAN_NO_CUT_MESSAGE);

      const result = await pa.computeCycle(tx, userId, cycle.start);
      const entry = (result.loan_cuts || []).find((x) => Number(x.loan_id) === loanId);
      if (!entry) throw httpError(409, LOAN_NO_CUT_MESSAGE);
      const leftP = toPaise(entry.left_before);
      if (cutP < 0) throw httpError(400, CUT_INPUT_MESSAGE);
      if (cutP > leftP) throw httpError(400, CUT_OVER_LEFT_MESSAGE(leftP / 100));
      const dueP = toPaise(result.due);
      if (dueP !== toPaise(expected)) throw httpError(409, DUE_CHANGED_MESSAGE);
      const oldP = toPaise(entry.amount);
      const maxP = oldP + Math.max(0, dueP);
      if (cutP > maxP) throw httpError(400, CUT_OVER_DUE_MESSAGE(maxP / 100));

      await tx.prepare("DELETE FROM pay_lines WHERE user_id = ? AND cycle_start = CAST(? AS date) AND kind = 'loan_cut' AND loan_id = ?").run(userId, cycle.start, loanId);
      await tx.prepare(`
        INSERT INTO pay_lines (user_id, cycle_start, kind, amount, reason, loan_id, created_by)
        VALUES (?, CAST(? AS date), 'loan_cut', ?, 'Loan instalment', ?, ?)
      `).run(userId, cycle.start, cutP / 100, loanId, ownerId);
      const after = await pa.computeCycle(tx, userId, cycle.start);
      await auditLoan(tx, loanId, ownerId, 'staff_loan_cut_set', { cycle_start: cycle.start, cut: oldP / 100, edited: !!entry.edited }, {
        cycle_start: cycle.start, cut: cutP / 100, due_before: dueP / 100, due_after: after.due,
      });
      return { loan_id: loanId, cycle_start: cycle.start, amount: cutP / 100, due_after: after.due };
    });
    res.json({ success: true, data: out });
  } catch (err) { sendError(res, next, err); }
});

// ─── POST /api/pay/loans/:loanId/close ───────────────────────
// Closes an open loan for everything left after the locked months, in one go:
// Collected (money back in, a Salary expense with is_return = 1, the register
// if cash) or Written off (a reason, no money moves). Locked months and their
// loan_cut lines never change; the loan own cut lines in open months go.
const LOAN_CLOSED_MESSAGE = 'This loan is already closed. Refresh to see it.';
const LOAN_CHANGED_MESSAGE = 'The loan changed since you opened it. Check what is left and try again.';
const WRITE_OFF_REASON_MESSAGE = 'Type why this loan is written off.';
const LOAN_CLOSE_HOW_MESSAGE = 'Pick Collected or Written off.';
router.post('/loans/:loanId/close', authorize('owner'), async (req, res, next) => {
  try {
    const loanId = parseId(req.params.loanId);
    const b = req.body || {};
    const db = await getDb();
    const first = loanId ? await db.prepare('SELECT user_id FROM staff_loans WHERE id = ?').get(loanId) : null;
    if (!first) return res.status(404).json({ success: false, message: LOAN_CLOSED_MESSAGE });
    const userId = Number(first.user_id);
    const user = await loadStaff(db, userId, { allowLeft: true });
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const ownerId = req.user.id;
    const expectedP = (() => { const n = parseLineAmount(b.expected_left); return n === null || n < 0 ? null : toPaise(n); })();

    const out = await withMoneyTx(async (tx) => {
      await lockSalaryRow(tx, userId);
      await tx.prepare('SELECT id FROM staff_loans WHERE id = ? FOR UPDATE').get(loanId);
      const loan = await tx.prepare('SELECT id, user_id, status, location_id FROM staff_loans WHERE id = ?').get(loanId);
      if (!loan || loan.status !== 'open') throw httpError(409, LOAN_CLOSED_MESSAGE);
      if (b.how !== 'collected' && b.how !== 'written_off') throw httpError(400, LOAN_CLOSE_HOW_MESSAGE);
      const leftP = await loanLeft(tx, loanId);
      if (expectedP === null || expectedP !== leftP) throw httpError(409, LOAN_CHANGED_MESSAGE);

      // Nothing left (every cut was locked): it is already paid. No expense, no drawer move.
      if (b.how === 'collected' && leftP === 0) {
        await tx.prepare(`
          UPDATE staff_loans SET status = 'repaid', close_how = 'cut', close_amount = 0, closed_at = CURRENT_TIMESTAMP, closed_by = ?
          WHERE id = ?
        `).run(ownerId, loanId);
        await auditLoan(tx, loanId, ownerId, 'staff_loan_repaid', { status: 'open', left: 0 }, { status: 'repaid', close_how: 'cut', amount: 0 });
        return { loan_id: loanId, how: 'collected', amount: 0, expense_id: null };
      }

      let reason = null;
      let method = null;
      let locationId = null;
      if (b.how === 'written_off') {
        reason = typeof b.reason === 'string' ? b.reason.trim() : '';
        if (!reason || reason.length > 200) throw httpError(400, WRITE_OFF_REASON_MESSAGE);
      } else {
        if (!PAY_METHODS.includes(b.method)) throw httpError(400, PAY_METHOD_MESSAGE);
        method = b.method;
        if (b.location_id !== undefined && b.location_id !== null && b.location_id !== '') {
          locationId = parseId(b.location_id);
          const loc = locationId ? await tx.prepare('SELECT id FROM locations WHERE id = ?').get(locationId) : null;
          if (!loc) throw httpError(400, NO_SHOP_MESSAGE);
        } else {
          const ul = await tx.prepare('SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1').get(userId);
          locationId = ul ? Number(ul.location_id) : null;
        }
        if (!locationId) throw httpError(400, NO_SHOP_MESSAGE);
      }
      const register = method === 'cash' ? await lockOpenRegister(tx, locationId) : null;
      if (method === 'cash' && !register) throw httpError(400, REGISTER_CLOSED_MESSAGE);
      const registerId = register ? Number(register.id) : null;
      const left = leftP / 100;

      // This loan own cut lines in open months go; locked months keep theirs.
      await tx.prepare(`
        DELETE FROM pay_lines WHERE user_id = ? AND loan_id = ? AND kind = 'loan_cut'
          AND NOT EXISTS (SELECT 1 FROM pay_cycles c WHERE c.user_id = pay_lines.user_id AND c.cycle_start = pay_lines.cycle_start AND c.locked_at IS NOT NULL)
      `).run(userId, loanId);

      let expenseId = null;
      if (b.how === 'collected') {
        const ex = await tx.prepare(`
          INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id, register_id, is_return)
          VALUES (?, 'salary', ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(locationId, left, `Loan paid back — ${user.name}`, method, todayStr(), ownerId, userId, registerId);
        expenseId = Number(ex.lastInsertRowid);
        if (register) await moveSessionCash(tx, registerId, left);
        await tx.prepare(`
          UPDATE staff_loans SET status = 'repaid', close_how = 'collected', close_amount = ?, close_expense_id = ?, closed_at = CURRENT_TIMESTAMP, closed_by = ?
          WHERE id = ?
        `).run(left, expenseId, ownerId, loanId);
      } else {
        await tx.prepare(`
          UPDATE staff_loans SET status = 'written_off', close_how = 'written_off', close_amount = ?, close_reason = ?, closed_at = CURRENT_TIMESTAMP, closed_by = ?
          WHERE id = ?
        `).run(left, reason, ownerId, loanId);
      }
      await auditLoan(tx, loanId, ownerId, b.how === 'collected' ? 'staff_loan_collected' : 'staff_loan_written_off', { status: 'open', left }, {
        status: b.how === 'collected' ? 'repaid' : 'written_off', amount: left, method, location_id: locationId, register_id: registerId, expense_id: expenseId, reason,
      });
      return { loan_id: loanId, how: b.how, amount: left, expense_id: expenseId };
    });
    res.json({ success: true, data: out });
  } catch (err) { sendError(res, next, err); }
});

module.exports = router;
module.exports.MESSAGES = {
  CARD_INPUT_MESSAGE, MONTHLY_ONLY_MESSAGE, START_FROM_MESSAGE, ALREADY_ON_MESSAGE,
  CYCLE_DAY_LOCKED_MESSAGE, AFTER_LAST_PAID_MESSAGE, LOCKED_MESSAGE, BEFORE_ACCOUNT_MESSAGE, NOT_ON_ACCOUNT_MESSAGE,
  LINE_INPUT_MESSAGE, PICK_MONTH_VIEW_MESSAGE, PICK_MONTH_ADD_MESSAGE, LINE_GONE_MESSAGE, LINE_KIND_MESSAGE,
  DUE_CHANGED_MESSAGE, PAY_AMOUNT_MESSAGE, LOCK_EARLY_MESSAGE, LOCK_ORDER_MESSAGE, PICK_MONTH_PAY_MESSAGE,
  PICK_MONTH_LOCK_MESSAGE, PAY_METHOD_MESSAGE, LEAVE_CHOICE_MESSAGE, NO_SHOP_MESSAGE, KM_PART_MESSAGE, PAY_EARLIEST_MESSAGE,
  LOAN_INPUT_MESSAGE, LOAN_FIRST_MONTH_MESSAGE, LOAN_LEFT_MESSAGE, ADVANCE_LOAN_MESSAGE, CUT_OVER_LEFT_MESSAGE, CUT_OVER_DUE_MESSAGE,
  CUT_INPUT_MESSAGE, LOAN_NO_CUT_MESSAGE, LOAN_CLOSED_MESSAGE, LOAN_CHANGED_MESSAGE, WRITE_OFF_REASON_MESSAGE,
};
