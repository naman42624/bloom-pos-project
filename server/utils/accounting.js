/* Accounting figures (bills PR 3, 2026-11-30). Owner only.
 *
 * Every figure here is worked out by one day rule (spec §7.4.3), so the
 * day-wise sales, cash/UPI by day and the GST summary always agree:
 *   - a billed sale counts on its bill_date;
 *   - any other sale counts on its bill day (billDayFromRows: the day it
 *     became fully paid, else the day it was made);
 *   - a cancelled sale never counts;
 *   - a refund counts on the shop-local day it was processed (processed_at,
 *     else created_at), only when processed. A refund on a sale that was
 *     cancelled is left out too, since that sale is not counted.
 * Nothing is recalculated: every amount comes from the stored sale, item,
 * payment, refund and expense figures. Sums are done in paise.
 */
const { todayStr, parseServerDate, shopDayRangeUtc } = require('./time');
const { billDayFromRows } = require('./bill-day');
const { taxByRateRows, shareByRate, deliveryTaxSplit } = require('./invoice-view');
const { SIGNED_AMOUNT } = require('./expense-book');

const RANGE_MESSAGE = 'Pick a range of a year or less.';
const ORDER_MESSAGE = 'Pick a start date on or before the end date.';
const SHOP_MESSAGE = 'Pick a shop from the list.';
const NO_GSTIN_HEADING = 'No GSTIN — not in any return';
const CN_CANCELLED_STATUS = 'Bill cancelled — not in totals';
const MAX_DAYS = 366;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PROCESSED = "COALESCE(r.status, 'processed') = 'processed'";

const P = (n) => Math.round((Number(n) || 0) * 100);
const R = (p) => Math.round(p) / 100;
const dayOfTs = (v) => todayStr(parseServerDate(v));
const asDay = (v) => (v == null || v === '' ? null : String(v).slice(0, 10));
const cleanGstin = (v) => String(v || '').trim().toUpperCase() || null;

function isRealDay(s) {
  const m = DAY_RE.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// { from, to, locationId } or { error }. No from/to: this shop-local month.
function parseRange(query) {
  const q = query || {};
  let { from, to } = q;
  if ((from == null || from === '') && (to == null || to === '')) {
    const today = todayStr();
    const [y, m] = today.split('-').map(Number);
    from = `${today.slice(0, 7)}-01`;
    to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  }
  from = String(from || '');
  to = String(to || '');
  if (!isRealDay(from) || !isRealDay(to) || from > to) return { error: ORDER_MESSAGE };
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_DAYS) return { error: RANGE_MESSAGE };
  let locationId = null;
  if (q.location_id != null && q.location_id !== '' && q.location_id !== 'all') {
    const n = Number(q.location_id);
    if (!Number.isInteger(n) || n <= 0) return { error: SHOP_MESSAGE };
    locationId = n;
  }
  return { from, to, locationId };
}

// UTC bounds of the range for TIMESTAMP columns
function utcBounds({ from, to }) {
  return { start: shopDayRangeUtc(from).start, end: shopDayRangeUtc(to).end };
}

const idList = (ids) => `{${ids.map((i) => Number(i)).join(',')}}`;

