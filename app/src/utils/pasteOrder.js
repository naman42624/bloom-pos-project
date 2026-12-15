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
// With two numbers on one line the first one is returned.
export function readPhone(text) {
  const re = /(?:^|\D)(?:\+?91[\s-]?|0)?(\d(?:[\s-]?\d){9})(?!\d)/g;
  const mm = re.exec(String(text || ''));
  return mm ? mm[1].replace(/\D/g, '') : null;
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

// The item text without its price: the code word (at index codeIdx of the words), "@500/-" and a trailing "500/-".
const bareWord = (w) => w.replace(/^[*.,!()]+|[*.,!()]+$/g, '');
function cleanItemName(t, codeWord) {
  let toks = t.split(/\s+/).filter(Boolean);
  const at = codeWord ? toks.findIndex((w) => bareWord(w) === codeWord) : -1;
  if (at >= 0) toks = toks.filter((_, i) => i !== at);
  return toks.join(' ')
    .replace(/@\s*(?:rs\.?|₹)?\s*\d[\d,]*(?:\s*\/-)?/gi, ' ').replace(/\d[\d,]*\s*\/-/g, ' ')
    .replace(/(?:^|\s)\*+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').replace(/[\s*,\-–]+$/, '').trim();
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
    let unit = null, codeWord = null;
    const at = t.match(/@\s*(?:rs\.?|₹)?\s*(\d[\d,]*)/i) || t.match(/(\d[\d,]*)\s*\/-/);
    if (at) unit = num(at[1]);
    else {
      // A code is an upper case token anywhere on the line (stars and punctuation around it are ignored).
      // Two or more candidates (HI ACE) are ambiguous, and a candidate that opens the line
      // next to other words (BE happy) is just a word, so neither counts as a code.
      const words = t.split(/\s+/).map((w) => w.replace(/^[*.,!()]+|[*.,!()]+$/g, '')).filter(Boolean);
      const cands = words.map((w, i) => ({ i, c: decodePriceCode(w) })).filter((x) => x.c != null);
      if (cands.length === 1 && (cands[0].i > 0 || words.length === 1)) { unit = cands[0].c; codeWord = words[cands[0].i]; }
    }
    const value = unit == null ? null : (qty != null ? qty * unit : unit);
    out.push({ text: t, name: cleanItemName(t, codeWord), qty, unit, value });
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

// Month names only as whole words ("Mayur", "Janakpuri", "Marine" are not months), or cut short with a dot.
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\\.|\\b)';
const monthNo = (name) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
// True when y-mo-d is a real day (no 31 April, no 29 February outside a leap year).
function realDay(y, mo, d) {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
// Words that may sit next to a bare 10/12 on a line that is still just a date.
const WHEN_FILLER = /\b(?:date|time|delivery|deliver|on|by|at|for|the|of|before|after|around|till|until|today|tomorrow|tmrw|tomorow|kal|aaj|morning|evening|afternoon|night|noon|asap|urgent|abhi|ko|se|tak|baje|pe|hai|bhejna|send|subah|shaam|dopahar|raat|midnight|between|to|tonight|parso|parson|day|after|tomorrow|turant|jaldi|chahiye|right|now|immediately|fast|jitna|ho|sake|bhejo|please|pls|plz|ji|bhai|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;
function onlyWhenWordsLeft(rest) {
  return rest.replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, ' ').replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g, ' ')
    .replace(WHEN_FILLER, ' ').replace(/[^a-z0-9]+/gi, '') === '';
}

// True when the text is only date/time words and numbers ("evening 6-7", "kal shaam 6 baje").
// Time words need this unless the line already reads as When, so "Night market road" stays an address.
function pureWhen(rest) {
  return onlyWhenWordsLeft(rest.replace(/\d+(?:st|nd|rd|th)?/gi, ' '));
}
// Hour as written plus an optional am/pm to 24 h; a bare 1-8 is pm, 9-11 am, 12 noon (ruling P1).
function hourOf(h, ap) {
  if (ap) return ap === 'pm' ? (h < 12 ? h + 12 : h) : (h === 12 ? 0 : h);
  return h >= 1 && h <= 8 ? h + 12 : h;
}
const hhmm = (h, min) => (h >= 0 && h <= 23 && min <= 59 ? `${pad(h)}:${pad(min)}` : null);
const dayBefore = (isoDate) => { const [y, mo, d] = isoDate.split('-').map(Number); return addDays({ y, mo, d }, -1); };
const TIME_WORDS = [[/\b(?:morning|subah)\b/, '12:00'], [/\b(?:afternoon|dopahar)\b/, '16:00'],
  [/\b(?:evening|shaam)\b/, '20:00'], [/\b(?:night|raat|tonight)\b/, '22:00']];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// Days from today to the next day/month (this year, or next year once passed).
const daysAhead = (today, day, month) => {
  const now = Date.UTC(today.y, today.mo - 1, today.d);
  let at = Date.UTC(today.y, month - 1, day);
  if (at < now) at = Date.UTC(today.y + 1, month - 1, day);
  return (at - now) / 86400000;
};
const isHourRange = (a, b) => { a = Number(a); b = Number(b); return (b === a + 1 && b <= 12) || (a === 12 && b === 1); };

// Reads a delivery date and/or time. The shop date comes from the given time zone, never the device.
// Returns only the keys found (date, time, asap, midnight, datePassed, badDate) or null. badDate is the text of a
// date that does not exist (31/4, 31 feb); no date is set for it. datePassed marks a date up to 31 days ago
// (kept in this year); older ones roll to next year. midnight means 23:59 on the night before the date
// (tonight with no date); only an exact "12" counts ("raat 12:30" is 00:30). Time words (evening, before 5,
// 6-7, N baje) need a line of only date/time words, or `lenient`. 10-12-2026 and, when lenient, 10-12 are dates.
// A bare 10/12 counts only when the line is just the date (a time and words like "evening" may sit
// beside it), or with `lenient` (the line follows a Date / When heading): "Flat 23/4" is an address.
export function readWhen(text, { now, timeZone, lenient = false }) {
  let t = String(text || '');
  const today = shopToday(now, timeZone);
  const todayIso = iso(today.y, today.mo, today.d);
  const res = {};
  const low = t.toLowerCase();

  const dm = new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?' + MONTH, 'i');
  const md = new RegExp('\\b' + MONTH + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*(?:am|pm|:))', 'i');
  let day = null, month = null, found = null, mm;
  if ((mm = t.match(dm))) { day = Number(mm[1]); month = monthNo(mm[2]); found = mm[0]; }
  else if ((mm = t.match(md))) { month = monthNo(mm[1]); day = Number(mm[2]); found = mm[0]; }
  else if ((mm = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/)) && Number(mm[2]) >= 1 && Number(mm[2]) <= 12
    && (lenient || onlyWhenWordsLeft(t.replace(mm[0], ' ')))) {
    day = Number(mm[1]); month = Number(mm[2]); found = mm[0]; // 10/12 = 10 December, next coming
  } else if ((mm = t.match(/\b(\d{1,2})-(\d{1,2})-\d{2,4}\b/) || (lenient && t.match(/\b(\d{1,2})-(\d{1,2})\b(?!\s*(?:am|pm|:))/i)))
    // a bare 5-6, 6-7 or 12-1 is a time range (the later hour), never a date
    && !(mm[0].split('-').length === 2 && /^\s*\d{1,2}\s*-\s*\d{1,2}\s*$/.test(t) && isHourRange(mm[1], mm[2]))
    // a two-part 10-12 is a date only when nothing but a Date word sits beside it ("evening 6-7" is a time)
    && (mm[0].split('-').length > 2 || /^(?:[^a-z0-9]|date|on|for)*$/i.test(t.replace(mm[0], ' ')))
    // a two-part 5-7 more than 90 days ahead is a time slot, not a date (5-1 in December is still 5 January)
    && (mm[0].split('-').length > 2 || daysAhead(today, Number(mm[1]), Number(mm[2])) <= 90)
    && Number(mm[2]) >= 1 && Number(mm[2]) <= 12) {
    day = Number(mm[1]); month = Number(mm[2]); found = mm[0]; // 10-12-2026 is a date, never a time range
  }
  if (found) t = t.replace(found, ' ');
  // Weekday, parso, tonight and the words below only count on a line of just date/time words, or one known to be When.
  const wordy = lenient || pureWhen(t);

  if (found) {
    let year = today.y, passed = false;
    if (iso(year, month, day) < todayIso) {
      // Up to 31 days ago the date is read as this year and flagged; older ones mean next year.
      const ago = (Date.UTC(today.y, today.mo - 1, today.d) - Date.UTC(year, month - 1, day)) / 86400000;
      if (ago <= 31) passed = true; else year += 1;
    }
    if (day >= 1 && realDay(year, month, day)) { res.date = iso(year, month, day); if (passed) res.datePassed = true; }
    else res.badDate = found.trim();
  } else if (wordy && /\bday\s+after\s+(?:tomorrow|tmrw)\b|\bparsoo?n?\b/.test(low)) res.date = addDays(today, 2);
  else if (/\b(tomorrow|tmrw|tomorow|kal)\b/.test(low)) res.date = addDays(today, 1);
  else if (/\b(today|aaj)\b/.test(low) || (wordy && /\btonight\b/.test(low))) res.date = todayIso;
  else {
    // A weekday name means its next coming day (1 to 7 days ahead; the same weekday is next week).
    const wd = WEEKDAYS.findIndex((w) => new RegExp('\\b' + w + '\\b').test(low));
    if (wd >= 0 && wordy) {
      const dow = new Date(Date.UTC(today.y, today.mo - 1, today.d)).getUTCDay();
      res.date = addDays(today, ((wd - dow + 6) % 7) + 1);
    }
  }

  // ASAP words count only on a when-only line, so "Surprise hai, jaldi mat batana" stays a note.
  if (wordy && /\b(abhi|asap|urgent|right now|immediately|turant|jaldi|jitna jaldi ho sake)\b/.test(low) || /^[\s*]*fast[\s.!*]*$/.test(low)) { res.asap = true; if (!res.date && !res.badDate) res.date = todayIso; }

  // The words below ("midnight", "before 5", "6-7", "evening") only count on a line that is just
  // date/time words, or one already known to be a When line.
  const lowT = t.toLowerCase();

  // Midnight: 23:59 on the night before the date (tonight when there is no date).
  if (wordy && /\bmidnight\b|\b12\s*baje\s*raat\b|\braat\s*12\b(?!\s*[:.]\s*\d)/.test(lowT)) {
    let d = res.date || null;
    const ord = !d && lowT.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/);
    if (ord) { // "12th midnight": the next 12th, this month if it has not passed
      let mo = today.mo, y = today.y;
      if (iso(y, mo, Number(ord[1])) < todayIso) { mo += 1; if (mo > 12) { mo = 1; y += 1; } }
      if (realDay(y, mo, Number(ord[1]))) d = iso(y, mo, Number(ord[1]));
    }
    // Only the word "today" (no date given) keeps tonight; a date of today means the night before it.
    const viaWord = d && !found && !ord;
    res.date = d && !(viaWord && d === todayIso) ? dayBefore(d) : todayIso;
    if (res.date < todayIso) res.datePassed = true;
    res.time = '23:59'; res.midnight = true;
    return res;
  }

  let hm = null;
  const before = wordy && (lowT.match(/\b(?:before|till|until)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/)
    || lowT.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*tak\b/));
  const range = wordy && !before && lowT.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
  if (before) hm = hhmm(hourOf(Number(before[1]), before[3]), before[2] ? Number(before[2]) : 0);
  else if (range) { // a range gives the later time
    const ap = range[6] || range[3];
    hm = hhmm(hourOf(Number(range[4]), ap), range[5] ? Number(range[5]) : 0);
  } else {
    const tm = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i) || t.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (tm) {
      let h = Number(tm[1]); const min = tm[2] ? Number(tm[2]) : 0; const ap = tm[3] && tm[3].toLowerCase();
      if (!ap && h === 12 && wordy && /\b(?:raat|night)\b/.test(lowT)) h = 0; // "raat 12:30" is 00:30
      if (ap && h >= 1 && h <= 12) { if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; hm = `${pad(h)}:${pad(min)}`; }
      else if (!ap) hm = `${pad(h)}:${pad(min)}`;
    } else if (wordy) {
      const bj = lowT.match(/\b(\d{1,2})(?::(\d{2}))?\s*baje\b/);
      if (bj) hm = hhmm(hourOf(Number(bj[1]), null), bj[2] ? Number(bj[2]) : 0);
      else for (const [re, at] of TIME_WORDS) if (re.test(lowT)) { hm = at; break; }
    }
  }
  if (hm) res.time = hm;
  return Object.keys(res).length ? res : null;
}

