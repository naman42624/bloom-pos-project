/* Spare bills (bills PR 2, 2026-11-30): pure rules for the owner's Spare
 * bills screen, the paper-bill form and Sale Details. Tested by
 * scripts/test-spare-rules.js. The server (routes/bill-spares.js,
 * utils/hand-bill.js) decides; these only choose what to offer and show.
 */
import { computeBill } from './gst';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const PLACE_LABELS = {
  owner: 'With the owner',
  register: "Already in that day's register",
};

// ₹ text the way the server writes it: whole rupees, or 2 decimals
export function rupees(n) {
  const p = Math.round((Number(n) || 0) * 100);
  return `₹${p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2)}`;
}

/* What the owner can do with one spare.
 *   open                          -> link a sale, type a paper bill, mark Not used
 *   used, linked to a normal sale -> open the sale, take the number back
 *   used, a paper bill            -> open the sale, change it, mark Not used
 *   not used                      -> nothing */
export function spareActions(spare) {
  if (!spare) return [];
  if (spare.status === 'open') return ['link', 'hand', 'not_used'];
  if (spare.status === 'used' && spare.sale_id) {
    return spare.entry_mode === 'spare' ? ['open_sale', 'edit_hand', 'not_used'] : ['open_sale', 'unlink'];
  }
  return [];
}

/* "Where is the money?" choices for a paper bill. topups: GET
 * /bill-spares/:id/topups rows { sale_id, amount_left }. opts.method 'upi'
 * hides the top-ups (that amount is cash). opts.current { topupSaleId,
 * amount }: the paper bill being changed took `amount` from that top-up,
 * which it gives back first, so it counts as left. */
export function moneyPlaceOptions(topups, opts) {
  const o = opts || {};
  const out = [
    { key: 'owner', label: PLACE_LABELS.owner },
    { key: 'register', label: PLACE_LABELS.register },
  ];
  if (o.method === 'upi') return out;
  const left = new Map();
  for (const t of Array.isArray(topups) ? topups : []) {
    const id = Number(t && t.sale_id);
    if (Number.isInteger(id) && id > 0) left.set(id, Math.round((Number(t.amount_left) || 0) * 100));
  }
  const cur = o.current;
  if (cur && Number(cur.topupSaleId) > 0) {
    const id = Number(cur.topupSaleId);
    left.set(id, (left.get(id) || 0) + Math.round((Number(cur.amount) || 0) * 100));
  }
  for (const [id, p] of left) {
    if (p <= 0) continue;
    out.push({ key: `topup:${id}`, label: `Part of the ${rupees(p / 100)} booked at close`, topupSaleId: id, amountLeft: p / 100 });
  }
  return out;
}

/* The paper bill's total, worked out like the server does it (utils/hand-bill.js
 * buildLines): shelf prices include GST, no discount, no delivery, never
 * rounded off. A line with no rate uses the custom-item rate. */
export function handBillTotal(items, cfg) {
  const c = cfg || {};
  const lines = (Array.isArray(items) ? items : []).map((it) => {
    const hasRate = it && it.tax_rate !== undefined && it.tax_rate !== null && it.tax_rate !== '';
    return {
      unitPrice: Number(it && it.price) || 0,
      qty: Number(it && it.quantity) || 0,
      taxRate: hasRate ? Number(it.tax_rate) : (Number(c.default_rate) || 0),
    };
  });
  return computeBill(lines, null, { amount: 0, taxRate: Number(c.delivery_rate) || 0 }, { roundOff: false });
}

/* A payment's reference line in Sale Details. A paper bill's payment keeps
 * where the money is as 'paper:owner|register|topup:<id>'; that is shown in
 * words, never as the raw text. */
export function paymentRefText(ref) {
  const s = String(ref || '').trim();
  if (!s) return '';
  if (s.startsWith('paper:')) {
    if (s === 'paper:owner') return PLACE_LABELS.owner;
    if (s === 'paper:register') return PLACE_LABELS.register;
    if (/^paper:topup:\d+$/.test(s)) return 'From the amount booked at close';
    return '';
  }
  return `Ref: ${s}`;
}

// The money place a paper bill's payment reference names, for editing
export function placeFromRef(ref) {
  const s = String(ref || '');
  if (s === 'paper:owner') return { key: 'owner', topupSaleId: null };
  if (s === 'paper:register') return { key: 'register', topupSaleId: null };
  const m = /^paper:topup:([1-9]\d*)$/.exec(s);
  if (m) return { key: `topup:${m[1]}`, topupSaleId: Number(m[1]) };
  return null;
}

// The chip on a spare's row. Text always says the state (not colour alone).
export function spareChip(spare) {
  const s = spare || {};
  if (s.status === 'open') return { label: 'Empty', tone: 'empty' };
  if (s.status === 'used') return { label: `${s.customer_name || 'Sale'} · ${rupees(s.grand_total)}`, tone: 'used' };
  return { label: 'Not used', tone: 'not_used' };
}

