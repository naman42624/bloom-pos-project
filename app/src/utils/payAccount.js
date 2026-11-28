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
  add('Loan cut', r.loan_cut_total, '-');
  add('Paid', r.paid_total, '-');
  const due = toPaise(r.due);
  rows.push({ label: 'Due', amount: Math.abs(due) / 100, sign: '=' });
  return rows;
}

// ─── Loans (staff pay PR 5) ──────────────────────────────────
// The server's own words for a cut that is refused (server/routes/pay.js).
export const CUT_INPUT_TEXT = 'Type how much to cut this month.';
export const LOAN_INPUT_TEXT = 'Type the loan amount and a monthly cut no bigger than the loan.';
const cutOverLeftText = (left) => `Only ${inr(left)} is left on this loan. Cut that or less.`;
const cutOverDueText = (max) => `Cut at most ${inr(max)} this month — the rest of this month's pay is already paid.`;

// One loan on one month: 'Cut this month ₹1,000 · ₹9,000 left after this'. When the usual
// instalment was cut down because not enough pay is left, say so.
export function loanCutLine(cut) {
  const c = cut || {};
  if (toPaise(c.amount) === 0) {
    return c.edited === false
      ? `Nothing cut this month, no pay left · ${inr(c.left_after)} left`
      : `Skipped this month · ${inr(c.left_after)} left`;
  }
  const short = !c.edited && c.instalment != null && toPaise(c.amount) < toPaise(c.instalment)
    && toPaise(c.left_after) > 0;
  const why = short ? ` (usually ${inr(c.instalment)}, not enough pay left)` : '';
  return `Cut this month ${inr(c.amount)}${why} · ${inr(c.left_after)} left after this`;
}

// Total still owed on the loans listed for a month (0 when there are none).
export function loanLeftTotal(result) {
  const cuts = (result && result.loan_cuts) || [];
  return cuts.reduce((s, c) => s + toPaise(c.left_after), 0) / 100;
}

// Typed cut for one loan this month. 0 skips the month. The limits are the
// server's: at most what is left, and at most this cut plus what is still due.
export function checkCutAmount(text, cut, due) {
  const s = String(text == null ? '' : text).trim();
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(s)) return { ok: false, paise: null, message: CUT_INPUT_TEXT };
  const paise = toPaise(s);
  const c = cut || {};
  const leftP = toPaise(c.left_before);
  if (paise > leftP) return { ok: false, paise, message: cutOverLeftText(leftP / 100) };
  const maxP = toPaise(c.amount) + Math.max(0, toPaise(due));
  if (paise > maxP) return { ok: false, paise, message: cutOverDueText(maxP / 100) };
  return { ok: true, paise, message: '' };
}

// POST /pay/:userId/loans body from the Give a loan sheet: { body } or { error }.
export function buildLoanBody({ amountText, instalmentText, method, locationId, firstStart, clientRef }) {
  const a = String(amountText == null ? '' : amountText).trim();
  const i = String(instalmentText == null ? '' : instalmentText).trim();
  const ap = AMOUNT_RE.test(a) ? toPaise(a) : 0;
  const ip = AMOUNT_RE.test(i) ? toPaise(i) : 0;
  if (ap <= 0 || ip <= 0 || ip > ap) return { error: LOAN_INPUT_TEXT };
  if (!locationId) return { error: 'Pick a shop for this loan.' };
  return {
    body: {
      amount: fixed2(ap), instalment: fixed2(ip), method, location_id: locationId, first_cycle_start: firstStart, client_ref: clientRef,
    },
  };
}

// POST /pay/:userId/loans/from-advance body: { body } or { error }.
export function buildFromAdvanceBody({ advanceId, instalmentText, firstStart, owedAmount }) {
  const i = String(instalmentText == null ? '' : instalmentText).trim();
  const ip = AMOUNT_RE.test(i) ? toPaise(i) : 0;
  if (ip <= 0 || (owedAmount != null && ip > toPaise(owedAmount))) return { error: LOAN_INPUT_TEXT };
  return { body: { advance_id: advanceId, instalment: fixed2(ip), first_cycle_start: firstStart } };
}

// PUT /pay/loans/:id/cut body. due is the Due the screen showed.
export function buildCutBody({ cycleStart, paise, due }) {
  return { cycle_start: cycleStart, amount: fixed2(paise), expected_due: fixed2(toPaise(due)) };
}

