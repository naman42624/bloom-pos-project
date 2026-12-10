// Readers for the "Paste WhatsApp order" feature: price codes, phone numbers, money, item lines, dates.
// Pure functions, no I/O.

// Shop price code: letters A-I are digits 1-9, O is 0. Upper case only, 2 to 5 letters, no leading O.
const CODE_DIGITS = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, I: 9, O: 0 };

export function decodePriceCode(token) {
  if (typeof token !== 'string' || !/^[A-IO]{2,5}$/.test(token) || token[0] === 'O') return null;
  let n = 0;
  for (const ch of token) n = n * 10 + CODE_DIGITS[ch];
  return n;
}

// Finds a 10 digit Indian mobile number in the text. Spaces, dashes, a leading +91, 91 or 0 are ignored.
export function readPhone(text) {
  const candidates = String(text || '').match(/\+?\d[\d\s-]{8,}\d/g) || [];
  for (const c of candidates) {
    let d = c.replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    if (d.length === 10) return d;
  }
  return null;
}

const num = (s) => Number(String(s).replace(/,/g, ''));

// Amount in a short text. With several numbers the most explicit one wins:
// 1) an amount followed by /-   2) an amount after @   3) after Rs / Rs. / INR / the rupee sign
// 4) an amount after the word total   5) the whole text being just a number. Otherwise null.
export function readMoney(text) {
  const t = String(text || '');
  const AMT = '(\\d[\\d,]*(?:\\.\\d+)?)';
  const tries = [
    new RegExp(AMT + '\\s*\\/-'),
    new RegExp('@\\s*(?:rs\\.?|₹)?\\s*' + AMT, 'i'),
    new RegExp('(?:rs\\.?|inr|₹)\\s*' + AMT, 'i'),
    new RegExp('total\\s*(?:is|:|-)?\\s*(?:rs\\.?|₹)?\\s*' + AMT, 'i'),
    new RegExp('^\\s*' + AMT + '\\s*$'),
  ];
  for (const re of tries) {
    const mm = t.match(re);
    if (mm) return num(mm[1]);
  }
  return null;
}

// Splits a message into item parts: on new lines, commas (not inside 1,000), and on "and" / "&"
// only when a quantity follows (so "red and pink flowers" stays together).
export function itemParts(text) {
  const raw = String(text || '').split(/\n|,(?!\d)|\s+(?:and|&)\s+(?=\d)/i);
  const out = [];
  for (const piece of raw) {
    const t = piece.trim();
    if (!t) continue;
    const qm = t.match(/^(\d+)\s+(?=\D)/);
    const qty = qm ? Number(qm[1]) : null;
    let unit = null;
    const at = t.match(/@\s*(?:rs\.?|₹)?\s*(\d[\d,]*)/i) || t.match(/(\d[\d,]*)\s*\/-/);
    if (at) unit = num(at[1]);
    else {
      // A code is an upper case token anywhere on the line (stars and punctuation around it are ignored).
      // Two or more candidates (HI ACE) are ambiguous, and a candidate that opens the line
      // next to other words (BE happy) is just a word, so neither counts as a code.
      const words = t.split(/\s+/).map((w) => w.replace(/^[*.,!()]+|[*.,!()]+$/g, '')).filter(Boolean);
      const cands = words.map((w, i) => ({ i, c: decodePriceCode(w) })).filter((x) => x.c != null);
      if (cands.length === 1 && (cands[0].i > 0 || words.length === 1)) unit = cands[0].c;
    }
    const value = unit == null ? null : (qty != null ? qty * unit : unit);
    out.push({ text: t, qty, unit, value });
  }
  return out;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n) => String(n).padStart(2, '0');
const iso = (y, mo, d) => `${y}-${pad(mo)}-${pad(d)}`;

function shopToday(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const g = (t) => Number(parts.find((x) => x.type === t).value);
  return { y: g('year'), mo: g('month'), d: g('day') };
}
function addDays({ y, mo, d }, n) {
  const dt = new Date(Date.UTC(y, mo - 1, d + n));
  return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

// Reads a delivery date and/or time. The shop date comes from the given time zone, never the device.
// Returns only the keys found (date, time, asap) or null.
export function readWhen(text, { now, timeZone }) {
  let t = String(text || '');
  const today = shopToday(now, timeZone);
  const todayIso = iso(today.y, today.mo, today.d);
  const res = {};
  const low = t.toLowerCase();

  const mon = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
  const dm = new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?' + mon + '\\b', 'i');
  const md = new RegExp('\\b' + mon + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*(?:am|pm|:))', 'i');
  let day = null, month = null, mm;
  if ((mm = t.match(dm))) { day = Number(mm[1]); month = MONTHS.indexOf(mm[2].toLowerCase()) + 1; t = t.replace(mm[0], ' '); }
  else if ((mm = t.match(md))) { month = MONTHS.indexOf(mm[1].toLowerCase()) + 1; day = Number(mm[2]); t = t.replace(mm[0], ' '); }

  if (day != null && day >= 1 && day <= 31) {
    let year = today.y;
    if (iso(year, month, day) < todayIso) year += 1;
    res.date = iso(year, month, day);
  } else if (/\b(tomorrow|tmrw|tomorow)\b/.test(low)) res.date = addDays(today, 1);
  else if (/\b(today|aaj)\b/.test(low)) res.date = todayIso;

  if (/\b(abhi|asap|right now|immediately)\b/.test(low)) { res.asap = true; if (!res.date) res.date = todayIso; }

  const tm = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i) || t.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (tm) {
    let h = Number(tm[1]); const min = tm[2] ? Number(tm[2]) : 0; const ap = tm[3] && tm[3].toLowerCase();
    if (ap && h >= 1 && h <= 12) { if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; res.time = `${pad(h)}:${pad(min)}`; }
    else if (!ap) res.time = `${pad(h)}:${pad(min)}`;
  }
  return Object.keys(res).length ? res : null;
}
