// server/utils/attendance-edit.js
//
// Helpers for changing one attendance day from the Payroll tab. Times are
// typed in shop-local HH:MM and stored the way clock-in stores them: a UTC
// wall clock in a naive TIMESTAMP ('YYYY-MM-DD HH:MM:SS').

const { localMidnightUtc, getTimezone, parseServerDate } = require('./time');

const DAY_STATUSES = ['present', 'half_day', 'on_leave', 'absent'];

const DAY_INPUT_MESSAGE = 'Pick Present, Half day, Leave or Absent.';
const DAY_TODAY_MESSAGE = 'You can change days up to yesterday.';
const DAY_TIMES_MESSAGE = 'Type a start and end time, with the end after the start.';
const DAY_PAID_MESSAGE = (id) => `This day is in a period already paid (payment #${id}). Check Payroll History.`;
const DAY_SESSIONS_MESSAGE = (n) => `This day has ${n} clock-ins, so its times can't be changed here. You can still pick Present, Half day, Leave or Absent.`;
const DAY_NO_SHOP_MESSAGE = 'This person has no shop set. Add one in their profile first.';

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function parseHHMM(text) {
  const m = HHMM.exec(String(text == null ? '' : text).trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// Shop-local date + 'HH:MM' -> 'YYYY-MM-DD HH:MM:SS' in UTC.
function localTimeToUtc(dateStr, hhmm) {
  const minutes = parseHHMM(hhmm);
  if (minutes == null) throw new Error('Bad time');
  const base = localMidnightUtc(String(dateStr).slice(0, 10), getTimezone());
  const d = new Date(base.getTime() + minutes * 60000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

// A stored UTC timestamp (string or Date) -> shop-local 'HH:MM', or null.
function utcToLocalTime(ts) {
  const d = parseServerDate(ts);
  if (!d || Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: getTimezone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const h = parts.find((p) => p.type === 'hour').value;
  const m = parts.find((p) => p.type === 'minute').value;
  return `${h}:${m}`;
}

const RANK = { present: 4, half_day: 3, on_leave: 2, absent: 1 };

function dateKey(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

// One entry per calendar day of the period. status is one of present,
// half_day, on_leave, absent, none (no row at all).
function buildPayrollDays({ periodStart, periodEnd, attendance }) {
  const byDate = new Map();
  for (const row of attendance || []) {
    const k = dateKey(row.date);
    if (!byDate.has(k)) byDate.set(k, []);
    byDate.get(k).push(row);
  }
  const days = [];
  const [y, m, d] = String(periodStart).slice(0, 10).split('-').map(Number);
  let t = Date.UTC(y, m - 1, d);
  const endKey = String(periodEnd).slice(0, 10);
  for (let guard = 0; guard < 400; guard += 1) {
    const key = new Date(t).toISOString().slice(0, 10);
    if (key > endKey) break;
    const rows = (byDate.get(key) || []).slice().sort((a, b) => Number(a.id) - Number(b.id));
    if (rows.length === 0) {
      days.push({ date: key, status: 'none', clock_in: null, clock_out: null, sessions: 0, edited: false });
    } else {
      let status = 'absent';
      let best = 0;
      for (const r of rows) {
        const s = DAY_STATUSES.includes(r.status) ? r.status : 'present';
        if (RANK[s] > best) { best = RANK[s]; status = s; }
      }
      const ins = rows.map((r) => r.clock_in).filter(Boolean)
        .sort((a, b) => parseServerDate(a) - parseServerDate(b));
      const outs = rows.map((r) => r.clock_out).filter(Boolean)
        .sort((a, b) => parseServerDate(a) - parseServerDate(b));
      days.push({
        date: key,
        status,
        clock_in: ins.length ? utcToLocalTime(ins[0]) : null,
        clock_out: outs.length ? utcToLocalTime(outs[outs.length - 1]) : null,
        sessions: rows.length,
        edited: rows.some((r) => r.edited_at != null && r.edited_at !== ''),
      });
    }
    t += 86400000;
  }
  return days;
}

module.exports = {
  DAY_STATUSES,
  DAY_INPUT_MESSAGE, DAY_TODAY_MESSAGE, DAY_TIMES_MESSAGE,
  DAY_PAID_MESSAGE, DAY_SESSIONS_MESSAGE, DAY_NO_SHOP_MESSAGE,
  parseHHMM, localTimeToUtc, utcToLocalTime, buildPayrollDays,
};
