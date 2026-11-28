// Staff pay account: the calculation (PR 4, plan
// docs/superpowers/plans/2026-11-19-pay-account.md Task 2; spec
// 2026-11-16-staff-pay-account-design.md §7.2 and §13).
//
// computeCycleFromData(input) is pure: it works out one pay cycle from data
// already loaded. loadCycle(db, ...) builds that input from the database, and
// computeCycle(db, ...) returns a locked cycle frozen snapshot or a fresh
// calculation. Works with either async DB handle (getDb() or a withMoneyTx tx).
//
// Money is worked in paise (integers) and returned as rupees with 2 decimals.
// Day-based amounts are rounded once: round(salary_paise x days / 30), never
// a per-day rate times days (keeps 5000 x 13 days at 2166.67, spec §13.10).
const pc = require('./pay-cycle');
const { findPartialDays } = require('./shift-work');
const { todayStr } = require('./time');
const { loanStateForCycle, loadLoans } = require('./staff-loans');

const toPaise = (n) => Math.round((Number(n) || 0) * 100);
const rupees = (p) => Math.round(p) / 100;
const dayPaise = (salaryPaise, days) => Math.round((salaryPaise * days) / 30);
const dateStr = (v) => (v ? String(v).slice(0, 10) : null);
const sumPaise = (rows) => rows.reduce((s, r) => s + toPaise(r.amount), 0);

const LEAVE_CHOICES = ['lapse', 'carry', 'pay'];

function advanceLabel(a) {
  let base = 'Advance';
  if (a.source === 'old_expense') base = 'Paid earlier as an expense';
  else if (a.source === 'shopping_money') base = 'Shopping money taken from pay';
  return a.given_by_name ? `${base}, given by ${a.given_by_name}` : base;
}

// Salary in effect for the pay month starting on `start` (final review C1):
// the latest salary step on or before it. With no such step (rows from
// before steps), the old rule: next_monthly_salary once next_salary_from is
// on or before the start, else monthly_salary.
function salaryAt(card, start) {
  let best = null;
  for (const st of (Array.isArray(card.salary_steps) ? card.salary_steps : [])) {
    const f = dateStr(st.from_date);
    if (f && f <= start && (!best || f > best.from)) best = { from: f, salary: Number(st.monthly_salary) || 0 };
  }
  if (best) return best.salary;
  const from = dateStr(card.next_salary_from);
  if (card.next_monthly_salary != null && from && from <= start) return Number(card.next_monthly_salary);
  return Number(card.monthly_salary) || 0;
}
const cycleSalary = (card, cycle) => salaryAt(card, cycle.start);

async function loadSalarySteps(db, userId) {
  return db.prepare(`
    SELECT to_char(from_date, 'YYYY-MM-DD') AS from_date, monthly_salary FROM pay_salary_steps
    WHERE user_id = ? ORDER BY from_date
  `).all(userId);
}

