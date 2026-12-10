/**
 * Owner-only vendor list (paste-order spec §7, §8). Vendors are shops or
 * people who pass orders to us; staff never see them.
 */
const express = require('express');
const { getDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();
const DUPLICATE = 'A vendor with that name already exists.';
const COLS = 'id, name, phone, note, is_active';

const isUnique = (e) => e && (e.code === '23505' || /unique|duplicate/i.test(String(e.message || '')));
const clean = (v, max) => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim().slice(0, max);
  return s || null;
};

router.get('/', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const db = await getDb();
    const rows = await db.prepare(`SELECT ${COLS} FROM vendors ORDER BY is_active DESC, LOWER(name)`).all();
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

router.post('/', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const name = clean(req.body && req.body.name, 150);
    if (!name) return res.status(400).json({ success: false, message: 'Type the vendor name.' });
    const db = await getDb();
    const same = await db.prepare('SELECT id FROM vendors WHERE LOWER(BTRIM(name)) = LOWER(?)').get(name);
    if (same) return res.status(409).json({ success: false, message: DUPLICATE });
    try {
      const row = await db.prepare(`INSERT INTO vendors (name, phone, note) VALUES (?, ?, ?) RETURNING ${COLS}`)
        .get(name, clean(req.body.phone, 20) || null, clean(req.body.note, 1000) || null);
      res.status(201).json({ success: true, data: row });
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ success: false, message: DUPLICATE });
      throw e;
    }
  } catch (err) { next(err); }
});

router.put('/:id', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ success: false, message: 'That vendor was not found. Refresh and try again.' });
    const db = await getDb();
    const cur = await db.prepare(`SELECT ${COLS} FROM vendors WHERE id = ?`).get(id);
    if (!cur) return res.status(404).json({ success: false, message: 'That vendor was not found. Refresh and try again.' });
    const b = req.body || {};
    let name = cur.name;
    if (b.name !== undefined) {
      name = clean(b.name, 150);
      if (!name) return res.status(400).json({ success: false, message: 'Type the vendor name.' });
      const same = await db.prepare('SELECT id FROM vendors WHERE LOWER(BTRIM(name)) = LOWER(?) AND id <> ?').get(name, id);
      if (same) return res.status(409).json({ success: false, message: DUPLICATE });
    }
    const phone = b.phone !== undefined ? clean(b.phone, 20) : cur.phone;
    const note = b.note !== undefined ? clean(b.note, 1000) : cur.note;
    const isActive = b.is_active !== undefined ? (b.is_active === true || Number(b.is_active) === 1 ? 1 : 0) : cur.is_active;
    try {
      const row = await db.prepare(`UPDATE vendors SET name = ?, phone = ?, note = ?, is_active = ? WHERE id = ? RETURNING ${COLS}`)
        .get(name, phone, note, isActive, id);
      res.json({ success: true, data: row });
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ success: false, message: DUPLICATE });
      throw e;
    }
  } catch (err) { next(err); }
});

module.exports = router;
