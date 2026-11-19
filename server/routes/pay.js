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
const { todayStr } = require('../utils/time');
const pc = require('../utils/pay-cycle');

const router = express.Router();
router.use(authenticate);

const CARD_INPUT_MESSAGE = 'Check the highlighted box and try again.';
const MONTHLY_ONLY_MESSAGE = 'Only monthly salaries can use the pay account.';
const START_FROM_MESSAGE = 'Pick the first day of a pay month that has already started.';
const ALREADY_ON_MESSAGE = (name) => `${name} is already on the pay account.`;
const CYCLE_DAY_LOCKED_MESSAGE = "The pay month start day can't change once someone is on the pay account.";
const AFTER_LAST_PAID_MESSAGE = (dm) => `Pick a pay month after the last salary paid (${dm}).`;
const PERSON_MESSAGE = 'This person was not found. Go back and pick them again.';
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
  return res.status(status).json(body);
}
const badBox = (field) => httpError(400, CARD_INPUT_MESSAGE, { field });

// ─── Salary card ─────────────────────────────────────────────

// The card as the app sees it. Works on rows from either DB layer (the pool
// returns NUMERIC as strings, withMoneyTx as numbers).
function shapeCard(user, s, today = todayStr()) {
  const cycleDay = s ? (numOrNull(s.cycle_start_day) || 1) : 1;
  const payday = s ? numOrNull(s.payday) : null;
  const cycle = pc.cycleFor(today, cycleDay);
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

async function loadStaff(db, userId) {
  // Active staff only, as POST /staff/salaries.
  const u = await db.prepare('SELECT id, name, role, is_active FROM users WHERE id = ? AND is_active = 1').get(userId);
  if (!u || NOT_STAFF_ROLES.includes(u.role)) return null;
  return u;
}

// ─── GET /api/pay/card/:userId ───────────────────────────────
router.get('/card/:userId', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId) : null;
    if (!user) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const s = await db.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1').get(userId);
    res.json({ success: true, data: shapeCard(user, s) });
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
      }

      const set = { ...input.set };
      const history = [];
      if (input.monthlySalary !== null) {
        const newSalary = input.monthlySalary;
        if (alreadyOn) {
          // On the account: a change applies from the next cycle (spec §7.1).
          const from = pc.nextCycleStart(pc.cycleFor(today, cycleDay).start, cycleDay);
          const pendingSame = before.next_monthly_salary === newSalary && before.next_salary_from === from;
          const noChange = before.next_monthly_salary === null && before.monthly_salary === newSalary;
          if (!pendingSame && !noChange) {
            set.next_monthly_salary = newSalary;
            set.next_salary_from = from;
            history.push([before.next_monthly_salary ?? before.monthly_salary, newSalary, `From ${pc.dayMonth(from)}`]);
          }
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
      const after = shapeCard(user, afterRow, today);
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
const pa = require('../utils/pay-account');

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

// ─── GET /api/pay/people ─────────────────────────────────────
router.get('/people', authorize('owner'), async (req, res, next) => {
  try {
    const db = await getDb();
    const today = todayStr();
    const rows = await db.prepare(`
      SELECT u.id, u.name, u.role, s.salary_type, s.cycle_start_day, s.payday, s.pay_account_from
      FROM users u
      JOIN employee_salaries s ON s.id = (SELECT MIN(id) FROM employee_salaries WHERE user_id = u.id)
      WHERE u.is_active = 1 AND u.role NOT IN ('owner', 'customer')
      ORDER BY u.name, u.id
    `).all();
    const seen = new Set();
    const data = [];
    for (const r of rows) {
      if (seen.has(Number(r.id))) continue; // one row per person even if salary rows repeat
      seen.add(Number(r.id));
      const cycleDay = numOrNull(r.cycle_start_day) || 1;
      const cycle = pc.cycleFor(today, cycleDay);
      const item = {
        user_id: Number(r.id), name: r.name, role: r.role, on_account: !!r.pay_account_from,
        salary_type: r.salary_type, cycle, payday: pc.paydayFor(cycle, numOrNull(r.payday), cycleDay),
      };
      if (r.pay_account_from) {
        try {
          const result = await pa.computeCycle(db, Number(r.id), cycle.start);
          item.due = result.due;
          item.locked = !!result.locked;
        } catch (e) {
          console.error(`pay people: could not work out ${r.id}: ${e.message}`);
          item.due = null;
          item.locked = false;
          item.error = true;
        }
      }
      data.push(item);
    }
    res.json({ success: true, data });
  } catch (err) { sendError(res, next, err); }
});

// ─── GET /api/pay/:userId/cycle ──────────────────────────────
router.get('/:userId/cycle', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId) : null;
    const s = user ? await db.prepare('SELECT * FROM employee_salaries WHERE user_id = ? ORDER BY id LIMIT 1').get(userId) : null;
    if (!user || !s) return res.status(404).json({ success: false, message: PERSON_MESSAGE });
    const from = dateOrNull(s.pay_account_from);
    if (!from) throw httpError(400, NOT_ON_ACCOUNT_MESSAGE);
    const cycleDay = numOrNull(s.cycle_start_day) || 1;
    const today = todayStr();
    let date = today;
    if (req.query.start !== undefined && req.query.start !== '') {
      if (!pc.isIsoDate(String(req.query.start))) throw httpError(400, PICK_MONTH_VIEW_MESSAGE);
      date = String(req.query.start);
    }
    const cycle = pc.cycleFor(date, cycleDay);
    if (cycle.start < from) throw httpError(400, BEFORE_ACCOUNT_MESSAGE(user.name));
    const result = await pa.computeCycle(db, userId, cycle.start);
    const prev = pc.cycleFor(pc.addDays(cycle.start, -1), cycleDay).start;
    res.json({
      success: true,
      data: {
        person: { id: Number(user.id), name: user.name, role: user.role },
        cycle, locked: !!result.locked,
        payday: pc.paydayFor(cycle, numOrNull(s.payday), cycleDay),
        result,
        prev_start: prev >= from ? prev : null,
        next_start: pc.nextCycleStart(cycle.start, cycleDay),
        can_lock: cycle.end < today && !result.locked,
      },
    });
  } catch (err) { sendError(res, next, err); }
});

// ─── PUT /api/pay/:userId/marks ──────────────────────────────
router.put('/:userId/marks', authorize('owner'), async (req, res, next) => {
  try {
    const userId = parseId(req.params.userId);
    const b = req.body || {};
    if (!pc.isIsoDate(b.date) || !(b.mark === null || MARKS.includes(b.mark))) throw httpError(400, MARK_INPUT_MESSAGE);
    const db = await getDb();
    const user = userId ? await loadStaff(db, userId) : null;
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
    const user = userId ? await loadStaff(db, userId) : null;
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

module.exports = router;
module.exports.MESSAGES = {
  CARD_INPUT_MESSAGE, MONTHLY_ONLY_MESSAGE, START_FROM_MESSAGE, ALREADY_ON_MESSAGE,
  CYCLE_DAY_LOCKED_MESSAGE, AFTER_LAST_PAID_MESSAGE, LOCKED_MESSAGE, BEFORE_ACCOUNT_MESSAGE, NOT_ON_ACCOUNT_MESSAGE,
  LINE_INPUT_MESSAGE, PICK_MONTH_VIEW_MESSAGE, PICK_MONTH_ADD_MESSAGE, LINE_GONE_MESSAGE, LINE_KIND_MESSAGE,
};
