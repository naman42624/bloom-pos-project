/* Stock by variant (2026-12-30, docs/superpowers/specs/2026-12-30-stock-variants-design.md).
 *
 * One truth: an item's stock at a shop (material_stock) is the sum of its
 * variants. The default variant ("Standard") stores no row of its own; its
 * count is material_stock minus the other variants' rows. Older code that
 * writes material_stock directly (recipes, PO receive, adjust, transfers,
 * undo) therefore lands on Standard, as the spec's §6.8 asks. Everything in
 * this file writes the variant row and material_stock together.
 *
 * Counts may go below 0 ("Count needed"); nothing here ever refuses a move
 * for lack of stock. Writes must run inside withMoneyTx (or withTransaction,
 * used by quick-sale undo). Each move takes the
 * item's advisory lock first (STOCK_LOCK_NS, material id), then rows.
 */
const STOCK_LOCK_NS = 41020;

const num = (v) => (v == null ? 0 : Number(v));
const round2 = (v) => Math.round(Number(v) * 100) / 100;

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function needTx(db) {
  if (!db || !(db.isMoneyTx || db.inTx)) throw new Error('stock-variants writes must run inside withMoneyTx or withTransaction');
}

// The item's Standard variant; made if missing unless { create: false }.
async function defaultVariant(db, materialId, { create = true } = {}) {
  const row = await db.prepare('SELECT * FROM material_variants WHERE material_id = ? AND is_default = 1').get(materialId);
  if (row || !create) return row || null;
  await db.prepare(`
    INSERT INTO material_variants (material_id, label, is_default, pack_size, created_by)
    SELECT m.id, 'Standard', 1,
      COALESCE(NULLIF(m.bundle_size_override, 0), CASE WHEN mc.has_bundle = 1 THEN NULLIF(mc.default_bundle_size, 0) END, 1),
      m.created_by
    FROM materials m LEFT JOIN material_categories mc ON mc.id = m.category_id
    WHERE m.id = ?
    ON CONFLICT DO NOTHING
  `).run(materialId);
  return db.prepare('SELECT * FROM material_variants WHERE material_id = ? AND is_default = 1').get(materialId);
}

async function itemQty(db, materialId, locationId) {
  const r = await db.prepare('SELECT COALESCE(SUM(quantity), 0) AS q FROM material_stock WHERE material_id = ? AND location_id = ?').get(materialId, locationId);
  return num(r && r.q);
}

async function othersQty(db, materialId, locationId) {
  const r = await db.prepare(`
    SELECT COALESCE(SUM(vs.quantity), 0) AS q FROM material_variant_stock vs
    JOIN material_variants v ON v.id = vs.variant_id
    WHERE v.material_id = ? AND v.is_default = 0 AND vs.location_id = ?
  `).get(materialId, locationId);
  return num(r && r.q);
}

// A variant's count at a shop (pieces; may be below 0)
async function getVariantQty(db, variantId, locationId) {
  const v = await db.prepare('SELECT id, material_id, is_default FROM material_variants WHERE id = ?').get(variantId);
  if (!v) throw httpError(404, 'That item is no longer in the list. Refresh and pick it again.');
  if (Number(v.is_default) === 1) return round2((await itemQty(db, v.material_id, locationId)) - (await othersQty(db, v.material_id, locationId)));
  const r = await db.prepare('SELECT quantity FROM material_variant_stock WHERE variant_id = ? AND location_id = ?').get(variantId, locationId);
  return round2(num(r && r.quantity));
}