// '2026-11-27' -> '27 Nov'
export function dayMon(day) {
  const [, m, d] = String(day || '').split('-').map(Number);
  if (!m || !d) return '';
  return `${d} ${MONTHS_SHORT[m - 1]}`;
}

// '2026-11' -> 'November 2026'
export function monthLabel(month) {
  const [y, m] = String(month || '').split('-').map(Number);
  if (!y || !m) return '';
  return `${MONTHS_LONG[m - 1]} ${y}`;
}

export function monthOf(day) {
  return String(day || '').slice(0, 7);
}

export function shiftMonth(month, n) {
  const [y, m] = String(month).split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  const yy = Math.floor(idx / 12);
  const mm = (idx % 12) + 1;
  return `${yy}-${String(mm).padStart(2, '0')}`;
}

// First and last day of a month, the last never after today
export function monthRange(month, today) {
  const [y, m] = String(month).split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const from = `${month}-01`;
  let to = `${month}-${String(last).padStart(2, '0')}`;
  if (today && to > today) to = today;
  return { from, to };
}

// The lock that covers this shop and month: its own, or the all-shops one
export function lockFor(locks, locationId, month) {
  const list = Array.isArray(locks) ? locks : [];
  return list.find((k) => k.month === month && Number(k.location_id) === Number(locationId) && k.location_id != null)
    || list.find((k) => k.month === month && k.location_id == null)
    || null;
}

/* The request body for POST/PUT /bill-spares/:id/hand-bill
 * (utils/hand-bill.js parseHandBill). */
export function handBillBody(f) {
  const t = (v) => String(v == null ? '' : v).trim();
  const body = {
    customer_name: t(f.customerName),
    customer_phone: t(f.customerPhone),
    buyer_legal_name: t(f.legalName),
    buyer_gstin: t(f.gstin),
    buyer_address: t(f.address),
    note: t(f.note),
    items: (f.lines || []).map((l) => ({
      product_id: l.product_id || null,
      product_name: t(l.product_name),
      quantity: Number(l.quantity) || 0,
      price: Number(l.price) || 0,
      tax_rate: Number(l.tax_rate) || 0,
    })),
    method: f.method,
  };
  const place = String(f.place || 'owner');
  if (place.startsWith('topup:')) {
    body.money_place = 'topup';
    body.topup_sale_id = Number(place.slice(6));
  } else {
    body.money_place = place;
  }
  const time = t(f.time);
  if (time) body.time = time;
  return body;
}

// ─── Changing a paper bill: pre-fill ─────────────────────────
const paiseText = (p) => (p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2));

// A line's price each, so that saving it unchanged gives the same amount.
// The server keeps the price to the paisa and rounds price × quantity; when
// no price does that (₹100 for 3), the line comes back as 1 × the amount.
export function prefillLine(gross, quantity) {
  const q = Number(quantity) > 0 ? Number(quantity) : 1;
  const grossP = Math.round((Number(gross) || 0) * 100);
  const base = Math.round(grossP / q);
  for (const p of [base, base - 1, base + 1]) {
    if (p >= 0 && Math.round(p * q) === grossP) return { quantity: String(q), price: paiseText(p) };
  }
  return { quantity: '1', price: paiseText(grossP) };
}

// The stored time, blank when it is the 12:00 noon default
export function prefillTime(t) {
  const hhmm = String(t || '').slice(0, 5);
  return hhmm === '12:00' ? '' : hhmm;
}

// Any money left on a close top-up (or this bill sits on one)
export function hasTopupMoney(topups, current) {
  return moneyPlaceOptions(topups, { method: 'cash', current }).some((o) => o.topupSaleId);
}

// ─── Where Spare bills opens ─────────────────────────────────
export function startView(summary, today, activeLocationId) {
  if (summary && Number(summary.open_older) > 0 && summary.oldest) {
    return { month: monthOf(summary.oldest), locationId: summary.oldest_location_id != null ? Number(summary.oldest_location_id) : activeLocationId };
  }
  return { month: monthOf(today), locationId: activeLocationId };
}

// When the month on screen has nothing empty, say where the older ones are
export function olderHint(summary, view) {
  const n = Number(summary && summary.open_older) || 0;
  const v = view || {};
  if (!n || !summary.oldest || Number(v.emptyCount) > 0) return '';
  const locId = summary.oldest_location_id != null ? Number(summary.oldest_location_id) : null;
  if (monthOf(summary.oldest) === v.month && (locId == null || locId === Number(v.locationId))) return '';
  const shop = locId == null ? null : (v.shops || []).find((l) => Number(l.id) === locId);
  const where = `${dayMon(summary.oldest)} ${String(summary.oldest).slice(0, 4)}${shop && shop.name ? ` at ${shop.name}` : ''}`;
  return n === 1
    ? `1 empty spare bill is waiting, from ${where}.`
    : `${n} empty spare bills are waiting. The oldest is from ${where}.`;
}
