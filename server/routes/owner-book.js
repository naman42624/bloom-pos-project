/**
 * Owner's order book (paste-order spec §7, §8). Owner only. Orders paid, or
 * still to be paid, to the owner directly by vendors or direct customers.
 *
 * Money rules:
 * - "Mark paid" records one payment per order for what is left: method upi,
 *   outside_register = 1, received_by = the owner, reference OWNER-BOOK.
 *   It never touches a cash register.
 * - Dues move only when affectsDues(sale); COD moves only on a delivery that
 *   is still on its way (DELIVERY_OPEN).
 * - Undo deletes that one OWNER-BOOK payment and puts everything back.
 */
const express = require('express');
const { getDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { affectsDues, allowsCod } = require('../utils/open-balance');
const { todayStr, getTimezone, localMidnightUtc, shopDayRangeUtc, nowLocal } = require('../utils/time');

const router = express.Router();

const BOOK_REF = 'OWNER-BOOK';
const MAX_IDS = 500;
const ITEMS_SHORT_LEN = 60;
// Delivery states that are finished for good. A failed delivery is NOT
// closed: reattempt sends it back to the rider with its COD.
const DELIVERY_CLOSED = "('delivered', 'cancelled')";
// Only a payment this book made: owner reference, outside the register,
// taken by an owner. A shop payment typed with the same reference never matches.
const BOOK_PAYMENT_SQL = `p.reference_number = ? AND p.outside_register = 1
  AND EXISTS (SELECT 1 FROM users ou WHERE ou.id = p.received_by AND ou.role = 'owner')`;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function httpError(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  return e;
}

// The financial year (1 April to 31 March) that holds the shop-local today.
function currentFinancialYear() {
  const today = todayStr();
  const y = Number(today.slice(0, 4));
  const start = Number(today.slice(5, 7)) >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

// from/to from the query (each defaults to the current financial year),
// as shop-local dates and the matching UTC range for created_at.
function dateRange(query) {
  const fy = currentFinancialYear();
  const from = query.from ? String(query.from) : fy.from;
  const to = query.to ? String(query.to) : fy.to;
  if (!validDate(from) || !validDate(to)) throw httpError(400, 'Pick the dates again. They should look like 2026-04-01.');
  if (from > to) throw httpError(400, 'The start date is after the end date. Pick the dates again.');
  return { from, to, start: shopDayRangeUtc(from).start, end: shopDayRangeUtc(to).end };
}

// The customer whose dues an order sits on (same rule as sales.js).
const PARTY_CUSTOMER_SQL = "(CASE WHEN s.order_type = 'delivery' AND s.sender_customer_id IS NOT NULL THEN s.sender_customer_id ELSE s.customer_id END)";
const VENDOR_NAME_SQL = "NULLIF(BTRIM(s.vendor_name), '')";

// One row per sale with its money split. Book membership is checked by
// IN_BOOK_SQL (needs the pay lateral). Money given back is netted out of paid
// (and the owner share out of owner_received), so a refunded order is never
// shown as Paid.
const BOOK_SELECT = `
  SELECT s.id, s.invoice_number, s.sale_number, s.created_at, s.scheduled_date, s.vendor_order_ref,
    s.vendor_id, ${VENDOR_NAME_SQL} AS vendor_name, v.name AS vendor_row_name,
    s.grand_total, s.owner_paid_claim_at,
    ${PARTY_CUSTOMER_SQL} AS party_customer_id, cu.name AS customer_name,
    pay.paid - ref.refunded AS paid, pay.owner_received - ref.owner_refunded AS owner_received,
    (SELECT LEFT(string_agg(si.product_name, ', ' ORDER BY si.id), ${ITEMS_SHORT_LEN})
       FROM sale_items si WHERE si.sale_id = s.id) AS items_short,
    to_char((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE ?, 'YYYY-MM-DD') AS local_date
  FROM sales s
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(p.amount), 0) AS paid,
      COALESCE(SUM(p.amount) FILTER (WHERE p.outside_register = 1 AND ou.role = 'owner'), 0) AS owner_received
    FROM payments p LEFT JOIN users ou ON ou.id = p.received_by
    WHERE p.sale_id = s.id
  ) pay ON TRUE
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(r.amount), 0) AS refunded, COALESCE(SUM(r.owner_amount), 0) AS owner_refunded
    FROM refunds r WHERE r.sale_id = s.id AND COALESCE(r.status, 'processed') = 'processed'
  ) ref ON TRUE
  LEFT JOIN vendors v ON v.id = s.vendor_id
  LEFT JOIN users cu ON cu.id = ${PARTY_CUSTOMER_SQL}
`;
const IN_BOOK_SQL = `(s.vendor_id IS NOT NULL OR ${VENDOR_NAME_SQL} IS NOT NULL OR s.balance_open = 1
  OR s.owner_paid_claim_at IS NOT NULL OR pay.owner_received > 0)`;

function shapeOrder(row) {
  const total = r2(row.grand_total);
  const paid = r2(row.paid);
  const ownerReceived = r2(row.owner_received);
  return {
    id: row.id,
    invoice_number: row.invoice_number,
    sale_number: row.sale_number,
    created_at: row.created_at,
    scheduled_date: row.scheduled_date,
    vendor_order_ref: row.vendor_order_ref,
    items_short: row.items_short || '',
    grand_total: total,
    owner_received: ownerReceived,
    shop_received: r2(paid - ownerReceived),
    left: r2(total - paid),
    claim_at: row.owner_paid_claim_at,
  };
}

function groupOf(row) {
  if (row.vendor_id != null) {
    return { key: `vendor:${row.vendor_id}`, vendor_id: Number(row.vendor_id), name: row.vendor_row_name || row.vendor_name || 'Vendor', kind: 'vendor' };
  }
  if (row.vendor_name) {
    return { key: `vendor-name:${row.vendor_name.toLowerCase()}`, vendor_id: null, name: row.vendor_name, kind: 'vendor' };
  }
  const cid = row.party_customer_id != null ? Number(row.party_customer_id) : null;
  return { key: `customer:${cid == null ? 'none' : cid}`, vendor_id: null, customer_id: cid, name: row.customer_name || 'No customer', kind: 'customer' };
}

const inTab = (tab, o) => {
  const due = o.left > 0.009;
  if (tab === 'paid') return !due;
  if (tab === 'check') return due && !!o.claim_at;
  return due && !o.claim_at;
};

function likeArg(q) {
  return `%${String(q).trim().slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// GET /api/owner-book?tab=unpaid|check|paid&from&to&q
router.get('/', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const tab = ['unpaid', 'check', 'paid'].includes(req.query.tab) ? req.query.tab : 'unpaid';
    const { from, to, start, end } = dateRange(req.query);
    const params = [getTimezone(), start, end];
    let search = '';
    if (req.query.q && String(req.query.q).trim()) {
      const like = likeArg(req.query.q);
      search = `AND (s.invoice_number ILIKE ? OR s.vendor_order_ref ILIKE ? OR s.vendor_name ILIKE ? OR v.name ILIKE ?
        OR cu.name ILIKE ? OR cu.phone ILIKE ?
        OR s.sale_number ILIKE ? OR EXISTS (SELECT 1 FROM sale_items sq WHERE sq.sale_id = s.id AND sq.product_name ILIKE ?))`;
      params.push(like, like, like, like, like, like, like, like);
    }
    const db = await getDb();
    const rows = await db.prepare(`${BOOK_SELECT}
      WHERE s.status <> 'cancelled' AND s.created_at >= ? AND s.created_at < ? AND ${IN_BOOK_SQL}
      ${search}
      ORDER BY s.created_at DESC, s.id DESC`).all(...params);

    const groups = new Map();
    let count = 0;
    for (const row of rows) {
      const order = shapeOrder(row);
      if (!inTab(tab, order)) continue;
      const g = groupOf(row);
      if (!groups.has(g.key)) groups.set(g.key, { ...g, due: 0, orders: [] });
      const grp = groups.get(g.key);
      grp.orders.push(order);
      grp.due = r2(grp.due + Math.max(0, order.left));
      count += 1;
    }
    const list = [...groups.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'vendor' ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    const due = r2(list.reduce((t, g) => t + g.due, 0));
    res.json({ success: true, data: { tab, from, to, groups: list, totals: { due, count } } });
  } catch (err) { next(err); }
});

// paid_on (shop-local date) at 12:00 shop time, as a UTC timestamp string.
function paymentTime(paidOn) {
  if (paidOn === undefined || paidOn === null || paidOn === '') return nowLocal();
  if (!validDate(paidOn)) throw httpError(400, 'Pick the paid date again. It should look like 2026-12-01.');
  if (paidOn > todayStr()) throw httpError(400, 'That date is in the future. Pick today or an earlier day.');
  const noon = new Date(localMidnightUtc(paidOn, getTimezone()).getTime() + 12 * 3600 * 1000);
  return noon.toISOString().replace('T', ' ').slice(0, 19);
}

function cleanIds(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw httpError(400, 'Pick at least one order to mark paid.');
  if (raw.length > MAX_IDS) throw httpError(400, `You can mark at most ${MAX_IDS} orders at once. Pick fewer and try again.`);
  const ids = [...new Set(raw.map(Number))];
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw httpError(400, 'Some of the picked orders were not found. Refresh and try again.');
  return ids;
}

const duesCustomerOf = (sale) => ((sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id);

// Locks the sales and marks each one with money left as paid to the owner.
// Runs inside the caller's transaction.
async function markPaid(tx, ids, ownerId, createdAt) {
  const marks = ids.map(() => '?').join(', ');
  const sales = await tx.prepare(`SELECT * FROM sales WHERE id IN (${marks}) ORDER BY id FOR UPDATE`).all(...ids);
  const byId = new Map(sales.map((s) => [Number(s.id), s]));
  let marked = 0; let amount = 0; let skipped = 0;
  for (const id of ids) {
    const sale = byId.get(id);
    if (!sale || sale.status === 'cancelled') { skipped += 1; continue; }
    const money = await tx.prepare(`
      SELECT COALESCE(SUM(p.amount), 0)
          - (SELECT COALESCE(SUM(r.amount), 0) FROM refunds r WHERE r.sale_id = ? AND COALESCE(r.status, 'processed') = 'processed') AS paid,
        COALESCE(SUM(p.amount) FILTER (WHERE p.outside_register = 1 AND ou.role = 'owner'), 0) AS owner_received
      FROM payments p LEFT JOIN users ou ON ou.id = p.received_by WHERE p.sale_id = ?`).get(id, id);
    const inBook = sale.vendor_id != null || (sale.vendor_name && String(sale.vendor_name).trim())
      || Number(sale.balance_open) === 1 || sale.owner_paid_claim_at || r2(money.owner_received) > 0;
    if (!inBook) { skipped += 1; continue; }
    const left = r2(Number(sale.grand_total) - Number(money.paid));
    if (left <= 0.009) {
      if (sale.owner_paid_claim_at) {
        await tx.prepare('UPDATE sales SET owner_paid_claim_at = NULL, owner_paid_claim_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
      }
      continue;
    }
    await tx.prepare(`INSERT INTO payments (sale_id, method, amount, outside_register, received_by, reference_number, created_at)
      VALUES (?, 'upi', ?, 1, ?, ?, ?)`).run(id, left, ownerId, BOOK_REF, createdAt);
    await tx.prepare(`UPDATE sales SET payment_status = 'paid', owner_paid_claim_at = NULL, owner_paid_claim_by = NULL,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(id);
    const customerId = duesCustomerOf(sale);
    if (customerId && affectsDues(sale)) {
      await tx.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(left, customerId);
    }
    await tx.prepare(`UPDATE deliveries SET cod_amount = 0, cod_status = 'collected'
      WHERE sale_id = ? AND cod_amount > 0 AND status NOT IN ${DELIVERY_CLOSED}`).run(id);
    marked += 1;
    amount = r2(amount + left);
  }
  return { marked, amount, skipped };
}

// POST /api/owner-book/mark-paid {sale_ids, paid_on?}
router.post('/mark-paid', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const ids = cleanIds(body.sale_ids);
    const createdAt = paymentTime(body.paid_on);
    const result = await withTransaction((tx) => markPaid(tx, ids, req.user.id, createdAt));
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// DELETE /api/owner-book/payments/:paymentId: undo one mark-paid.
router.delete('/payments/:paymentId', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const paymentId = Number(req.params.paymentId);
    const notFound = 'That payment was not found. Refresh and try again.';
    if (!Number.isInteger(paymentId) || paymentId <= 0) throw httpError(404, notFound);
    const result = await withTransaction(async (tx) => {
      const first = await tx.prepare(`SELECT p.sale_id FROM payments p WHERE p.id = ? AND ${BOOK_PAYMENT_SQL}`).get(paymentId, BOOK_REF);
      if (!first) throw httpError(404, notFound);
      const sale = await tx.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(first.sale_id);
      const pay = await tx.prepare(`SELECT p.id, p.amount FROM payments p WHERE p.id = ? AND p.sale_id = ? AND ${BOOK_PAYMENT_SQL} FOR UPDATE OF p`)
        .get(paymentId, first.sale_id, BOOK_REF);
      if (!sale || !pay) throw httpError(404, notFound);
      if (sale.status === 'cancelled') throw httpError(400, 'This order was cancelled, so there is nothing to undo.');
      // Money already given back: undoing the payment would leave paid below zero
      if (await tx.prepare("SELECT 1 AS ok FROM refunds WHERE sale_id = ? AND COALESCE(status, 'processed') = 'processed' LIMIT 1").get(sale.id)) {
        throw httpError(409, "This order has a refund, so this payment can't be undone.");
      }
      const amount = r2(pay.amount);
      await tx.prepare('DELETE FROM payments WHERE id = ?').run(paymentId);
      const paid = r2((await tx.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE sale_id = ?').get(sale.id)).total);
      const total = r2(sale.grand_total);
      let paymentStatus = 'pending';
      if (paid >= total - 0.01) paymentStatus = 'paid';
      else if (paid > 0) paymentStatus = 'partial';
      await tx.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paymentStatus, sale.id);
      const customerId = duesCustomerOf(sale);
      if (customerId && affectsDues(sale)) {
        await tx.prepare('UPDATE users SET credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amount, customerId);
      }
      if (allowsCod(sale)) {
        const cod = Math.max(0, r2(total - paid));
        await tx.prepare(`UPDATE deliveries SET cod_amount = ?, cod_status = ?
          WHERE sale_id = ? AND status NOT IN ${DELIVERY_CLOSED}`).run(cod, cod > 0.01 ? 'pending' : 'collected', sale.id);
      }
      return { sale_id: sale.id, payment_status: paymentStatus, left: r2(total - paid) };
    });
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// GET /api/owner-book/statement?vendor_id=|vendor_name=|customer_id=&from&to
router.get('/statement', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const { from, to, start, end } = dateRange(req.query);
    const db = await getDb();
    let where; let arg; let party;
    if (req.query.vendor_id) {
      const id = Number(req.query.vendor_id);
      const v = Number.isInteger(id) && id > 0 ? await db.prepare('SELECT id, name FROM vendors WHERE id = ?').get(id) : null;
      if (!v) throw httpError(404, 'That vendor was not found. Refresh and try again.');
      where = 's.vendor_id = ?'; arg = id; party = { name: v.name, kind: 'vendor', vendor_id: id };
    } else if (req.query.vendor_name && String(req.query.vendor_name).trim()) {
      const name = String(req.query.vendor_name).trim().slice(0, 150);
      where = `s.vendor_id IS NULL AND LOWER(${VENDOR_NAME_SQL}) = LOWER(?)`; arg = name; party = { name, kind: 'vendor', vendor_id: null };
    } else if (req.query.customer_id) {
      const id = Number(req.query.customer_id);
      const c = Number.isInteger(id) && id > 0 ? await db.prepare('SELECT id, name FROM users WHERE id = ?').get(id) : null;
      if (!c) throw httpError(404, 'That customer was not found. Refresh and try again.');
      where = `s.vendor_id IS NULL AND ${VENDOR_NAME_SQL} IS NULL AND ${PARTY_CUSTOMER_SQL} = ?`; arg = id;
      party = { name: c.name || 'Customer', kind: 'customer', customer_id: id };
    } else {
      throw httpError(400, 'Pick a vendor or a customer first.');
    }
    const rows = await db.prepare(`${BOOK_SELECT}
      WHERE s.status <> 'cancelled' AND s.created_at >= ? AND s.created_at < ? AND ${IN_BOOK_SQL} AND ${where}
      ORDER BY s.created_at, s.id`).all(getTimezone(), start, end, arg);
    if (party.kind === 'vendor' && party.vendor_id == null && rows[0]) party.name = rows[0].vendor_name;
    const out = rows.map((row) => {
      const total = r2(row.grand_total);
      const paid = r2(row.paid);
      return {
        sale_id: row.id, date: row.local_date, invoice_number: row.invoice_number, sale_number: row.sale_number, vendor_order_ref: row.vendor_order_ref,
        items_short: row.items_short || '', total, paid, left: r2(total - paid),
      };
    });
    const totals = out.reduce((t, x) => ({ total: r2(t.total + x.total), paid: r2(t.paid + x.paid), left: r2(t.left + x.left) }), { total: 0, paid: 0, left: 0 });
    res.json({ success: true, data: { party, from, to, rows: out, totals } });
  } catch (err) { next(err); }
});

// POST /api/owner-book/:saleId/claim {action: confirm|reject}
router.post('/:saleId/claim', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const saleId = Number(req.params.saleId);
    const action = req.body && req.body.action;
    if (!['confirm', 'reject'].includes(action)) throw httpError(400, 'Pick Confirm paid or Not paid.');
    if (!Number.isInteger(saleId) || saleId <= 0) throw httpError(404, 'That order was not found. Refresh and try again.');
    const createdAt = nowLocal();
    const result = await withTransaction(async (tx) => {
      const sale = await tx.prepare('SELECT id, status, owner_paid_claim_at FROM sales WHERE id = ? FOR UPDATE').get(saleId);
      if (!sale || sale.status === 'cancelled') throw httpError(404, 'That order was not found. Refresh and try again.');
      if (!sale.owner_paid_claim_at) throw httpError(400, 'Nobody says this order was paid to you any more. Refresh to see the latest.');
      if (action === 'reject') {
        await tx.prepare('UPDATE sales SET owner_paid_claim_at = NULL, owner_paid_claim_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(saleId);
        return { action, marked: 0, amount: 0 };
      }
      const m = await markPaid(tx, [saleId], req.user.id, createdAt);
      return { action, marked: m.marked, amount: m.amount };
    });
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

module.exports = router;
