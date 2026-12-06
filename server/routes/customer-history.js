const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const multer = require('multer');
const linker = require('../utils/slip-linker');
const importer = require('../utils/slip-import');
const { SLIP_FIELDS, headerKey, guessMapping } = require('../utils/slip-columns');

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

// ---- Excel / CSV import ----
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const TOO_LARGE = 'This file is bigger than 5 MB. Split the file into smaller parts and import them one at a time.';
const uploadFile = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return fail(res, 400, TOO_LARGE);
  return err ? next(err) : next();
});
const guard = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { if (e.status) return fail(res, e.status, e.message); return next(e); }
};

async function loadDraft(db, id) {
  const imp = await db.prepare('SELECT * FROM customer_slip_imports WHERE id = ?').get(id);
  if (!imp) { const e = new Error('That import was not found.'); e.status = 404; throw e; }
  if (imp.status !== 'draft') { const e = new Error('This import was already saved. Open Past imports to see it.'); e.status = 409; throw e; }
  return imp;
}

router.post('/imports', uploadFile, guard(async (req, res) => {
  if (!req.file) return fail(res, 400, 'Choose a file to import.');
  const sheet = await importer.readSheet(req.file.buffer, req.file.originalname);
  const db = await getDb();
  const saved = await db.prepare('SELECT mapping_json FROM customer_slip_mappings WHERE header_key = ?').get(headerKey(sheet.headers));
  const mapping = saved ? saved.mapping_json : guessMapping(sheet.headers);
  const r = await db.prepare(`INSERT INTO customer_slip_imports (file_name, status, rows_json, mapping_json, created_by)
    VALUES (?, 'draft', ?::jsonb, ?::jsonb, ?)`).run(req.file.originalname, JSON.stringify({ headers: sheet.headers, rows: sheet.rows, rowNumbers: sheet.rowNumbers }),
    JSON.stringify(mapping), req.user.id);
  res.status(201).json({ success: true, data: { import_id: r.lastInsertRowid, file_name: req.file.originalname, headers: sheet.headers, sample_rows: sheet.rows.slice(0, 5), mapping } });
}));

router.post('/imports/:id/check', guard(async (req, res) => {
  const { mapping, date_order: dateOrder } = req.body || {};
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)
    || Object.values(mapping).some((f) => f !== 'skip' && !SLIP_FIELDS.includes(f))) return fail(res, 400, 'Match each column to a field, or choose Skip.');
  if (!['dmy', 'mdy'].includes(dateOrder)) return fail(res, 400, 'Choose day first or month first for the dates.');
  const db = await getDb();
  const imp = await loadDraft(db, req.params.id);
  const data = imp.rows_json || { headers: [], rows: [], rowNumbers: [] };
  await db.prepare('UPDATE customer_slip_imports SET mapping_json = ?::jsonb, date_order = ? WHERE id = ?').run(JSON.stringify(mapping), dateOrder, imp.id);
  await db.prepare(`INSERT INTO customer_slip_mappings (header_key, mapping_json, updated_at) VALUES (?, ?::jsonb, CURRENT_TIMESTAMP)
    ON CONFLICT (header_key) DO UPDATE SET mapping_json = EXCLUDED.mapping_json, updated_at = CURRENT_TIMESTAMP
    RETURNING header_key`).run(headerKey(data.headers), JSON.stringify(mapping));
  const ctx = await newCtx(req);
  const result = await importer.classifyRows(data.rows, mapping, dateOrder, ctx);
  const badRows = result.rows.filter((r) => r.status === 'bad')
    .map((r) => ({ row_number: (data.rowNumbers && data.rowNumbers[r.index]) || r.index + 2, reason: r.reason }));
  res.json({ success: true, data: { counts: result.counts, bad_rows: badRows, occasion_guessed_count: result.occasionGuessed } });
}));

router.post('/imports/:id/commit', guard(async (req, res) => {
  const db = await getDb();
  const imp = await loadDraft(db, req.params.id);
  if (!imp.date_order) return fail(res, 400, 'Check the rows first, then import.');
  const ctx = await newCtx(req);
  const counts = await withTransaction((tx) => importer.commitImport(tx, imp.id, ctx));
  res.json({ success: true, data: { import_id: imp.id, counts } });
}));

router.get('/imports', guard(async (req, res) => {
  const db = await getDb();
  const rows = await db.prepare(`SELECT i.id, i.file_name, i.status, i.counts_json, i.created_at, i.committed_at, i.undone_at, u.name AS imported_by
    FROM customer_slip_imports i LEFT JOIN users u ON u.id = i.created_by WHERE i.status IN ('done', 'undone') ORDER BY i.id DESC LIMIT 100`).all();
  res.json({ success: true, data: rows.map((r) => ({
    id: r.id, file_name: r.file_name, status: r.status, counts: r.counts_json, imported_by: r.imported_by,
    created_at: r.created_at, committed_at: r.committed_at, undone_at: r.undone_at, can_undo: importer.canUndo(r),
  })) });
}));

router.post('/imports/:id/undo', authorize('owner'), guard(async (req, res) => {
  const out = await withTransaction((tx) => importer.undoImport(tx, req.params.id));
  res.json({ success: true, data: out });
}));

module.exports = router;