// First month of a loan: the month on screen (the earliest open one) or the next.
export function firstMonthChoices(view) {
  const start = view && view.cycle && view.cycle.start;
  if (!start) return [];
  return [{ label: 'This month', start }, { label: 'Next month', start: nextCycleStart(start) }];
}

const METHOD_NAMES = { cash: 'Cash', upi: 'UPI', bank: 'Bank' };
export const closeLoanConfirm = (left, name, method) => `${inr(left)} back from ${name} by ${METHOD_NAMES[method] || method}`;
export const giveLoanConfirm = (amount, name, instalment, firstStart) =>
  `Give ${inr(amount)} loan to ${name}? ${inr(instalment)} is cut each month from ${shortDay(firstStart)}.`;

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
// or the one before. The first is the default: the month before when it is
// still unpaid (the server refuses this month then), else this month.
export function startFromChoices(card) {
  const cur = card && card.current_cycle && card.current_cycle.start;
  if (!cur) return [];
  const prev = previousCycleStart(cur);
  const order = card.prev_cycle_unpaid ? [prev, cur] : [cur, prev];
  return order.map((value) => ({ value, label: shortDay(value) }));
}

// The salary to show for a person: the one in effect this pay month when
// the pay account knows it (salary steps), else the saved salary.
export function salaryShown(salaryRow, payPerson) {
  const now = payPerson && payPerson.salary_now;
  if (now != null && Number.isFinite(Number(now))) return Number(now);
  return Number(salaryRow && salaryRow.monthly_salary) || 0;
}

