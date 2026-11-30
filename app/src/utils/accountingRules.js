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
  if (range.from > range.to) return 'The start date must be on or before the end date.';
  const days = Math.round((Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_DAYS) return RANGE_MESSAGE;
  return null;
}

// Same as the server's slug (utils/accounting-xlsx.js)
export function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// '<shop>-accounts-<from>-to-<to>.xlsx', shop = name slug or 'all-shops'
export function excelFileName({ shopName, from, to }) {
  return `${slug(shopName) || 'all-shops'}-accounts-${from}-to-${to}.xlsx`;
}

// Query for /api/accounting/*: All shops (null) sends no location_id
export function accountingQuery(range, locationId) {
  const q = { from: range.from, to: range.to };
  if (locationId != null && locationId !== '') q.location_id = locationId;
  return q;
}

// Lock month only once the shop list, the start view and the locks are
// loaded (locationId undefined = shops not loaded; null = All shops), and
// only for one whole month
export function canLock(state) {
  const st = state || {};
  return st.locationId !== undefined && !!st.startReady && !!st.locksLoaded && !!monthOfRange(st.range);
}