// A salary change on the card for someone on the account (spec 7.1): it
// applies from the next pay month, as a step. Typing the salary already in
// effect for that month changes nothing. Call inside a transaction holding
// the salary row lock; `row` is that employee_salaries row.
// Returns { changed, from }.
async function applySalaryChange(tx, { userId, row, newSalary, today = todayStr(), ownerId }) {
  const cycleDay = Number(row.cycle_start_day) || 1;
  const from = pc.nextCycleStart(pc.cycleFor(today, cycleDay).start, cycleDay);
  const steps = await loadSalarySteps(tx, userId);
  const legacyFrom = dateStr(row.next_salary_from);
  const inEffect = salaryAt({
    monthly_salary: row.monthly_salary, next_monthly_salary: row.next_monthly_salary, next_salary_from: legacyFrom, salary_steps: steps,
  }, from);
  if (toPaise(inEffect) === toPaise(newSalary)) return { changed: false, from };
  // A change saved before steps lives only in next_*: keep it as a step so
  // writing this one does not bring back the older salary for its month.
  if (row.next_monthly_salary != null && legacyFrom && !steps.some((st) => dateStr(st.from_date) === legacyFrom)) {
    await tx.prepare(`
      INSERT INTO pay_salary_steps (user_id, from_date, monthly_salary, created_by)
      VALUES (?, CAST(? AS date), ?, ?) ON CONFLICT (user_id, from_date) DO NOTHING
    `).run(userId, legacyFrom, Number(row.next_monthly_salary), ownerId);
  }
  await tx.prepare(`
    INSERT INTO pay_salary_steps (user_id, from_date, monthly_salary, created_by)
    VALUES (?, CAST(? AS date), ?, ?)
    ON CONFLICT (user_id, from_date) DO UPDATE SET monthly_salary = EXCLUDED.monthly_salary,
      created_by = EXCLUDED.created_by, created_at = NOW()
  `).run(userId, from, newSalary, ownerId);
  // next_* keep the latest step, for anything still reading them.
  const latest = await tx.prepare(`
    SELECT to_char(from_date, 'YYYY-MM-DD') AS from_date, monthly_salary FROM pay_salary_steps
    WHERE user_id = ? ORDER BY from_date DESC LIMIT 1
  `).get(userId);
  await tx.prepare(`
    UPDATE employee_salaries SET next_monthly_salary = ?, next_salary_from = CAST(? AS date), updated_by = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(Number(latest.monthly_salary), latest.from_date, ownerId, row.id);
  await tx.prepare(`
    INSERT INTO salary_history (user_id, old_salary, new_salary, salary_type, reason, changed_by)
    VALUES (?, ?, ?, 'monthly', ?, ?)
  `).run(userId, inEffect, newSalary, `From ${pc.dayMonth(from)}`, ownerId);
  return { changed: true, from };
}

function computeCycleFromData(input) {
  const { card, cycle, today } = input;
  const leaveChoice = LEAVE_CHOICES.includes(input.leaveChoice) ? input.leaveChoice : 'lapse';
  const salary = cycleSalary(card, cycle);
  const salaryP = toPaise(salary);

  // The stay: the cycle clipped to pay_start_date / pay_end_date.
  const payStart = dateStr(card.pay_start_date);
  const payEnd = dateStr(card.pay_end_date);
  const stayFrom = payStart && payStart > cycle.start ? payStart : cycle.start;
  const stayTo = payEnd && payEnd < cycle.end ? payEnd : cycle.end;
  const stayDays = stayFrom <= stayTo ? pc.daysBetween(stayFrom, stayTo) : 0;
  const full = stayFrom === cycle.start && stayTo === cycle.end;

  const present = new Set((input.presentDates || []).map(dateStr));
  const partial = new Set((input.partialDates || []).map(dateStr));
  const marks = input.marks || {};

  // Day by day. A mark wins; then attendance; then future; else off.
  const days = [];
  let presentAll = 0; let presentToDate = 0; // present + future, present up to today
  let offAll = 0; let offToDate = 0;
  let halfAll = 0; let halfToDate = 0;
  let stayToDate = 0;
  for (let d = cycle.start; d <= cycle.end; d = pc.addDays(d, 1)) {
    const mark = marks[d] || null;
    let kind;
    if (d < stayFrom || d > stayTo) kind = 'outside';
    else if (mark === 'present') kind = 'present';
    else if (mark === 'half') kind = 'half';
    else if (mark === 'leave' || mark === 'absent') kind = 'off';
    else if (present.has(d)) kind = 'present';
    // Today with no attendance and no mark is not over yet: "not yet", not off.
    else if (d >= today) kind = 'future';
    else kind = 'off';
    days.push({ date: d, kind, marked: mark, partial_candidate: partial.has(d) });

    if (kind === 'outside') continue;
    // Days so far: before today, plus today once it has attendance or a mark.
    const soFar = d < today || (d === today && kind !== 'future');
    if (soFar) stayToDate += 1;
    if (kind === 'present' || kind === 'future') { presentAll += 1; if (soFar && kind === 'present') presentToDate += 1; }
    else if (kind === 'half') { halfAll += 1; if (soFar) halfToDate += 1; }
    else if (kind === 'off') { offAll += 1; if (soFar) offToDate += 1; }
  }

  const leaveCarriedIn = Number(input.leaveCarriedIn) || 0;
  const paidLeaveAvailable = full ? (Number(card.paid_leaves_per_month) || 0) + leaveCarriedIn : 0;

  let daysCut; let earnedP; let earnedToDateP; let unusedLeave = 0;
  if (full) {
    // Full stay (§13.7): salary minus the days cut; never below 0.
    daysCut = Math.max(0, offAll - paidLeaveAvailable) + 0.5 * halfAll;
    earnedP = Math.max(0, salaryP - dayPaise(salaryP, daysCut));
    const cutToDate = Math.max(0, offToDate - paidLeaveAvailable) + 0.5 * halfToDate;
    earnedToDateP = Math.min(earnedP, Math.max(0, dayPaise(salaryP, stayToDate - cutToDate)));
    unusedLeave = Math.max(0, paidLeaveAvailable - offAll);
  } else {
    // Partial stay (§13.10): paid per day, no paid leaves, every day off unpaid.
    daysCut = offAll + 0.5 * halfAll;
    earnedP = dayPaise(salaryP, presentAll + 0.5 * halfAll);
    earnedToDateP = dayPaise(salaryP, presentToDate + 0.5 * halfToDate);
  }

  // Once the stay is over, everything earned is earned so far.
  if (stayDays > 0 && today >= stayTo) earnedToDateP = earnedP;

  const lines = input.lines || [];
  const ofKind = (k) => lines.filter((l) => l.kind === k);
  const bonusP = sumPaise(ofKind('bonus'));
  // Fine lines are stored negative (signed as they add to Due); shown positive.
  const fineP = ofKind('fine').reduce((s, l) => s + Math.abs(toPaise(l.amount)), 0);
  const correctionsP = sumPaise(ofKind('correction'));
  const carriedP = toPaise(input.carriedIn) + sumPaise(ofKind('carry'));
  const kmP = sumPaise(ofKind('km_carry'));
  // A leave_pay line (written at Lock) is the leave pay; otherwise preview it from the choice.
  const leavePayLines = ofKind('leave_pay');
  const leavePayP = leavePayLines.length
    ? sumPaise(leavePayLines)
    : (leaveChoice === 'pay' ? dayPaise(salaryP, unusedLeave) : 0);

  const given = (input.advances || []).map((a) => ({
    id: a.id, date: dateStr(a.date), amount: rupees(toPaise(a.amount)), label: advanceLabel(a), source: a.source || null,
  }));
  const givenP = (input.advances || []).reduce((s, a) => s + toPaise(a.amount), 0);
  const paid = ofKind('salary').map((l) => ({
    id: l.id, amount: rupees(toPaise(l.amount)), method: l.method || null, created_at: l.created_at || null,
  }));
  const paidP = sumPaise(ofKind('salary'));

  const dueBeforeLoansP = earnedP + bonusP - fineP + correctionsP + carriedP + leavePayP + kmP - givenP - paidP;

  // Loan cuts (staff loans): per loan in id order. A normal month cuts
  // min(instalment, left, what Due allows); the final month cuts as much as Due allows, up to
  // what is left. An explicit cut (including 0) wins.
  const finalMonth = !!(payEnd && payEnd >= cycle.start && payEnd <= cycle.end);
  const loanCuts = [];
  let cutsP = 0;
  for (const ln of (input.loans || [])) {
    const leftP = toPaise(ln.left_before);
    let cutP;
    const edited = ln.explicit_cut != null;
    if (edited) cutP = toPaise(ln.explicit_cut);
    else if (finalMonth) cutP = Math.min(leftP, Math.max(0, dueBeforeLoansP - cutsP));
    else cutP = Math.min(toPaise(ln.instalment), leftP, Math.max(0, dueBeforeLoansP - cutsP));
    cutsP += cutP;
    loanCuts.push({ loan_id: Number(ln.id), amount: rupees(cutP), left_before: rupees(leftP), left_after: rupees(Math.max(0, leftP - cutP)), edited });
  }
  const dueP = dueBeforeLoansP - cutsP;

  return {
    salary: rupees(salaryP),
    day_rate: rupees(Math.round(salaryP / 30)),
    stay: { from: stayFrom, to: stayTo, full, days: stayDays },
    days,
    days_off: offAll,
    half_days: halfAll,
    paid_leave_available: paidLeaveAvailable,
    days_cut: daysCut,
    earned: rupees(earnedP),
    earned_to_date: rupees(earnedToDateP),
    unused_leave: unusedLeave,
    leave_pay: rupees(leavePayP),
    bonus: rupees(bonusP),
    fine: rupees(fineP),
    corrections: rupees(correctionsP),
    carried: rupees(carriedP),
    km_carry: rupees(kmP),
    given,
    given_total: rupees(givenP),
    paid,
    paid_total: rupees(paidP),
    loan_cuts: loanCuts,
    loan_cut_total: rupees(cutsP),
    final_month: finalMonth,
    due: rupees(dueP),
    leave_carried_out: leaveChoice === 'carry' ? unusedLeave : 0,
  };
}

// ─── Loading from the database ───────────────────────────────

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

// Everything about the person that does not depend on the cycle, loaded once
// per computeCycle call (and shared by the walk back through open cycles).
async function loadPerson(db, userId) {
  const card = await db.prepare(`
    SELECT monthly_salary, next_monthly_salary, to_char(next_salary_from, 'YYYY-MM-DD') AS next_salary_from,
           paid_leaves_per_month, cycle_start_day, payday,
           to_char(pay_start_date, 'YYYY-MM-DD') AS pay_start_date,
           to_char(pay_end_date, 'YYYY-MM-DD') AS pay_end_date,
           to_char(pay_account_from, 'YYYY-MM-DD') AS pay_account_from
    FROM employee_salaries WHERE user_id = ?
  `).get(userId);
  if (!card) {
    const e = new Error('No salary card for this person.');
    e.code = 'NO_SALARY_CARD';
    throw e;
  }
  card.salary_steps = await loadSalarySteps(db, userId);
  const startDay = Number(card.cycle_start_day) || 1;

  const cycleRows = await db.prepare(`
    SELECT to_char(cycle_start, 'YYYY-MM-DD') AS cycle_start, locked_at, leave_choice, leave_carried,
           closing_balance, snapshot
    FROM pay_cycles WHERE user_id = ?
  `).all(userId);
  const cycles = new Map(cycleRows.map((r) => [r.cycle_start, r]));
  const isLocked = (start) => { const r = cycles.get(start); return !!(r && r.locked_at); };

  // Advances already settled elsewhere: counted in a locked snapshot, or in a carry line.
  const settled = new Set();
  for (const r of cycleRows) {
    if (!r.locked_at) continue;
    const snap = parseJson(r.snapshot, {});
    for (const id of (snap && Array.isArray(snap.counted_advance_ids) ? snap.counted_advance_ids : [])) settled.add(Number(id));
  }
  const carryLines = await db.prepare("SELECT advance_ids FROM pay_lines WHERE user_id = ? AND kind = 'carry'").all(userId);
  for (const l of carryLines) {
    const list = parseJson(l.advance_ids, []);
    for (const id of (Array.isArray(list) ? list : [])) settled.add(Number(id));
  }

  // An advance counts only what is still owed on it (amount - repaid_amount):
  // old Payroll disburse repays approved advances whatever their date, and
  // shopping money taken at disburse is created already repaid, so a fully
  // repaid one is never cut again and a part-repaid one counts the rest.
  // Any date counts, including before go-live (pending then, approved later):
  // it goes to the later of its date cycle and the go-live cycle, then to the
  // earliest unlocked cycle on or after that.
  // Task 4: Lock must build its snapshot (counted_advance_ids and their
  // amounts) from this outstanding figure BEFORE marking the advances repaid;
  // once repaid they have nothing outstanding and would drop out here.
  const byCycle = new Map();
  if (card.pay_account_from) {
    const goLive = pc.cycleFor(card.pay_account_from, startDay).start;
    const advances = await db.prepare(`
      SELECT a.id, to_char(a.date, 'YYYY-MM-DD') AS date, a.amount, a.repaid_amount, a.source,
             u.name AS given_by_name
      FROM salary_advances a LEFT JOIN users u ON u.id = a.given_by
      WHERE a.user_id = ? AND a.status IN ('approved', 'repaid') AND a.loan_id IS NULL
      ORDER BY a.date, a.id
    `).all(userId);
    for (const a of advances) {
      if (settled.has(Number(a.id))) continue;
      const outstandingP = toPaise(a.amount) - toPaise(a.repaid_amount);
      if (outstandingP <= 0) continue;
      let start = pc.cycleFor(a.date, startDay).start;
      if (start < goLive) start = goLive;
      while (isLocked(start)) start = pc.nextCycleStart(start, startDay);
      if (!byCycle.has(start)) byCycle.set(start, []);
      byCycle.get(start).push({ id: Number(a.id), date: a.date, amount: rupees(outstandingP), source: a.source || null, given_by_name: a.given_by_name || null });
    }
  }

  const { loans, cutLines } = await loadLoans(db, userId);

  return { userId, card, startDay, cycles, isLocked, advancesByCycle: byCycle, loans, cutLines };
}

// Open cycles walked back before finding a locked one or the go-live start;
// 20 years of monthly cycles, only a guard against a bad loop. Reaching it
// throws: carrying 0 instead would silently drop money.
const MAX_WALK_BACK = 240;

async function buildInput(db, person, cycleStart, opts, depth) {
  const { userId, card, startDay, cycles, isLocked, loans, cutLines } = person;
  const cycle = pc.cycleFor(dateStr(cycleStart), startDay);
  const today = opts.today || todayStr();
  const row = cycles.get(cycle.start);

  const lines = await db.prepare(`
    SELECT id, kind, amount, method, reason, advance_ids, expense_id, salary_payment_id, register_id, created_at
    FROM pay_lines WHERE user_id = ? AND cycle_start = CAST(? AS date) ORDER BY created_at, id
  `).all(userId, cycle.start);

  const markRows = await db.prepare(`
    SELECT to_char(date, 'YYYY-MM-DD') AS date, mark FROM pay_day_marks
    WHERE user_id = ? AND date >= CAST(? AS date) AND date <= CAST(? AS date)
  `).all(userId, cycle.start, cycle.end);
  const marks = {};
  for (const m of markRows) marks[m.date] = m.mark;

  // Attendance: a date with any clock_in is present (status is always 'present' here).
  const attendance = await db.prepare(`
    SELECT to_char(date, 'YYYY-MM-DD') AS date, clock_in FROM attendance
    WHERE user_id = ? AND date >= CAST(? AS date) AND date <= CAST(? AS date) ORDER BY date
  `).all(userId, cycle.start, cycle.end);
  const presentDates = [...new Set(attendance.filter((a) => a.clock_in).map((a) => a.date))];
  // Same shift query as POST /staff/payroll/calculate.
  const shift = await db.prepare(
    'SELECT shift_start, shift_end, shift_segments FROM employee_shifts WHERE user_id = ? AND is_active = 1 ORDER BY updated_at DESC, id DESC LIMIT 1'
  ).get(userId);
  const partialDates = findPartialDays(attendance, shift || null).map((p) => p.date);

  // What comes in from the previous cycle.
  const prevStart = pc.cycleFor(pc.addDays(cycle.start, -1), startDay).start;
  const prevRow = cycles.get(prevStart);
  let carriedIn = 0;
  let leaveCarriedIn = 0;
  let prevLoanCuts = null; // the open previous month computed cuts, so the loan walk uses exactly them
  if (isLocked(prevStart)) {
    carriedIn = Number(prevRow.closing_balance) || 0;
    leaveCarriedIn = Number(prevRow.leave_carried) || 0;
  } else if (card.pay_account_from && prevStart >= card.pay_account_from) {
    if (depth >= (opts.maxWalkBack || MAX_WALK_BACK)) throw new Error('pay account walk-back limit reached');
    const prev = await buildInput(db, person, prevStart, { today, maxWalkBack: opts.maxWalkBack }, depth + 1);
    const prevResult = computeCycleFromData(prev.input);
    carriedIn = prevResult.due;
    prevLoanCuts = prevResult.loan_cuts || [];
  }

  const leaveChoice = opts.leaveChoice || (row && row.leave_choice) || 'lapse';

  // A loan the open previous month cut: this month starts from that month left_after
  // (the Due-capped figure), not from a re-walk at min(instalment, left).
  let loanState = loanStateForCycle({ loans, cycleStart: cycle.start, startDay, isLocked, cutLines });
  if (prevLoanCuts) {
    const after = new Map(prevLoanCuts.map((c) => [Number(c.loan_id), toPaise(c.left_after)]));
    loanState = loanState
      .map((ln) => (after.has(ln.id) ? { ...ln, left_before: rupees(after.get(ln.id)) } : ln))
      .filter((ln) => toPaise(ln.left_before) > 0);
  }

  return {
    locked: isLocked(cycle.start),
    input: {
      card, cycle, today, presentDates, partialDates, marks, leaveCarriedIn, carriedIn,
      advances: person.advancesByCycle.get(cycle.start) || [],
      lines, leaveChoice,
      loans: loanState,
    },
  };
}

// opts: { today?, leaveChoice?, maxWalkBack? } (leaveChoice overrides the stored one, for Lock;
// maxWalkBack is for tests).
async function loadCycle(db, userId, cycleStart, opts = {}) {
  const person = await loadPerson(db, userId);
  return buildInput(db, person, cycleStart, opts, 0);
}

async function computeCycle(db, userId, cycleStart, opts = {}) {
  const person = await loadPerson(db, userId);
  const start = pc.cycleFor(dateStr(cycleStart), person.startDay).start;
  if (person.isLocked(start)) {
    return { ...parseJson(person.cycles.get(start).snapshot, {}), locked: true };
  }
  const { input } = await buildInput(db, person, start, opts, 0);
  return { ...computeCycleFromData(input), locked: false };
}

module.exports = { computeCycleFromData, loadCycle, computeCycle, advanceLabel, salaryAt, loadSalarySteps, applySalaryChange };