// On the account: the salary to send on the card, or null. Only a salary the
// owner typed is sent, and not one equal to what already applies next month.
export function salaryChangeToSend(card, amountText, edited) {
  if (!edited) return null;
  const n = Number(String(amountText == null ? '' : amountText).trim());
  if (!(n > 0)) return null;
  const next = card && card.salary_next != null ? Number(card.salary_next) : null;
  return next !== null && toPaise(next) === toPaise(n) ? null : n;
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
  return `From ${shortDay(startFrom)}, ${name}'s pay is worked out on the pay account. Old Payroll stays as it is.\n`
    + 'Sundays and days off past the paid leave are cut from pay.\nContinue?';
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

// ─── Pay account screen (owner, Task 8) ──────────────────────

// On the account first, the soonest payday first (then name); everyone else
// by name, under "Not on pay account yet".
export function sortPeople(list) {
  const all = Array.isArray(list) ? list : [];
  const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
  const onAccount = all.filter((p) => p.on_account).sort((a, b) => {
    const pa = String(a.payday || '9999'); const pb = String(b.payday || '9999');
    return pa === pb ? byName(a, b) : (pa < pb ? -1 : 1);
  });
  const notOn = all.filter((p) => !p.on_account).sort(byName);
  return { onAccount, notOn };
}

// The days worth a look: days off, half days, short days and any day the
// owner already marked (so a day just changed stays in view). All = every day.
export function daysToShow(days, showAll) {
  const list = Array.isArray(days) ? days : [];
  if (showAll) return list;
  return list.filter((d) => d.kind !== 'outside'
    && (d.kind === 'off' || d.kind === 'half' || d.partial_candidate || d.marked));
}

const MARK_NAMES = { present: 'Present', half: 'Half day', leave: 'Leave', absent: 'Absent' };
export const markName = (mark) => MARK_NAMES[mark] || '';

// Row text for one day: the owner mark when there is one, else the day kind.
export function dayRowLabel(day) {
  const d = day || {};
  const base = (d.marked === 'leave' || d.marked === 'absent') ? markName(d.marked) : dayKindLabel(d.kind);
  return d.partial_candidate && d.kind === 'present' ? `${base} · came late or left early` : base;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// 'YYYY-MM-DD' -> 'Sun 1 Nov' (UTC maths, so no timezone shift).
export function dayName(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  const wd = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${WEEKDAYS[wd]} ${shortDay(iso)}`;
}

// The Pay sheet figures, all in paise. p = { due, shoppingTotal, take, kmPaise, applyKm }.
const takePaise = (p) => (p.take ? Math.max(0, toPaise(p.shoppingTotal)) : 0);
const kmPart = (p) => (p.applyKm ? Math.round(Number(p.kmPaise) || 0) : 0);
// The most a Pay can hand over (as the server: due + km carry - shopping taken).
export const payAmountDefault = (p) => toPaise(p.due) + kmPart(p) - takePaise(p);
export const dueAfterPaise = (paise, p) => payAmountDefault(p) - paise;
// "Pay and lock the month" is offered when this pay clears the month and the month is over.
export const canPayAndLock = (paise, p, canLock) => !!canLock && dueAfterPaise(paise, p) === 0;

const AMOUNT_RE = /^\d{1,8}(\.\d{1,2})?$/;
export function checkPayAmount(text, p) {
  const s = String(text == null ? '' : text).trim();
  const paise = AMOUNT_RE.test(s) ? toPaise(s) : 0;
  if (paise <= 0) return { error: 'Type the amount you are paying, like 2000.' };
  const most = payAmountDefault(p);
  if (paise > most) return { error: `Pay up to ${inr(most / 100)}. That is all that is due.` };
  const km = kmPart(p);
  if (km > 0 && paise <= km) return { error: `Pay more than the km balance (${inr(km / 100)}), or untick Apply km balance.` };
  return { paise };
}

const fixed2 = (paise) => (paise / 100).toFixed(2);
// POST /pay/:userId/pay body. expected_due is the Due the screen showed.
export function buildPayBody({ cycleStart, paise, method, due, locationId, take, shoppingTotal, applyKm, kmPaise }) {
  const body = { cycle_start: cycleStart, amount: fixed2(paise), method, expected_due: fixed2(toPaise(due)), location_id: locationId };
  if (take && toPaise(shoppingTotal) > 0) body.take_shopping = { expected_total: fixed2(toPaise(shoppingTotal)) };
  if (applyKm && Math.round(Number(kmPaise) || 0) !== 0) body.apply_km = { expected_paise: Math.round(Number(kmPaise)) };
  return body;
}

// POST /pay/:userId/lines body from the Add sheet. The amount is typed
// positive; a correction can take money off (minus). Fines are sent positive
// (the server stores them as minus).
export function buildLineBody({ kind, amountText, reason, minus, cycleStart }) {
  const s = String(amountText == null ? '' : amountText).trim();
  const paise = AMOUNT_RE.test(s) ? toPaise(s) : 0;
  if (paise <= 0) return { error: 'Type an amount, like 500.' };
  const why = String(reason == null ? '' : reason).trim();
  if (!why) return { error: 'Type a reason, like Diwali bonus.' };
  if (why.length > 200) return { error: 'Keep the reason under 200 letters.' };
  const signed = kind === 'correction' && minus ? -paise : paise;
  return { body: { cycle_start: cycleStart, kind, amount: fixed2(signed), reason: why } };
}

const LINE_NAMES = { bonus: 'Bonus', fine: 'Fine', correction: 'Correction' };
export function lineText(line) {
  const l = line || {};
  const p = toPaise(l.amount);
  return `${LINE_NAMES[l.kind] || ''} ${p < 0 ? '−' : '+'}${inr(Math.abs(p) / 100)}`;
}

// Day-based money is rounded once: salary x days / 30 (plan constraint).
export const leavePayPaise = (salary, days) => Math.round((toPaise(salary) * (Number(days) || 0)) / 30);

// Lock sheet choices for unused leave; none when there is no unused leave.
export function leaveChoices(result) {
  const r = result || {};
  const n = Number(r.unused_leave) || 0;
  if (n <= 0) return [];
  return [
    { value: 'lapse', label: 'Lapse' },
    { value: 'carry', label: 'Carry to next month' },
    { value: 'pay', label: `Pay ${inr(leavePayPaise(r.salary, n) / 100)}` },
  ];
}

// The shop owes a rider km money but there is no pay due to add it to:
// it is paid from the rider's km account instead.
export function kmBalanceHint(km, due) {
  if (!km || !((Number(km.carried_paise) || 0) > 0)) return '';
  return toPaise(due) <= 0 ? 'Pay the km balance from Rider km.' : '';
}

// A tapped pay note (pay_reminder, pay_ran_ahead) opens that person's pay
// account; owner only for now. null = not a pay note or not for this role.
export function payNoteTarget(data, role) {
  const d = data || {};
  if (d.screen !== 'PayAccount' || role !== 'owner') return null;
  const userId = Number(d.user_id != null ? d.user_id : d.userId);
  if (!Number.isInteger(userId) || userId <= 0) return null;
  return { userId, name: typeof d.name === 'string' ? d.name : '' };
}

// The shop a Pay goes to: the person primary shop, else the shop this
// device is on, else the first one listed.
export function pickShop(locations, primaryId, activeId) {
  const list = Array.isArray(locations) ? locations : [];
  const has = (id) => id != null && list.some((l) => Number(l.id) === Number(id));
  if (has(primaryId)) return Number(primaryId);
  if (has(activeId)) return Number(activeId);
  if (list.length) return Number(list[0].id);
  return primaryId != null ? Number(primaryId) : null;
}

export const REGISTER_CLOSED_TEXT = "Register isn't open — open it before taking a cash payment.";
export const isRegisterClosed = (text) => String(text || '') === REGISTER_CLOSED_TEXT;

// Shown instead of Pay/Lock on an open month after the earliest open one
// (the server copy for the same refusal).
export function payOrderNote(view) {
  const v = view || {};
  if (v.locked || !v.cycle || !v.earliest_open_start) return '';
  return v.cycle.start > v.earliest_open_start ? `Pay ${shortDay(v.earliest_open_start)}'s month first, then lock it.` : '';
}

// What to show for a failed request: the server's own words; for a dropped
// connection, the api layer's plain message (never the raw fetch error).
export function serverWords(err, fallback) {
  return (err && err.body && err.body.message) || (err && err.message) || fallback;
}

// Take shopping money is offered only when it fits in this pay:
// shopping total <= due + km carry (applied), in paise.
export function shoppingFits(shoppingTotal, due, kmPaise) {
  const s = toPaise(shoppingTotal);
  return s > 0 && s <= toPaise(due) + Math.round(Number(kmPaise) || 0);
}
export const shoppingTooBigLine = (total) => `Shopping money ${inr(total)} is more than what is due. It stays open.`;

// Old Payroll disburse refused because the person is on the pay account
// (409 PAY_ACCOUNT_MESSAGE): the screen opens Pay account instead.
export function isOnPayAccountRefusal(err) {
  const text = (err && ((err.body && err.body.message) || err.raw_message)) || '';
  return !!err && err.status === 409 && / is on the new pay account\. Pay from Pay account → /.test(text);
}

// ─── My pay (a person's own payslip, Task 9) ─────────────────

// The months either side of `start` among the person's own cycles (the
// payslip list, newest first). null = no month that way.
export function payslipNeighbours(cycles, start) {
  const starts = (Array.isArray(cycles) ? cycles : []).map((c) => c && c.start).filter(Boolean).sort();
  const i = starts.indexOf(start);
  if (i < 0) return { prev: null, next: null };
  return { prev: i > 0 ? starts[i - 1] : null, next: i < starts.length - 1 ? starts[i + 1] : null };
}

// Sign shown in front of a breakdown row's amount (Due keeps a minus only when negative).
export function rowSignText(row, due) {
  if (!row) return '';
  if (row.sign === '=') return toPaise(due) < 0 ? '−' : '';
  return row.sign === '-' ? '−' : '+';
}

// ─── Loans: final review fixes ───────────────────────────────
// Has the person left? Marked left, or the last pay day is before the day given.
export function personHasLeft(view, day) {
  if (view && view.person && view.person.left) return true;
  const end = view && view.pay_end_date;
  return !!(end && day && String(end) < String(day));
}
// "Still owed" box: money left on the loan once the person has left (before this
// month starts), or this is the locked final month.
export function loanStillOwed(view, result, loan) {
  if (!(Number(loan && loan.left) > 0)) return false;
  if (view && view.locked && result && result.final_month) return true;
  const start = view && view.cycle && view.cycle.start;
  return personHasLeft(view, start);
}
// Only an advance taken from pay can become a loan; shopping money cannot.
export const canMakeLoan = (given) => !!given && given.source !== 'shopping_money';
// Make-it-a-loan confirm. When the first cut is the month on screen, say so.
export function makeLoanConfirm(amount, instalment, firstStart, cycleStart) {
  if (firstStart && firstStart === cycleStart) {
    return `This ${inr(amount)} advance becomes a loan. ${inr(instalment)} of it is cut from this month's pay.`;
  }
  return `This ${inr(amount)} advance becomes a loan. It is no longer cut from this month's pay.`;
}
// Paid back now confirm; adds the pay rise when this month already cuts this loan.
export function closeLoanConfirmFull(left, name, method, cutThisMonth) {
  const base = closeLoanConfirm(left, name, method);
  return Number(cutThisMonth) > 0 ? `${base}. This month's pay goes up by ${inr(cutThisMonth)}.` : base;
}

// Today as YYYY-MM-DD on the device (shop day for a shop-side device).
export function todayIso() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}
