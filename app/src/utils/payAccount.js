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
