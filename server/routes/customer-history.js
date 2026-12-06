const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const linker = require('../utils/slip-linker');

const router = express.Router();
router.use(authenticate, authorize('owner', 'manager'));

const fail = (res, status, message) => res.status(status).json({ success: false, message });

async function newCtx(req) {
  const passwordHash = await bcrypt.hash(`bloom_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`, 10);
  return { passwordHash, createdIds: [], userId: req.user.id };
}

// Applies { sender, receiver } choices to the parties that actually clash.
async function applyResolve(tx, saved, resolve, userId) {
  const r = resolve && typeof resolve === 'object' ? resolve : {};
  let status = saved.review_status;
  for (const party of ['sender', 'receiver']) {
    if (saved[`${party}_clash`] && r[party]) {
      status = (await linker.resolveClash(tx, saved.id, party, r[party], userId)).review_status;
    }
  }
  return status;
}

async function save(req, res, id) {
  const prep = linker.prepareSlipInput(req.body);
  if (prep.error) return fail(res, 400, prep.error);
  const ctx = await newCtx(req);
  try {
    const out = await withTransaction(async (tx) => {
      if (id) {
        const exists = await tx.prepare('SELECT id FROM customer_slips WHERE id = ?').get(id);
        if (!exists) return null;
      }
      const saved = id ? await linker.updateSlip(tx, id, prep.values, ctx) : await linker.insertSlip(tx, prep.values, ctx);
      const status = await applyResolve(tx, saved, req.body.resolve, req.user.id);
      return { id: saved.id, review_status: status, duplicate_of: saved.duplicate_of };
    });
    if (!out) return fail(res, 404, 'That slip was not found.');
    return res.status(id ? 200 : 201).json({ success: true, data: out });
  } catch (err) {
    if (err.status) return fail(res, err.status, err.message);
    throw err;
  }
}

router.post('/slips', async (req, res, next) => { try { await save(req, res, null); } catch (e) { next(e); } });

router.get('/slips/check-duplicate', async (req, res, next) => {
  try {
    const prep = linker.prepareSlipInput(req.query);
    if (prep.error) return res.json({ success: true, data: { duplicate_of: null } });
    const db = await getDb();
    const dup = await linker.findDuplicate(db, prep.values, 0);
    res.json({ success: true, data: { duplicate_of: dup } });
  } catch (e) { next(e); }
});

router.get('/slips/:id', async (req, res, next) => {
  try {
    const db = await getDb();
    const slip = await db.prepare(`SELECT s.*, su.name AS sender_customer_name, ru.name AS receiver_customer_name
      FROM customer_slips s LEFT JOIN users su ON su.id = s.sender_customer_id LEFT JOIN users ru ON ru.id = s.receiver_customer_id
      WHERE s.id = ?`).get(req.params.id);
    if (!slip) return fail(res, 404, 'That slip was not found.');
    res.json({ success: true, data: slip });
  } catch (e) { next(e); }
});

router.put('/slips/:id', async (req, res, next) => { try { await save(req, res, Number(req.params.id)); } catch (e) { next(e); } });

router.delete('/slips/:id', async (req, res, next) => {
  try {
    const db = await getDb();
    const r = await db.prepare('DELETE FROM customer_slips WHERE id = ?').run(req.params.id);
    if (!r.changes) return fail(res, 404, 'That slip was not found.');
    res.json({ success: true });
  } catch (e) { next(e); }
});

module.exports = router;