// Sales that may count in the range, with their payments, the day each
// counts on, and only those whose day is in the range.
// opts.cancelled: keep cancelled sales (number lists); opts.billedOnly.
async function loadSales(db, range, { cancelled = false, billedOnly = false } = {}) {
  const { start, end } = utcBounds(range);
  const params = [end, start, range.from, start, end];
  let where = `s.created_at < ? AND (s.created_at >= ? OR s.bill_date >= ?
    OR s.id IN (SELECT p.sale_id FROM payments p WHERE p.created_at >= ? AND p.created_at < ?))`;
  if (!cancelled) where += " AND COALESCE(s.status, '') <> 'cancelled'";
  if (billedOnly) where += ' AND s.invoice_number IS NOT NULL';
  if (range.locationId) { where += ' AND s.location_id = ?'; params.push(range.locationId); }
  const rows = await db.prepare(`
    SELECT s.id, s.location_id, l.name AS shop, l.gst_number, s.status, s.sale_number,
           s.invoice_number, to_char(s.bill_date, 'YYYY-MM-DD') AS bill_date, s.created_at,
           s.grand_total, s.taxable_total, s.cgst_total, s.sgst_total, s.bill_version, s.entry_mode,
           s.buyer_gstin, s.buyer_legal_name, s.customer_name,
           s.delivery_charges, s.delivery_tax, s.delivery_tax_rate
    FROM sales s LEFT JOIN locations l ON l.id = s.location_id
    WHERE ${where}
  `).all(...params);
  if (!rows.length) return [];
  const pays = await db.prepare(`
    SELECT id, sale_id, method, amount, outside_register, created_at
    FROM payments WHERE sale_id = ANY(?::int[]) ORDER BY created_at, id
  `).all(idList(rows.map((r) => r.id)));
  const bySale = new Map();
  for (const p of pays) {
    const k = Number(p.sale_id);
    if (!bySale.has(k)) bySale.set(k, []);
    bySale.get(k).push(p);
  }
  const out = [];
  for (const s of rows) {
    const payments = bySale.get(Number(s.id)) || [];
    // A close top-up a paper bill used up whole is a Rs 0 sale: not a sale
    if (s.entry_mode === 'close_topup' && P(s.grand_total) === 0 && payments.every((p) => P(p.amount) === 0)) continue;
    const day = s.bill_date || billDayFromRows(s, payments);
    if (day < range.from || day > range.to) continue;
    out.push({
      id: Number(s.id),
      location_id: Number(s.location_id),
      shop: s.shop || '',
      gstin: cleanGstin(s.gst_number),
      day,
      billed: !!s.invoice_number,
      invoice_number: s.invoice_number || null,
      grand_total: R(P(s.grand_total)),
      taxable_total: R(P(s.taxable_total)),
      cgst_total: R(P(s.cgst_total)),
      sgst_total: R(P(s.sgst_total)),
      bill_version: s.bill_version == null ? null : Number(s.bill_version),
      entry_mode: s.entry_mode || null,
      buyer_gstin: cleanGstin(s.buyer_gstin),
      buyer_legal_name: s.buyer_legal_name || null,
      customer_name: s.customer_name || null,
      status: s.status || null,
      sale_number: s.sale_number || null,
      delivery_charges: R(P(s.delivery_charges)),
      delivery_tax: R(P(s.delivery_tax)),
      delivery_tax_rate: s.delivery_tax_rate == null ? null : Number(s.delivery_tax_rate),
      payments: payments.map((p) => ({
        method: p.method,
        amount: R(P(p.amount)),
        outside_register: Number(p.outside_register) === 1 ? 1 : 0,
        created_at: p.created_at,
      })),
    });
  }
  return out;
}

// Every non-cancelled sale whose counted day is in the range
function countedSales(db, range) {
  return loadSales(db, range);
}

// Processed refunds whose processed day is in the range
async function refundsInRange(db, range) {
  const { start, end } = utcBounds(range);
  const params = [start, end];
  let where = `COALESCE(r.processed_at, r.created_at) >= ? AND COALESCE(r.processed_at, r.created_at) < ? AND ${PROCESSED}`;
  if (range.locationId) { where += ' AND s.location_id = ?'; params.push(range.locationId); }
  const rows = await db.prepare(`
    SELECT r.id, r.sale_id, r.amount, r.refund_method, r.credit_note_number, r.processed_at, r.created_at,
           s.invoice_number, s.location_id, s.status AS sale_status, s.customer_name, s.buyer_gstin, s.buyer_legal_name,
           l.name AS shop, l.gst_number
    FROM refunds r JOIN sales s ON s.id = r.sale_id LEFT JOIN locations l ON l.id = s.location_id
    WHERE ${where}
    ORDER BY COALESCE(r.processed_at, r.created_at), r.id
  `).all(...params);
  return rows.map((r) => ({
    id: Number(r.id),
    sale_id: Number(r.sale_id),
    day: dayOfTs(r.processed_at || r.created_at),
    amount: R(P(r.amount)),
    method: r.refund_method || null,
    credit_note_number: r.credit_note_number || null,
    against_invoice: r.invoice_number || null,
    location_id: Number(r.location_id),
    shop: r.shop || '',
    gstin: cleanGstin(r.gst_number),
    customer: r.customer_name || null,
    buyer_gstin: cleanGstin(r.buyer_gstin),
    buyer_legal_name: r.buyer_legal_name || null,
    sale_cancelled: r.sale_status === 'cancelled',
  }));
}