// ---------------------------------------------------------------------------
// Message -> labelled lines -> fields -> Log Order form.
// ctx = { now, timeZone, words: [{phrase, meaning}], isOwner, vendors: [{id, name}] }

export const LABELS = ['when', 'receiver', 'phone', 'address', 'landmark', 'card', 'from', 'item', 'total', 'advance',
  'cod', 'pending', 'pickup_pay', 'customer', 'vendor', 'vendor_ref', 'note', 'pickup', 'paid', 'occasion', 'ignore'];
const OWNER_ONLY = ['vendor', 'vendor_ref'];
const MONEY_LABELS = ['total', 'advance', 'cod', 'pending', 'pickup_pay'];

// Built-in heading words: [label, phrases]. Matched case-insensitively at the start of a line.
const HEADINGS = [
  ['when', ['date', 'time']],
  ['receiver', ['receiver', 'receiver name', 'recipient', 'deliver to', 'to', 'for', 'name', 'naam', 'rcvr']],
  ['phone', ['phone', 'mobile', 'number', 'receiver number', 'receiver phn. no.', 'contact', 'mob', 'ph', 'cont', 'no.', 'whatsapp']],
  ['address', ['address', 'receiver address', 'location', 'delivery at', 'add', 'addr', 'loc', 'pata', 'deliver at']],
  ['landmark', ['landmark', 'near', 'opp', 'opposite', 'behind', 'nearby']],
  ['card', ['message', 'message on card', 'printed message card', 'card', 'msg', 'card message', 'note on card', 'likhna hai', 'wish', 'wishes']],
  ['from', ['from', 'sender', 'regards', 'by', 'bhejne wala']],
  ['item', ['item', 'items', 'products', 'product']],
  ['total', ['total']],
  ['advance', ['adv', 'advance', 'advance paid', 'booking amount', 'token']],
  ['paid', ['paid', 'full paid', 'payment done', 'paid online', 'gpay done', 'paytm done', 'phonepe done', 'upi done']],
  ['cod', ['cod', 'payment on delivery', 'cash on delivery', 'pay on delivery', 'delivery pe payment', 'collect cash']],
  ['pending', ['payment pending', 'note payment pending', 'pending', 'udhaar', 'baad mein dega', 'later payment', 'credit']],
  ['pickup_pay', ['payment on pick up', 'payment on pickup', 'balance', 'baaki', 'remaining']],
  ['customer', ['customer', 'customer name']],
  ['pickup', ['self pick', 'self pickup', 'pickup', 'pick up', 'khud le jayenge', 'shop se le lenge', 'collect', 'takeaway']],
  ['occasion', ['occasion']],
  ['note', ['note', 'instructions', 'ready krke photo bhej dena', 'photo bhejna', 'call before', 'call karke', 'surprise', 'don\'t call', 'ring mat karna']],
];
// Everyday words that are also ordinary text: they count as a heading only before a ":" / "-" or as the whole line,
// so "Bunch for mom" or "Near the shop" is never read as a heading.
const STRICT_PHRASES = new Set(['to', 'for', 'name', 'by', 'near', 'add', 'no.']);
// Note phrases keep the whole line as the note (the words are the note) when the line is short and has no item in it.
const WHOLE_LINE_NOTES = new Set(['ready krke photo bhej dena', 'photo bhejna', 'call before', 'call karke', 'surprise', 'don\'t call', 'ring mat karna']);
const BUILT_IN = HEADINGS.flatMap(([label, phrases]) => phrases.map((phrase) => ({
  phrase, label, source: 'built-in', strict: STRICT_PHRASES.has(phrase), whole: label === 'note' && WHOLE_LINE_NOTES.has(phrase),
}))).sort((a, b) => b.phrase.length - a.phrase.length);

