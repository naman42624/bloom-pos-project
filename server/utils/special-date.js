// Customer special dates are yearly (a birthday, "Mom's anniversary"), typed
// as month-day ("07-22"). Production's special_dates.date is a DATE column,
// which needs a year, so a month-day is stored with the placeholder leap
// year 2000 (so 02-29 is allowed) and always read back as "MM-DD".

const PLACEHOLDER_YEAR = 2000;
const BAD_DATE_MESSAGE = 'Type the date as month-day, for example 07-22 for 22 July.';

// "07-22", "7-22", "2026-07-22" or "2000-07-22" -> "2000-07-22"; null if not a real day.
function toStoredDate(input) {
  const s = String(input || '').trim();
  const m = s.match(/^(?:\d{4}-)?(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = new Date(Date.UTC(PLACEHOLDER_YEAR, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  return `${PLACEHOLDER_YEAR}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// A stored value (Date, "2000-07-22", an old "07-22" text row) -> "07-22".
function toMonthDay(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const s = String(value || '').trim();
  const m = s.match(/(\d{1,2})-(\d{1,2})(?:T.*)?$/);
  if (!m) return s;
  return `${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

module.exports = { toStoredDate, toMonthDay, BAD_DATE_MESSAGE, PLACEHOLDER_YEAR };
