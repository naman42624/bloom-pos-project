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

module.exports = { billDayFor, billDayFromRows };