// When and occasion words are read from the line itself (readWhen / OCCASION_WORDS), not as headings. Listed for the words screen.
const WHEN_WORDS = ['abhi', 'abhi bhejna', 'turant', 'jaldi', 'urgent', 'asap', 'immediately', 'right now', 'fast', 'jitna jaldi ho sake',
  'aaj', 'today', 'kal', 'tomorrow', 'parso', 'day after tomorrow', 'tonight', 'aaj raat', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
// word -> OCCASIONS key (app/src/utils/occasions.js); null = a known occasion with no matching chip.
const OCCASION_WORDS = [
  [/\b(?:birthday|b['’]?day|hbd)\b/i, 'birthday'], [/\banniversary\b|\banniv\b/i, 'anniversary'],
  [/\bvalentine/i, 'valentines'], [/\bmother['’]?s\s+day\b/i, 'mothers_day'],
  [/\bsympathy\b|\bcondolence\b|\bfuneral\b|\bshraddhanjali\b|\bshradhanjali\b/i, 'sympathy'],
  [/\bget\s+well\b/i, 'get_well'], [/\bcongrat(?:s|ulations)\b/i, 'congratulations'],
  [/\bnew\s*born\b|\bnew\s+baby\b/i, 'new_baby'],
  [/\bfather['’]?s\s+day\b|\bwedding\b|\bshaadi\b|\bengagement\b|\bsagai\b|\bhouse\s*warming\b|\bgriha\s*pravesh\b/i, null],
];

const ITEM_WORDS = new Set(('bunch arrangement bouquet rose roses lily lilly orchid carnation gerbera flower flowers cake '
  + 'chocolate chocolates dairy milk ferrero kitkat balloon balloons foil box basket vase paper wrapping wrap ribbon tag '
  + 'gajra gajre petals kg dry fruit teddy marigold marigolds genda garland garlands').split(' '));

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripStars = (t) => t.replace(/\s*\*+\s*$/, '');
const trimTail = (t) => String(t || '').replace(/[\s,]+$/, '').trim();
const hasDigit = (t) => /\d/.test(t);
const wordCount = (t) => t.split(/\s+/).filter(Boolean).length;
const isPureAmount = (t) => /^\s*(?:rs\.?|₹|inr)?\s*\d[\d,]*(?:\.\d+)?\s*(?:\/-)?\s*$/i.test(t);

function hasItemWord(t) {
  return t.toLowerCase().split(/[^a-z]+/).some((w) => w && (ITEM_WORDS.has(w) || (w.endsWith('s') && ITEM_WORDS.has(w.slice(0, -1)))));
}

// True when the line is a phone number (good or bad): a readPhone hit, or 11+ digits with no letters.
function looksLikePhone(t) {
  if (readPhone(t)) return true;
  return !/[a-z]/i.test(t) && t.replace(/\D/g, '').length >= 11;
}

function headingList(ctx) {
  const learned = (ctx.words || [])
    .filter((w) => w && w.phrase && LABELS.includes(w.meaning) && (ctx.isOwner || !OWNER_ONLY.includes(w.meaning)))
    .map((w) => ({ phrase: String(w.phrase).trim().toLowerCase(), label: w.meaning, source: 'learned' }))
    .sort((a, b) => b.phrase.length - a.phrase.length);
  return [...learned, ...BUILT_IN].map((h) => ({ // learned words win
    ...h, re: new RegExp('^' + escRe(h.phrase).replace(/\s+/g, '\\s*') + (h.strict ? '(?:\\s*([:\\-–]+)\\s*|$)' : '(?:\\s*([:\\-–]+)\\s*|\\s+|$)') + '(.*)$', 'i'),
  }));
}

// Matches a heading word at the start of the line.
// Returns {label, source, rest, sep} or null. sep is true when ":" or "-" follows the phrase.
function matchHeading(text, heads) {
  const t = stripStars(text.trim());
  for (const h of heads) {
    const mm = t.match(h.re);
    if (!mm) continue;
    const rest = mm[2].trim();
    if (h.whole) {
      if (hasDigit(rest) || wordCount(rest) > 3 || hasItemWord(rest)) continue;
      return { label: h.label, source: h.source, rest: t, sep: false, phrase: h.phrase, whole: true };
    }
    return { label: h.label, source: h.source, rest, sep: !!mm[1], phrase: h.phrase };
  }
  return null;
}

function matchVendor(text, ctx) {
  if (!ctx.isOwner) return null;
  const t = text.trim().toLowerCase();
  return (ctx.vendors || []).find((v) => {
    const n = String(v.name || '').trim().toLowerCase();
    return n && (t === n || (t.startsWith(n) && /^[\s:\-–]/.test(t.slice(n.length))));
  }) || null;
}

// The label-like phrase before ":" or "-", or a whole short line. Used for "Always read X as Y?".
export function headWord(line) {
  const t = stripStars(String(line || '').trim());
  const mm = t.match(/^([^:\-–]+?)\s*[:\-–]/);
  const cand = (mm ? mm[1] : t).replace(/[.\s]+$/, '').trim();
  if (!cand || hasDigit(cand) || wordCount(cand) > 4 || !/[a-z]/i.test(cand)) return null;
  return cand.toLowerCase();
}

// A heading inside a block ends the block when it is clearly a heading
// ("Location - x", a bare "Address") or a money heading ("Total 1000/-").
const endsBlock = (h) => h.sep || h.whole || h.rest === '' || MONEY_LABELS.includes(h.label);
// Headings that never open a block: the lines after them are not theirs.
const NO_BLOCK = ['pickup', 'paid', 'occasion', 'note'];

// The label a line gets as part of an open block, or null when the block does not take it.
function blockLine(block, t, ctx) {
  if (looksLikePhone(t) && !/[a-z]/i.test(t.replace(/^\+?91/, ''))) return 'phone';
  // The first line under a bare Date / When heading may carry a bare 10/12 beside other words.
  if (block.label === 'when') return readWhen(t, { ...ctx, lenient: block.count++ === 0 }) ? 'when' : null;
  if (MONEY_LABELS.includes(block.label)) return isPureAmount(t) ? block.label : null;
  if (block.label === 'item') {
    if (block.count++ === 0) return 'item';
    return hasItemWord(t) || itemParts(t).some((x) => x.value != null) ? 'item' : 'note';
  }
  if (block.label === 'card' && /^-\s*\S/.test(t)) return 'from';
  return block.label;
}

// Pass 1: headings, blocks, vendors and the "line before Delivery at" customer hint.
function labelHeadings(raw, ctx) {
  const heads = headingList(ctx);
  const out = [];
  let block = null;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i].trim();
    const put = (label, source = 'built-in') => out.push({ text: raw[i], label, source });
    if (!t) { put('ignore'); block = null; continue; }
    if (/^delivery\s+at\b/i.test((raw[i + 1] || '').trim()) && !looksLikePhone(t)) { put('customer'); block = null; continue; }
    if (matchVendor(t, ctx)) { put('vendor'); block = null; continue; }
    const h = matchHeading(t, heads);
    if (block && !(h && endsBlock(h))) {
      const label = blockLine(block, t, ctx);
      if (label) { put(label, block.source); continue; }
      block = null;
    }
    if (h) {
      const label = h.label === 'total' && /@\s*(?:rs\.?|₹)?\s*\d/i.test(h.rest) ? 'item' : h.label;
      put(label, h.source);
      block = h.rest === '' && !NO_BLOCK.includes(label) ? { label, source: h.source, count: 0 } : null;
      continue;
    }
    block = null;
    put(null);
  }
  return out;
}

// Pass 2: unlabelled lines that read as a phone, a sign-off, an item or a date/time.
function labelByContent(lines, ctx) {
  let last = null;
  for (const line of lines) {
    const t = line.text.trim();
    if (line.label === null) {
      if (looksLikePhone(t)) line.label = 'phone';
      else if (/^-\s*\S/.test(t) && (last === 'card' || last === 'from') && !hasItemWord(t) && !itemParts(t).some((x) => x.value != null)) line.label = 'from';
      else if (hasItemWord(t)) line.label = 'item';
      else if (readWhen(t, ctx)) line.label = 'when';
      else if (itemParts(t).some((x) => x.value != null)) line.label = 'item';
    }
    if (line.label && line.label !== 'ignore') last = line.label;
  }
}

// Pass 3: the unlabelled block before the first section is the receiver and address; the rest are notes.
function labelReceiverBlock(lines) {
  const zone = [];
  for (const line of lines) {
    if (line.label === null) zone.push(line);
    else if (!['ignore', 'when', 'occasion'].includes(line.label)) break;
  }
  if (zone.length) {
    const first = zone[0];
    const t = trimTail(first.text);
    const short = zone.find((l) => { const s = trimTail(l.text); return !hasDigit(s) && wordCount(s) <= 4; });
    const name = t.includes(',') ? first : short;
    for (const l of zone) l.label = l === name ? 'receiver' : 'address';
  }
  for (const line of lines) if (line.label === null) line.label = 'note';
}

export function labelLines(text, ctx = {}) {
  const c = withDefaults(ctx);
  const raw = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const lines = labelHeadings(raw, c);
  labelByContent(lines, c);
  labelReceiverBlock(lines);
  return lines;
}

function withDefaults(ctx) {
  return { now: new Date(), timeZone: 'Asia/Kolkata', words: [], isOwner: false, vendors: [], ...ctx };
}

// The part of a line that is the value for its label: the text after a matching heading word,
// or the whole line. A bare heading on its own ("Address") gives ''.
function lineValue(lines, i, heads) {
  const line = lines[i];
  const t = line.text.trim();
  const h = matchHeading(t, heads);
  let v = t;
  if (h && h.label === line.label) {
    v = h.rest;
    // A bare heading, or one repeated as its own value ("Address - address"), is a placeholder: it keeps its label and gives no value.
    if (!h.whole && v.replace(/\s+/g, ' ').toLowerCase() === h.phrase.replace(/\s+/g, ' ')) v = '';
  } else if (h && h.label === 'total' && line.label === 'item') v = h.rest; // "Total 4 gajre ..." is an item
  if (['item', 'from', 'note'].includes(line.label)) v = v.replace(/^[-•]\s*/, '');
  return trimTail(stripStars(v));
}

const firstMoney = (vals) => { for (const v of vals) { const n = readMoney(v); if (n != null) return n; } return null; };

// The first occasion named on any line that is not a person, place or phone. Unknown occasions give null.
const NOT_OCCASION = ['landmark', 'phone', 'customer', 'vendor', 'vendor_ref', 'from', 'ignore'];
function readOccasion(lines) {
  for (const line of lines) {
    if (NOT_OCCASION.includes(line.label)) continue;
    // A guessed receiver or address line counts only when it is short and has no digit (it may be "get well soon").
    if (['receiver', 'address'].includes(line.label) && (hasDigit(line.text) || wordCount(line.text.trim()) > 4)) continue;
    for (const [re, key] of OCCASION_WORDS) if (key && re.test(line.text)) return key;
  }
  return null;
}

// Item lines for the order: one per part when every part has its own price and they add up to the order price;
// otherwise one line with the joined clean text at the order price (null when unknown).
function orderItems(parts, price) {
  if (!parts.length) return [];
  const sum = parts.reduce((a, x) => a + (x.value ?? 0), 0);
  if (parts.every((x) => x.value != null) && (price == null || price === sum)) {
    return parts.map((x) => ({ name: x.qty != null ? x.name.replace(/^\d+\s+/, '') : x.name, quantity: x.qty != null ? x.qty : 1, price: x.unit }));
  }
  return [{ name: parts.map((x) => x.name).join(', '), quantity: 1, price: price ?? null }];
}

const PASSED = 'This date has already passed — check it';

export function fieldsFromLines(lines, ctx = {}) {
  const c = withDefaults(ctx);
  const heads = headingList(c);
  const by = {};
  lines.forEach((line, i) => {
    if (!line.label || line.label === 'ignore') return;
    (by[line.label] = by[line.label] || []).push(lineValue(lines, i, heads));
  });
  const get = (label) => by[label] || [];
  const warnings = [];

  const when = {};
  const whenNotes = [];
  lines.forEach((line, i) => {
    if (line.label !== 'when') return;
    const v = lineValue(lines, i, heads);
    const h = matchHeading(line.text, heads);
    const asNote = () => {
      const head = h && h.label === 'when' && h.rest ? headWord(line.text) : null;
      whenNotes.push(head ? `${head[0].toUpperCase()}${head.slice(1)}: ${v}` : v);
    };
    // The line already reads as When (a heading, a block, or a tap), so a bare 10/12 on it counts.
    const got = readWhen(v, { ...c, lenient: true });
    if (got) {
      for (const [k, val] of Object.entries(got)) if (k !== 'badDate' && when[k] == null) when[k] = val;
      // A day that does not exist (31/4) sets no date; the words are kept in the note.
      if (got.datePassed && !warnings.includes(PASSED)) warnings.push(PASSED);
      if (got.badDate) { warnings.push(`Date looks wrong: ${got.badDate}`); asNote(); }
      return;
    }
    // Only a whole line that is a learned When phrase ("jaldi bhejo", "turant") means as soon as possible.
    // Anything else unreadable ("Time - evening") goes to the note; a bare "Date:" heading gives nothing.
    if (h && h.label === 'when' && h.source === 'learned' && !h.rest) when.asap = true;
    else if (v) asNote();
  });

  // Receiver; "name, address" on one line splits at the first comma.
  let receiverName = '';
  const addressParts = [];
  const recv = get('receiver').find(Boolean);
  if (recv) {
    const at = recv.indexOf(',');
    receiverName = at >= 0 ? recv.slice(0, at).trim() : recv;
    if (at >= 0 && trimTail(recv.slice(at + 1))) addressParts.push(trimTail(recv.slice(at + 1)));
  }
  addressParts.push(...get('address').filter(Boolean));
  let address = addressParts.join(', ');
  const landmark = get('landmark').filter(Boolean).join(', ');
  if (landmark) address = address ? `${address}, Landmark: ${landmark}` : `Landmark: ${landmark}`;

  let receiverPhone = null;
  for (const v of get('phone')) { receiverPhone = readPhone(v); if (receiverPhone) break; }
  for (const line of lines) {
    const runs = line.text.match(/\d[\d\s-]*\d/g) || [];
    const long = runs.map((r) => r.replace(/\D/g, '')).find((d) => d.length >= 11);
    if (long && !readPhone(line.text)) warnings.push(`Phone looks wrong: ${long}`);
  }

  // Sender lines go to the sender, not the card; a phone on one becomes the sender phone.
  let senderPhone = null;
  const senders = [];
  for (const v of get('from').filter(Boolean)) {
    const ph = readPhone(v);
    let name = v;
    if (ph) { if (!senderPhone) senderPhone = ph; name = v.replace(/(?:\+?91[\s-]?|0)?\d(?:[\s-]?\d){9}/, ' ').replace(/\s+/g, ' ').replace(/^[\s,:\-–]+|[\s,:\-–]+$/g, ''); }
    if (name) senders.push(name);
  }
  const senderName = senders.join(', ');
  const card = get('card').filter(Boolean);

  const items = get('item').filter(Boolean);
  const parts = items.flatMap((v) => itemParts(v));
  const total = firstMoney(get('total'));
  const partValues = parts.map((x) => x.value).filter((x) => x != null);
  let price = null, priceSource = null;
  if (total != null) { price = total; priceSource = 'total'; }
  else if (partValues.length) { price = partValues.reduce((a, b) => a + b, 0); priceSource = 'parts'; }

  // "Paid in full" words; a line like "paid 500" is an amount already paid, not the whole order.
  let paidInFull = false, paidAmount = null;
  for (const v of get('paid')) { const n = readMoney(v); if (n != null) paidAmount = paidAmount ?? n; else paidInFull = true; }
  const advance = firstMoney(get('advance')) ?? (paidAmount != null && paidAmount === price ? null : paidAmount);
  if (paidAmount != null && paidAmount === price) paidInFull = true;
  const occasion = readOccasion(lines);
  const codAmount = firstMoney(get('cod'));
  const pendingAmount = firstMoney(get('pending'));
  const pickupPayAmount = firstMoney(get('pickup_pay'));
  const plan = codAmount != null ? 'cod' : (by.pending ? 'dues' : 'open');
  if (plan === 'cod' && price != null && codAmount !== price - (advance || 0)) {
    warnings.push(`Collect on delivery ₹${codAmount} but the order is ₹${price}`);
  }

  const pendingName = get('pending').map((v) => v.replace(/(?:rs\.?|₹|inr)?\s*\d[\d,]*(?:\.\d+)?\s*(?:\/-)?/gi, '').trim()).find(Boolean);
  const customerHint = get('customer').find(Boolean) || pendingName || '';

  const vendor = lines.filter((l) => l.label === 'vendor').map((l) => matchVendor(l.text, c)).find(Boolean);

  const fulfilment = by.pickup || by.pickup_pay ? 'pickup' : 'delivery';
  const fulfilmentGuessed = fulfilment === 'delivery' && !address && !by.address && !by.landmark;

  const asap = !!when.asap;
  const date = when.date || readWhen('today', c).date;
  const timeGuessed = !asap && !when.time;
  const time = asap ? null : (when.time || '17:00');
  const starred = lines.some((l) => { const t = l.text.trim(); return l.label !== 'ignore' && /\*$/.test(t) && !/^\*/.test(t); });

  if (fulfilment === 'delivery' && !address) warnings.push('No address found');
  if (fulfilment === 'delivery' && !receiverPhone) warnings.push('No phone found');
  if (!items.length) warnings.push('No item found');
  if (price == null) warnings.push('No price found — add it on the next screen');

  const fields = {
    asap, date, time, timeGuessed, fulfilment, fulfilmentGuessed, receiverName, receiverPhone, address,
    cardMessage: card.join('\n'), itemText: items.join(', '), itemParts: parts, items: orderItems(parts, price), price, priceSource,
    paidInFull, occasion,
    rush: asap || starred || !!when.midnight, midnight: !!when.midnight, datePassed: !!when.datePassed,
    senderName, senderPhone, advance, plan, codAmount, pendingAmount, pickupPayAmount, customerHint,
    vendorId: vendor ? vendor.id : null, vendorRef: get('vendor_ref').find(Boolean) || '', notes: [...whenNotes, ...get('note').filter(Boolean), ...get('occasion').filter(Boolean)],
  };
  return { fields, warnings };
}

export function parseOrderMessage(text, ctx = {}) {
  const lines = labelLines(text, ctx);
  const { fields, warnings } = fieldsFromLines(lines, ctx);
  return { lines, fields, warnings };
}

// The whole item text is one custom item; a price with no item text still gives one line to fix.
function formItems(f) {
  if (f.itemText) return [{ product_id: null, product_name: f.itemText, quantity: 1, unit_price: f.price ?? 0 }];
  if (f.price != null) return [{ product_id: null, product_name: 'Order from WhatsApp', quantity: 1, unit_price: f.price }];
  return [];
}

// Fields -> the pre-fill Log Order takes. The whole item text is one custom item.
export function pasteToForm(f) {
  const note = [...(f.notes || [])];
  if (f.timeGuessed) note.push('Any time before 5 PM');
  if (f.cardMessage) note.push(`Card message: ${f.cardMessage}`);
  return {
    channel: 'whatsapp',
    fulfilment: f.fulfilment,
    receiverName: f.receiverName,
    receiverPhone: f.receiverPhone,
    deliveryAddress: f.address,
    scheduledDate: f.date,
    scheduledTime: f.time,
    priority: f.rush ? 'rush' : 'normal',
    note: note.join('\n'),
    items: formItems(f),
    balancePlan: f.plan,
    codAmount: f.codAmount,
    ownerAdvance: f.advance ? { amount: f.advance, method: 'upi' } : null,
    customerHint: f.customerHint,
    vendorId: f.vendorId,
    vendorRef: f.vendorRef,
  };
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayMonth = (isoDate) => {
  const [, mo, d] = String(isoDate || '').split('-').map(Number);
  return mo && d ? `${d} ${SHORT_MONTHS[mo - 1]}` : '';
};

// Fields -> what Quick Checkout (Phone & online) is filled with. `isOwner` decides who may
// see the owner advance and vendor: anyone else gets a note for the owner to check instead.
export function pasteToCheckout(f, { isOwner } = {}) {
  const orderType = f.fulfilment === 'pickup' ? 'pickup' : 'delivery';
  let paymentMode = 'open';
  if (f.plan === 'cod') paymentMode = orderType === 'delivery' ? 'later' : 'open';
  else if (f.plan === 'dues') paymentMode = 'credit';
  const notes = [...(f.notes || [])];
  if (f.timeGuessed) notes.push('Any time before 5 PM');
  if (f.midnight) notes.push(`Midnight — night of ${dayMonth(f.date)}`);
  let advance = f.advance ? { amount: f.advance, method: 'upi' } : null;
  let paidInFull = !!f.paidInFull;
  if (!isOwner) {
    if (advance) notes.push(`Advance ₹${advance.amount} — taken by owner?`);
    if (paidInFull) notes.push('Paid in full — taken by owner?');
    advance = null;
    paidInFull = false;
  }
  // A pickup with no sender: the person read as receiver is who picks it up, so they are the customer.
  const pickupSelf = orderType === 'pickup' && !f.senderName && !f.senderPhone && !f.customerHint;
  return {
    channel: 'whatsapp',
    orderType,
    scheduledDate: f.date,
    scheduledTime: f.time || null,
    rush: !!f.rush,
    senderName: pickupSelf ? f.receiverName || '' : f.senderName || f.customerHint || '',
    senderPhone: pickupSelf ? f.receiverPhone || '' : f.senderPhone || '',
    receiverName: pickupSelf ? '' : f.receiverName || '',
    receiverPhone: pickupSelf ? '' : f.receiverPhone || '',
    address: f.address || '',
    cardMessage: f.cardMessage || '',
    occasion: f.occasion || null,
    items: (f.items && f.items.length) ? f.items.map((it) => ({ name: it.name, quantity: it.quantity, price: it.price == null ? null : it.price }))
      : (f.price != null ? [{ name: 'Order from WhatsApp', quantity: 1, price: f.price }] : []),
    notes: notes.filter(Boolean).join('\n'),
    paymentMode,
    advance,
    paidInFull,
    vendorId: isOwner ? f.vendorId || null : null,
    vendorRef: isOwner ? f.vendorRef || '' : '',
  };
}

// Log Order's "Rest of the payment" starting choice. `pasted` is the pasted plan
// ('open' | 'cod' | 'dues'), or null for an order typed by hand. A typed order gets
// 'today' (no chip picked, nothing extra sent, exactly as before). The rider can only
// collect on a delivery, so a pasted COD on a pickup becomes 'open'.
export function balanceChoiceDefault({ pasted, fulfilment } = {}) {
  if (!pasted) return 'today';
  if (pasted === 'cod') return fulfilment === 'delivery' ? 'cod' : 'open';
  if (pasted === 'dues') return 'dues';
  return 'open';
}

// ---------------------------------------------------------------------------
// Words the paste screen and the "WhatsApp order words" settings show.

// Chip names, exactly as staff see them.
export const LABEL_NAMES = {
  when: 'When', receiver: 'Receiver', phone: 'Phone', address: 'Address', landmark: 'Landmark',
  card: 'Card message', from: 'From', item: 'Item', total: 'Total', advance: 'Advance',
  cod: 'Collect on delivery', pending: 'Payment pending', pickup_pay: 'Pay at pickup', customer: 'Customer',
  vendor: 'Vendor', vendor_ref: 'Their order no.', note: 'Note', pickup: 'Pickup', paid: 'Paid in full', occasion: 'Occasion', ignore: 'Ignore',
};
export const OWNER_ONLY_LABELS = [...OWNER_ONLY];

// The labels a person may pick for a line: owner-only ones only for the owner.
export function labelChoices(isOwner) {
  return LABELS.filter((l) => isOwner || !OWNER_ONLY.includes(l));
}

// The built-in heading words, for the read-only list in settings: [{label, phrases}].
export const BUILT_IN_WORDS = HEADINGS.map(([label, phrases]) => ({
  label,
  phrases: label === 'when' ? [...WHEN_WORDS, ...phrases] : label === 'occasion' ? [...phrases, 'birthday', 'bday', 'hbd', 'anniversary', 'valentine', 'mother\'s day', 'father\'s day', 'wedding', 'shaadi', 'engagement', 'sagai', 'get well', 'congratulations', 'congrats', 'sympathy', 'condolence', 'funeral', 'shraddhanjali', 'new born', 'new baby', 'house warming', 'griha pravesh'] : [...phrases],
}));

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

// "8 × 20 + 3 × 55 = ₹325" when the price came from adding up item parts; null otherwise
// (a Total line, no price, or a single part with no quantity has nothing to show).
export function priceWorking(f) {
  if (!f || f.priceSource !== 'parts') return null;
  const valued = (f.itemParts || []).filter((x) => x.value != null);
  if (!valued.length) return null;
  if (valued.length === 1 && valued[0].qty == null) return null;
  const terms = valued.map((x) => (x.qty != null ? `${x.qty} × ${x.unit}` : String(x.value)));
  return `${terms.join(' + ')} = ${rupees(f.price)}`;
}

// The payment plan in one sentence. The owner reads "to you"; everyone else "to the owner".
export function planSentence(f, isOwner) {
  if (!f) return '';
  if (f.plan === 'cod') return `Rider collects ${rupees(f.codAmount || 0)}`;
  const left = f.price != null ? Math.max(0, f.price - (f.advance || 0)) : null;
  if (f.plan === 'dues') {
    const amt = f.pendingAmount != null ? f.pendingAmount : left;
    return amt != null ? `${rupees(amt)} added to the customer's dues` : "The rest is added to the customer's dues";
  }
  if (left == null) return 'Price not known yet — add it on the next screen';
  if (left === 0) return 'Paid in full';
  return `${rupees(left)} left — paid at the counter or to ${isOwner ? 'you' : 'the owner'}`;
}

// A parser warning in words that say what to do next.
export function warningText(w) {
  if (w === 'No phone found') return 'No phone found — tap a line to mark it Phone, or add it on the next screen';
  if (w === 'No item found') return 'No item found — tap a line to mark it Item, or add it on the next screen';
  if (w === 'No address found') return 'No address found — tap a line to mark it Address, or add it on the next screen';
  if (/^Date looks wrong: /.test(w)) return `${w} — pick the date on the next screen`;
  if (/^Phone looks wrong: /.test(w)) return `${w} — check the number on the next screen`;
  return w;
}

// Minutes since the newest sale in the list that was made within `windowMin` minutes
// and is for the same scheduled date, or null. `parse` turns created_at into a Date.
export function recentDuplicate(sales, { date, now = new Date(), windowMin = 10, parse = (v) => new Date(v) } = {}) {
  let best = null;
  for (const s of sales || []) {
    if (!s || !date || String(s.scheduled_date || '').slice(0, 10) !== date) continue;
    const at = parse(s.created_at);
    if (!at || Number.isNaN(at.getTime())) continue;
    const raw = Math.floor((now.getTime() - at.getTime()) / 60000);
    if (raw < -2 || raw >= windowMin) continue; // a clock a minute or two ahead still counts as just now
    const mins = Math.max(0, raw);
    if (!best || mins < best.minutes) best = { minutes: mins, saleId: s.id };
  }
  return best;
}