// A credit note's status, shared by the number list, the bills PDF and the
// workbook: one on a sale cancelled later is listed but counted nowhere.
// refund: a refundsInRange row ({ sale_cancelled, against_invoice }).
function creditNoteStatus(refund) {
  if (refund.sale_cancelled) return CN_CANCELLED_STATUS;
  return refund.against_invoice ? `Credit note against ${refund.against_invoice}` : 'Credit note';
}

// "B4INV/2627/0012" -> { prefix: "B4INV/2627", n: 12 }
function splitNumber(num) {
  const s = String(num || '');
  const i = s.lastIndexOf('/');
  const tail = i >= 0 ? s.slice(i + 1) : s;
  const n = /^\d+$/.test(tail) ? Number(tail) : NaN;
  return { prefix: i >= 0 ? s.slice(0, i) : '', n };
}

function compareNumbers(a, b) {
  const x = splitNumber(a);
  const y = splitNumber(b);
  if (x.prefix !== y.prefix) return x.prefix < y.prefix ? -1 : 1;
  if (Number.isNaN(x.n) || Number.isNaN(y.n)) return String(a) < String(b) ? -1 : (String(a) > String(b) ? 1 : 0);
  return x.n - y.n;
}

// Every number in the range, in number order: bills (paper bills too),
// credit notes, and spares (open = "Empty spare", not_used = "Not used";
// a used spare is listed as its bill).
// loaded (optional): { sales, refunds } already loaded for this range, with
// cancelled sales kept (summary passes its own, so nothing is read twice).
async function numbersInRange(db, range, loaded = null) {
  const params = [range.from, range.to];
  let where = 'b.for_date >= ? AND b.for_date <= ?';
  if (range.locationId) { where += ' AND b.location_id = ?'; params.push(range.locationId); }
  const spares = await db.prepare(`
    SELECT b.id, b.location_id, b.invoice_number, b.status, b.sale_id, b.note,
           to_char(b.for_date, 'YYYY-MM-DD') AS for_date, l.name AS shop,
           s.customer_name, s.buyer_gstin, s.buyer_legal_name, s.grand_total
    FROM bill_spares b LEFT JOIN locations l ON l.id = b.location_id LEFT JOIN sales s ON s.id = b.sale_id
    WHERE ${where}
  `).all(...params);
  const bills = loaded
    ? loaded.sales.filter((s) => s.invoice_number)
    : await loadSales(db, range, { cancelled: true, billedOnly: true });
  const refunds = loaded ? loaded.refunds : await refundsInRange(db, range);

  const byNumber = new Map();
  for (const b of spares) {
    const base = {
      number: b.invoice_number,
      day: b.for_date,
      spare_id: Number(b.id),
      location_id: Number(b.location_id),
      shop: b.shop || '',
      note: b.note || null,
    };
    if (b.status === 'used') {
      // Listed as its bill; filled in from the sale below when it is there
      byNumber.set(b.invoice_number, {
        ...base, kind: 'bill', status: 'Issued', sale_id: b.sale_id == null ? null : Number(b.sale_id),
        customer: b.customer_name || null, business: b.buyer_legal_name || null,
        gstin: cleanGstin(b.buyer_gstin), total: b.grand_total == null ? null : R(P(b.grand_total)), paper: false,
      });
    } else {
      byNumber.set(b.invoice_number, {
        ...base, kind: 'spare', status: b.status === 'not_used' ? 'Not used' : 'Empty spare',
        sale_id: b.sale_id == null ? null : Number(b.sale_id),
        customer: null, business: null, gstin: null, total: null, paper: false,
      });
    }
  }
  for (const s of bills) {
    const prev = byNumber.get(s.invoice_number);
    // A paper bill marked Not used keeps its number as Not used
    if (prev && prev.kind === 'spare') continue;
    byNumber.set(s.invoice_number, {
      kind: 'bill',
      number: s.invoice_number,
      day: s.day,
      status: s.status === 'cancelled' ? 'Cancelled' : 'Issued',
      sale_id: s.id,
      spare_id: prev ? prev.spare_id : null,
      customer: s.customer_name,
      business: s.buyer_legal_name,
      gstin: s.buyer_gstin,
      total: s.grand_total,
      location_id: s.location_id,
      shop: s.shop,
      paper: s.entry_mode === 'spare',
      note: prev ? prev.note : null,
    });
  }
  for (const r of refunds) {
    if (!r.credit_note_number) continue;
    byNumber.set(r.credit_note_number, {
      kind: 'credit_note',
      number: r.credit_note_number,
      day: r.day,
      status: creditNoteStatus(r),
      sale_id: r.sale_id,
      spare_id: null,
      customer: r.customer,
      business: r.buyer_legal_name,
      gstin: r.buyer_gstin,
      total: r.amount,
      location_id: r.location_id,
      shop: r.shop,
      against_invoice: r.against_invoice,
      paper: false,
      note: null,
    });
  }
  return [...byNumber.values()].sort((a, b) => compareNumbers(a.number, b.number));
}

