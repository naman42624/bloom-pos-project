/**
 * Learned words for reading pasted WhatsApp orders (paste-order spec §5.4).
 * Staff read them; only the owner and managers change them. Vendor words
 * are never stored here (vendors are owner-only, matched from /api/vendors).
 */
const express = require('express');
const { getDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();

// The app parser labels (app/src/utils/pasteOrder.js LABELS) minus the
// owner-only vendor and vendor_ref. Keep in step with that list.
const MEANINGS = ['when', 'receiver', 'phone', 'address', 'landmark', 'card', 'from', 'item', 'total', 'advance',
  'cod', 'pending', 'pickup_pay', 'customer', 'note', 'pickup', 'ignore'];
const DUPLICATE = 'That word is already saved. Edit the saved one instead.';
const COLS = 'id, phrase, meaning, created_at';

const isUnique = (e) => e && (e.code === '23505' || /unique|duplicate/i.test(String(e.message || '')));

function readBody(b) {
  const phrase = String((b && b.phrase) || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const meaning = String((b && b.meaning) || '').trim();
  if (!phrase || phrase.length > 60) return { error: 'Type a word or short phrase, up to 60 letters.' };
  if (!MEANINGS.includes(meaning)) return { error: 'Pick what this word means from the list.' };
  return { phrase, meaning };
}

router.get('/', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getDb();
    const rows = await db.prepare(`SELECT ${COLS} FROM paste_order_words ORDER BY phrase`).all();
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

router.post('/', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const v = readBody(req.body);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const db = await getDb();
    const same = await db.prepare('SELECT id FROM paste_order_words WHERE LOWER(phrase) = ?').get(v.phrase);
    if (same) return res.status(409).json({ success: false, message: DUPLICATE });
    try {
      const row = await db.prepare(`INSERT INTO paste_order_words (phrase, meaning, created_by) VALUES (?, ?, ?) RETURNING ${COLS}`)
        .get(v.phrase, v.meaning, req.user.id);
      res.status(201).json({ success: true, data: row });
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ success: false, message: DUPLICATE });
      throw e;
    }
  } catch (err) { next(err); }
});

router.put('/:id', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const v = readBody(req.body);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const db = await getDb();
    const cur = Number.isInteger(id) && id > 0 ? await db.prepare('SELECT id FROM paste_order_words WHERE id = ?').get(id) : null;
    if (!cur) return res.status(404).json({ success: false, message: 'That word was not found. Refresh and try again.' });
    const same = await db.prepare('SELECT id FROM paste_order_words WHERE LOWER(phrase) = ? AND id <> ?').get(v.phrase, id);
    if (same) return res.status(409).json({ success: false, message: DUPLICATE });
    try {
      const row = await db.prepare(`UPDATE paste_order_words SET phrase = ?, meaning = ? WHERE id = ? RETURNING ${COLS}`)
        .get(v.phrase, v.meaning, id);
      res.json({ success: true, data: row });
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ success: false, message: DUPLICATE });
      throw e;
    }
  } catch (err) { next(err); }
});

router.delete('/:id', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const db = await getDb();
    const row = Number.isInteger(id) && id > 0
      ? await db.prepare('DELETE FROM paste_order_words WHERE id = ? RETURNING id').get(id)
      : null;
    if (!row) return res.status(404).json({ success: false, message: 'That word was not found. Refresh and try again.' });
    res.json({ success: true, data: { id: row.id } });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports.MEANINGS = MEANINGS;
