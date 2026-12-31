/* Selling a stock kind (material variant) directly — stock PR 3,
 * docs/superpowers/specs/2026-12-30-stock-variants-design.md §6.4-6.5.
 *
 * Shared by POST /api/sales, the helper sale rebuild, POST /products/scan,
 * label printing and the public /p/:code page, so they all name a kind and
 * decide "can it be sold" the same way. Never returns cost or counts.
 */
const { generateLabelCode } = require('./label-code');

const MSG = {
  GONE: 'That item is no longer in the list. Refresh and pick it again.',
  OFF: 'Not for sale right now — ask the counter.',
  NO_PRICE: (name) => `${name} has no selling price yet. Add one in Stock (tap the item, then this kind), then try again.`,
};

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.statusCode = status;
  return e;
}

// "Teddy · Brown · Medium"; the Standard kind is just the item's name
function variantLineName(row) {
  if (!row) return '';
  return Number(row.is_default) === 1 ? row.material_name : `${row.material_name} · ${row.label}`;
}

const SELL_COLS = `
  v.id, v.material_id, v.label, v.is_default, v.selling_price, v.label_code,
  v.is_active, m.name AS material_name, m.is_active AS material_active, m.sold_as_is,
  m.image_url`;

async function loadVariant(db, variantId) {
  const id = Number(variantId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare(`SELECT ${SELL_COLS} FROM material_variants v JOIN materials m ON m.id = v.material_id WHERE v.id = ?`).get(id);
}

async function loadVariantByCode(db, code) {
  return db.prepare(`SELECT ${SELL_COLS} FROM material_variants v JOIN materials m ON m.id = v.material_id WHERE v.label_code = ?`).get(code);
}

const isOn = (row) => !!row && Number(row.is_active) === 1 && Number(row.material_active) === 1;
const priceOf = (row) => (row && row.selling_price != null && row.selling_price !== '' ? Number(row.selling_price) : null);

// The kind a sale line names, ready to sell; throws a plain 4xx otherwise.
// requirePrice: helpers and scans need the kind's own price.
async function variantForSale(db, variantId, { requirePrice = false } = {}) {
  const row = await loadVariant(db, variantId);
  if (!row) throw httpError(404, MSG.GONE);
  if (!isOn(row)) throw httpError(409, MSG.OFF);
  if (requirePrice && priceOf(row) == null) throw httpError(409, MSG.NO_PRICE(variantLineName(row)));
  return row;
}

// Label codes share one space with product codes: the scanner looks in
// products first, so a kind never gets a code a product already has.
async function ensureVariantLabelCode(db, variantId, gen = generateLabelCode) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await db.prepare('SELECT label_code FROM material_variants WHERE id = ?').get(variantId);
    if (!row) throw httpError(404, MSG.GONE);
    if (row.label_code) return row.label_code;
    const code = gen();
    if (await db.prepare('SELECT 1 AS ok FROM products WHERE label_code = ?').get(code)) continue;
    try {
      await db.prepare('UPDATE material_variants SET label_code = ? WHERE id = ? AND label_code IS NULL').run(code, variantId);
    } catch (err) {
      if (err && (err.code === '23505' || /duplicate key|idx_material_variants_label_code/i.test(err.message || ''))) continue;
      throw err;
    }
    const after = await db.prepare('SELECT label_code FROM material_variants WHERE id = ?').get(variantId);
    if (after && after.label_code) return after.label_code;
  }
  throw new Error('Could not assign a label code');
}

// Is there any of it in the shop(s)? A yes/no only — counts stay private.
// Standard's count is the item total minus the other kinds.
async function variantInStock(db, row, locationId = null) {
  const loc = locationId ? ' AND location_id = ?' : '';
  const args = locationId ? [locationId] : [];
  let qty;
  if (Number(row.is_default) === 1) {
    const total = await db.prepare(`SELECT COALESCE(SUM(quantity), 0) AS q FROM material_stock WHERE material_id = ?${loc}`).get(row.material_id, ...args);
    const others = await db.prepare(`
      SELECT COALESCE(SUM(vs.quantity), 0) AS q FROM material_variant_stock vs
      JOIN material_variants v ON v.id = vs.variant_id
      WHERE v.material_id = ? AND v.is_default = 0${locationId ? ' AND vs.location_id = ?' : ''}
    `).get(row.material_id, ...args);
    qty = Number(total.q) - Number(others.q);
  } else {
    const r = await db.prepare(`SELECT COALESCE(SUM(quantity), 0) AS q FROM material_variant_stock WHERE variant_id = ?${loc}`).get(row.id, ...args);
    qty = Number(r.q);
  }
  return qty > 0;
}

module.exports = {
  MSG, variantLineName, loadVariant, loadVariantByCode, variantForSale, ensureVariantLabelCode,
  variantInStock, isOn, priceOf,
};
