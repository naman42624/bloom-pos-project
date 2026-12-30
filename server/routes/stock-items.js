/* Stock by variant (spec docs/superpowers/specs/2026-12-30-stock-variants-design.md §6.3).
 *
 * Items are materials; kinds are material_variants. All counts go through
 * utils/stock-variants.js. Mounted behind hideCost() (server.js), so avg_cost
 * and price_paid reach only the owner (and managers with manager_sees_cost);
 * florists additionally get no selling price. Nothing here refuses anything
 * for lack of stock: counts may go below 0 ("Count needed").
 */
const express = require('express');
const { getDb, withMoneyTx } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const sv = require('../utils/stock-variants');

const router = express.Router();
const SEE = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff'];
const KEEP = ['owner', 'manager', 'employee', 'counter_staff'];

const clean = (v, max) => (v == null ? null : (String(v).trim().slice(0, max) || null));
const posNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const optNum = (v) => (v === undefined ? undefined : v === null || v === '' ? null : Number(v));

function fail(res, err, next) {
  if (err && err.status) return res.status(err.status).json({ success: false, message: err.message });
  return next(err);
}
const bad = (message) => Object.assign(new Error(message), { status: 400 });

async function shop(db, raw) {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0) throw bad('Pick the shop first.');
  const loc = await db.prepare('SELECT id FROM locations WHERE id = ? AND is_active = 1').get(id);
  if (!loc) throw bad('That shop is not in the list. Pick the shop again.');
  return id;
}

// ─── GET /api/stock-items?location_id=&q=&low=1&sold_as_is=1 ──
// Every active item with its kinds and their counts at the shop.
router.get('/', authenticate, authorize(...SEE), async (req, res, next) => {
  try {
    const db = await getDb();
    const loc = await shop(db, req.query.location_id);
    const q = clean(req.query.q, 80);
    const params = [loc, loc, loc];
    let where = 'm.is_active = 1';
    if (q) {
      where += ' AND (m.name ILIKE ? OR m.id IN (SELECT material_id FROM material_variants WHERE is_active = 1 AND label ILIKE ?))';
      params.push(`%${q}%`, `%${q}%`);
    }
    if (req.query.sold_as_is === '1') where += ' AND m.sold_as_is = 1';
    const rows = await db.prepare(`
      SELECT m.id AS material_id, m.name, COALESCE(m.sold_as_is, 0) AS sold_as_is, m.category_id, mc.name AS category,
        v.id, v.label, v.colour, v.design, v.quality, v.size, v.pack_label, v.pack_size, v.low_at,
        v.selling_price, v.avg_cost, v.label_code, v.is_default, v.sort_order,
        CASE WHEN v.is_default = 1 THEN COALESCE(ms.q, 0) - COALESCE(o.q, 0) ELSE COALESCE(vs.quantity, 0) END AS qty,
        vs.last_counted_at
      FROM materials m
      JOIN material_variants v ON v.material_id = m.id AND v.is_active = 1
      LEFT JOIN material_categories mc ON mc.id = m.category_id
      LEFT JOIN (SELECT material_id, SUM(quantity) AS q FROM material_stock WHERE location_id = ? GROUP BY material_id) ms ON ms.material_id = m.id
      LEFT JOIN (
        SELECT v2.material_id, SUM(vs2.quantity) AS q FROM material_variant_stock vs2
        JOIN material_variants v2 ON v2.id = vs2.variant_id
        WHERE v2.is_default = 0 AND vs2.location_id = ? GROUP BY v2.material_id
      ) o ON o.material_id = m.id
      LEFT JOIN material_variant_stock vs ON vs.variant_id = v.id AND vs.location_id = ?
      WHERE ${where}
      ORDER BY LOWER(m.name), m.id, v.is_default DESC, v.sort_order, LOWER(v.label)
    `).all(...params);
    const florist = req.user.role === 'florist_staff';
    const items = new Map();
    for (const r of rows) {
      if (!items.has(r.material_id)) {
        items.set(r.material_id, { material_id: r.material_id, name: r.name, category_id: r.category_id, category: r.category, sold_as_is: Number(r.sold_as_is) === 1, variants: [] });
      }
      const qty = Math.round(Number(r.qty) * 100) / 100;
      const lowAt = r.low_at == null ? null : Number(r.low_at);
      const v = {
        id: r.id, label: r.label, colour: r.colour, design: r.design, quality: r.quality, size: r.size,
        pack_label: r.pack_label, pack_size: Number(r.pack_size) || 1, low_at: lowAt,
        selling_price: r.selling_price == null ? null : Number(r.selling_price),
        avg_cost: r.avg_cost == null ? null : Number(r.avg_cost),
        label_code: r.label_code, is_default: Number(r.is_default) === 1,
        qty, is_low: lowAt != null && qty <= lowAt, count_needed: qty < 0, last_counted_at: r.last_counted_at,
      };
      if (florist) { delete v.selling_price; delete v.avg_cost; }
      items.get(r.material_id).variants.push(v);
    }
    let data = [...items.values()];
    if (req.query.low === '1') {
      data = data.map((i) => ({ ...i, variants: i.variants.filter((v) => v.is_low || v.count_needed) })).filter((i) => i.variants.length);
    }
    res.json({ success: true, data });
  } catch (err) { fail(res, err, next); }
});

