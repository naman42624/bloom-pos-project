const { affectsDues } = require('./open-balance');
const { moveVariant, STOCK_LOCK_NS } = require('./stock-variants');

/**
 * Reverses the side effects of a sale: customer totals, open production
 * tasks, stock returned per item. Extracted unchanged from PUT /:id/cancel
 * so the quick-sale undo route can share it.
 *
 * Async: await every query so it works on both the sync db and the async
 * withTransaction client. Must be called inside the caller's transaction. Does NOT change
 * sales.status, deliveries or any cash register - callers own those.
 */
async function reverseSaleEffects(db, sale, { paymentTotal, userId }) {
  // Revert customer total_spent/credit_balance. total_spent was bumped
  // by the full grand_total at creation regardless of payment status,
  // so it reverses by grand_total, less any refund (which already came
  // off). credit_balance is different:
  // it was only ever bumped by the UNPAID portion at creation (and
  // reduced as payments came in) — refunds never touch it (see
  // POST /:id/refund). So a sale that was paid in full then refunded
  // has $0 sitting in credit_balance for it; reversing by the full
  // grand_total there would wrongly wipe out real dues from other
  // orders. Reverse by grand_total minus whatever was actually paid.
  const duesCustomerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
  if (duesCustomerId) {
    const unpaidRemaining = Math.max(0, Number(sale.grand_total) - paymentTotal);
    // A processed refund already took its amount off total_spent
    // (POST /:id/refund), so only the rest comes off here.
    const refunded = Number((await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE sale_id = ? AND COALESCE(status, 'processed') = 'processed'").get(sale.id)).total) || 0;
    // A write-off took its amount off total_spent too (POST /:id/payments,
    // resolve-balance); the dues write-off on the customer page does not.
    const writtenOff = Number((await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE sale_id = ? AND method = 'write_off' AND (reference_number IS NULL OR reference_number NOT LIKE 'Credit-%')").get(sale.id)).total) || 0;
    const spentToRemove = Math.max(0, Math.round((Number(sale.grand_total) - refunded - writtenOff) * 100) / 100);
    // An open-balance order never put its unpaid part in dues (utils/open-balance.js)
    const duesToRemove = affectsDues(sale) ? unpaidRemaining : 0;
    await db.prepare('UPDATE users SET total_spent = GREATEST(0, total_spent - ?), credit_balance = GREATEST(0, credit_balance - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(spentToRemove, duesToRemove, duesCustomerId);
  }

  // Cancel any pending/in-progress production tasks
  await db.prepare("UPDATE production_tasks SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')").run(sale.id);

  const items = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id').all(sale.id);

  // A stock kind line gives back exactly the pieces it took (stock_taken),
  // then stock_taken goes to 0 so a second reversal gives nothing. Item locks
  // in id order first, as POST /sales takes them.
  const kindLines = items.filter((it) => it.material_variant_id && Number(it.stock_taken) > 0);
  const kindMaterialIds = [...new Set(kindLines.map((it) => Number(it.material_id)))].sort((a, b) => a - b);
  for (const mid of kindMaterialIds) {
    await db.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(?, ?)) x').get(STOCK_LOCK_NS, mid);
  }

  for (const item of items) {
    if (item.material_variant_id) {
      const taken = Number(item.stock_taken) || 0;
      if (taken > 0) {
        await moveVariant(db, {
          variantId: item.material_variant_id, locationId: sale.location_id, delta: taken, type: 'return',
          userId, referenceType: 'sale_cancel', referenceId: sale.id, notes: `Cancel ${sale.sale_number}`,
        });
        await db.prepare('UPDATE sale_items SET stock_taken = 0 WHERE id = ?').run(item.id);
      }
      continue;
    }
    if (item.from_product_stock && item.product_id) {
      // Was fulfilled from product_stock → return to product_stock
      const existing = await db.prepare('SELECT id FROM product_stock WHERE product_id = ? AND location_id = ?').get(item.product_id, sale.location_id);
      if (existing) {
        await db.prepare('UPDATE product_stock SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(item.quantity, existing.id);
      } else {
        await db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, ?)').run(item.product_id, sale.location_id, item.quantity);
      }
    } else if (item.materials_deducted && item.product_id) {
      // Materials already consumed (production done) → add finished product to product_stock
      // Cannot restore raw materials — they're already used up
      const existing = await db.prepare('SELECT id FROM product_stock WHERE product_id = ? AND location_id = ?').get(item.product_id, sale.location_id);
      if (existing) {
        await db.prepare('UPDATE product_stock SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(item.quantity, existing.id);
      } else {
        await db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, ?)').run(item.product_id, sale.location_id, item.quantity);
      }
    } else if (item.materials_deducted && item.material_id) {
      // Raw material sale — restore material stock
      await db.prepare('UPDATE material_stock SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE material_id = ? AND location_id = ?').run(item.quantity, item.material_id, sale.location_id);
      await db.prepare(`INSERT INTO material_transactions (material_id, location_id, type, quantity, reference_type, reference_id, notes, created_by) VALUES (?, ?, 'return', ?, 'sale_cancel', ?, ?, ?)`)
        .run(item.material_id, sale.location_id, item.quantity, sale.id, `Cancel ${sale.sale_number}`, userId);
    }
    // If nothing was deducted yet (pending production), nothing to restore
  }

  await db.prepare('UPDATE sales SET stock_deducted = 0 WHERE id = ?').run(sale.id);
}

module.exports = { reverseSaleEffects };
