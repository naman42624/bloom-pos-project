/* The day a sale counts as billed on: the day it was fully paid (bills on
 * request, 2026-11-29). Walks the payments in the order they were taken and
 * returns the shop-local day of the one that brought the running total up to
 * the grand total. Write-offs are not money taken, so they are skipped. If
 * the total is never reached, the day the sale was made.
 */
const { todayStr, parseServerDate } = require('./time');

const toPaise = (n) => Math.round((Number(n) || 0) * 100);

function dayOf(value) {
  return todayStr(parseServerDate(value));
}

function billDayFromRows(sale, payments) {
  const target = toPaise(sale.grand_total);
  const sorted = (payments || [])
    .filter((p) => p.method !== 'write_off')
    .map((p, i) => ({ p, i, t: (parseServerDate(p.created_at) || new Date(0)).getTime() }))
    .sort((a, b) => (a.t - b.t) || (Number(a.p.id) - Number(b.p.id)) || (a.i - b.i));
  let running = 0;
  for (const { p } of sorted) {
    running += toPaise(p.amount);
    if (running >= target) return dayOf(p.created_at);
  }
  return dayOf(sale.created_at);
}

async function billDayFor(db, saleId) {
  const sale = await db.prepare('SELECT created_at, grand_total FROM sales WHERE id = ?').get(saleId);
  if (!sale) return null;
  const payments = await db.prepare('SELECT id, amount, method, created_at FROM payments WHERE sale_id = ? ORDER BY created_at, id').all(saleId);
  return billDayFromRows(sale, payments);
}

const BILL_ROLES = ['owner', 'manager', 'employee', 'counter_staff'];
const PROCESSED_REFUNDS = "COALESCE(status, 'processed') = 'processed'";

// Money actually taken on a sale (write-offs are not money), in paise.
function paidPaise(payments) {
  return (payments || []).filter((p) => p.method !== 'write_off').reduce((t, p) => t + toPaise(p.amount), 0);
}

// True once everything actually paid on a sale has been given back by
// processed refunds (in paise). A sale with nothing paid counts as true.
// A refund with no status counts as processed.
async function allPaidRefunded(db, sale) {
  const paid = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE sale_id = ? AND method != 'write_off'").get(sale.id);
  const refunded = await db.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE sale_id = ? AND ${PROCESSED_REFUNDS}`).get(sale.id);
  return toPaise(refunded && refunded.total) >= toPaise(paid && paid.total);
}

// A real bill (billed_at set; old auto-numbered sales have none) fixes the
// sale until everything paid on it has been refunded.
async function isBillLocked(db, sale) {
  return !!(sale && sale.billed_at) && !(await allPaidRefunded(db, sale));
}

// What the screens need, worked out on the server for the asking role:
//   can_bill    { show, reason }  reason: '' | 'earlier_day' | 'no_gstin' |
//               'refunded' | 'cancelled' | 'billed'
//   bill_locked a real bill that is not all refunded (no item change, cancel,
//               undo or type change)
// Same order of checks as POST /sales/:id/bill.
function billFlags({ sale, payments, refundedTotal, hasRefund, shopHasGstin, role, today }) {
  const bill_locked = !!sale.billed_at && toPaise(refundedTotal) < paidPaise(payments);
  let reason = '';
  if (!BILL_ROLES.includes(role)) reason = '';
  else if (sale.status === 'cancelled') reason = 'cancelled';
  else if (sale.invoice_number) reason = 'billed';
  else if (hasRefund) reason = 'refunded';
  else if (!shopHasGstin) reason = 'no_gstin';
  else if (role !== 'owner' && billDayFromRows(sale, payments) !== today) reason = 'earlier_day';
  const show = BILL_ROLES.includes(role) && reason === '';
  return { can_bill: { show, reason }, bill_locked };
}

async function billFlagsFor(db, saleId, role) {
  const sale = await db.prepare(`
    SELECT s.id, s.status, s.invoice_number, s.billed_at, s.created_at, s.grand_total, l.gst_number
    FROM sales s LEFT JOIN locations l ON l.id = s.location_id WHERE s.id = ?
  `).get(saleId);
  if (!sale) return null;
  const payments = await db.prepare('SELECT id, amount, method, created_at FROM payments WHERE sale_id = ? ORDER BY created_at, id').all(saleId);
  const r = await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM refunds WHERE sale_id = ? AND ${PROCESSED_REFUNDS}`).get(saleId);
  return billFlags({
    sale, payments, refundedTotal: r.total, hasRefund: Number(r.n) > 0,
    shopHasGstin: !!String(sale.gst_number || '').trim(), role, today: todayStr(),
  });
}

async function hasProcessedRefund(db, saleId) {
  return !!(await db.prepare(`SELECT 1 AS ok FROM refunds WHERE sale_id = ? AND ${PROCESSED_REFUNDS} LIMIT 1`).get(saleId));
}

const BILLED_SALE_MESSAGE = "This sale has a bill, so its items can't change. Refund it instead.";
const REFUNDED_NO_BILL_MESSAGE = "This sale was refunded, so it can't get a bill.";

module.exports = {
  billDayFor, billDayFromRows, allPaidRefunded, isBillLocked, billFlags, billFlagsFor, hasProcessedRefund,
  BILL_ROLES, BILLED_SALE_MESSAGE, REFUNDED_NO_BILL_MESSAGE,
};