// kind: bill | credit_note | spare (empty spares) | not_used; q: number,
// customer, business or GSTIN, any case
function filterNumbers(rows, { q, kind } = {}) {
  let out = rows;
  if (kind === 'bill' || kind === 'credit_note') out = out.filter((r) => r.kind === kind);
  else if (kind === 'spare') out = out.filter((r) => r.kind === 'spare' && r.status === 'Empty spare');
  else if (kind === 'not_used') out = out.filter((r) => r.kind === 'spare' && r.status === 'Not used');
  const needle = String(q || '').trim().toLowerCase();
  if (needle) {
    out = out.filter((r) => [r.number, r.customer, r.business, r.gstin]
      .some((v) => v && String(v).toLowerCase().includes(needle)));
  }
  return out;
}

// Rows (paise) made to add up exactly to a sale's stored taxable, CGST and
// SGST totals (and, with a total key, its grand total): any paise left over
// (an edit, the round-off) goes on the largest row.
function fitToStored(rows, sale, withTotal) {
  let big = rows[0];
  for (const r of rows) if (r.taxable + r.cgst + r.sgst > big.taxable + big.cgst + big.sgst) big = r;
  const fix = (key, want) => {
    big[key] += want - rows.reduce((t, r) => t + r[key], 0);
  };
  fix('taxable', P(sale.taxable_total));
  fix('cgst', P(sale.cgst_total));
  fix('sgst', P(sale.sgst_total));
  if (withTotal) {
    for (const r of rows) r.total = r.taxable + r.cgst + r.sgst;
    fix('total', P(sale.grand_total));
  }
  return rows;
}

// B2C rate rows of one sale (shared rate table, fitted to the stored totals)
function saleRateRows(sale, items) {
  const rows = taxByRateRows(sale, items).map((r) => ({ rate: r.rate, taxable: r.taxableP, cgst: r.cgstP, sgst: r.sgstP }));
  if (!rows.length) rows.push({ rate: Number(sale.delivery_tax_rate) || 0, taxable: 0, cgst: 0, sgst: 0 });
  return fitToStored(rows, sale, true);
}

// HSN rows of one sale: its saved lines plus delivery under the delivery
// SAC, fitted to the stored totals like the B2C rows.
function saleHsnRows(sale, items, sac) {
  const by = new Map();
  const add = (hsn, qty, taxable, cgst, sgst) => {
    const k = String(hsn || '');
    if (!by.has(k)) by.set(k, { hsn: k, qty: 0, taxable: 0, cgst: 0, sgst: 0 });
    const h = by.get(k);
    h.qty += Number(qty) || 0; h.taxable += taxable; h.cgst += cgst; h.sgst += sgst;
  };
  for (const it of items) add(it.hsn_code, it.quantity, P(it.taxable_value), P(it.cgst_amount), P(it.sgst_amount));
  const d = deliveryTaxSplit(sale);
  if (d.amountP > 0) add(sac, 1, d.taxableP, d.cgstP, d.sgstP);
  const rows = [...by.values()];
  if (!rows.length) rows.push({ hsn: '', qty: 0, taxable: 0, cgst: 0, sgst: 0 });
  return fitToStored(rows, sale, false);
}

// A credit note's split: the same as the printed credit note
// (buildCreditNoteView), shared over the bill's rates by value
function creditNoteSplit(refundP, sale, items) {
  const out = { taxable: 0, cgst: 0, sgst: 0 };
  for (const r of shareByRate(refundP, taxByRateRows(sale, items))) {
    out.taxable += r.taxableP; out.cgst += r.cgstP; out.sgst += r.sgstP;
  }
  return out;
}

