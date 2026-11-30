/* Accounting (bills PR 3, 2026-11-30). Owner only.
 *
 * The figures come from utils/accounting.js, worked out by one day rule so
 * every total agrees. Read only: no money transaction needed.
 *   GET /api/accounting/summary?from&to&location_id
 *   GET /api/accounting/numbers?from&to&location_id&q&kind
 *   GET /api/accounting/export.xlsx?from&to&location_id  (the accountant's workbook)
 * A bad range answers 400 with plain copy. No range = this month.
 */
const express = require('express');
const { getDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const acc = require('../utils/accounting');
const { buildExport } = require('../utils/accounting-xlsx');

const router = express.Router();
router.use(authenticate, authorize('owner'));

const KINDS = ['bill', 'credit_note', 'spare', 'not_used'];

function rangeOr400(req, res) {
  const range = acc.parseRange(req.query);
  if (range.error) {
    res.status(400).json({ success: false, message: range.error });
    return null;
  }
  return range;
}

router.get('/summary', async (req, res, next) => {
  try {
    const range = rangeOr400(req, res);
    if (!range) return;
    const db = await getDb();
    res.json({ success: true, data: await acc.summary(db, range) });
  } catch (err) {
    next(err);
  }
});

router.get('/numbers', async (req, res, next) => {
  try {
    const range = rangeOr400(req, res);
    if (!range) return;
    const kind = KINDS.includes(String(req.query.kind || '')) ? String(req.query.kind) : null;
    const db = await getDb();
    const rows = acc.filterNumbers(await acc.numbersInRange(db, range), { q: req.query.q, kind });
    res.json({ success: true, data: { rows } });
  } catch (err) {
    next(err);
  }
});

router.get('/export.xlsx', async (req, res, next) => {
  try {
    // A bad range answers JSON 400 before any file header is sent
    const range = rangeOr400(req, res);
    if (!range) return;
    const db = await getDb();
    const { workbook, fileName } = await buildExport(db, range);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