// New variant under an item. Same name twice (any case) is refused.
async function createVariant(db, {
  materialId, label, colour = null, design = null, quality = null, size = null,
  packLabel = null, packSize = 1, lowAt = null, sellingPrice = null, sortOrder = 0, userId = null,
}) {
  const name = String(label || '').trim().slice(0, 80);
  if (!name) throw httpError(400, 'Type a name for this kind, like "Brown · Medium".');
  const clash = await db.prepare('SELECT id FROM material_variants WHERE material_id = ? AND LOWER(BTRIM(label)) = LOWER(?) AND is_active = 1').get(materialId, name);
  if (clash) throw httpError(409, `"${name}" is already on this item. Pick it from the list instead.`);
  await defaultVariant(db, materialId);
  const ins = await db.prepare(`
    INSERT INTO material_variants (material_id, label, colour, design, quality, size, pack_label, pack_size, low_at, selling_price, sort_order, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(materialId, name, colour, design, quality, size, packLabel, Number(packSize) > 0 ? Number(packSize) : 1, lowAt, sellingPrice, sortOrder, userId);
  return db.prepare('SELECT * FROM material_variants WHERE id = ?').get(ins.lastInsertRowid);
}

// Moves a variant's count by delta pieces (+ in, − out) and logs it.
// type: arrived | sold | counted | thrown_away | usage | adjustment | return.
// pricePaid (per piece) on an arrival updates the variant's average cost,
// weighted by pieces; nothing else changes cost.
async function moveVariant(db, {
  variantId, locationId, delta, type, userId = null, reason = null, pricePaid = null,
  referenceType = null, referenceId = null, notes = null, counted = false,
}) {
  needTx(db);
  const d = round2(delta);
  if (!Number.isFinite(d)) throw httpError(400, 'Type how many, as a number.');
  const v = await db.prepare('SELECT * FROM material_variants WHERE id = ?').get(variantId);
  if (!v) throw httpError(404, 'That item is no longer in the list. Refresh and pick it again.');
  await db.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(?, ?)) x').get(STOCK_LOCK_NS, v.material_id);

  const before = await getVariantQty(db, v.id, locationId);
  const after = round2(before + d);

  // Item total (material_stock): one row per item and shop
  const ms = await db.prepare('SELECT id FROM material_stock WHERE material_id = ? AND location_id = ? ORDER BY id LIMIT 1 FOR UPDATE').get(v.material_id, locationId);
  if (ms) {
    await db.prepare(`UPDATE material_stock SET quantity = quantity + ?${counted ? ', last_counted_at = CURRENT_TIMESTAMP' : ''}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(d, ms.id);
  } else {
    await db.prepare(`INSERT INTO material_stock (material_id, location_id, quantity${counted ? ', last_counted_at' : ''}) VALUES (?, ?, ?${counted ? ', CURRENT_TIMESTAMP' : ''})`).run(v.material_id, locationId, d);
  }
  // The variant's own row (not for Standard)
  if (Number(v.is_default) !== 1) {
    await db.prepare(`
      INSERT INTO material_variant_stock (variant_id, location_id, quantity, last_counted_at, last_counted_by, updated_at)
      VALUES (?, ?, ?, ${counted ? 'CURRENT_TIMESTAMP, ?' : 'NULL, NULL'}, CURRENT_TIMESTAMP)
      ON CONFLICT (variant_id, location_id) DO UPDATE SET quantity = material_variant_stock.quantity + EXCLUDED.quantity,
        ${counted ? 'last_counted_at = CURRENT_TIMESTAMP, last_counted_by = EXCLUDED.last_counted_by,' : ''} updated_at = CURRENT_TIMESTAMP
    `).run(...(counted ? [v.id, locationId, d, userId] : [v.id, locationId, d]));
  } else if (counted) {
    await db.prepare(`
      INSERT INTO material_variant_stock (variant_id, location_id, quantity, last_counted_at, last_counted_by)
      VALUES (?, ?, 0, CURRENT_TIMESTAMP, ?)
      ON CONFLICT (variant_id, location_id) DO UPDATE SET last_counted_at = CURRENT_TIMESTAMP, last_counted_by = EXCLUDED.last_counted_by
    `).run(v.id, locationId, userId);
  }

  // Average cost per piece, weighted by the pieces already on hand (never below 0)
  const paid = pricePaid == null || pricePaid === '' ? null : Number(pricePaid);
  if (type === 'arrived' && paid != null && Number.isFinite(paid) && paid >= 0 && d > 0) {
    const onHand = Math.max(0, before);
    const old = v.avg_cost == null ? null : Number(v.avg_cost);
    const avg = old == null || onHand === 0 ? paid : (onHand * old + d * paid) / (onHand + d);
    await db.prepare('UPDATE material_variants SET avg_cost = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(Math.round(avg * 10000) / 10000, v.id);
  }

  const txRow = await db.prepare(`
    INSERT INTO material_transactions (material_id, location_id, type, quantity, unit, reference_type, reference_id, notes, created_by, variant_id, qty_before, qty_after, price_paid, reason)
    VALUES (?, ?, ?, ?, 'pcs', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(v.material_id, locationId, type, Math.abs(d), referenceType, referenceId, notes, userId, v.id, before, after, paid, reason ? String(reason).slice(0, 120) : null);
  return { before, after, transactionId: txRow.lastInsertRowid };
}

// A shelf count: sets the variant to `counted` and logs the difference
async function countVariant(db, { variantId, locationId, counted, userId = null, reason = null }) {
  needTx(db);
  const c = round2(counted);
  if (!Number.isFinite(c) || c < 0) throw httpError(400, 'Type the number on the shelf (0 or more).');
  const v = await db.prepare('SELECT material_id FROM material_variants WHERE id = ?').get(variantId);
  if (!v) throw httpError(404, 'That item is no longer in the list. Refresh and pick it again.');
  await db.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(?, ?)) x').get(STOCK_LOCK_NS, v.material_id);
  const before = await getVariantQty(db, variantId, locationId);
  const r = await moveVariant(db, { variantId, locationId, delta: c - before, type: 'counted', userId, reason, counted: true });
  return { before: r.before, after: r.after, diff: round2(r.after - r.before), transactionId: r.transactionId };
}

module.exports = { STOCK_LOCK_NS, defaultVariant, getVariantQty, createVariant, moveVariant, countVariant };
