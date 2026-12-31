/* Stock by variant: pure helpers for the Stock screens (tested by
 * scripts/test-stock-rules.js). Counts are pieces and may be below 0
 * ("Count needed"); a pack (bunch, box) is only for typing arrivals. */

const toNum = (v) => {
  if (v === null || v === undefined) return NaN;
  const s = String(v).trim();
  if (s === '') return NaN;
  return Number(s);
};

// 12 · 12.5 · −2 (a real minus sign)
export function fmtQty(q) {
  const n = Number(q) || 0;
  const abs = Math.round(Math.abs(n) * 100) / 100;
  const text = Number.isInteger(abs) ? String(abs) : String(abs);
  return n < 0 ? `−${text}` : text;
}

// { key, label } for a variant row, or null when nothing to say
export function stockStatus(v) {
  const q = Number(v && v.qty) || 0;
  if (q < 0) return { key: 'count', label: 'Count needed' };
  if (v && v.low_at != null && q <= Number(v.low_at)) return { key: 'low', label: 'Low' };
  return null;
}

// Pieces from packs × pack size; null when packs is not a number above 0
export function piecesFrom(packs, packSize) {
  const p = toNum(packs);
  if (!Number.isFinite(p) || p <= 0) return null;
  const s = toNum(packSize);
  const size = Number.isFinite(s) && s > 0 ? s : 1;
  return Math.round(p * size * 100) / 100;
}

// Price per piece from price per pack; null when no price
export function perPiece(pricePerPack, packSize) {
  const p = toNum(pricePerPack);
  if (!Number.isFinite(p) || p < 0) return null;
  const s = toNum(packSize);
  const size = Number.isFinite(s) && s > 0 ? s : 1;
  return Math.round((p / size) * 100) / 100;
}

// "Teddy · Brown · Medium"; Standard shows the item's name alone
export function variantName(item, v) {
  if (!v || v.is_default) return item ? item.name : '';
  return `${item ? item.name : ''} · ${v.label}`;
}

// Standard is left out of pickers when the item has other kinds and
// nothing is booked on Standard (it would only confuse)
function showInPicker(item, v) {
  if (!v.is_default) return true;
  const hasKinds = item.variants.some((x) => !x.is_default);
  return !hasKinds || Number(v.qty) !== 0;
}

// Picker rows: recent picks first (in that order), then by item name, with
// Standard before an item's kinds. search matches item or kind, any case.
// sellable: checkout's "From stock" — only sold-as-is items' kinds that
// have a selling price (stock PR 3)
export const isSellableKind = (item, v) => Number(item && item.sold_as_is) === 1
  && v && v.selling_price != null && v.selling_price !== '' && v.is_active !== 0;

export function pickerRows(items, recentIds = [], search = '', { sellable = false } = {}) {
  const q = String(search || '').trim().toLowerCase();
  const all = [];
  for (const item of items || []) {
    for (const v of item.variants || []) {
      if (!showInPicker(item, v)) continue;
      if (sellable && !isSellableKind(item, v)) continue;
      const title = variantName(item, v);
      if (q && !title.toLowerCase().includes(q)) continue;
      all.push({ item, variant: v, title });
    }
  }
  const recentSet = new Set(recentIds.map(Number));
  const recent = recentIds.map((id) => all.find((r) => Number(r.variant.id) === Number(id))).filter(Boolean).map((r) => ({ ...r, recent: true }));
  const rest = all.filter((r) => !recentSet.has(Number(r.variant.id)))
    .sort((a, b) => a.item.name.localeCompare(b.item.name) || (b.variant.is_default ? 1 : 0) - (a.variant.is_default ? 1 : 0))
    .map((r) => ({ ...r, recent: false }));
  return [...recent, ...rest];
}

export function rememberRecent(list, id, max = 8) {
  return [Number(id), ...(list || []).map(Number).filter((x) => x !== Number(id))].slice(0, max);
}

// Typed shelf numbers → lines to send; blank boxes are "not counted"
export function countLines(typed) {
  const out = [];
  for (const [id, raw] of Object.entries(typed || {})) {
    const n = toNum(raw);
    if (!Number.isFinite(n)) continue;
    out.push({ variant_id: Number(id), counted: n });
  }
  return out;
}

export function countProblem(raw) {
  if (raw == null || String(raw).trim() === '') return '';
  const n = toNum(raw);
  if (!Number.isFinite(n)) return 'Type a number.';
  if (n < 0) return 'Type 0 or more.';
  return '';
}

export function diffWords(diff) {
  const d = Math.round(Number(diff) * 100) / 100;
  if (!d) return 'Same as the app';
  return d < 0 ? `${fmtQty(-d)} fewer than the app had` : `${fmtQty(d)} more than the app had`;
}

// One history row in words. Older rows store the amount without a sign, so
// the sign comes from the kind of movement; a by-hand change has none.
const IN_TYPES = { arrived: 'Came in', purchase: 'Came in (purchase order)', transfer_in: 'Came from another shop', return: 'Given back (sale undone)' };
const OUT_TYPES = { usage: 'Sold or used', sale: 'Sold', sold: 'Sold', transfer_out: 'Sent to another shop', wastage: 'Thrown away', thrown_away: 'Thrown away' };
export function historyLine(t) {
  const q = Math.abs(Number(t && t.quantity) || 0);
  const type = (t && t.type) || '';
  if (type === 'counted') {
    const d = Number(t.qty_after) - Number(t.qty_before);
    const change = !d ? '0' : d > 0 ? `+${fmtQty(d)}` : fmtQty(d);
    return { what: `Counted: ${fmtQty(t.qty_after)} on the shelf`, change };
  }
  if (IN_TYPES[type]) return { what: IN_TYPES[type], change: `+${fmtQty(q)}` };
  if (OUT_TYPES[type]) return { what: `${OUT_TYPES[type]}${t.reason ? ` (${t.reason})` : ''}`, change: fmtQty(-q) };
  if (type === 'adjustment') return { what: 'Changed by hand', change: fmtQty(q) };
  return { what: type.replace(/_/g, ' '), change: fmtQty(q) };
}

// "30 Dec" or "30 Dec, 2:05 pm". Times are stored as shop-local text, so
// they are read as written, not shifted. A date-only value (some databases
// keep this column as a plain date) shows no hour at all.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtWhen(ts) {
  if (!ts) return '';
  const s = String(ts);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return s;
  let [, , mo, d, h, mi] = m;
  if (/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const dt = new Date(s);
    if (Number.isNaN(dt.getTime())) return s;
    mo = String(dt.getMonth() + 1); d = String(dt.getDate()); h = String(dt.getHours()); mi = String(dt.getMinutes()).padStart(2, '0');
  }
  const day = `${Number(d)} ${MONTHS[Number(mo) - 1]}`;
  if (h == null) return day;
  const hr = Number(h);
  return `${day}, ${hr % 12 || 12}:${mi} ${hr < 12 ? 'am' : 'pm'}`;
}
