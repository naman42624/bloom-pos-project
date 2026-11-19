// Pay cycle dates for the staff pay account (PR 4). Pure: every date is a
// 'YYYY-MM-DD' string and all arithmetic is done in UTC, so the shop time
// zone never shifts a day. A cycle runs from its start day (1-28, so every
// month has it) to the day before the next start.

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`; // m is 1-12

// A real calendar date in YYYY-MM-DD form (rejects 2026-02-30 and the like).
function isIsoDate(s) {
  if (typeof s !== 'string') return false;
  const m = ISO_RE.exec(s);
  if (!m) return false;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return dt.getUTCFullYear() === +m[1] && dt.getUTCMonth() === +m[2] - 1 && dt.getUTCDate() === +m[3];
}

function parts(s) {
  const m = ISO_RE.exec(String(s));
  if (!m) throw new Error(`Not a YYYY-MM-DD date: ${s}`);
  return { y: +m[1], m: +m[2], d: +m[3] };
}
const toUtc = (s) => { const p = parts(s); return Date.UTC(p.y, p.m - 1, p.d); };
const fromUtc = (ms) => new Date(ms).toISOString().slice(0, 10);

function addDays(s, n) { return fromUtc(toUtc(s) + n * DAY_MS); }

// The cycle start day (1-28) of the month `months` after y-m.
function shiftMonth(y, m, months, day) {
  const idx = y * 12 + (m - 1) + months;
  return ymd(Math.floor(idx / 12), (idx % 12) + 1, day);
}

// The cycle holding dateStr.
function cycleFor(dateStr, startDay) {
  const p = parts(dateStr);
  const start = p.d >= startDay ? ymd(p.y, p.m, startDay) : shiftMonth(p.y, p.m, -1, startDay);
  return { start, end: addDays(nextCycleStart(start, startDay), -1) };
}

// The start of the cycle after the one starting on `start`.
function nextCycleStart(start, startDay) {
  const p = parts(start);
  return shiftMonth(p.y, p.m, 1, startDay);
}

// Pay is after the month: the first date after the cycle end whose day of
// month is the payday (NULL payday = the cycle start day). Paydays are 1-28,
// so every month has that day.
function paydayFor(cycle, payday, startDay) {
  const day = payday == null ? startDay : payday;
  const p = parts(cycle.end);
  return day > p.d ? ymd(p.y, p.m, day) : shiftMonth(p.y, p.m, 1, day);
}

// Days from a to b, both included.
function daysBetween(a, b) { return Math.round((toUtc(b) - toUtc(a)) / DAY_MS) + 1; }

function isSunday(dateStr) { return new Date(toUtc(dateStr)).getUTCDay() === 0; }

// "1 Dec" for copy like "From 1 Dec".
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dayMonth(dateStr) { const p = parts(dateStr); return `${p.d} ${MONTHS[p.m - 1]}`; }

module.exports = { cycleFor, nextCycleStart, paydayFor, daysBetween, isSunday, isIsoDate, addDays, dayMonth };
