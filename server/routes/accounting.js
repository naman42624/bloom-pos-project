/* Accounting (bills PR 3, 2026-11-30). Owner only.
 *
 * The figures come from utils/accounting.js, worked out by one day rule so
 * every total agrees. Read only: no money transaction needed.
 *   GET /api/accounting/summary?from&to&location_id
 *   GET /api/accounting/numbers?from&to&location_id&q&kind
 *   GET /api/accounting/bills?from&to&location_id&offset&limit  (printed views, paged, for the bills PDF)
 *   GET /api/accounting/export.xlsx?from&to&location_id  (the accountant's workbook)
 * A bad range answers 400 with plain copy. No range = this month.
 */
const express = require('express');
const { getDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const acc = require('../utils/accounting');
const { buildExport } = require('../utils/accounting-xlsx');
const { buildInvoiceView, buildCreditNoteView } = require('../utils/invoice-view');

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

const PAGE_MESSAGE = 'Something went wrong with the page of bills. Try again.';
const MAX_PAGE = 500;

// A whole number from the query, or the fallback when it is not given
function intParam(v, fallback) {
  if (v === undefined || v === '') return fallback;
  const s = String(v).trim();
  return /^-?\d+$/.test(s) ? Number(s) : NaN;
}

// The printed view of every bill and credit note in the range, in number
// order, one page at a time (views are built for the page only).
router.get('/bills', async (req, res, next) => {
  try {
    const range = rangeOr400(req, res);
    if (!range) return;
    let limit = intParam(req.query.limit, MAX_PAGE);
    const offset = intParam(req.query.offset, 0);
    if (!Number.isFinite(limit) || !Number.isFinite(offset) || offset < 0) {
      return res.status(400).json({ success: false, message: PAGE_MESSAGE });
    }
    limit = Math.min(Math.max(limit, 1), MAX_PAGE);
    const db = await getDb();
    const rows = await acc.numbersInRange(db, range);
    const docs = rows.filter((r) => r.kind === 'bill' || r.kind === 'credit_note');
    const page = docs.slice(offset, offset + limit);

    // A credit note on a cancelled bill is still listed, and says so
    const cnSaleIds = [...new Set(page.filter((r) => r.kind === 'credit_note').map((r) => r.sale_id))];
    const cancelled = new Set();
    if (cnSaleIds.length) {
      const found = await db.prepare(`SELECT id FROM sales WHERE status = 'cancelled' AND id IN (${cnSaleIds.map(() => '?').join(', ')})`).all(...cnSaleIds);
      for (const f of found) cancelled.add(Number(f.id));
    }
    const items = [];
    for (const r of page) {
      const view = r.kind === 'bill' ? await buildInvoiceView(db, r.sale_id) : await buildCreditNoteView(db, r.sale_id);
      if (!view) continue;
      const status = r.kind === 'credit_note' && cancelled.has(Number(r.sale_id)) ? 'Bill cancelled — not in totals' : r.status;
      items.push({ kind: r.kind, number: r.number, status, view });
    }
    const not_used = offset === 0
      ? rows.filter((r) => r.kind === 'spare' && r.status === 'Not used').map((r) => ({ number: r.number, day: r.day, note: r.note || null }))
      : [];
    res.json({ success: true, data: { items, not_used, total: docs.length, offset, limit } });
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