async function itemsFor(db, saleIds) {
  const by = new Map();
  if (!saleIds.length) return by;
  const rows = await db.prepare(`
    SELECT sale_id, tax_rate, hsn_code, quantity, taxable_value, cgst_amount, sgst_amount
    FROM sale_items WHERE sale_id = ANY(?::int[]) ORDER BY id
  `).all(idList(saleIds));
  for (const r of rows) {
    const k = Number(r.sale_id);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  return by;
}

async function shopsInScope(db, range, seen) {
  const rows = await db.prepare(`
    SELECT id, name, gst_number, COALESCE(type, 'shop') AS type, is_active FROM locations ORDER BY id
  `).all();
  return rows
    .filter((l) => (range.locationId
      ? Number(l.id) === range.locationId
      : (l.type === 'shop' && Number(l.is_active) === 1) || seen.has(Number(l.id))))
    .map((l) => ({ id: Number(l.id), name: l.name || '', gstin: cleanGstin(l.gst_number) }));
}

// The expense rows of the range (returns negative), one query shared by the
// by-day / by-head figures and the Excel sheet
async function expenseRows(db, range) {
  const params = [range.from, range.to];
  let where = 'e.expense_date >= ? AND e.expense_date <= ?';
  if (range.locationId) { where += ' AND e.location_id = ?'; params.push(range.locationId); }
  const rows = await db.prepare(`
    SELECT to_char(e.expense_date, 'YYYY-MM-DD') AS day, COALESCE(ei.name, e.category, 'Other') AS head,
           e.description, ${SIGNED_AMOUNT} AS amount, COALESCE(pb.name, cu.name, '') AS paid_by, l.name AS shop
    FROM expenses e
    LEFT JOIN expense_items ei ON ei.id = e.item_id
    LEFT JOIN users pb ON pb.id = e.paid_by_user_id
    LEFT JOIN users cu ON cu.id = e.created_by
    LEFT JOIN locations l ON l.id = e.location_id
    WHERE ${where}
    ORDER BY e.expense_date, e.id
  `).all(...params);
  return rows.map((r) => ({
    day: r.day,
    head: String(r.head || '').trim() || 'Other',
    description: r.description || '',
    amount: R(P(r.amount)),
    paid_by: r.paid_by || '',
    shop: r.shop || '',
  }));
}

function expenseTotals(rows) {
  const byDay = new Map();
  const byHead = new Map();
  for (const r of rows) {
    const a = P(r.amount);
    byDay.set(r.day, (byDay.get(r.day) || 0) + a);
    byHead.set(r.head, (byHead.get(r.head) || 0) + a);
  }
  return {
    by_day: [...byDay.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([day, a]) => ({ day, amount: R(a) })),
    by_head: [...byHead.entries()].sort((x, y) => (y[1] - x[1]) || (x[0] < y[0] ? -1 : 1)).map(([head, a]) => ({ head, amount: R(a) })),
  };
}

// First and last number per series, how many, and how many Not used
function numberRanges(rows) {
  const by = new Map();
  for (const r of rows) {
    const { prefix } = splitNumber(r.number);
    if (!by.has(prefix)) by.set(prefix, { prefix, first: r.number, last: r.number, count: 0, not_used: 0, empty: 0, cancelled: 0 });
    const g = by.get(prefix);
    g.count += 1;
    if (r.kind === 'spare' && r.status === 'Not used') g.not_used += 1;
    if (r.kind === 'spare' && r.status === 'Empty spare') g.empty += 1;
    if (r.kind === 'bill' && r.status === 'Cancelled') g.cancelled += 1;
    if (compareNumbers(r.number, g.first) < 0) g.first = r.number;
    if (compareNumbers(r.number, g.last) > 0) g.last = r.number;
  }
  return [...by.values()].sort((a, b) => (a.prefix < b.prefix ? -1 : (a.prefix > b.prefix ? 1 : 0)));
}

// Tax split of each credit-noted refund (Map refund id -> rupees), the same
// as summary() puts in its credit-note totals: only a GST bill at a shop
// with a GSTIN is split, any other credit note has taxes at 0.
async function creditNoteTaxes(db, refunds) {
  const out = new Map();
  const list = refunds.filter((r) => r.credit_note_number);
  if (!list.length) return out;
  const ids = [...new Set(list.map((r) => r.sale_id))];
  const items = await itemsFor(db, ids);
  const rows = await db.prepare(`
    SELECT s.id, s.bill_version, s.delivery_charges, s.delivery_tax, s.delivery_tax_rate, l.gst_number
    FROM sales s LEFT JOIN locations l ON l.id = s.location_id WHERE s.id = ANY(?::int[])
  `).all(idList(ids));
  const sales = new Map(rows.map((r) => [Number(r.id), r]));
  for (const r of list) {
    const sale = sales.get(r.sale_id);
    let sp = { taxable: 0, cgst: 0, sgst: 0 };
    if (sale && Number(sale.bill_version) === 2 && cleanGstin(sale.gst_number)) {
      sp = creditNoteSplit(P(r.amount), sale, items.get(r.sale_id) || []);
    }
    out.set(r.id, { taxable: R(sp.taxable), cgst: R(sp.cgst), sgst: R(sp.sgst) });
  }
  return out;
}

function emptyBlock(gstin) {
  return {
    gstin,
    heading: gstin ? `GSTIN ${gstin}` : NO_GSTIN_HEADING,
    shops: [],
    b2b: [],
    b2c: new Map(),
    old_bills: { count: 0, total: 0 },
    hsn: new Map(),
    credit_notes: { count: 0, amount: 0, taxable: 0, cgst: 0, sgst: 0 },
    total: 0,
  };
}

async function summaryWithRows(db, range) {
  // Loaded once, cancelled sales kept for the number list
  const loadedSales = await loadSales(db, range, { cancelled: true });
  const loadedRefunds = await refundsInRange(db, range);
  const sales = loadedSales.filter((s) => s.status !== 'cancelled');
  const refunds = loadedRefunds.filter((r) => !r.sale_cancelled);
  const seen = new Set([...sales.map((s) => s.location_id), ...refunds.map((r) => r.location_id)]);
  const shops = await shopsInScope(db, range, seen);
  const sacRow = await db.prepare("SELECT value FROM settings WHERE key = 'gst_delivery_sac'").get();
  const sac = (sacRow && sacRow.value) || '9968';

  // Items of the GST sales
  const items = await itemsFor(db, sales.filter((s) => s.bill_version === 2).map((s) => s.id));

  // GST blocks, one per GSTIN (shops with none share one block)
  const blocks = new Map();
  const blockFor = (gstin) => {
    const k = gstin || '';
    if (!blocks.has(k)) blocks.set(k, emptyBlock(gstin));
    return blocks.get(k);
  };
  for (const sh of shops) {
    const b = blockFor(sh.gstin);
    if (!b.shops.includes(sh.name)) b.shops.push(sh.name);
  }

  const totals = { all: [0, 0], billed: [0, 0], unbilled: [0, 0] };
  const days = new Map();
  const dayFor = (day) => {
    if (!days.has(day)) days.set(day, { day, count: 0, cash: 0, upi: 0, other: 0, refunds: 0, outside_cash: 0, outside_upi: 0, due: 0 });
    return days.get(day);
  };

  for (const s of sales) {
    const gP = P(s.grand_total);
    totals.all[0] += 1; totals.all[1] += gP;
    const k = s.billed ? 'billed' : 'unbilled';
    totals[k][0] += 1; totals[k][1] += gP;

    // Day-wise: the sale's own payments on the day the sale counts
    const d = dayFor(s.day);
    d.count += 1;
    let paidP = 0;
    for (const p of s.payments) {
      if (p.method === 'write_off') continue;
      const a = P(p.amount);
      paidP += a;
      if (p.method === 'cash') d.cash += a;
      else if (p.method === 'upi') d.upi += a;
      else d.other += a;
      if (p.outside_register) {
        if (p.method === 'cash') d.outside_cash += a;
        else if (p.method === 'upi') d.outside_upi += a;
      }
    }
    d.due += Math.max(0, gP - paidP);

    // GST
    const b = blockFor(s.gstin);
    if (!b.shops.includes(s.shop)) b.shops.push(s.shop);
    b.total += gP;
    if (s.bill_version !== 2) {
      b.old_bills.count += 1;
      b.old_bills.total += gP;
      continue;
    }
    const its = items.get(s.id) || [];
    // B2B needs a bill number: a buyer GSTIN with no number (a shop with
    // no GSTIN, a spare link taken back) is a B2C sale
    if (s.buyer_gstin && s.invoice_number) {
      b.b2b.push({
        number: s.invoice_number, day: s.day, buyer_gstin: s.buyer_gstin, buyer_legal_name: s.buyer_legal_name,
        taxable: P(s.taxable_total), cgst: P(s.cgst_total), sgst: P(s.sgst_total), total: gP,
      });
    } else {
      for (const r of saleRateRows(s, its)) {
        const key = String(r.rate);
        if (!b.b2c.has(key)) b.b2c.set(key, { rate: r.rate, taxable: 0, cgst: 0, sgst: 0, total: 0 });
        const row = b.b2c.get(key);
        row.taxable += r.taxable; row.cgst += r.cgst; row.sgst += r.sgst; row.total += r.total;
      }
    }
    for (const r of saleHsnRows(s, its, sac)) {
      if (!b.hsn.has(r.hsn)) b.hsn.set(r.hsn, { hsn: r.hsn, qty: 0, taxable: 0, cgst: 0, sgst: 0 });
      const h = b.hsn.get(r.hsn);
      h.qty += r.qty; h.taxable += r.taxable; h.cgst += r.cgst; h.sgst += r.sgst;
    }
  }

  // Refunds: day-wise on their own day; credit notes in their sale's block,
  // taxes from the one credit-note path (creditNoteTaxes)
  const cnTax = await creditNoteTaxes(db, refunds);
  for (const r of refunds) {
    dayFor(r.day).refunds += P(r.amount);
    if (!r.credit_note_number) continue;
    const b = blockFor(r.gstin);
    if (!b.shops.includes(r.shop)) b.shops.push(r.shop);
    const cn = b.credit_notes;
    cn.count += 1;
    cn.amount += P(r.amount);
    const x = cnTax.get(r.id) || { taxable: 0, cgst: 0, sgst: 0 };
    cn.taxable += P(x.taxable); cn.cgst += P(x.cgst); cn.sgst += P(x.sgst);
  }

  const money = (o, keys) => { const x = { ...o }; for (const k of keys) x[k] = R(o[k]); return x; };
  const gst = [...blocks.values()]
    .sort((a, b) => (a.gstin == null) - (b.gstin == null) || String(a.gstin || '').localeCompare(String(b.gstin || '')))
    .map((b) => ({
      gstin: b.gstin,
      heading: b.heading,
      shops: b.shops,
      b2b: b.b2b.sort((x, y) => compareNumbers(x.number, y.number)).map((x) => money(x, ['taxable', 'cgst', 'sgst', 'total'])),
      b2c: [...b.b2c.values()].sort((x, y) => x.rate - y.rate).map((x) => money(x, ['taxable', 'cgst', 'sgst', 'total'])),
      old_bills: { count: b.old_bills.count, total: R(b.old_bills.total) },
      hsn: [...b.hsn.values()].sort((x, y) => x.hsn.localeCompare(y.hsn)).map((x) => money(x, ['taxable', 'cgst', 'sgst'])),
      credit_notes: money(b.credit_notes, ['amount', 'taxable', 'cgst', 'sgst']),
      total: R(b.total),
    }));

  const dayRows = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => ({
    day: d.day,
    count: d.count,
    cash: R(d.cash),
    upi: R(d.upi),
    other: R(d.other),
    refunds: R(d.refunds),
    net: R(d.cash + d.upi + d.other - d.refunds),
    outside_cash: R(d.outside_cash),
    outside_upi: R(d.outside_upi),
    due: R(d.due),
  }));

  const numbers = await numbersInRange(db, range, { sales: loadedSales, refunds: loadedRefunds });
  const pair = ([count, p]) => ({ count, total: R(p) });
  const expenseList = await expenseRows(db, range);
  const data = {
    range: { from: range.from, to: range.to, location_id: range.locationId || null },
    shops,
    sales: { all: pair(totals.all), billed: pair(totals.billed), unbilled: pair(totals.unbilled) },
    gst,
    days: dayRows,
    expenses: expenseTotals(expenseList),
    ranges: numberRanges(numbers),
  };
  // The rows behind the figures, for the Excel workbook (not sent by the routes)
  return { data, refunds: loadedRefunds, numbers, expense_rows: expenseList };
}

async function summary(db, range) {
  return (await summaryWithRows(db, range)).data;
}

module.exports = {
  parseRange, countedSales, refundsInRange, numbersInRange, filterNumbers, summary,
  summaryWithRows, creditNoteTaxes, numberRanges, cleanGstin,
  compareNumbers, splitNumber, addDays, creditNoteStatus,
  RANGE_MESSAGE, ORDER_MESSAGE, SHOP_MESSAGE, NO_GSTIN_HEADING, CN_CANCELLED_STATUS,
};
