// Pure helpers for the staff pay account screens. No React Native imports,
// so scripts/test-pay-account.js runs in plain node. Money is in rupees;
// two money values are compared in whole paise.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const toPaise = (n) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) : 0;
};
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

// 'YYYY-MM-DD' -> '1 Nov' (no Date object, so no timezone shift).
export function shortDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] || ''}`.trim();
}

export function cycleLabel(cycle) {
  if (!cycle) return '';
  return `${shortDay(cycle.start)} – ${shortDay(cycle.end)}`;
}

// What the owner owes this person. Negative = paid ahead.
export function dueLine(due) {
  const p = toPaise(due);
  if (p > 0) return { text: `${inr(p / 100)} to pay`, tone: 'due' };
  if (p === 0) return { text: 'All paid', tone: 'zero' };
  return { text: `Paid ${inr(-p / 100)} extra — taken off next month`, tone: 'over' };
}

// Server day kinds: present, half, off, future, outside.
export function dayKindLabel(kind) {
  switch (kind) {
    case 'present': return 'Present';
    case 'half': return 'Half day';
    case 'off': return 'Day off';
    case 'future': return 'Not yet';
    case 'outside': return 'Not working here';
    default: return '';
  }
}

// One tap moves a day on: Present -> Half day -> Leave -> Absent -> Present.
// Takes a mark ('present','half','leave','absent') or a day kind; a day with
// no mark ('off', 'future', null) starts at Present. The server collapses
// leave and absent into day kind 'off', so screens must pass
// `day.marked || day.kind` or a leave/absent day restarts at Present.
export function nextMark(current) {
  switch (current) {
    case 'present': return 'half';
    case 'half': return 'leave';
    case 'leave': return 'absent';
    case 'absent': return 'present';
    default: return 'present';
  }
}

// Ordered lines of the "how this is worked out" list. Zero rows are skipped
// except Earned and Due. sign is '+', '-' or '=' (Due). Amounts are positive.
export function breakdownRows(result) {
  const r = result || {};
  const rows = [];
  const add = (label, value, sign, always) => {
    const p = toPaise(value);
    if (p === 0 && !always) return;
    rows.push({ label, amount: Math.abs(p) / 100, sign });
  };
  const signed = (label, value) => {
    const p = toPaise(value);
    if (p !== 0) rows.push({ label, amount: Math.abs(p) / 100, sign: p > 0 ? '+' : '-' });
  };
  add('Earned', r.earned, '+', true);
  add('Leave pay', r.leave_pay, '+');
  add('Bonus', r.bonus, '+');
  add('Fine', r.fine, '-');
  signed('Corrections', r.corrections);
  signed('Carried', r.carried);
  signed('Rider km', r.km_carry);
  add('Given', r.given_total, '-');
  add('Paid', r.paid_total, '-');
  const due = toPaise(r.due);
  rows.push({ label: 'Due', amount: Math.abs(due) / 100, sign: '=' });
  return rows;
}

// ─── Salary card (owner Set Salary form) ──────────────────────

// Same day of the month, `delta` months away ('YYYY-MM-DD'). Cycle starts are
// days 1-28, so the day always exists.
function shiftMonth(start, delta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(start || ''));
  if (!m) return '';
  const idx = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
  const y = Math.floor(idx / 12);
  return `${y}-${String((idx % 12) + 1).padStart(2, '0')}-${m[3]}`;
}
// Start of the pay month before the one starting on `start`.
export const previousCycleStart = (start) => shiftMonth(start, -1);
// Start of the pay month after it.
export const nextCycleStart = (start) => shiftMonth(start, 1);

// The two choices for "Use the pay account from": this pay month's start
// (first) or the one before.
export function startFromChoices(card) {
  const cur = card && card.current_cycle && card.current_cycle.start;
  if (!cur) return [];
  return [cur, previousCycleStart(cur)].map((value) => ({ value, label: shortDay(value) }));
}

// Whole number in [lo, hi] from typed text, or null when it is not one.
export function wholeInRange(text, lo, hi) {
  const s = String(text == null ? '' : text).trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = Number(s);
  return n >= lo && n <= hi ? n : null;
}

const FIELD_NAMES = ['paid_leaves_per_month', 'cycle_start_day', 'payday', 'pay_start_date', 'pay_end_date', 'monthly_salary', 'start_from'];
// Which box a server error points at; unknown fields highlight nothing.
export function errorField(err) {
  const f = err && (err.field || (err.body && err.body.field));
  return FIELD_NAMES.includes(f) ? f : null;
}
// The server's own words, before any rewording by the api layer.
export function errorText(err, fallback) {
  return (err && ((err.body && err.body.message) || err.raw_message || err.message)) || fallback;
}

// Typed form values -> PUT /pay/card body. Returns { body } or
// { error, field } for the first box that is not a valid whole number.
// Blank payday = the start day (null). Blank dates = none (null).
// monthlySalary is passed only when it should be sent.
export function buildCardBody(f) {
  const leaves = f.leaves === '' || f.leaves == null ? 0 : wholeInRange(f.leaves, 0, 31);
  if (leaves === null) return { error: 'Type 0 to 31 paid leaves.', field: 'paid_leaves_per_month' };
  const startDay = f.startDay === '' || f.startDay == null ? 1 : wholeInRange(f.startDay, 1, 28);
  if (startDay === null) return { error: 'Pay month start day must be 1 to 28.', field: 'cycle_start_day' };
  const payday = f.payday === '' || f.payday == null ? null : wholeInRange(f.payday, 1, 28);
  if (f.payday !== '' && f.payday != null && payday === null) return { error: 'Payday must be 1 to 28.', field: 'payday' };
  const body = {
    paid_leaves_per_month: leaves,
    cycle_start_day: startDay,
    payday,
    pay_start_date: f.startedOn || null,
    pay_end_date: f.lastDay || null,
  };
  if (f.monthlySalary != null) body.monthly_salary = f.monthlySalary;
  if (f.startFrom) body.start_from = f.startFrom;
  return { body };
}

export function goLiveConfirm(name, startFrom) {
  return `From ${shortDay(startFrom)}, ${name}'s pay is worked out on the pay account. Old Payroll stays as it is. Continue?`;
}

// Line under the salary box when a change applies from the next pay month.
export function salaryFromLine(newAmount, from) {
  return `${inr(newAmount)} from ${shortDay(from)} (current pay stays until then)`;
}

// A salary change already waiting for a later pay month, or ''.
export function alreadySetLine(card) {
  if (!card || card.next_monthly_salary == null || !card.next_salary_from) return '';
  return `Already set: ${inr(card.next_monthly_salary)} from ${shortDay(card.next_salary_from)}`;
}

// Salary saved but the pay account settings did not.
export function partialSaveMessage(serverText) {
  return `Salary saved. Pay account not changed: ${serverText}`;
}

export const CARD_LOAD_FAILED = 'Could not load pay settings. Close and try again.';

// Card footer line for a person on the account.
export function onAccountLine(person) {
  const m = /^\d{4}-\d{2}-(\d{2})/.exec(String((person && person.payday) || ''));
  return m ? `On pay account · payday ${Number(m[1])}` : 'On pay account';
}
