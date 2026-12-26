/* Spare bills (bills PR 2, 2026-11-29). Owner only.
 *
 * Each shop day keeps a few bill numbers free (utils/bill-spares.js). Here
 * the owner sees them by day, links one to a sale of that day, takes a link
 * back, types a paper bill into one (utils/hand-bill.js), marks one Not
 * used, and corrects the buyer on any bill.
 * Lock order: sale row(s), ascending id, then (a new paper bill) its sale
 * number's per-shop lock 41001, then the spare row.
 * A locked month (utils/bill-locks.js) refuses every change to a bill dated
 * in it; each check runs in the route's transaction before any write.
 */
const express = require('express');
const { getDb, withMoneyTx } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { todayStr, shopDayRangeUtc, nowLocal, parseServerDate } = require('../utils/time');
const { billDayFromRows, hasProcessedRefund, REFUNDED_NO_BILL_MESSAGE } = require('../utils/bill-day');
const { GSTIN_RE } = require('../utils/gst-settings');
const { dayMon, billFromSpare, openOlderSpares, reserveDueSpares, SPARE_COLS, SPARE_TAKEN_MESSAGE } = require('../utils/bill-spares');
const hb = require('../utils/hand-bill');
const bl = require('../utils/bill-locks');

const router = express.Router();
router.use(authenticate, authorize('owner'), require('../utils/billing').requireBilling());

const GSTIN_MESSAGE = "That GSTIN doesn't look right. Check it with the customer, or leave it blank.";
const CANCELLED_MESSAGE = "This sale was cancelled, so it can't get a bill.";
const BILLED_MESSAGE = 'That sale already has a bill.';
const REFUND_BACK_MESSAGE = "This bill has a refund, so it can't be taken back.";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const clean = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
const fail = (status, message) => ({ status, body: { success: false, message } });

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// A refusal thrown from a helper (hand bill, locked month) as its own answer
function known(res, err) {
  if (err && (err.handBill || err.monthLocked)) {
    res.status(err.statusCode).json({ success: false, message: err.message, ...(err.monthLocked ? { code: 'MONTH_LOCKED' } : {}) });
    return true;
  }
  return false;
}

