/* Accounting (owner only, bills PR 3, 2026-11-30): pure rules for the
 * Accounting screen's top bar and file names. Tested by
 * scripts/test-accounting-rules.js. The server (utils/accounting.js
 * parseRange, utils/accounting-xlsx.js) decides; these keep the app in step.
 */
import { dayMon } from './spareRules';

const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_DAYS = 366; // same as the server

export const RANGE_MESSAGE = 'Pick a range of a year or less.';
export const ORDER_MESSAGE = 'Pick a start date on or before the end date.'; // same as the server

function isRealDay(s) {
  const m = DAY_RE.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}

// '2026-11' -> { from: '2026-11-01', to: '2026-11-30' }, the whole month
// (spareRules.monthRange is different: it stops at today)
export function monthBounds(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, '0')}` };
}

// The month a range covers exactly ('2026-11'), or null for any other range
export function monthOfRange(range) {
  if (!range || !isRealDay(range.from) || !isRealDay(range.to)) return null;
  const ym = range.from.slice(0, 7);
  const whole = monthBounds(ym);
  return whole.from === range.from && whole.to === range.to ? ym : null;
}

// 'November 2026', or '3 Nov – 18 Nov 2026' (the year on both ends when they differ)
export function rangeLabel(range) {
  if (!range || !isRealDay(range.from) || !isRealDay(range.to)) return '';
  const ym = monthOfRange(range);
  if (ym) return `${MONTHS_LONG[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
  const { from, to } = range;
  if (from === to) return `${dayMon(from)} ${from.slice(0, 4)}`;
  if (from.slice(0, 4) === to.slice(0, 4)) return `${dayMon(from)} – ${dayMon(to)} ${to.slice(0, 4)}`;
  return `${dayMon(from)} ${from.slice(0, 4)} – ${dayMon(to)} ${to.slice(0, 4)}`;
}

// null when the server will take the range, else what to fix, in plain words
export function validRange(range) {
  if (!range || !isRealDay(range.from) || !isRealDay(range.to)) return 'Pick both dates.';
  if (range.from > range.to) return ORDER_MESSAGE;
  const days = Math.round((Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_DAYS) return RANGE_MESSAGE;
  return null;
}

// Same as the server's slug (utils/accounting-xlsx.js)
export function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// What names the shop in a file: 'all-shops' only for All shops (no
// locationId); else the name's slug, or 'shop-<id>' when the name is empty
// (the shop list failed to load) or slugs to nothing. Same as the server.
export function shopSlug(shopName, locationId) {
  if (locationId == null || locationId === '') return 'all-shops';
  return slug(shopName) || `shop-${locationId}`;
}

// '<shop>-accounts-<from>-to-<to>.xlsx'
export function excelFileName({ shopName, locationId, from, to }) {
  return `${shopSlug(shopName, locationId)}-accounts-${from}-to-${to}.xlsx`;
}

// Query for /api/accounting/*: All shops (null) sends no location_id
export function accountingQuery(range, locationId) {
  const q = { from: range.from, to: range.to };
  if (locationId != null && locationId !== '') q.location_id = locationId;
  return q;
}

// Lock month only once the shop list (shopsLoaded), the start view and the locks are
// loaded (locationId undefined = shops not loaded; null = All shops), and
// only for one whole month
export function canLock(state) {
  const st = state || {};
  return st.locationId !== undefined && !!st.shopsLoaded && !!st.startReady && !!st.locksLoaded && !!monthOfRange(st.range);
}

// ─── Bills tab ───────────────────────────────────────────────
// One row of /accounting/numbers -> what the row says.
// tone: issued | cancelled | credit | empty | not_used
export function numberLabel(row) {
  const r = row || {};
  const status = String(r.status || '');
  if (r.kind === 'bill') {
    return { title: r.paper ? 'Paper bill' : 'Bill', status, tone: status === 'Cancelled' ? 'cancelled' : 'issued' };
  }
  if (r.kind === 'credit_note') {
    if (status.startsWith('Bill cancelled')) return { title: 'Credit note', status, tone: 'cancelled' };
    const against = /^Credit note against (.+)$/.exec(status);
    return { title: 'Credit note', status: against ? `Against ${against[1]}` : 'Issued', tone: 'credit' };
  }
  if (r.kind === 'spare') {
    return status === 'Not used'
      ? { title: 'Spare bill', status: 'Not used', tone: 'not_used' }
      : { title: 'Spare bill', status: 'Empty', tone: 'empty' };
  }
  return { title: '', status, tone: 'not_used' };
}

// What a tap on a row opens: 'bill' | 'credit_note' | 'spare' (its sheet) | null
export function numberAction(row) {
  const r = row || {};
  if ((r.kind === 'bill' || r.kind === 'credit_note') && r.sale_id != null) return r.kind;
  if (r.kind === 'spare' && r.status === 'Empty spare' && r.spare_id != null) return 'spare';
  return null;
}

// ─── Summary tab ─────────────────────────────────────────────
const toP = (n) => Math.round((Number(n) || 0) * 100);

// One day of summary.days -> the lines shown: Cash, UPI, Other always;
// Refunds, Due and Kept outside register (cash, UPI) only when not 0
export function dayMoneyLines(d) {
  const x = d || {};
  const out = [
    { key: 'cash', label: 'Cash', amount: Number(x.cash) || 0 },
    { key: 'upi', label: 'UPI', amount: Number(x.upi) || 0 },
    { key: 'other', label: 'Other', amount: Number(x.other) || 0 },
  ];
  if (toP(x.refunds)) out.push({ key: 'refunds', label: 'Refunds', amount: Number(x.refunds) });
  if (toP(x.due)) out.push({ key: 'due', label: 'Due', amount: Number(x.due) });
  // Cash and UPI kept apart, as the server and the workbook send them
  if (toP(x.outside_cash)) out.push({ key: 'outside_cash', label: 'Kept outside register — cash', amount: Number(x.outside_cash) });
  if (toP(x.outside_upi)) out.push({ key: 'outside_upi', label: 'Kept outside register — UPI', amount: Number(x.outside_upi) });
  return out;
}

export function daysNewestFirst(days) {
  return [...(days || [])].sort((a, b) => (a.day < b.day ? 1 : (a.day > b.day ? -1 : 0)));
}

// A GST block's business bills (b2b rows) as one line, summed in paise
export function b2bTotals(rows) {
  const p = { taxable: 0, cgst: 0, sgst: 0, total: 0 };
  for (const r of rows || []) for (const k of Object.keys(p)) p[k] += toP(r[k]);
  return { count: (rows || []).length, taxable: p.taxable / 100, cgst: p.cgst / 100, sgst: p.sgst / 100, total: p.total / 100 };
}

// ₹ for Accounting: en-IN grouping, exactly 2 decimals ('₹1,23,456.10');
// a negative amount reads '− ₹40.00'. Grouped by hand so every platform
// prints the same (Hermes may ignore the en-IN locale).
export function accountingRupees(n) {
  const p = toP(n);
  const abs = Math.abs(p);
  const whole = String(Math.floor(abs / 100));
  const paise = String(abs % 100).padStart(2, '0');
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3;
  return `${p < 0 ? '− ' : ''}₹${grouped}.${paise}`;
}