// ─── GET /api/stock-items/variants/:id/history?location_id= ──
// Newest first. Rows written by older code (no variant) belong to Standard.
router.get('/variants/:id(\\d+)/history', authenticate, authorize(...SEE), async (req, res, next) => {
  try {
    const db = await getDb();
    const loc = await shop(db, req.query.location_id);
    const v = await db.prepare('SELECT id, material_id, is_default FROM material_variants WHERE id = ?').get(req.params.id);
    if (!v) return res.status(404).json({ success: false, message: 'That kind is no longer in the list.' });
    const rows = await db.prepare(`
      SELECT t.id, t.type, t.quantity, t.qty_before, t.qty_after, t.price_paid, t.reason, t.notes, t.created_at, u.name AS by_name
      FROM material_transactions t LEFT JOIN users u ON u.id = t.created_by
      WHERE t.material_id = ? AND t.location_id = ? AND (t.variant_id = ?${Number(v.is_default) === 1 ? ' OR t.variant_id IS NULL' : ''})
      ORDER BY t.created_at DESC, t.id DESC LIMIT 100
    `).all(v.material_id, loc, v.id);
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, err, next); }
});

// ─── POST /api/stock-items ── { name, category_id, sold_as_is, variants: [...] }
router.post('/', authenticate, authorize(...KEEP), async (req, res, next) => {
  try {
    const name = clean(req.body.name, 120);
    if (!name) throw bad('Type the item\'s name, like "Teddy" or "Rose".');
    const catId = Number.parseInt(req.body.category_id, 10);
    const out = await withMoneyTx(async (tx) => {
      const cat = Number.isInteger(catId) ? await tx.prepare('SELECT id FROM material_categories WHERE id = ? AND is_active = 1').get(catId) : null;
      if (!cat) throw bad('Pick a group for this item.');
      const clash = await tx.prepare('SELECT id FROM materials WHERE is_active = 1 AND LOWER(BTRIM(name)) = LOWER(?)').get(name);
      if (clash) throw Object.assign(new Error(`"${name}" is already in stock. Add a new kind to it instead.`), { status: 409 });
      const ins = await tx.prepare('INSERT INTO materials (category_id, name, is_active, created_by, sold_as_is) VALUES (?, ?, 1, ?, ?)')
        .run(cat.id, name, req.user.id, req.body.sold_as_is ? 1 : 0);
      const materialId = ins.lastInsertRowid;
      await sv.defaultVariant(tx, materialId);
      for (const [i, x] of (Array.isArray(req.body.variants) ? req.body.variants : []).slice(0, 50).entries()) {
        await sv.createVariant(tx, variantFields(x, { materialId, userId: req.user.id, sortOrder: i }));
      }
      return { material_id: materialId };
    });
    res.status(201).json({ success: true, data: out });
  } catch (err) { fail(res, err, next); }
});