function spareId(req) {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ─── GET /api/bill-spares?location_id=&from=&to= ─────────────────────
// Spares by shop day, newest day first. Default: the last 31 days.
router.get('/', async (req, res, next) => {
  try {
    const db = await getDb();
    const today = todayStr();
    const to = DAY_RE.test(String(req.query.to || '')) ? req.query.to : today;
    const from = DAY_RE.test(String(req.query.from || '')) ? req.query.from : addDays(to, -30);
    const params = [from, to];
    let where = 'b.for_date >= ? AND b.for_date <= ?';
    const loc = Number(req.query.location_id);
    if (Number.isInteger(loc) && loc > 0) { where += ' AND b.location_id = ?'; params.push(loc); }
    const rows = await db.prepare(`
      SELECT b.id, b.location_id, l.name AS location_name, b.invoice_number, b.status, b.note, b.sale_id,
             to_char(b.for_date, 'YYYY-MM-DD') AS for_date,
             s.sale_number, s.customer_name, s.grand_total, s.entry_mode
      FROM bill_spares b
      LEFT JOIN locations l ON l.id = b.location_id
      LEFT JOIN sales s ON s.id = b.sale_id
      WHERE ${where}
      ORDER BY b.for_date DESC, b.location_id, b.invoice_number
    `).all(...params);
    const days = [];
    const byKey = new Map();
    for (const r of rows) {
      const key = `${r.for_date}|${r.location_id}`;
      let day = byKey.get(key);
      if (!day) {
        day = { for_date: r.for_date, location_id: Number(r.location_id), location_name: r.location_name || '', spares: [] };
        byKey.set(key, day);
        days.push(day);
      }
      day.spares.push({
        id: Number(r.id), invoice_number: r.invoice_number, status: r.status, note: r.note || '',
        sale_id: r.sale_id == null ? null : Number(r.sale_id), sale_number: r.sale_number || null,
        customer_name: r.customer_name || null, grand_total: r.grand_total == null ? null : Number(r.grand_total),
        entry_mode: r.entry_mode || null,
      });
    }
    res.json({ success: true, data: { days } });
  } catch (err) { next(err); }
});

// ─── GET /api/bill-spares/summary ────────────────────────────────────
// Open spares from days before today, every shop that still uses spares.
router.get('/summary', async (req, res, next) => {
  try {
    const db = await getDb();
    const today = todayStr();
    // Only shops that still use spares; oldest_location_id is the shop of
    // the oldest empty spare, so the screen can open on it
    const r = await openOlderSpares(db, today);
    res.json({ success: true, data: { open_older: r.n, oldest: r.oldest, oldest_location_id: r.location_id } });
  } catch (err) { next(err); }
});

// ─── Locked months ───────────────────────────────────────────────────
// GET    /api/bill-spares/locks
// POST   /api/bill-spares/locks { location_id|null, month: 'YYYY-MM', confirm? }
// DELETE /api/bill-spares/locks/:id
// location_id null locks the month for every shop. Spares still due are
// reserved first; then empty spares in that month (that shop, or every
// shop) are counted: without confirm the
// answer is 409 OPEN_SPARES; with it they are marked Not used, then locked.

function lockOut(r) {
  return {
    id: Number(r.id), location_id: r.location_id == null ? null : Number(r.location_id), location_name: r.location_name || null,
    month: String(r.month).trim(), locked_by_name: r.locked_by_name || null, locked_at: r.locked_at || null,
  };
}
const LOCK_COLS = `k.id, k.location_id, l.name AS location_name, k.month, k.locked_at, u.name AS locked_by_name
  FROM bill_locks k LEFT JOIN users u ON u.id = k.locked_by LEFT JOIN locations l ON l.id = k.location_id`;

router.get('/locks', async (req, res, next) => {
  try {
    const db = await getDb();
    const rows = await db.prepare(`SELECT ${LOCK_COLS} ORDER BY k.month DESC, k.location_id NULLS FIRST, k.id DESC`).all();
    res.json({ success: true, data: rows.map(lockOut) });
  } catch (err) { next(err); }
});

router.post('/locks', async (req, res, next) => {
  try {
    const body = req.body || {};
    const month = String(body.month || '').trim();
    if (!bl.MONTH_RE.test(month)) return res.status(400).json({ success: false, message: 'Pick a month.' });
    const raw = body.location_id;
    const locationId = raw == null || raw === '' ? null : Number(raw);
    if (locationId !== null && !(Number.isInteger(locationId) && locationId > 0)) return res.status(400).json({ success: false, message: 'Pick a shop.' });
    const confirm = body.confirm === true;

    const outcome = await withMoneyTx(async (db) => {
      if (locationId !== null && !(await db.prepare('SELECT id FROM locations WHERE id = ?').get(locationId))) return fail(404, 'Shop not found');
      const existing = await db.prepare(`SELECT ${LOCK_COLS} WHERE COALESCE(k.location_id, 0) = ? AND k.month = ?`).get(locationId || 0, month);
      if (existing) return { status: 200, body: { success: true, data: { ...lockOut(existing), closed: 0, already: true } } };
      // Spares still due (before the 00:30 tick, or after the server was
      // down) are made first, so none lands in the month after it is locked.
      // Takes the series lock before the spare rows below (same as the bill route).
      await reserveDueSpares(db, { locationId });

      const { from, before } = bl.monthRange(month);
      const params = [from, before];
      let scope = '';
      if (locationId !== null) { scope = ' AND location_id = ?'; params.push(locationId); }
      const open = await db.prepare(`
        SELECT id FROM bill_spares WHERE status = 'open' AND for_date >= ? AND for_date < ?${scope} ORDER BY id FOR UPDATE
      `).all(...params);
      const ids = open.map((r) => Number(r.id));
      if (ids.length && !confirm) {
        return { status: 409, body: { success: false, code: 'OPEN_SPARES', count: ids.length, message: bl.openSparesMessage(ids.length, month) } };
      }
      if (ids.length) {
        await db.prepare(`UPDATE bill_spares SET status = 'not_used', note = 'Month locked' WHERE status = 'open' AND id IN (${ids.map(() => '?').join(', ')})`).run(...ids);
      }
      const ins = await db.prepare(`
        INSERT INTO bill_locks (location_id, month, locked_by, locked_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(locationId, month, req.user.id, nowLocal());
      if (!ins.changes) {
        // Locked by another tap meanwhile: undo this one and answer with that lock
        const e = new Error('lock raced'); e.lockRaced = true; throw e;
      }
      const lock = await db.prepare(`SELECT ${LOCK_COLS} WHERE k.id = ?`).get(ins.lastInsertRowid);
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('bill_lock', ?, ?, 'bill_month_locked', NULL, ?, CURRENT_TIMESTAMP)
      `).run(lock.id, req.user.id, JSON.stringify({ location_id: locationId, month, spares_marked_not_used: ids }));
      return { status: 200, body: { success: true, data: { ...lockOut(lock), closed: ids.length, already: false } } };
    }).catch(async (err) => {
      if (!(err && err.lockRaced)) throw err;
      const db = await getDb();
      const row = await db.prepare(`SELECT ${LOCK_COLS} WHERE COALESCE(k.location_id, 0) = ? AND k.month = ?`).get(locationId || 0, month);
      return { status: 200, body: { success: true, data: { ...lockOut(row), closed: 0, already: true } } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) { next(err); }
});

router.delete('/locks/:id(\\d+)', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const outcome = await withMoneyTx(async (db) => {
      const lock = await db.prepare(`SELECT ${LOCK_COLS} WHERE k.id = ? FOR UPDATE OF k`).get(id);
      if (!lock) return fail(404, 'This month is not locked. Refresh the list.');
      await db.prepare('DELETE FROM bill_locks WHERE id = ?').run(id);
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('bill_lock', ?, ?, 'bill_month_unlocked', ?, NULL, CURRENT_TIMESTAMP)
      `).run(id, req.user.id, JSON.stringify(lockOut(lock)));
      return { status: 200, body: { success: true, data: { id, unlocked: true } } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) { next(err); }
});

// ─── GET /api/bill-spares/:id/candidates?q= ──────────────────────────
// Sales at the spare's shop that could take it: no bill, not cancelled, no
// refund, more than ₹0 (a close top-up a paper bill took in full is ₹0), and their bill day (the day fully paid) is the spare's day.
router.get('/:id(\\d+)/candidates', async (req, res, next) => {
  try {
    const db = await getDb();
    const spare = await db.prepare(`SELECT ${SPARE_COLS} FROM bill_spares WHERE id = ?`).get(spareId(req));
    if (!spare) return res.status(404).json({ success: false, message: 'Spare bill not found' });
    const { start, end } = shopDayRangeUtc(spare.for_date);
    const params = [spare.location_id, start, end, start, end];
    let match = '';
    const q = clean(req.query.q, 60);
    if (q) {
      match = ' AND (s.sale_number ILIKE ? OR s.customer_name ILIKE ? OR s.customer_phone ILIKE ?)';
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like);
    }
    const sales = await db.prepare(`
      SELECT s.id, s.sale_number, s.customer_name, s.customer_phone, s.grand_total, s.order_type, s.status,
             s.created_at
      FROM sales s
      WHERE s.location_id = ? AND s.invoice_number IS NULL AND s.status <> 'cancelled' AND COALESCE(s.grand_total, 0) > 0
        AND ((s.created_at >= ? AND s.created_at < ?)
          OR EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.id AND p.created_at >= ? AND p.created_at < ?))
        AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.sale_id = s.id AND COALESCE(r.status, 'processed') = 'processed')
        ${match}
      ORDER BY s.created_at DESC, s.id DESC
    `).all(...params);
    const out = [];
    if (sales.length) {
      const ids = sales.map((s) => Number(s.id));
      const pays = await db.prepare(`
        SELECT sale_id, id, amount, method, created_at FROM payments WHERE sale_id IN (${ids.map(() => '?').join(', ')}) ORDER BY created_at, id
      `).all(...ids);
      const bySale = new Map();
      for (const p of pays) {
        const k = Number(p.sale_id);
        if (!bySale.has(k)) bySale.set(k, []);
        bySale.get(k).push(p);
      }
      for (const s of sales) {
        if (billDayFromRows(s, bySale.get(Number(s.id)) || []) !== spare.for_date) continue;
        out.push({
          id: Number(s.id), sale_number: s.sale_number, customer_name: s.customer_name || '', customer_phone: s.customer_phone || '',
          grand_total: Number(s.grand_total) || 0, order_type: s.order_type, status: s.status, created_at: s.created_at,
        });
        if (out.length >= 50) break;
      }
    }
    res.json({ success: true, data: out });
  } catch (err) { next(err); }
});

// ─── POST /api/bill-spares/:id/link { sale_id, buyer_* } ─────────────
router.post('/:id(\\d+)/link', async (req, res, next) => {
  try {
    const id = spareId(req);
    const saleId = Number(req.body && req.body.sale_id);
    if (!Number.isInteger(saleId) || saleId <= 0) return res.status(400).json({ success: false, message: 'Pick a sale first.' });
    const buyer = {
      name: clean(req.body.buyer_name, 150),
      legalName: clean(req.body.buyer_legal_name, 150),
      gstin: clean(req.body.buyer_gstin, 15).toUpperCase(),
      address: clean(req.body.buyer_address, 500),
    };
    if (buyer.gstin && !GSTIN_RE.test(buyer.gstin)) return res.status(400).json({ success: false, message: GSTIN_MESSAGE });

    const outcome = await withMoneyTx(async (db) => {
      const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(saleId);
      if (!sale) return fail(404, 'Sale not found');
      const spare = await db.prepare(`SELECT ${SPARE_COLS} FROM bill_spares WHERE id = ? FOR UPDATE`).get(id);
      if (!spare) return fail(404, 'Spare bill not found');
      await bl.assertMonthOpen(db, spare.location_id, spare.for_date);
      if (spare.status !== 'open') return fail(409, SPARE_TAKEN_MESSAGE);
      if (sale.status === 'cancelled') return fail(409, CANCELLED_MESSAGE);
      if (sale.invoice_number) return fail(409, BILLED_MESSAGE);
      if (await hasProcessedRefund(db, saleId)) return fail(409, REFUNDED_NO_BILL_MESSAGE);
      const shop = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(sale.location_id);
      if (!shop || !String(shop.gst_number || '').trim()) return fail(409, 'Add the shop GSTIN in Settings → Bill first');
      const wrongDay = `That sale isn't from ${dayMon(spare.for_date)}. Pick a sale from that day.`;
      if (Number(sale.location_id) !== Number(spare.location_id)) return fail(409, wrongDay);
      const payments = await db.prepare('SELECT id, amount, method, created_at FROM payments WHERE sale_id = ? ORDER BY created_at, id').all(saleId);
      if (billDayFromRows(sale, payments) !== spare.for_date) return fail(409, wrongDay);

      const bill = await billFromSpare(db, { sale, spare, userId: req.user.id, buyer });
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('sale', ?, ?, 'bill_spare_linked', ?, ?, CURRENT_TIMESTAMP)
      `).run(saleId, req.user.id, JSON.stringify({ invoice_number: null, spare_id: spare.id, spare_status: 'open' }),
        JSON.stringify({ invoice_number: bill.invoice_number, bill_date: bill.bill_date, spare_id: spare.id }));
      return { status: 200, body: { success: true, data: { ...bill, sale_id: saleId, spare_id: spare.id } } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (known(res, err)) return;
    next(err);
  }
});

// ─── POST /api/bill-spares/:id/unlink ────────────────────────────────
// Takes a spare back from a sale it was linked to (not a paper bill).
router.post('/:id(\\d+)/unlink', async (req, res, next) => {
  try {
    const id = spareId(req);
    const db0 = await getDb();
    const peek = await db0.prepare('SELECT sale_id FROM bill_spares WHERE id = ?').get(id);
    if (!peek) return res.status(404).json({ success: false, message: 'Spare bill not found' });
    if (peek.sale_id == null) return res.status(409).json({ success: false, message: 'This spare bill has no sale on it. Refresh the list.' });
    const saleId = Number(peek.sale_id);

    const outcome = await withMoneyTx(async (db) => {
      const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(saleId);
      const spare = await db.prepare(`SELECT ${SPARE_COLS} FROM bill_spares WHERE id = ? FOR UPDATE`).get(id);
      if (!spare) return fail(404, 'Spare bill not found');
      await bl.assertMonthOpen(db, spare.location_id, spare.for_date);
      if (!sale || spare.status !== 'used' || Number(spare.sale_id) !== saleId) {
        return fail(409, 'This spare bill changed. Refresh the list.');
      }
      if (sale.entry_mode === 'spare') return fail(409, "This paper bill is its own sale, so it can't be taken back. Mark it Not used instead.");
      if (await db.prepare('SELECT 1 AS ok FROM refunds WHERE sale_id = ? LIMIT 1').get(saleId)) return fail(409, REFUND_BACK_MESSAGE);

      const before = { invoice_number: sale.invoice_number, invoice_fy: sale.invoice_fy, bill_date: spare.for_date, billed_at: sale.billed_at, billed_by: sale.billed_by, spare_id: spare.id };
      const cleared = await db.prepare(`
        UPDATE sales SET invoice_number = NULL, invoice_fy = NULL, bill_date = NULL, billed_at = NULL, billed_by = NULL
        WHERE id = ? AND invoice_number = ?
      `).run(saleId, spare.invoice_number);
      if (!cleared.changes) return fail(409, 'This spare bill changed. Refresh the list.');
      await db.prepare("UPDATE bill_spares SET status = 'open', sale_id = NULL, filled_by = NULL, filled_at = NULL WHERE id = ?").run(spare.id);
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('sale', ?, ?, 'bill_spare_unlinked', ?, ?, CURRENT_TIMESTAMP)
      `).run(saleId, req.user.id, JSON.stringify(before), JSON.stringify({ invoice_number: null, spare_id: spare.id, spare_status: 'open' }));
      return { status: 200, body: { success: true, data: { spare_id: spare.id, sale_id: saleId } } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (known(res, err)) return;
    next(err);
  }
});

// ─── POST /api/bill-spares/:id/not-used { note? } ────────────────────
// An open spare that will never be filled, or a paper bill typed in by
// mistake (its sale is cancelled; a top-up gets its amount back).
router.post('/:id(\\d+)/not-used', async (req, res, next) => {
  try {
    const id = spareId(req);
    const note = clean(req.body && req.body.note, 500);
    // Sale rows are locked before the spare (lock order), so read which
    // ones first and check again once locked
    const db0 = await getDb();
    const peek = await db0.prepare('SELECT sale_id FROM bill_spares WHERE id = ?').get(id);
    if (!peek) return res.status(404).json({ success: false, message: 'Spare bill not found' });
    const saleId = peek.sale_id == null ? null : Number(peek.sale_id);
    const topId = saleId ? await hb.oldTopupId(db0, saleId) : null;

    const outcome = await withMoneyTx(async (db) => {
      const { sales, spare } = await hb.lockSalesThenSpare(db, [saleId, topId], id);
      if (!spare) return fail(404, 'Spare bill not found');
      await bl.assertMonthOpen(db, spare.location_id, spare.for_date);
      if (spare.status === 'not_used') return { status: 200, body: { success: true, data: { spare_id: spare.id, status: 'not_used', already: true } } };
      if (spare.status === 'open') {
        await db.prepare("UPDATE bill_spares SET status = 'not_used', note = ? WHERE id = ?").run(note || null, spare.id);
        await db.prepare(`
          INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
          VALUES ('bill_spare', ?, ?, 'bill_spare_not_used', ?, ?, CURRENT_TIMESTAMP)
        `).run(spare.id, req.user.id, JSON.stringify({ status: 'open' }), JSON.stringify({ status: 'not_used', note: note || null, invoice_number: spare.invoice_number }));
        return { status: 200, body: { success: true, data: { spare_id: spare.id, status: 'not_used', already: false } } };
      }
      const sale = sales.get(Number(spare.sale_id));
      if (!sale || sale.entry_mode !== 'spare' || Number(spare.sale_id) !== saleId) return fail(409, SPARE_TAKEN_MESSAGE);
      if (sale.status === 'cancelled' || (await hb.oldTopupId(db, saleId)) !== topId) return fail(409, 'This spare bill changed. Refresh the list.');
      const before = await hb.snapshot(db, saleId);
      await hb.undoHandBill(db, { spare, sale, user: req.user, lockedSales: sales, note: note || null });
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('bill_spare', ?, ?, 'bill_spare_not_used', ?, ?, CURRENT_TIMESTAMP)
      `).run(spare.id, req.user.id, JSON.stringify({ status: 'used', sale_id: saleId, hand_bill: before }),
        JSON.stringify({ status: 'not_used', note: note || null, invoice_number: spare.invoice_number, sale_id: saleId, sale_status: 'cancelled' }));
      return { status: 200, body: { success: true, data: { spare_id: spare.id, status: 'not_used', already: false, sale_id: saleId } } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (known(res, err)) return;
    next(err);
  }
});

// ─── GET /api/bill-spares/:id/topups ─────────────────────────────────
// Close top-ups of the spare's shop and day a paper bill's cash can come from.
router.get('/:id(\\d+)/topups', async (req, res, next) => {
  try {
    const db = await getDb();
    const spare = await db.prepare(`SELECT ${SPARE_COLS} FROM bill_spares WHERE id = ?`).get(spareId(req));
    if (!spare) return res.status(404).json({ success: false, message: 'Spare bill not found' });
    res.json({ success: true, data: await hb.listTopups(db, spare) });
  } catch (err) { next(err); }
});

// ─── POST / PUT /api/bill-spares/:id/hand-bill ───────────────────────
// Types a paper bill into an open spare (POST), or changes one (PUT).
// Body: see utils/hand-bill.js parseHandBill.
async function handBillRoute(req, res, next, editing) {
  try {
    const id = spareId(req);
    const body = hb.parseHandBill(req.body);
    const db0 = await getDb();
    const peek = await db0.prepare('SELECT sale_id, location_id FROM bill_spares WHERE id = ?').get(id);
    if (!peek) return res.status(404).json({ success: false, message: 'Spare bill not found' });
    const saleId = editing && peek.sale_id != null ? Number(peek.sale_id) : null;
    const oldTop = saleId ? await hb.oldTopupId(db0, saleId) : null;

    const outcome = await withMoneyTx(async (db) => {
      // A new paper bill takes its sale number before the spare (lock order)
      const { sales, spare, saleNumber } = await hb.lockSalesThenSpare(db, [saleId, oldTop, body.topup_sale_id], id,
        { saleNumberFor: editing ? null : Number(peek.location_id) });
      if (!spare) return fail(404, 'Spare bill not found');
      await bl.assertMonthOpen(db, spare.location_id, spare.for_date);
      let existing = null;
      if (editing) {
        existing = sales.get(Number(spare.sale_id));
        if (spare.status !== 'used' || !existing || Number(spare.sale_id) !== saleId || existing.entry_mode !== 'spare' || existing.status === 'cancelled') {
          return fail(409, 'This spare bill changed. Refresh the list.');
        }
        if ((await hb.oldTopupId(db, saleId)) !== oldTop) return fail(409, 'This spare bill changed. Refresh the list.');
      } else if (spare.status !== 'open') {
        return fail(409, SPARE_TAKEN_MESSAGE);
      }
      const before = existing ? await hb.snapshot(db, saleId) : null;
      const newId = await hb.writeHandBill(db, { spare, existingSale: existing, body, user: req.user, lockedSales: sales, saleNumber });
      const after = await hb.snapshot(db, newId);
      const sale = await db.prepare('SELECT sale_number, invoice_number, grand_total FROM sales WHERE id = ?').get(newId);
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('sale', ?, ?, 'bill_spare_hand_bill', ?, ?, CURRENT_TIMESTAMP)
      `).run(newId, req.user.id, JSON.stringify(before ? { spare_id: spare.id, ...before } : { spare_id: spare.id, spare_status: 'open' }),
        JSON.stringify({ spare_id: spare.id, invoice_number: spare.invoice_number, bill_date: spare.for_date, ...after }));
      return {
        status: 200,
        body: { success: true, data: { sale_id: newId, spare_id: spare.id, invoice_number: sale.invoice_number, sale_number: sale.sale_number, bill_date: spare.for_date, grand_total: Number(sale.grand_total) } },
      };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (known(res, err)) return;
    next(err);
  }
}
router.post('/:id(\\d+)/hand-bill', (req, res, next) => handBillRoute(req, res, next, false));
router.put('/:id(\\d+)/hand-bill', (req, res, next) => handBillRoute(req, res, next, true));

// ─── PUT /api/bill-spares/sales/:saleId/buyer ────────────────────────
// Corrects who a bill is made out to, on any billed sale. A field left out
// stays as it is; a field sent blank is cleared (the name stays).
router.put('/sales/:saleId(\\d+)/buyer', async (req, res, next) => {
  try {
    const saleId = Number(req.params.saleId);
    const body = req.body || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    const gstin = clean(body.buyer_gstin, 15).toUpperCase();
    if (has('buyer_gstin') && gstin && !GSTIN_RE.test(gstin)) return res.status(400).json({ success: false, message: GSTIN_MESSAGE });

    const outcome = await withMoneyTx(async (db) => {
      const sale = await db.prepare(`
        SELECT id, location_id, billed_at, to_char(bill_date, 'YYYY-MM-DD') AS bill_date, customer_name, buyer_legal_name, buyer_gstin, buyer_address
        FROM sales WHERE id = ? FOR UPDATE
      `).get(saleId);
      if (!sale) return fail(404, 'Sale not found');
      if (!sale.billed_at) return fail(409, 'This sale has no bill yet. Make the bill first.');
      // An old bill with no bill_date is dated the shop day it was made
      await bl.assertMonthOpen(db, sale.location_id, sale.bill_date || todayStr(parseServerDate(sale.billed_at)));
      const before = { customer_name: sale.customer_name, buyer_legal_name: sale.buyer_legal_name, buyer_gstin: sale.buyer_gstin, buyer_address: sale.buyer_address };
      const after = { ...before };
      const name = clean(body.customer_name, 150);
      if (has('customer_name') && name) after.customer_name = name;
      if (has('buyer_legal_name')) after.buyer_legal_name = clean(body.buyer_legal_name, 150) || null;
      if (has('buyer_gstin')) after.buyer_gstin = gstin || null;
      if (has('buyer_address')) after.buyer_address = clean(body.buyer_address, 500) || null;
      await db.prepare(`
        UPDATE sales SET customer_name = ?, buyer_legal_name = ?, buyer_gstin = ?, buyer_address = ? WHERE id = ?
      `).run(after.customer_name, after.buyer_legal_name, after.buyer_gstin, after.buyer_address, saleId);
      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('sale', ?, ?, 'bill_buyer_edited', ?, ?, CURRENT_TIMESTAMP)
      `).run(saleId, req.user.id, JSON.stringify(before), JSON.stringify(after));
      return { status: 200, body: { success: true, data: { sale_id: saleId, ...after } } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (known(res, err)) return;
    next(err);
  }
});

module.exports = router;
