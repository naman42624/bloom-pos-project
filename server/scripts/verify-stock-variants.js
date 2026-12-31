#!/usr/bin/env node
/* Stock by variant, PR 1: data, migration and the stock helper
 * (docs/superpowers/specs/2026-12-30-stock-variants-design.md §6.1-6.2).
 *
 *   PGDATABASE=bloomcart_sv node scripts/verify-stock-variants.js
 *
 * Runs against a bench copy. Every write happens inside a transaction that
 * is always rolled back, except the boot migration itself, which it runs
 * a second time to prove it is safe to repeat.
 */
require('dotenv').config();

let pass = 0; let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
const n = (v) => (v == null ? null : Number(v));
const ROLLBACK = new Error('rollback');

(async () => {
  // The sync layer patches the schema on its first getDb(); run it before
  // any transaction is open (a patch would otherwise wait on it).
  const sync = require('../config/database');
  sync.getDb();
  const { getDb, withMoneyTx } = require('../config/database-async');
  const db = await getDb();
  const sv = require('../utils/stock-variants');
  const { stripCost, COST_KEYS } = require('../utils/cost-visibility');

  console.log('Schema');
  const cols = async (t) => (await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_name = ?").all(t)).map((r) => r.column_name);
  const mv = await cols('material_variants');
  check('material_variants has its columns', ['material_id', 'label', 'colour', 'design', 'quality', 'size', 'pack_label', 'pack_size', 'low_at', 'selling_price', 'avg_cost', 'label_code', 'is_default', 'sort_order', 'is_active'].every((c) => mv.includes(c)), mv.join(','));
  const mvs = await cols('material_variant_stock');
  check('material_variant_stock has its columns', ['variant_id', 'location_id', 'quantity', 'last_counted_at', 'last_counted_by'].every((c) => mvs.includes(c)), mvs.join(','));
  const mt = await cols('material_transactions');
  check('material_transactions gains variant_id, qty_before, qty_after, price_paid, reason', ['variant_id', 'qty_before', 'qty_after', 'price_paid', 'reason'].every((c) => mt.includes(c)));
  const si = await cols('sale_items');
  check('sale_items gains material_variant_id and stock_taken', si.includes('material_variant_id') && si.includes('stock_taken'));
  check('purchase_order_items gains variant_id', (await cols('purchase_order_items')).includes('variant_id'));
  check('purchase_receipts exists', (await cols('purchase_receipts')).includes('purchase_order_item_id'));
  check('materials gains sold_as_is', (await cols('materials')).includes('sold_as_is'));
  const alert = await db.prepare("SELECT key, value FROM settings WHERE key IN ('stock_count_alert_pieces', 'stock_count_alert_percent') ORDER BY key").all();
  const al = Object.fromEntries(alert.map((r) => [r.key, r.value]));
  check('count alert settings are seeded (5 pieces, 20%)', al.stock_count_alert_pieces === '5' && al.stock_count_alert_percent === '20', JSON.stringify(alert));

  console.log('Migration');
  const counts = async () => db.prepare(`
    SELECT (SELECT COUNT(*) FROM materials) AS materials,
           (SELECT COUNT(*) FROM material_variants WHERE is_default = 1) AS defaults,
           (SELECT COUNT(*) FROM material_stock) AS stock_rows,
           (SELECT COALESCE(SUM(quantity), 0) FROM material_stock) AS stock_sum,
           (SELECT COUNT(*) FROM material_transactions) AS tx_rows
  `).get();
  const a = await counts();
  check('every material has one Standard variant', n(a.materials) === n(a.defaults) && n(a.materials) > 0, JSON.stringify(a));
  const std = await db.prepare("SELECT COUNT(*) AS c FROM material_variants WHERE is_default = 1 AND label <> 'Standard'").get();
  check('the default variant is called Standard', n(std.c) === 0);
  sync.ensureStockVariants();
  const b = await counts();
  check('running the migration again changes nothing', JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  // Compare with the database this bench was copied from (SOURCE_DB): the
  // migration only adds rows to new tables, it never changes stock or history
  if (process.env.SOURCE_DB) {
    const { execFileSync } = require('child_process');
    const q = "SELECT (SELECT COUNT(*) FROM materials) || '|' || (SELECT COUNT(*) FROM material_stock) || '|' || (SELECT COALESCE(SUM(quantity), 0) FROM material_stock) || '|' || (SELECT COUNT(*) FROM material_transactions)";
    const src = execFileSync('psql', ['-d', process.env.SOURCE_DB, '-Atc', q], { encoding: 'utf8' }).trim();
    const here = `${a.materials}|${a.stock_rows}|${Number(a.stock_sum).toFixed(2)}|${a.tx_rows}`;
    const srcNorm = src.split('|').map((x, i) => (i === 2 ? Number(x).toFixed(2) : x)).join('|');
    check(`stock rows, stock total and history match ${process.env.SOURCE_DB}`, srcNorm === here, `${srcNorm} vs ${here}`);
  } else {
    console.log('  skip stock vs source database (set SOURCE_DB)');
  }
  let stdOk = true; let detail = '';
  for (const r of await db.prepare('SELECT material_id, location_id, quantity FROM material_stock').all()) {
    const v = await sv.defaultVariant(db, r.material_id, { create: false });
    const q = v ? await sv.getVariantQty(db, v.id, r.location_id) : null;
    if (q !== Number(r.quantity)) { stdOk = false; detail = `material ${r.material_id} loc ${r.location_id}: ${q} vs ${r.quantity}`; break; }
  }
  check('Standard reads the same count as the item had', stdOk, detail);

  console.log('Stock helper (rolled back)');
  let out = null;
  try {
    await withMoneyTx(async (tx) => {
      const user = Number((await tx.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get()).id);
      const cat = { id: (await tx.prepare("INSERT INTO material_categories (name) VALUES ('SV test cat ' || floor(random() * 1e9)::text)").run()).lastInsertRowid };
      const mat = { id: (await tx.prepare("INSERT INTO materials (category_id, name, is_active) VALUES (?, 'SV test teddy', 1)").run(cat.id)).lastInsertRowid };
      const LOC = 4;
      const stdV = await sv.defaultVariant(tx, mat.id);
      const again = await sv.defaultVariant(tx, mat.id);
      const brown = await sv.createVariant(tx, { materialId: mat.id, label: 'Brown · Medium', colour: 'Brown', size: 'Medium', packSize: 1, userId: user });
      const itemQty = async () => n((await tx.prepare('SELECT COALESCE(SUM(quantity), 0) AS q FROM material_stock WHERE material_id = ? AND location_id = ?').get(mat.id, LOC)).q);
      const r1 = await sv.moveVariant(tx, { variantId: brown.id, locationId: LOC, delta: 10, type: 'arrived', userId: user, pricePaid: 20 });
      const s1 = { brown: await sv.getVariantQty(tx, brown.id, LOC), std: await sv.getVariantQty(tx, stdV.id, LOC), item: await itemQty() };
      const tx1 = await tx.prepare('SELECT type, variant_id, qty_before, qty_after, price_paid, quantity FROM material_transactions WHERE id = ?').get(r1.transactionId);
      await sv.moveVariant(tx, { variantId: brown.id, locationId: LOC, delta: 10, type: 'arrived', userId: user, pricePaid: 30 });
      const avg1 = n((await tx.prepare('SELECT avg_cost FROM material_variants WHERE id = ?').get(brown.id)).avg_cost);
      const r2 = await sv.moveVariant(tx, { variantId: brown.id, locationId: LOC, delta: -25, type: 'sold', userId: user });
      // An old writer (recipe, adjust) changes only the item total: it lands on Standard
      await tx.prepare('UPDATE material_stock SET quantity = quantity - 3 WHERE material_id = ? AND location_id = ?').run(mat.id, LOC);
      const s2 = { brown: await sv.getVariantQty(tx, brown.id, LOC), std: await sv.getVariantQty(tx, stdV.id, LOC), item: await itemQty() };
      const c = await sv.countVariant(tx, { variantId: brown.id, locationId: LOC, counted: 4, userId: user, reason: 'shelf count' });
      const avg2 = n((await tx.prepare('SELECT avg_cost FROM material_variants WHERE id = ?').get(brown.id)).avg_cost);
      const ctx = await tx.prepare('SELECT type, qty_before, qty_after, reason FROM material_transactions WHERE id = ?').get(c.transactionId);
      const counted = await tx.prepare('SELECT last_counted_at, last_counted_by FROM material_variant_stock WHERE variant_id = ? AND location_id = ?').get(brown.id, LOC);
      await sv.moveVariant(tx, { variantId: stdV.id, locationId: LOC, delta: 7, type: 'arrived', userId: user });
      const stdRow = await tx.prepare('SELECT COUNT(*) AS c FROM material_variant_stock WHERE variant_id = ?').get(stdV.id);
      const s3 = { brown: await sv.getVariantQty(tx, brown.id, LOC), std: await sv.getVariantQty(tx, stdV.id, LOC), item: await itemQty() };
      let dupErr = null;
      try { await sv.createVariant(tx, { materialId: mat.id, label: 'brown · medium', userId: user }); } catch (e) { dupErr = e; }
      out = { stdSame: stdV.id === again.id, stdLabel: stdV.label, s1, tx1, avg1, r2, s2, c, avg2, ctx, counted, stdRow: n(stdRow.c), s3, dupErr: dupErr && dupErr.status, dupMsg: dupErr && dupErr.message, user };
      throw ROLLBACK;
    });
  } catch (e) { if (e !== ROLLBACK) throw e; }
  check('a new item gets its Standard variant once', out && out.stdSame && out.stdLabel === 'Standard');
  check('arrival adds to the variant and the item, Standard unchanged', out && out.s1.brown === 10 && out.s1.std === 0 && out.s1.item === 10, JSON.stringify(out && out.s1));
  check('the history row has the variant, before/after and price paid', out && out.tx1.type === 'arrived' && n(out.tx1.variant_id) > 0 && n(out.tx1.qty_before) === 0 && n(out.tx1.qty_after) === 10 && n(out.tx1.price_paid) === 20 && n(out.tx1.quantity) === 10, JSON.stringify(out && out.tx1));
  check('cost is the average weighted by pieces (10 at 20 + 10 at 30 = 25)', out && out.avg1 === 25, `avg ${out && out.avg1}`);
  check('selling more than there is goes below 0, never refused', out && out.r2.after === -5, JSON.stringify(out && out.r2));
  check('an old item-level write lands on Standard; item = sum of variants', out && out.s2.brown === -5 && out.s2.std === -3 && out.s2.item === -8, JSON.stringify(out && out.s2));
  check('a count sets the number and returns the difference', out && out.c.before === -5 && out.c.after === 4 && out.c.diff === 9, JSON.stringify(out && out.c));
  check('a count is in history as counted, with before/after and reason', out && out.ctx.type === 'counted' && n(out.ctx.qty_before) === -5 && n(out.ctx.qty_after) === 4 && out.ctx.reason === 'shelf count', JSON.stringify(out && out.ctx));
  check('a count records who and when', out && out.counted.last_counted_at && n(out.counted.last_counted_by) === out.user);
  check('a count never changes cost', out && out.avg2 === 25, `avg ${out && out.avg2}`);
  check('Standard stores no count of its own; item = sum of variants', out && out.stdRow === 0 && out.s3.std === 4 && out.s3.brown === 4 && out.s3.item === 8, JSON.stringify(out && out.s3));
  check('a second variant with the same name is refused in plain words', out && out.dupErr === 409 && /already/.test(out.dupMsg || ''), out && out.dupMsg);

  console.log('Cost stays owner-only');
  check('price_paid and avg_cost are cost keys', COST_KEYS.has('price_paid') && COST_KEYS.has('avg_cost'));
  const stripped = stripCost({ variants: [{ label: 'x', avg_cost: 5, selling_price: 9 }], history: [{ price_paid: 3, quantity: 1 }] });
  check('stripCost removes them and keeps the selling price', !('avg_cost' in stripped.variants[0]) && stripped.variants[0].selling_price === 9 && !('price_paid' in stripped.history[0]), JSON.stringify(stripped));

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