function variantFields(x, extra) {
  return {
    ...extra,
    label: x && x.label,
    colour: clean(x && x.colour, 60), design: clean(x && x.design, 60), quality: clean(x && x.quality, 60), size: clean(x && x.size, 60),
    packLabel: clean(x && x.pack_label, 30), packSize: posNum(x && x.pack_size) || 1,
    lowAt: x && x.low_at != null && x.low_at !== '' && Number(x.low_at) >= 0 ? Number(x.low_at) : null,
    sellingPrice: posNum(x && x.selling_price),
  };
}

// ─── PUT /api/stock-items/:materialId ── { name, category_id, sold_as_is }
router.put('/:materialId(\\d+)', authenticate, authorize(...KEEP), async (req, res, next) => {
  try {
    const db = await getDb();
    const m = await db.prepare('SELECT id FROM materials WHERE id = ? AND is_active = 1').get(req.params.materialId);
    if (!m) return res.status(404).json({ success: false, message: 'That item is no longer in the list.' });
    const sets = []; const vals = [];
    if (req.body.name !== undefined) {
      const name = clean(req.body.name, 120);
      if (!name) throw bad('Type the item\'s name.');
      const clash = await db.prepare('SELECT id FROM materials WHERE is_active = 1 AND id <> ? AND LOWER(BTRIM(name)) = LOWER(?)').get(m.id, name);
      if (clash) throw Object.assign(new Error(`"${name}" is already in stock.`), { status: 409 });
      sets.push('name = ?'); vals.push(name);
    }
    if (req.body.category_id !== undefined) {
      const cat = await db.prepare('SELECT id FROM material_categories WHERE id = ? AND is_active = 1').get(Number(req.body.category_id) || 0);
      if (!cat) throw bad('Pick a group for this item.');
      sets.push('category_id = ?'); vals.push(cat.id);
    }
    if (req.body.sold_as_is !== undefined) { sets.push('sold_as_is = ?'); vals.push(req.body.sold_as_is ? 1 : 0); }
    if (sets.length) await db.prepare(`UPDATE materials SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(...vals, m.id);
    res.json({ success: true });
  } catch (err) { fail(res, err, next); }
});

// ─── POST /api/stock-items/:materialId/variants ──
router.post('/:materialId(\\d+)/variants', authenticate, authorize(...KEEP), async (req, res, next) => {
  try {
    const v = await withMoneyTx(async (tx) => {
      const m = await tx.prepare('SELECT id FROM materials WHERE id = ? AND is_active = 1').get(req.params.materialId);
      if (!m) throw Object.assign(new Error('That item is no longer in the list.'), { status: 404 });
      const max = await tx.prepare('SELECT COALESCE(MAX(sort_order), 0) AS s FROM material_variants WHERE material_id = ?').get(m.id);
      return sv.createVariant(tx, variantFields(req.body, { materialId: m.id, userId: req.user.id, sortOrder: Number(max.s) + 1 }));
    });
    res.status(201).json({ success: true, data: { id: v.id, label: v.label } });
  } catch (err) { fail(res, err, next); }
});

// ─── PUT /api/stock-items/variants/:id ── cost is never set by hand
router.put('/variants/:id(\\d+)', authenticate, authorize(...KEEP), async (req, res, next) => {
  try {
    const db = await getDb();
    const v = await db.prepare('SELECT id, material_id, is_default FROM material_variants WHERE id = ?').get(req.params.id);
    if (!v) return res.status(404).json({ success: false, message: 'That kind is no longer in the list.' });
    const isStd = Number(v.is_default) === 1;
    const b = req.body || {};
    const sets = []; const vals = [];
    if (b.label !== undefined) {
      if (isStd) throw bad('Standard keeps its name. Add a new kind instead.');
      const label = clean(b.label, 80);
      if (!label) throw bad('Type a name for this kind.');
      const clash = await db.prepare('SELECT id FROM material_variants WHERE material_id = ? AND id <> ? AND is_active = 1 AND LOWER(BTRIM(label)) = LOWER(?)').get(v.material_id, v.id, label);
      if (clash) throw Object.assign(new Error(`"${label}" is already on this item.`), { status: 409 });
      sets.push('label = ?'); vals.push(label);
    }
    for (const [k, max] of [['colour', 60], ['design', 60], ['quality', 60], ['size', 60], ['pack_label', 30]]) {
      if (b[k] !== undefined) { sets.push(`${k} = ?`); vals.push(clean(b[k], max)); }
    }
    if (b.pack_size !== undefined) {
      const p = posNum(b.pack_size);
      if (!p) throw bad('A pack has 1 or more pieces.');
      sets.push('pack_size = ?'); vals.push(p);
    }
    const low = optNum(b.low_at);
    if (low !== undefined) {
      if (low !== null && !(low >= 0)) throw bad('Type the low level as 0 or more, or leave it empty.');
      sets.push('low_at = ?'); vals.push(low);
    }
    const price = optNum(b.selling_price);
    if (price !== undefined) {
      if (price !== null && !(price > 0)) throw bad('Type a selling price above 0, or leave it empty.');
      sets.push('selling_price = ?'); vals.push(price);
    }
    if (b.sort_order !== undefined && Number.isInteger(Number(b.sort_order))) { sets.push('sort_order = ?'); vals.push(Number(b.sort_order)); }
    if (b.is_active !== undefined) {
      if (isStd) throw bad('Standard stays on the list.');
      sets.push('is_active = ?'); vals.push(b.is_active ? 1 : 0);
    }
    if (sets.length) await db.prepare(`UPDATE material_variants SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(...vals, v.id);
    res.json({ success: true });
  } catch (err) { fail(res, err, next); }
});

// ─── POST /api/stock-items/arrivals ──
// { location_id, supplier_id?, lines: [{ variant_id, packs, pack_size?, price_per_pack?, selling_price? }] }
router.post('/arrivals', authenticate, authorize(...KEEP), async (req, res, next) => {
  try {
    const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
    if (!lines.length) throw bad('Add at least one line: what came in and how many.');
    if (lines.length > 50) throw bad('Save up to 50 lines at a time.');
    const db = await getDb();
    const loc = await shop(db, req.body.location_id);
    const supplierId = Number.parseInt(req.body.supplier_id, 10) || null;
    const out = await withMoneyTx(async (tx) => {
      if (supplierId && !(await tx.prepare('SELECT id FROM suppliers WHERE id = ?').get(supplierId))) throw bad('That supplier is not in the list. Pick again or leave it empty.');
      const done = [];
      for (const l of lines) {
        const v = await tx.prepare('SELECT id, label, pack_size FROM material_variants WHERE id = ? AND is_active = 1').get(Number(l.variant_id) || 0);
        if (!v) throw bad('One line\'s item is no longer in the list. Pick it again.');
        const packs = posNum(l.packs);
        if (!packs) throw bad(`Type how many came in for ${v.label}.`);
        const size = l.pack_size == null || l.pack_size === '' ? (Number(v.pack_size) || 1) : posNum(l.pack_size);
        if (!size) throw bad(`A pack of ${v.label} has 1 or more pieces.`);
        const pricePack = l.price_per_pack == null || l.price_per_pack === '' ? null : Number(l.price_per_pack);
        if (pricePack != null && !(pricePack >= 0)) throw bad(`Type the price paid for ${v.label} as a number, or leave it empty.`);
        const sell = l.selling_price == null || l.selling_price === '' ? null : Number(l.selling_price);
        if (sell != null && !(sell > 0)) throw bad(`Type the selling price for ${v.label} above 0, or leave it empty.`);
        const pieces = Math.round(packs * size * 100) / 100;
        const moved = await sv.moveVariant(tx, {
          variantId: v.id, locationId: loc, delta: pieces, type: 'arrived', userId: req.user.id,
          pricePaid: pricePack == null ? null : pricePack / size,
          referenceType: supplierId ? 'supplier' : null, referenceId: supplierId,
          notes: `${packs} × ${size}`,
        });
        if (sell != null) await tx.prepare('UPDATE material_variants SET selling_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(sell, v.id);
        done.push({ variant_id: v.id, label: v.label, added: pieces, qty: moved.after });
      }
      return done;
    });
    res.status(201).json({ success: true, data: { lines: out } });
  } catch (err) { fail(res, err, next); }
});

// Count alert thresholds: a line tells the owner when it is off by at least
// stock_count_alert_pieces AND by at least stock_count_alert_percent of what
// the app had (so 1 teddy of 3 never nags, 30 roses of 100 does).
async function alertLevels(db) {
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('stock_count_alert_pieces', 'stock_count_alert_percent')").all();
  const m = Object.fromEntries(rows.map((r) => [r.key, Number(r.value)]));
  return { pieces: Number.isFinite(m.stock_count_alert_pieces) ? m.stock_count_alert_pieces : 5, percent: Number.isFinite(m.stock_count_alert_percent) ? m.stock_count_alert_percent : 20 };
}

// ─── POST /api/stock-items/counts ── { location_id, lines: [{ variant_id, counted }] }
router.post('/counts', authenticate, authorize(...KEEP), async (req, res, next) => {
  try {
    const lines = (Array.isArray(req.body.lines) ? req.body.lines : []).filter((l) => l && l.counted !== '' && l.counted != null);
    if (!lines.length) throw bad('Type at least one number from the shelf.');
    if (lines.length > 200) throw bad('Save up to 200 lines at a time.');
    const db = await getDb();
    const loc = await shop(db, req.body.location_id);
    const level = await alertLevels(db);
    const { insertNotifications, pushToUsers, emitRefresh } = require('./notifications');
    let owners = [];
    let msg = null;
    const out = await withMoneyTx(async (tx) => {
      const done = []; const big = [];
      for (const l of lines) {
        const v = await tx.prepare('SELECT v.id, v.label, m.name FROM material_variants v JOIN materials m ON m.id = v.material_id WHERE v.id = ? AND v.is_active = 1').get(Number(l.variant_id) || 0);
        if (!v) throw bad('One line\'s item is no longer in the list. Refresh and count it again.');
        const counted = Number(l.counted);
        if (!Number.isFinite(counted) || counted < 0) throw bad(`Type the number on the shelf for ${v.label} (0 or more).`);
        const c = await sv.countVariant(tx, { variantId: v.id, locationId: loc, counted, userId: req.user.id, reason: clean(l.reason, 120) });
        done.push({ variant_id: v.id, label: v.label, before: c.before, after: c.after, diff: c.diff });
        const off = Math.abs(c.diff);
        const pct = c.before > 0 ? (off / c.before) * 100 : (off > 0 ? 100 : 0);
        if (off >= level.pieces && pct >= level.percent) big.push(`${v.name} ${v.label}: ${c.after} on the shelf, app had ${c.before}`);
      }
      if (big.length) {
        owners = (await tx.prepare("SELECT id FROM users WHERE role = 'owner' AND is_active = 1 ORDER BY id").all()).map((o) => Number(o.id));
        msg = {
          title: 'Stock count is off',
          body: `${req.user.name || 'Staff'} counted: ${big.slice(0, 3).join('; ')}${big.length > 3 ? ` and ${big.length - 3} more` : ''}.`,
          type: 'stock_count',
          data: { screen: 'Stock' },
        };
        if (owners.length) await insertNotifications(tx, owners, msg);
      }
      return done;
    });
    if (msg && owners.length) {
      emitRefresh(owners);
      pushToUsers(db, owners, msg).catch(() => {});
    }
    res.json({ success: true, data: { lines: out } });
  } catch (err) { fail(res, err, next); }
});

// ─── POST /api/stock-items/thrown-away ── { location_id, variant_id, quantity, reason? }
router.post('/thrown-away', authenticate, authorize(...KEEP, 'florist_staff'), async (req, res, next) => {
  try {
    const qty = posNum(req.body.quantity);
    if (!qty) throw bad('Type how many were thrown away.');
    const db = await getDb();
    const loc = await shop(db, req.body.location_id);
    const out = await withMoneyTx(async (tx) => {
      const v = await tx.prepare('SELECT id, label FROM material_variants WHERE id = ? AND is_active = 1').get(Number(req.body.variant_id) || 0);
      if (!v) throw bad('That item is no longer in the list. Pick it again.');
      const m = await sv.moveVariant(tx, { variantId: v.id, locationId: loc, delta: -qty, type: 'thrown_away', userId: req.user.id, reason: clean(req.body.reason, 120) });
      return { variant_id: v.id, label: v.label, qty: m.after };
    });
    res.status(201).json({ success: true, data: out });
  } catch (err) { fail(res, err, next); }
});

module.exports = router;
