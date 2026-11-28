// Staff loans (staff pay PR 5, plan docs/superpowers/plans/2026-11-28-staff-loans.md).
// loanStateForCycle is pure: it works out what each open loan still has left
// at the start of a pay month, from the loan terms and the loan_cut lines.
// Money in paise inside, rupees out.
const pc = require('./pay-cycle');

const toPaise = (n) => Math.round((Number(n) || 0) * 100);
const rupees = (p) => Math.round(p) / 100;
const dateStr = (v) => (v ? String(v).slice(0, 10) : null);

// Months walked from a loan start; a guard against a bad loop only.
const MAX_LOAN_MONTHS = 240;

// loans: open loans [{ id, amount, instalment, start_cycle }].
// cutLines: every loan_cut line of the person [{ loan_id, cycle_start, amount }].
// A locked month, or a month with an explicit line, took the line sum; any
// other earlier month is previewed at min(instalment, left). That naive
// preview ignores Due, so it is right only up to the first open month; the
// month after an open month uses loanStateFromPrev instead.
// Returns [{ id, instalment, left_before, explicit_cut }] for loans that
// have started by cycleStart and still have something left.
function loanStateForCycle({ loans, cycleStart, startDay, isLocked, cutLines }) {
  const target = dateStr(cycleStart);
  const day = Number(startDay) || 1;
  const sums = new Map(); // `${loan_id}|${cycle_start}` -> paise
  for (const l of (cutLines || [])) {
    const k = `${Number(l.loan_id)}|${dateStr(l.cycle_start)}`;
    sums.set(k, (sums.get(k) || 0) + toPaise(l.amount));
  }
  const out = [];
  for (const loan of (loans || [])) {
    const first = dateStr(loan.start_cycle);
    if (!first || first > target) continue;
    const instalmentP = toPaise(loan.instalment);
    let leftP = toPaise(loan.amount);
    let m = first;
    let n = 0;
    while (m < target && n < MAX_LOAN_MONTHS) {
      const key = `${Number(loan.id)}|${m}`;
      let cutP;
      if (isLocked(m) || sums.has(key)) cutP = sums.get(key) || 0;
      else cutP = Math.min(instalmentP, leftP);
      leftP = Math.max(0, leftP - cutP);
      m = pc.nextCycleStart(m, day);
      n += 1;
    }
    if (leftP <= 0) continue;
    const ek = `${Number(loan.id)}|${target}`;
    out.push({
      id: Number(loan.id),
      instalment: rupees(instalmentP),
      left_before: rupees(leftP),
      explicit_cut: sums.has(ek) ? rupees(sums.get(ek)) : null,
    });
  }
  return out;
}

// The month right after an open month: left_before is that month computed
// left_after (Due-capped), not a naive re-walk. prevCuts is the previous
// month result loan_cuts. A loan starting this month keeps its full amount;
// one that started earlier and is absent from prevCuts had nothing left.
function loanStateFromPrev({ loans, cycleStart, cutLines, prevCuts }) {
  const target = dateStr(cycleStart);
  const after = new Map((prevCuts || []).map((c) => [Number(c.loan_id), toPaise(c.left_after)]));
  const explicit = new Map();
  for (const l of (cutLines || [])) {
    if (dateStr(l.cycle_start) !== target) continue;
    const id = Number(l.loan_id);
    explicit.set(id, (explicit.get(id) || 0) + toPaise(l.amount));
  }
  const out = [];
  for (const loan of (loans || [])) {
    const first = dateStr(loan.start_cycle);
    if (!first || first > target) continue;
    const id = Number(loan.id);
    let leftP;
    if (after.has(id)) leftP = after.get(id);
    else if (first === target) leftP = toPaise(loan.amount);
    else continue;
    if (leftP <= 0) continue;
    out.push({ id, instalment: rupees(toPaise(loan.instalment)), left_before: rupees(leftP), explicit_cut: explicit.has(id) ? rupees(explicit.get(id)) : null });
  }
  return out;
}

// Open loans of a person with every loan_cut line they have (dates as text).
async function loadLoans(db, userId) {
  const loans = await db.prepare(`
    SELECT id, amount, instalment, to_char(start_cycle, 'YYYY-MM-DD') AS start_cycle
    FROM staff_loans WHERE user_id = ? AND status = 'open' ORDER BY id
  `).all(userId);
  const cutLines = await db.prepare(`
    SELECT loan_id, to_char(cycle_start, 'YYYY-MM-DD') AS cycle_start, amount
    FROM pay_lines WHERE user_id = ? AND kind = 'loan_cut' AND loan_id IS NOT NULL
  `).all(userId);
  return { loans, cutLines };
}

// Lock the person's open loan rows, in id order (after the salary row lock).
async function lockLoans(tx, userId) {
  return tx.prepare("SELECT id FROM staff_loans WHERE user_id = ? AND status = 'open' ORDER BY id FOR UPDATE").all(userId);
}

// What a loan has left now: amount minus loan_cut lines in locked months. Paise.
async function loanLeft(db, loanId) {
  const loan = await db.prepare('SELECT amount FROM staff_loans WHERE id = ?').get(loanId);
  if (!loan) return 0;
  const cut = await db.prepare(`
    SELECT COALESCE(SUM(CAST(ROUND(l.amount * 100) AS BIGINT)), 0) AS p
    FROM pay_lines l
    JOIN pay_cycles c ON c.user_id = l.user_id AND c.cycle_start = l.cycle_start AND c.locked_at IS NOT NULL
    WHERE l.loan_id = ? AND l.kind = 'loan_cut'
  `).get(loanId);
  return Math.max(0, toPaise(loan.amount) - Number(cut.p));
}

module.exports = { loanStateFromPrev, loanStateForCycle, loadLoans, lockLoans, loanLeft };
