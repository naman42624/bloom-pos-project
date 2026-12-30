// Pure helpers for the "Type a slip" form and the Excel import screens.
// The copy in slipFormProblem mirrors server/utils/slip-linker.js prepareSlipInput. Change both together.

const t = (v) => String(v == null ? '' : v).trim();

export const EMPTY_SLIP_COPY = 'Type at least a name or phone number for the sender or the receiver.';
export const BAD_AMOUNT_COPY = 'Amount must be a number, like 1800.';

// Returns plain-language copy, or null when the slip can be saved.
export const OTHER_LABEL_COPY = 'Type what the occasion is, or switch off Every year.';

export function slipFormProblem(f) {
  const x = f || {};
  if (!t(x.sender_name) && !t(x.sender_phone) && !t(x.receiver_name) && !t(x.receiver_phone)) return EMPTY_SLIP_COPY;
  if (t(x.amount) !== '') {
    const n = Number(t(x.amount));
    if (!Number.isFinite(n) || n < 0) return BAD_AMOUNT_COPY;
  }
  if (x.occasion === 'other' && x.occasion_yearly && !t(x.occasion_label)) return OTHER_LABEL_COPY;
  return null;
}

// What stays on the form after "Save & next slip": the date and the occasion. Everything else clears.
export function carryOver(f) {
  const x = f || {};
  return {
    occasion: x.occasion || null,
    occasion_label: x.occasion_label || '',
    occasion_yearly: !!x.occasion_yearly,
    slip_date: x.slip_date || '',
    year_unknown: !!x.year_unknown,
    no_date: !!x.no_date,
  };
}

export const emptySlip = () => ({
  sender_phone: '', sender_name: '', receiver_name: '', receiver_phone: '', address: '', relation: '',
  card_message: '', items_text: '', amount: '', ...carryOver({}),
});

// The body for POST /customer-history/slips (and check-duplicate). resolve: { sender?, receiver? } of keep | rename | shared.
export function slipPayload(f, resolve) {
  const x = f || {};
  const body = {
    sender_name: t(x.sender_name), sender_phone: t(x.sender_phone),
    receiver_name: t(x.receiver_name), receiver_phone: t(x.receiver_phone),
    address: t(x.address), relation: t(x.relation), card_message: t(x.card_message), items_text: t(x.items_text),
    amount: t(x.amount),
    occasion: x.occasion || '',
    date: x.no_date ? '' : t(x.slip_date),
  };
  if (x.occasion === 'other') { body.occasion_label = t(x.occasion_label); body.occasion_yearly = !!x.occasion_yearly; }
  if (!x.no_date && body.date && x.year_unknown) body.year_unknown = true;
  if (resolve && Object.keys(resolve).length) body.resolve = resolve;
  return body;
}

// A saved slip (as the profile returns it) back into the form fields, for editing.
export function slipToForm(s) {
  const x = s || {};
  const iso = String(x.slip_date || '').slice(0, 10);
  const yearUnknown = Number(x.year_unknown) === 1 || x.year_unknown === true;
  return {
    sender_phone: x.sender_phone_raw || '', sender_name: x.sender_name || '',
    receiver_phone: x.receiver_phone_raw || '', receiver_name: x.receiver_name || '',
    address: x.address || '', relation: x.relation || '', card_message: x.card_message || '', items_text: x.items_text || '',
    amount: x.amount == null ? '' : String(Number(x.amount)),
    occasion: x.occasion || null, occasion_label: x.occasion_label || '', occasion_yearly: Number(x.occasion_yearly) === 1 || x.occasion_yearly === true,
    slip_date: iso ? (yearUnknown ? iso : slipDayText(iso)) : '', year_unknown: !!iso && yearUnknown, no_date: !iso,
  };
}

export const FIELD_LABELS = {
  sender_name: 'Sender name', sender_phone: 'Sender phone', receiver_name: 'Receiver name', receiver_phone: 'Receiver phone',
  address: 'Address', relation: 'Relation', occasion: 'Occasion', date: 'Date', card_message: 'Card message',
  items_text: 'Items', amount: 'Amount', note: 'Note',
};

export const RELATIONS = ['Mother', 'Father', 'Wife', 'Husband', 'Friend', 'Sister', 'Brother'];

export const COUNT_LABELS = [
  ['ready', 'Ready to import'],
  ['existing', 'Match a customer you already have'],
  ['clash', 'Name differs from the saved one (you will review these)'],
  ['no_phone', 'No phone number (kept, you can link them later)'],
  ['duplicate', 'Already imported (skipped)'],
  ['bad', 'Could not be read (skipped)'],
];

// "Import N now · review M later" numbers from the Check rows counts.
export function importSummary(counts) {
  const c = counts || {};
  const n = (c.ready || 0) + (c.existing || 0) + (c.clash || 0) + (c.no_phone || 0);
  const review = (c.clash || 0) + (c.no_phone || 0);
  return { import_now: n, review_later: review };
}

