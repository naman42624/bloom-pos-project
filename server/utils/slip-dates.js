// Parse the date cell of an old delivery slip. Pure: the current year is a parameter.
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');

function valid(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function fullYear(yy, nowYear) {
  if (yy >= 100) return yy;
  return yy <= (nowYear % 100) + 1 ? 2000 + yy : 1900 + yy;
}

function parseSlipDate(value, order, nowYear = new Date().getFullYear()) {
  const none = { date: null, yearUnknown: false, error: null };
  if (value === null || value === undefined) return none;
  const bad = () => ({ date: null, yearUnknown: false, error: `Date not understood: "${value instanceof Date ? value.toISOString() : value}"` });
  const ok = (y, m, d, yearUnknown = false) => (valid(y, m, d)
    ? { date: `${y}-${pad(m)}-${pad(d)}`, yearUnknown, error: null }
    : bad());

  if (value instanceof Date) {
    if (isNaN(value.getTime())) return bad();
    return ok(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  }
  if (typeof value === 'number') {
    if (value >= 20000 && value <= 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
      return ok(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
    return bad();
  }
  const s = String(value).trim();
  if (!s) return none;
  let m;

  if ((m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/))) return ok(+m[1], +m[2], +m[3]);

  if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/))) {
    const a = +m[1], b = +m[2];
    const [day, mon] = order === 'mdy' ? [b, a] : [a, b];
    return ok(fullYear(+m[3], nowYear), mon, day);
  }
  if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})$/))) {
    const a = +m[1], b = +m[2];
    const [day, mon] = order === 'mdy' ? [b, a] : [a, b];
    return ok(2000, mon, day, true);
  }

  // '11 Dec 2023', '11 Dec', '11-Dec-23'
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-.,\/]*([A-Za-z]{3,9})\.?(?:[\s\-.,\/]*(\d{2}|\d{4}))?$/))) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon) return m[3] ? ok(fullYear(+m[3], nowYear), mon, +m[1]) : ok(2000, mon, +m[1], true);
  }
  // 'Dec 11, 2023', 'Dec 11'
  if ((m = s.match(/^([A-Za-z]{3,9})\.?[\s\-.]*(\d{1,2})(?:st|nd|rd|th)?(?:[\s\-.,]*(\d{2}|\d{4}))?$/))) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return m[3] ? ok(fullYear(+m[3], nowYear), mon, +m[2]) : ok(2000, mon, +m[2], true);
  }
  return bad();
}

module.exports = { parseSlipDate };