// Mirrors server/utils/phone-key.js phoneKey: digits only; more than 10 digits starting with 91 or 0 -> last 10.
export function phoneKey(raw) {
  const d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length > 10 && (d.startsWith('91') || d.startsWith('0'))) return d.slice(-10);
  return d;
}
// The number to look up, or '' until there are 10 digits.
export function lookupKey(raw) {
  const k = phoneKey(raw);
  return k.length === 10 ? k : '';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// '2025-12-11' -> '11 Dec 2025'. A year-unknown slip (year 2000) shows '11 Dec' only. Missing date -> emptyText.
export function slipDayText(iso, emptyText = '') {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return emptyText;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}${m[1] === '2000' ? '' : ` ${m[1]}`}`;
}

// How many things wait in Needs review (the chip number): clashes + slips without a phone + possible same-person groups.
export function reviewCount(d) {
  const x = d || {};
  return (x.clashes || []).length + (x.unlinked || []).length + (x.possible_same || []).length;
}

// ---- Faster slip typing (2026-12-26) ----
// Day-first reading of a typed slip date. Mirrors server/utils/slip-dates.js parseSlipDate(value, 'dmy') for text. Change both together.
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad2 = (n) => String(n).padStart(2, '0');
function validDay(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function fullYear(yy, nowYear) {
  if (yy >= 100) return yy;
  return yy <= (nowYear % 100) + 1 ? 2000 + yy : 1900 + yy;
}

// '11 Dec 2025' -> { iso: '2025-12-11', yearUnknown: false }; '11 Dec' -> { iso: '2000-12-11', yearUnknown: true }; unreadable -> null.
export function parseSlipDay(text, nowYear = new Date().getFullYear()) {
  const s = t(text);
  if (!s) return null;
  const ok = (y, m, d, yearUnknown = false) => (validDay(y, m, d) ? { iso: `${y}-${pad2(m)}-${pad2(d)}`, yearUnknown } : null);
  let m;
  if ((m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/))) return ok(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/))) return ok(fullYear(+m[3], nowYear), +m[2], +m[1]);
  if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})$/))) return ok(2000, +m[2], +m[1], true);
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-.,\/]*([A-Za-z]{3,9})\.?(?:[\s\-.,\/]*(\d{2}|\d{4}))?$/))) {
    const mon = MONTH_NUM[m[2].slice(0, 3).toLowerCase()];
    if (mon) return m[3] ? ok(fullYear(+m[3], nowYear), mon, +m[1]) : ok(2000, mon, +m[1], true);
  }
  if ((m = s.match(/^([A-Za-z]{3,9})\.?[\s\-.]*(\d{1,2})(?:st|nd|rd|th)?(?:[\s\-.,]*(\d{2}|\d{4}))?$/))) {
    const mon = MONTH_NUM[m[1].slice(0, 3).toLowerCase()];
    if (mon) return m[3] ? ok(fullYear(+m[3], nowYear), mon, +m[2]) : ok(2000, mon, +m[2], true);
  }
  return null;
}

// The typed date moved by delta days, as '12 Dec 2025' ('12 Dec' when it has no year; it wraps inside the year). Null when unreadable.
export function shiftSlipDay(text, delta) {
  const p = parseSlipDay(text);
  if (!p) return null;
  const [y, mo, d] = p.iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + Number(delta || 0)));
  if (p.yearUnknown) dt.setUTCFullYear(2000);
  return slipDayText(`${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`);
}

// For the calendar: a full date only ('' when the box has no year or cannot be read).
export function slipDayToIso(text) {
  const p = parseSlipDay(text);
  return p && !p.yearUnknown ? p.iso : '';
}
export const isoToSlipDay = (iso) => slipDayText(iso);

// "Swap sender ↔ receiver": phones and names change places, everything else stays.
export function swapParties(f) {
  const x = f || {};
  return { ...x, sender_phone: x.receiver_phone, sender_name: x.receiver_name, receiver_phone: x.sender_phone, receiver_name: x.sender_name };
}

// "Same as last time": fills receiver name, phone, relation and address, but only boxes that are still empty.
export function fillFromLastSlip(f, last) {
  const x = { ...(f || {}) };
  if (!last) return x;
  for (const [k, v] of [['receiver_name', last.receiver_name], ['receiver_phone', last.receiver_phone], ['relation', last.relation], ['address', last.address]]) {
    if (!t(x[k]) && t(v)) x[k] = t(v);
  }
  return x;
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
// 'Same as last time: Priya (Wife), Model Town'
export function lastSlipLabel(last) {
  const l = last || {};
  const who = t(l.receiver_name) || t(l.receiver_phone);
  const rel = t(l.relation);
  const head = [who, who && rel ? `(${rel})` : rel].filter(Boolean).join(' ');
  const addr = t(l.address) ? cut(t(l.address), 30) : '';
  return `Same as last time: ${[head, addr].filter(Boolean).join(', ')}`;
}

// The name box after a phone match changes. auto = the name the app filled in last time ('' if the box holds typed text).
// Empty box -> the match fills it. A box still holding the app's own fill follows the new match (or clears).
// Text the person typed is never touched.
export function nameAfterMatch(current, auto, found) {
  const cur = t(current);
  const mine = !cur || (!!auto && cur === auto);
  if (!mine) return { name: current, auto: '' };
  if (found && found.name) return { name: found.name, auto: found.name };
  return { name: '', auto: '' };
}
