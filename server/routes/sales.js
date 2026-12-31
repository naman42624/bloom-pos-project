const express = require('express');
const { body, query, validationResult } = require('express-validator');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb, withMoneyTx } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { createNotification } = require('./notifications');
const { todayStr: localToday, nowLocal, nowTimeStr, parseServerDate } = require('../utils/time');
const { safeParseJSON } = require('../utils/json');
const { hasOpenRegister, lockOpenRegister, registerClosedError, REGISTER_CLOSED_MESSAGE } = require('../utils/register-guard');
const { completeProductionTaskCore } = require('./production');
const { computeOrderStage, getStageFlags } = require('../utils/order-stage');
const { notForCustomers } = require('../utils/not-for-customers');
const { computeRegisterClose, computeShutTimePayments, staffMoneyDrawerLines } = require('../utils/register-close');
const { buildTrackingUrl } = require('../utils/tracking-token');
const { slipUrl } = require('../utils/slip-token');
const { reverseSaleEffects } = require('../utils/sale-reversal');
const { variantForSale, variantLineName, priceOf: priceOfVariant } = require('../utils/variant-sell');
const { moveVariant, STOCK_LOCK_NS } = require('../utils/stock-variants');
const { assertValidSeller } = require('../utils/seller');
const { affectsDues, allowsCod } = require('../utils/open-balance');
const { stripOwnerOnly, stripOwnerPayments } = require('../utils/owner-only');
const { occasionByKey, isYearly } = require('../utils/occasions');
const { helperSaleGate, answerClientRefConflict, approveHelperDiscount } = require('../utils/helper-sale');
const { verifyApprovalPin } = require('../utils/approval-pin');
const { writeOffError, recordWriteOff, WRITE_OFF_METHOD } = require('../utils/write-off');
const { listBags, readCashMode, lockBag } = require('../utils/helper-bags');
const { alertNewOrder, settleAlerts } = require('../utils/alert-events');
const QRCode = require('qrcode');
const { getChecklistForSale, setCheck, loadSaleForChecks } = require('../utils/load-checks');

const router = express.Router();

const { normalizeDateFields } = require('../utils/normalizeDates');
const { computeBill } = require('../utils/gst');
const { readGstSettings, readQuickSaleBill, cleanHsn, GSTIN_RE } = require('../utils/gst-settings');
const { nextNumber: nextInvoiceNumber } = require('../utils/invoice-number');
const { planBill, writeBill } = require('../utils/sale-bill');
const { generateSaleNumber } = require('../utils/sale-number');
const { buildInvoiceView, buildCreditNoteView } = require('../utils/invoice-view');
const { reserveDueSpares, lockFirstOpenSpare, billFromSpare } = require('../utils/bill-spares');
const { assertMonthOpen } = require('../utils/bill-locks');
const { resolveGalleryDesignId } = require('../utils/gallery-sale');
const { signLineImages, galleryRelOf } = require('../utils/gallery-signed');
const { GALLERY_SELL } = require('../utils/gallery-access');
const { billDayFor, isBillLocked, billFlagsFor, hasProcessedRefund, BILLED_SALE_MESSAGE, REFUNDED_NO_BILL_MESSAGE } = require('../utils/bill-day');

// ─── Auto-migration: expand schema CHECK constraints ─────────
try {
  const db = getDb();
  // Add 'preparing' and 'ready' to sales.status
  try { db.prepare("ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_status_check").run(); } catch { }
  try { db.prepare("ALTER TABLE sales ADD CONSTRAINT sales_status_check CHECK(status IN ('pending','confirmed','preparing','ready','completed','cancelled','draft'))").run(); } catch { }
  // Add 'assigned' to production_tasks.status
  try { db.prepare("ALTER TABLE production_tasks DROP CONSTRAINT IF EXISTS production_tasks_status_check").run(); } catch { }
  try { db.prepare("ALTER TABLE production_tasks ADD CONSTRAINT production_tasks_status_check CHECK(status IN ('pending','assigned','in_progress','completed','cancelled'))").run(); } catch { }

  // Add is_credit_sale column to sales table
  try { db.prepare("ALTER TABLE sales ADD COLUMN is_credit_sale INTEGER DEFAULT 0").run(); } catch { }

  // Task 1: Add channel and priority constraints to sales table
  try { db.prepare("ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_channel_check").run(); } catch { }
  try { db.prepare("ALTER TABLE sales ADD CONSTRAINT sales_channel_check CHECK(channel IS NULL OR channel IN ('whatsapp','email','website','walk_in','phone','other_app'))").run(); } catch { }
  try { db.prepare("ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_priority_check").run(); } catch { }
  try { db.prepare("ALTER TABLE sales ADD CONSTRAINT sales_priority_check CHECK(priority IS NULL OR priority IN ('normal','rush'))").run(); } catch { }
} catch (e) { console.log('Sales migration note:', e.message); }



// ─── Helper: Generate sale number ────────────────────────────
// ─── Helper: Recalculate sale totals from items ──────────────
async function recalcSaleTotals(db, saleId) {
  const items = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);
  const subtotal = items.reduce((s, i) => s + (i.unit_price * i.quantity), 0);
  const taxTotal = items.reduce((s, i) => s + i.tax_amount, 0);

  const sale = await db.prepare('SELECT discount_type, discount_percentage, discount_amount, delivery_charges FROM sales WHERE id = ?').get(saleId);
  let discountAmount = sale.discount_amount || 0;
  if (sale.discount_type === 'percentage' && sale.discount_percentage > 0) {
    discountAmount = subtotal * sale.discount_percentage / 100;
  }
  const grandTotal = Math.max(0, subtotal - discountAmount) + taxTotal + (sale.delivery_charges || 0);

  await db.prepare(
    'UPDATE sales SET subtotal = ?, tax_total = ?, discount_amount = ?, grand_total = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
  ).run(subtotal, taxTotal, discountAmount, grandTotal, saleId);

  return { subtotal, taxTotal, discountAmount, grandTotal };
}

function normalizePhone(phone) {
  return String(phone || '').trim();
}

function buildAutoAddressLabel(customerName, fallback = 'Address') {
  const cleanName = String(customerName || '').trim();
  if (!cleanName) return fallback;
  return `${cleanName} Address`;
}

async function resolveOrCreateCustomer(db, { customerId, name, phone }) {
  if (customerId) return customerId;

  const phoneNorm = normalizePhone(phone);
  if (!phoneNorm) return null;

  const existingCustomer = await db.prepare(
    "SELECT id FROM users WHERE phone = ? AND role = 'customer'"
  ).get(phoneNorm);
  if (existingCustomer) return existingCustomer.id;

  const anyUser = await db.prepare("SELECT id FROM users WHERE phone = ?").get(phoneNorm);
  if (anyUser) return anyUser.id;

  const bcrypt = require('bcryptjs');
  const salt = bcrypt.genSaltSync(10);
  const hashedPassword = bcrypt.hashSync(`bloom_${Date.now()}`, salt);
  const created = await db.prepare(
    "INSERT INTO users (name, phone, password, role, created_at, updated_at) VALUES (?, ?, ?, 'customer', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
  ).run(name || 'Guest', phoneNorm, hashedPassword);
  return created.lastInsertRowid;
}

async function saveCustomerAddress(db, { customerId, address, label, customerName, fallbackLabel = 'Address' }) {
  const addrClean = String(address || '').trim();
  if (!customerId || !addrClean) return;
  const finalLabel = String(label || '').trim() || buildAutoAddressLabel(customerName, fallbackLabel);

  let existingAddr = null;
  try {
    existingAddr = await db.prepare(
      'SELECT id FROM customer_addresses WHERE customer_id = ? AND LOWER(BTRIM(address_line_1)) = LOWER(BTRIM(?))'
    ).get(customerId, addrClean);
  } catch (_) {
    try {
      existingAddr = await db.prepare(
        'SELECT id FROM customer_addresses WHERE customer_id = ? AND LOWER(BTRIM(address)) = LOWER(BTRIM(?))'
      ).get(customerId, addrClean);
    } catch (__) { }
  }

  if (existingAddr) return;

  const addrCount = (await db.prepare(
    'SELECT COUNT(*) as cnt FROM customer_addresses WHERE customer_id = ?'
  ).get(customerId)).cnt;

  try {
    await db.prepare(
      'INSERT INTO customer_addresses (customer_id, label, address_line_1, address, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'
    ).run(customerId, finalLabel, addrClean, addrClean, addrCount === 0 ? 1 : 0);
  } catch (_) {
    try {
      await db.prepare(
        'INSERT INTO customer_addresses (customer_id, label, address, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'
      ).run(customerId, finalLabel, addrClean, addrCount === 0 ? 1 : 0);
    } catch (__) { }
  }
}

function mapSaleDraftRow(draft) {
  if (!draft) return null;
  return {
    ...draft,
    payload: safeParseJSON(draft.payload, {}),
  };
}

// ═══════════════════════════════════════════════════════════════
// SALES CRUD
// ═══════════════════════════════════════════════════════════════

// ─── GET /api/sales ──────────────────────────────────────────
router.get('/', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, order_type, payment_status, status, pickup_status, channel, priority, date_from, date_to, filter_date, search, sort, include_cancelled, limit: lim, offset: off } = req.query;

    // `open_task_count` is a verbatim copy of the production-task guard in
    // PUT /:id/status ("Enforce production task completion before marking
    // 'ready'") — same table, same NOT IN predicate. computeOrderStage() reads
    // it to decide whether a Mark Ready button is safe to offer, so the two
    // MUST stay character-identical; if that guard changes, change this too.
    // `has_unassigned_open_task` is a verbatim copy of hasUnassignedTasks()'s
    // predicate in app/src/components/orderBoard/OrderCard.js (`assigned_to
    // IS NULL AND status IN ('pending','in_progress')`) — resolvePreparerStep
    // needs the full tasks array to decide 'advance' vs 'self' vs 'pick', but
    // a plain boolean is enough for a LIST row (unlike SaleDetail/OrderCard,
    // which already have the full tasks array from their own detail fetch):
    // false means resolvePreparerStep would return 'advance' regardless of
    // viewer role, no matter what tasks/order values it's given, so it's safe
    // to one-tap Start Preparing from here without replicating the full
    // resolution UI (see docs/superpowers/specs/2026-09-09-orders-inbox-
    // redesign-design.md §5's revision, 2026-09-10). Keep both predicates in
    // sync the same way open_task_count's comment above requires.
    // Deliberately NOT a comment inside the SQL string below: bindParams() in
    // database-async.js cannot tell an apostrophe in a SQL comment from a
    // string boundary and would desync every ? placeholder after it
    // (see CLAUDE.md, "Known structural debt").
    let sql = `
      SELECT s.*, l.name as location_name, u.name as created_by_name,
             c.name as customer_display_name, c.phone as customer_display_phone,
              snd.name as sender_display_name, snd.phone as sender_display_phone,
              rcv.name as receiver_display_name, rcv.phone as receiver_display_phone,
             COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id = s.id), 0) as total_paid,
             (SELECT COUNT(*) FROM production_tasks pt WHERE pt.sale_id = s.id AND pt.status NOT IN ('completed', 'cancelled')) as open_task_count,
             EXISTS(
               SELECT 1 FROM production_tasks ptu
               WHERE ptu.sale_id = s.id AND ptu.assigned_to IS NULL
                 AND ptu.status IN ('pending', 'in_progress')
             ) as has_unassigned_open_task,
             d.status as delivery_status, d.id as delivery_id, d.cod_amount, d.cod_collected,
             dpart.name as delivery_partner_name,
             -- Load-verify indicator (2026-09-04): how much of this delivery's
             -- checklist is checked off. load_total_count is the sale's own
             -- item count, not a COUNT off delivery_load_checks — that table's
             -- rows are lazily created on first GET /:id/checklist view (see
             -- that route), so before anyone has opened the checklist it has
             -- zero rows for a real delivery that still needs verifying. Both
             -- fields are 0 for a non-delivery sale (d.id is NULL from the
             -- LEFT JOIN above), which the frontend reads as "nothing to show"
             -- rather than "fully verified" — see OrderCard's load pill.
             (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) as load_total_count,
             (SELECT COUNT(*) FROM delivery_load_checks dlc WHERE dlc.delivery_id = d.id AND dlc.checked = true) as load_checked_count
      FROM sales s
      LEFT JOIN locations l ON s.location_id = l.id
      LEFT JOIN users u ON s.created_by = u.id
      LEFT JOIN users c ON s.customer_id = c.id
            LEFT JOIN users snd ON s.sender_customer_id = snd.id
            LEFT JOIN users rcv ON s.receiver_customer_id = rcv.id
            LEFT JOIN deliveries d ON d.sale_id = s.id
            LEFT JOIN users dpart ON d.delivery_partner_id = dpart.id
      WHERE 1=1
    `;
    const params = [];

    // A customer sees only their own orders (UX-001, PET-001)
    if (req.user.role === 'customer') { sql += ' AND s.customer_id = ?'; params.push(req.user.id); }
    if (location_id) { sql += ' AND s.location_id = ?'; params.push(location_id); }
    if (order_type) { sql += ' AND s.order_type = ?'; params.push(order_type); }
    if (payment_status) { sql += ' AND s.payment_status = ?'; params.push(payment_status); }
    if (pickup_status) { sql += ' AND s.pickup_status = ?'; params.push(pickup_status); }
    if (status) { sql += ' AND s.status = ?'; params.push(status); }
    // Cancelled orders are hidden by default; include_cancelled=1 (Orders Inbox search) shows them too.
    else if (include_cancelled !== '1') { sql += " AND s.status != 'cancelled'"; }
    if (channel) { sql += ' AND s.channel = ?'; params.push(channel); }
    if (priority) { sql += ' AND s.priority = ?'; params.push(priority); }
    if (date_from) { sql += ' AND s.created_at >= (?::date)'; params.push(date_from); }
    if (date_to) { sql += " AND s.created_at < (?::date + INTERVAL '1 day')"; params.push(date_to); }
    if (filter_date) {
      sql += " AND (s.scheduled_date = ? OR (s.scheduled_date IS NULL AND s.created_at >= (?::date) AND s.created_at < (?::date + INTERVAL '1 day')))";
      params.push(filter_date, filter_date, filter_date);
    }
    if (search) {
      const s = `%${search}%`;
      sql += ` AND (
        s.sale_number ILIKE ?
        OR s.customer_name ILIKE ?
        OR s.customer_phone ILIKE ?
        OR s.receiver_name ILIKE ?
        OR s.receiver_phone ILIKE ?
        OR EXISTS (SELECT 1 FROM sale_items si2 WHERE si2.sale_id = s.id AND si2.product_name ILIKE ?)
        OR EXISTS (SELECT 1 FROM deliveries d2 WHERE d2.sale_id = s.id AND d2.delivery_address ILIKE ?)
        OR EXISTS (SELECT 1 FROM deliveries d3 JOIN users dp ON d3.delivery_partner_id = dp.id WHERE d3.sale_id = s.id AND dp.name ILIKE ?)
        OR EXISTS (
          SELECT 1 FROM sale_items si3
          JOIN products pr ON si3.product_id = pr.id
          JOIN product_materials pm ON pm.product_id = pr.id
          JOIN materials m ON pm.material_id = m.id
          WHERE si3.sale_id = s.id AND m.name ILIKE ?
        )
        OR EXISTS (SELECT 1 FROM sale_items si4 WHERE si4.sale_id = s.id AND si4.custom_materials::text ILIKE ?)
      )`;
      params.push(s, s, s, s, s, s, s, s, s, s);
    }

    // Scope by location for non-owner roles
    if (['employee', 'counter_staff', 'manager'].includes(req.user.role)) {
      const userLocs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(req.user.id)).map(r => r.location_id);
      if (userLocs.length > 0 && !location_id) {
        sql += ` AND s.location_id IN (${userLocs.map(() => '?').join(',')})`;
        params.push(...userLocs);
      }
    }

    // Snapshot the fully-filtered query BEFORE ORDER BY/LIMIT/OFFSET are
    // appended below, so the count query is guaranteed to apply the exact
    // same filters as the real one — no second hand-written copy to drift
    // out of sync. Same fix pattern as GET /deliveries (foundation plan).
    const countBaseSql = sql;
    const countBaseParams = [...params];

    if (sort === 'urgency') {
      sql += ` ORDER BY
        (s.priority = 'rush') DESC,
        (s.scheduled_date IS NOT NULL) DESC,
        s.scheduled_date ASC NULLS LAST,
        s.scheduled_time ASC NULLS LAST,
        s.created_at ASC`;
    } else {
      sql += ' ORDER BY s.created_at DESC';
    }

    const limit = parseInt(lim) || 200;
    const offset = parseInt(off) || 0;
    sql += ' LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const sales = await db.prepare(sql).all(...params);

    // Enrich sales with items in a single batched query to avoid N+1 lookups
    if (sales.length > 0) {
      const saleIds = sales.map((sale) => sale.id);
      const placeholders = saleIds.map(() => '?').join(',');
      const saleItems = await db.prepare(
        `SELECT sale_id, product_name, quantity, special_instructions as item_special_instructions, image_url as item_image_url, custom_materials
         FROM sale_items
         WHERE sale_id IN (${placeholders})`
      ).all(...saleIds);
      // A gallery picture on a line goes out as a signed link to its watermarked copy.
      await signLineImages(db, req.user, saleItems, 'item_image_url');

      const itemsBySaleId = new Map();
      for (const row of saleItems) {
        const current = itemsBySaleId.get(row.sale_id) || [];
        current.push({
          product_name: row.product_name,
          quantity: row.quantity,
          item_special_instructions: row.item_special_instructions,
          item_image_url: row.item_image_url,
          custom_materials: row.custom_materials,
        });
        itemsBySaleId.set(row.sale_id, current);
      }

      for (const sale of sales) {
        sale.items = itemsBySaleId.get(sale.id) || [];
      }
    }

    // Get total count for pagination — from the exact filtered query
    // snapshotted above, not a separately hand-written duplicate (see
    // comment at the snapshot site for why that broke `search`/
    // `pickup_status`/non-owner scoping).
    const { total } = await db.prepare(`SELECT COUNT(*) as total FROM (${countBaseSql}) as sub`).get(...countBaseParams);

    // One read for the whole list, not per row — these are global
    // preferences, not per-sale data.
    const stageFlags = await getStageFlags(db);

    // Normalize sales and nested items/payments before returning
    const normalizedSales = (sales || []).map(s => {
      s.items = s.items || [];
      s.items = s.items.map(normalizeDateFields);
      const normalized = normalizeDateFields(s);
      // Pass the viewer's role — nextAction is gated on each endpoint's real
      // authorize() list so we never render a one-tap button that 403s.
      normalized.display_stage = computeOrderStage(normalized, req.user.role, stageFlags);
      stripOwnerOnly(normalized, req.user.role);
      normalized.tracking_url = buildTrackingUrl(normalized.id);
      normalized.has_bill = !!normalized.invoice_number;
      return normalized;
    });

    res.json({ success: true, data: { sales: normalizedSales, total, limit, offset } });
  } catch (err) { next(err); }
});

// ─── GET /api/sales/customer-lookup ──────────────────────────
// Lookup customer by phone from past sales
router.get('/customer-lookup', authenticate, notForCustomers, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { phone } = req.query;
    if (!phone || phone.length < 4) return res.json({ success: true, data: null });

    const customer = await db.prepare(`
      SELECT customer_name, customer_phone, COUNT(*) as order_count,
             SUM(grand_total) as total_spent, MAX(created_at) as last_order
      FROM sales
      WHERE customer_phone = ? AND status != 'cancelled'
      GROUP BY customer_phone
      ORDER BY last_order DESC
      LIMIT 1
    `).get(phone);

    res.json({ success: true, data: customer || null });
  } catch (err) { next(err); }
});

// ─── GET /api/sales/today-summary ────────────────────────────
router.get('/today-summary', authenticate, notForCustomers, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;
    const today = localToday();

    let locFilter = '';
    const params = [today, today];
    if (location_id) {
      locFilter = ' AND s.location_id = ?';
      params.push(location_id);
    }

    const summary = await db.prepare(`
      SELECT
        COUNT(*) as total_sales,
        COALESCE(SUM(s.grand_total), 0) as total_revenue,
        COALESCE(SUM(s.tax_total), 0) as total_tax,
        COALESCE(SUM(s.discount_amount), 0) as total_discounts,
        COALESCE(SUM(CASE WHEN s.order_type = 'walk_in' THEN 1 ELSE 0 END), 0) as walk_in_count,
        COALESCE(SUM(CASE WHEN s.order_type = 'pickup' THEN 1 ELSE 0 END), 0) as pickup_count,
        COALESCE(SUM(CASE WHEN s.order_type = 'delivery' THEN 1 ELSE 0 END), 0) as delivery_count,
        COALESCE(SUM(CASE WHEN s.order_type = 'pre_order' THEN 1 ELSE 0 END), 0) as pre_order_count
      FROM sales s
      WHERE s.created_at >= (?::date)
        AND s.created_at < (?::date + INTERVAL '1 day')
        AND s.status != 'cancelled'${locFilter}
    `).get(...params);

    // Payment method breakdown
    const paymentBreakdown = await db.prepare(`
      SELECT p.method, COALESCE(SUM(p.amount), 0) as total
      FROM payments p
      JOIN sales s ON p.sale_id = s.id
      WHERE s.created_at >= (?::date)
        AND s.created_at < (?::date + INTERVAL '1 day')
        AND s.status != 'cancelled'${locFilter}
      GROUP BY p.method
    `).all(...params);

    // Write-offs are money let go, not a way of paying: shown on their own
    const written_off = paymentBreakdown.filter((r) => r.method === 'write_off').reduce((t, r) => t + Number(r.total || 0), 0);
    res.json({ success: true, data: { ...summary, written_off, paymentBreakdown: paymentBreakdown.filter((r) => r.method !== 'write_off') } });
  } catch (err) { next(err); }
});

// ─── GET /api/sales/drafts ──────────────────────────────────
router.get('/drafts', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, context, search } = req.query;

    let sql = `
      SELECT *
      FROM sale_drafts
      WHERE created_by = ?
    `;
    const params = [req.user.id];

    if (location_id) { sql += ' AND location_id = ?'; params.push(location_id); }
    if (context) { sql += ' AND context = ?'; params.push(context); }
    if (search) {
      const q = `%${search}%`;
      sql += ' AND (customer_name ILIKE ? OR customer_phone ILIKE ?)';
      params.push(q, q);
    }

    sql += ' ORDER BY updated_at DESC LIMIT 100';
    const drafts = await db.prepare(sql).all(...params);
    const mappedDrafts = drafts.map(mapSaleDraftRow);

    res.json({ success: true, data: mappedDrafts });
  } catch (err) { next(err); }
});

// ─── GET /api/sales/drafts/:id ──────────────────────────────
router.get('/drafts/:id', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const draft = await db.prepare(
      `SELECT * FROM sale_drafts WHERE id = ? AND created_by = ?`
    ).get(req.params.id, req.user.id);

    if (!draft) {
      return res.status(404).json({ success: false, message: 'Draft not found' });
    }

    res.json({ success: true, data: mapSaleDraftRow(draft) });
  } catch (err) { next(err); }
});

// ─── POST /api/sales/drafts ─────────────────────────────────
router.post(
  '/drafts',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('id').optional({ nullable: true }).isInt(),
    body('location_id').optional({ nullable: true }).isInt(),
    body('context').optional({ nullable: true }).isIn(['checkout', 'quick_checkout']),
    body('order_type').optional({ nullable: true }).isIn(['walk_in', 'pickup', 'delivery', 'pre_order']),
    body('customer_name').optional({ nullable: true }).trim(),
    body('customer_phone').optional({ nullable: true }).trim(),
    body('customer_address').optional({ nullable: true }).trim(),
    body('item_count').optional({ nullable: true }).isInt({ min: 0 }),
    body('grand_total').optional({ nullable: true }).isFloat({ min: 0 }),
    body('payload').optional({ nullable: true }).isObject(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const {
        id,
        location_id,
        context,
        order_type,
        customer_name,
        customer_phone,
        customer_address,
        item_count,
        grand_total,
        payload,
      } = req.body;

      const payloadData = payload && typeof payload === 'object' ? payload : {};
      const base = {
        location_id: location_id || null,
        context: context || 'checkout',
        order_type: order_type || 'walk_in',
        customer_name: customer_name || null,
        customer_phone: customer_phone || null,
        customer_address: customer_address || null,
        item_count: Number.isFinite(Number(item_count)) ? Number(item_count) : 0,
        grand_total: Number.isFinite(Number(grand_total)) ? Number(grand_total) : 0,
        payload: payloadData,
      };

      let draftId = null;
      if (id) {
        const existing = db.prepare('SELECT id FROM sale_drafts WHERE id = ? AND created_by = ?').get(id, req.user.id);
        if (!existing) {
          return res.status(404).json({ success: false, message: 'Draft not found' });
        }

        db.prepare(`
          UPDATE sale_drafts
          SET location_id = ?, context = ?, order_type = ?, customer_name = ?, customer_phone = ?,
              customer_address = ?, item_count = ?, grand_total = ?, payload = ?,
              updated_by = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          base.location_id, base.context, base.order_type, base.customer_name, base.customer_phone,
          base.customer_address, base.item_count, base.grand_total, JSON.stringify(base.payload),
          req.user.id, id
        );
        draftId = id;
      } else {
        const created = db.prepare(`
          INSERT INTO sale_drafts (
            location_id, context, order_type, customer_name, customer_phone,
            customer_address, item_count, grand_total, payload,
            created_by, updated_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `).run(
          base.location_id, base.context, base.order_type, base.customer_name, base.customer_phone,
          base.customer_address, base.item_count, base.grand_total, JSON.stringify(base.payload),
          req.user.id, req.user.id
        );
        draftId = created.lastInsertRowid;
      }

      const saved = db.prepare('SELECT * FROM sale_drafts WHERE id = ? AND created_by = ?').get(draftId, req.user.id);
      res.status(id ? 200 : 201).json({ success: true, data: mapSaleDraftRow(saved) });
    } catch (err) { next(err); }
  }
);

// ─── DELETE /api/sales/drafts/:id ───────────────────────────
router.delete('/drafts/:id', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), (req, res, next) => {
  try {
    const db = getDb();
    const existing = db.prepare('SELECT id FROM sale_drafts WHERE id = ? AND created_by = ?').get(req.params.id, req.user.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Draft not found' });
    }

    db.prepare('DELETE FROM sale_drafts WHERE id = ? AND created_by = ?').run(req.params.id, req.user.id);
    res.json({ success: true, message: 'Draft deleted' });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════
// CASH REGISTER (must be before /:id to avoid routing conflicts)
// ═══════════════════════════════════════════════════════════════

// ─── GET /api/sales/register/status ──────────────────────────
router.get('/register/status', authenticate, notForCustomers, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;
    if (!location_id) return res.status(400).json({ success: false, message: 'location_id is required' });

    // Helpers get open/closed only: no session, cash or COD figures. The app
    // reads the top-level isOpen (useRegisterStatus); data carries the same.
    if (req.user.role === 'helper') {
      const open = await db.prepare(
        'SELECT id FROM cash_registers WHERE location_id = ? AND closed_at IS NULL LIMIT 1'
      ).get(location_id);
      const isOpen = !!open;
      // helper_cash_mode lets the helper Sell screen skip the closed-register
      // cash warning in bag mode (cash goes into the helper bag, spec 10.6).
      const helper_cash_mode = await readCashMode(db);
      return res.json({ success: true, isOpen, helper_cash_mode, data: { isOpen, helper_cash_mode } });
    }

    const today = localToday();

    // First check if there is ANY unclosed register for this location (could be from yesterday)
    let register = await db.prepare(`
      SELECT cr.*, u1.name as opened_by_name, u2.name as closed_by_name
      FROM cash_registers cr
      LEFT JOIN users u1 ON cr.opened_by = u1.id
      LEFT JOIN users u2 ON cr.closed_by = u2.id
      WHERE cr.location_id = ? AND cr.closed_at IS NULL
      ORDER BY cr.id DESC LIMIT 1
    `).get(location_id);

    // If no open register exists, get today's most recent closed session (if any)
    if (!register) {
      register = await db.prepare(`
        SELECT cr.*, u1.name as opened_by_name, u2.name as closed_by_name
        FROM cash_registers cr
        LEFT JOIN users u1 ON cr.opened_by = u1.id
        LEFT JOIN users u2 ON cr.closed_by = u2.id
        WHERE cr.location_id = ? AND cr.date = ?
        ORDER BY cr.id DESC LIMIT 1
      `).get(location_id, today);
    }

    // Today's sessions carry the same per-session cash lines as register
    // history (helper floats/handovers and staff money), so an earlier
    // closed session today does not show them as Net Cash Expenses.
    const [todaySessionRows] = await Promise.all([
      db.prepare(`
        SELECT cr.*, u1.name as opened_by_name, u2.name as closed_by_name,
          COALESCE((SELECT SUM(m.expected_amount) FROM staff_cash_movements m
                    WHERE m.register_id = cr.id AND m.type = 'float_out'), 0) as helper_floats,
          COALESCE((SELECT SUM(m.counted_amount) FROM staff_cash_movements m
                    WHERE m.register_id = cr.id AND m.type = 'handover_in'), 0) as helper_handovers,
          COALESCE((SELECT SUM(mo.amount) FROM staff_money_out mo
                    WHERE mo.register_id = cr.id AND mo.payment_method = 'cash'), 0) as shopping_out,
          COALESCE((SELECT SUM(ms.returned_amount) FROM staff_money_settles ms
                    WHERE ms.register_id = cr.id AND ms.returned_method = 'cash'), 0) as shopping_in,
          COALESCE((SELECT SUM(op.amount) FROM shop_owes_payments op
                    WHERE op.register_id = cr.id AND op.method = 'cash'), 0) as owes_paid,
          COALESCE((SELECT SUM(k.moved_amount) FROM rider_km_settlements k
                    WHERE k.register_id = cr.id AND k.moved_method = 'cash' AND (k.action = 'pay' OR (k.action = 'salary' AND k.carried_in > 0))), 0) as km_paid_out,
          COALESCE((SELECT SUM(k.moved_amount) FROM rider_km_settlements k
                    WHERE k.register_id = cr.id AND k.moved_method = 'cash' AND (k.action = 'take' OR (k.action = 'salary' AND k.carried_in < 0))), 0) as km_taken_in
        FROM cash_registers cr
        LEFT JOIN users u1 ON cr.opened_by = u1.id
        LEFT JOIN users u2 ON cr.closed_by = u2.id
        WHERE cr.location_id = ? AND cr.date = ?
        ORDER BY cr.id DESC
      `).all(location_id, today),
    ]);
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const todaySessions = todaySessionRows.map((s) => ({
      ...s,
      helper_floats: r2(s.helper_floats),
      helper_handovers: r2(s.helper_handovers),
      shopping_out: r2(s.shopping_out),
      shopping_in: r2(s.shopping_in),
      owes_paid: r2(s.owes_paid),
      km_paid_out: r2(s.km_paid_out),
      km_taken_in: r2(s.km_taken_in),
    }));

    if (register) {
      // Helper cash bags: change floats handed out of this session and cash
      // received from helpers into it (0 when there were none).
      const helperCashRow = await db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN type = 'handover_in' THEN counted_amount ELSE 0 END), 0) as handovers,
          COALESCE(SUM(CASE WHEN type = 'float_out' THEN expected_amount ELSE 0 END), 0) as floats
        FROM staff_cash_movements
        WHERE register_id = ?
      `).get(register.id);
      register.helper_floats = Math.round((Number(helperCashRow?.floats) || 0) * 100) / 100;
      register.helper_handovers = Math.round((Number(helperCashRow?.handovers) || 0) * 100) / 100;
      // Staff money lines: shopping money given, change brought back and
      // Shop owes paid back, in this session's drawer (cash only).
      const moneyLines = await staffMoneyDrawerLines(db, register.id);
      register.shopping_out = moneyLines.shoppingOut;
      register.shopping_in = moneyLines.shoppingIn;
      register.owes_paid = moneyLines.owesPaid;
      // Rider km settlements: cash paid to or taken from a rider here.
      register.km_paid_out = moneyLines.kmPaidOut;
      register.km_taken_in = moneyLines.kmTakenIn;

      if (!register.closed_at) {
        // Open session: get net expenses that belong to THIS session (using register_id for
        // session-exact scoping; timestamp fallback for legacy expenses without register_id)
        const sessionStart = register.opening_time || register.opened_at;
        const expenseRow = await db.prepare(`
          SELECT COALESCE(SUM(CASE WHEN is_return = 1 THEN -amount ELSE amount END), 0) as total
          FROM expenses
          WHERE payment_method = 'cash'
            AND (
              register_id = ?
              OR (register_id IS NULL AND location_id = ? AND created_at >= ?)
            )
        `).get(register.id, location_id, sessionStart);
        register.total_expenses_cash = expenseRow?.total || 0;

        // Show exactly what close would record (one calculation for status,
        // preview and close). The running columns are kept for comparison.
        // Re-read the row inside the transaction: the pool returns timestamps
        // as Date objects, which would shift the session start when bound.
        const live = await withMoneyTx(async (tx) => {
          const row = await tx.prepare('SELECT * FROM cash_registers WHERE id = ?').get(register.id);
          const close = await computeRegisterClose(tx, row, location_id);
          close.shut = await computeShutTimePayments(tx, row, location_id);
          return close;
        });
        register.shut_time_payments = live.shut;
        register.running_expected_cash = Number(register.expected_cash) || 0;
        register.expected_cash = live.expectedCash;
        register.total_cash_sales = live.paymentTotals.cash_total;
        register.total_card_sales = live.paymentTotals.card_total;
        register.total_upi_sales = live.paymentTotals.upi_total;
        register.total_refunds_cash = live.refundTotal;
        register.total_expenses_cash = live.expenseTotal;
      } else {
        // Closed session: derive net expenses from expected cash math.
        // Helper floats left the drawer and handovers came into it (bag
        // mode); they are not expenses, so they are taken out of the gap.
        // Shopping money given, change brought back and Shop owes paid
        // back are not expenses either.
        const inferredExpenses = (Number(register.opening_balance) || 0) 
                               + (Number(register.total_cash_sales) || 0) 
                               - (Number(register.total_refunds_cash) || 0) 
                               - register.helper_floats
                               + register.helper_handovers
                               - register.shopping_out
                               + register.shopping_in
                               - register.owes_paid
                               - register.km_paid_out
                               + register.km_taken_in
                               - (Number(register.expected_cash) || 0);
        register.total_expenses_cash = Math.round(inferredExpenses * 100) / 100;
      }
    }

    // Pending COD: cash collected by delivery partners but not yet settled to this register.
    // This is "real money" physically in the store not yet counted in expected_cash.
    let pendingCodTotal = 0;
    let pendingCodDeliveries = 0;
    try {
      const codRow = await db.prepare(`
        SELECT
          COALESCE(SUM(d.cod_collected), 0) as total,
          COUNT(d.id)                        as count
        FROM deliveries d
        WHERE d.location_id = ?
          AND d.status = 'delivered'
          AND d.cod_collected > 0
          AND d.cod_status IN ('collected', 'partial')
          AND d.id NOT IN (SELECT delivery_id FROM delivery_settlement_items)
          AND d.km_settlement_id IS NULL
      `).get(location_id);
      pendingCodTotal = Number(codRow?.total || 0);
      pendingCodDeliveries = Number(codRow?.count || 0);
    } catch (_) { /* non-critical — don't fail the whole status response */ }

    // The last counted close at this shop on any day: Open Register starts
    // from that count (the cash left in the drawer), not from blank.
    const lastCloseRow = await db.prepare(`
      SELECT actual_cash, closed_at FROM cash_registers
      WHERE location_id = ? AND closed_at IS NOT NULL AND actual_cash IS NOT NULL
      ORDER BY closed_at DESC, id DESC LIMIT 1
    `).get(location_id);
    const last_close = lastCloseRow
      ? { actual_cash: Math.round((Number(lastCloseRow.actual_cash) || 0) * 100) / 100, closed_at: lastCloseRow.closed_at }
      : null;

    res.json({
      success: true,
      data: register || null,
      isOpen: !!register && !register.closed_at,
      todaySessions,
      last_close,
      pendingCodTotal,
      pendingCodDeliveries,
    });
  } catch (err) { next(err); }
});


// ─── POST /api/sales/register/open ───────────────────────────
router.post(
  '/register/open',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('location_id').isInt(),
    body('opening_balance').isFloat({ min: 0 }),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { location_id, opening_balance } = req.body;
      const today = localToday();

      // One open at a time per shop (a lock held to the end of the
      // transaction), so two taps can't open two registers.
      const opened = await withMoneyTx(async (tx) => {
        await tx.prepare('SELECT pg_advisory_xact_lock(?::int, ?::int) AS locked').get(41002, Number(location_id) || 0);
        const openRegister = await tx.prepare('SELECT id FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(location_id);
        if (openRegister) return false;
        // Always create a new register session (allows multiple per day)
        await tx.prepare(
          `INSERT INTO cash_registers (
            location_id, date, opened_by,
            opening_balance, opening_amount,
            expected_cash, opened_at, opening_time, status
          ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'open')`
        ).run(location_id, today, req.user.id, opening_balance, opening_balance, opening_balance);
        return true;
      });
      if (!opened) {
        return res.status(409).json({ success: false, message: 'Register is already open. Please close it first.' });
      }

      const register = db.prepare(`
        SELECT cr.*, u.name as opened_by_name
        FROM cash_registers cr LEFT JOIN users u ON cr.opened_by = u.id
        WHERE cr.location_id = ? AND cr.closed_at IS NULL
        ORDER BY cr.id DESC LIMIT 1
      `).get(location_id);

      res.status(201).json({ success: true, data: register });
    } catch (err) { next(err); }
  }
);

// True when two payment lists hold the same (method, amount in paise) pairs,
// in any order, counting repeats.
function samePaymentSet(a, b) {
  const key = (p) => `${String(p && p.method)}|${Math.round((Number(p && p.amount) || 0) * 100)}`;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const counts = new Map();
  for (const p of a) counts.set(key(p), (counts.get(key(p)) || 0) + 1);
  for (const p of b) {
    const k = key(p);
    const n = counts.get(k) || 0;
    if (n === 0) return false;
    counts.set(k, n - 1);
  }
  return true;
}

const HELD_CASH_EDIT_MESSAGE = "This sale's cash is with a helper. Undo it within 2 minutes, or refund it from the counter.";
// Edit Sale refusal on a sale holding owner money (Ruling 12): the owner
// reads how to fix it; everyone else is told to ask, with no order book words.
const OWNER_PAID_EDIT_MESSAGE = "Part of this order was paid to you, so its payments can't be changed here. For an order book payment, tap Undo on it first; for an advance, add a correcting payment.";
const STAFF_OWNER_PAID_EDIT_MESSAGE = "Part of this order was paid to the owner, so its payments can't be changed here. Ask the owner.";
// Refund and cancel with owner money still on the sale (Ruling 11)
const OWNER_REFUND_MESSAGE = 'Part of this was paid to the owner. Ask the owner to give that part back.';
const OWNER_CANCEL_MESSAGE = 'Part of this was paid to the owner. Ask the owner to cancel it.';
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ownerLeftMessage = (left) => `Only ₹${round2(left)} of owner money is left on this order. Refund ₹${round2(left)} or less.`;

// Owner money still held on a sale: owner advance and order book payments
// (kept outside the register), less what the owner already gave back.
// Works on the sync db (a number) and on a money transaction (a promise).
const OWNER_MONEY_SQL = `
  SELECT COALESCE((SELECT SUM(amount) FROM payments WHERE sale_id = ? AND COALESCE(outside_register, 0) = 1
      AND reference_number LIKE 'OWNER-%' AND method != 'write_off'), 0)
    - COALESCE((SELECT SUM(owner_amount) FROM refunds WHERE sale_id = ? AND COALESCE(status, 'processed') = 'processed'), 0) AS total`;
function ownerMoneyOn(db, saleId) {
  const row = db.prepare(OWNER_MONEY_SQL).get(saleId, saleId);
  if (row && typeof row.then === 'function') return row.then((r) => round2(r && r.total));
  return round2(row && row.total);
}
const KM_SETTLED_EDIT_MESSAGE = "This sale's COD was settled in the rider's km account, so its payment can't be changed here. Use Refund on the sale instead.";

// Register close recompute, shared by the close and its preview so the two
// can never disagree. Sync db layer (same as the route).
// ─── PUT /api/sales/register/close ───────────────────────────
router.put(
  '/register/close',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('location_id').isInt(),
    body('actual_cash').isFloat({ min: 0 }),
    body('closing_notes').optional().trim(),
    body('preview').optional().isBoolean({ strict: true }),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { location_id, actual_cash, closing_notes } = req.body;
      const today = localToday();

      // One transaction, register row locked: no sale, payment, refund, float
      // or handover can land between the count and the save.
      const outcome = await withMoneyTx(async (db) => {
      const register = await lockOpenRegister(db, location_id);
      if (!register) return { status: 404, body: { success: false, message: 'No open register found for this location' } };

      const { paymentTotals, refundTotal, expectedCash } = await computeRegisterClose(db, register, location_id);
      const discrepancy = expectedCash - actual_cash;

      // Blind count: once a close has offered to book extra cash, the count is
      // fixed for staff, so trying other numbers cannot reveal the expected
      // amount. Owner and manager may close with a corrected count.
      const isPreview = req.body.preview === true || req.body.preview === 'true';
      const lockedCount = register.close_count_locked == null ? null : Number(register.close_count_locked);
      const canOverrideCount = req.user.role === 'owner' || req.user.role === 'manager';
      if (lockedCount != null && !canOverrideCount && Math.abs(lockedCount - Number(actual_cash)) >= 0.005) {
        return { status: 409, body: {
          success: false,
          code: 'COUNT_LOCKED',
          locked_cash: lockedCount,
          message: 'You already counted ₹' + lockedCount.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' in the drawer. Close with that amount, or ask a manager to close the register.',
        } };
      }
      if (isPreview && lockedCount == null && -discrepancy >= 1) {
        await db.prepare('UPDATE cash_registers SET close_count_locked = ? WHERE id = ? AND close_count_locked IS NULL').run(Number(actual_cash), register.id);
      }

      // Preview: report what a close would record, without closing anything.
      if (isPreview) {
        // Same unsettled delivery cash the register status banner shows.
        let pendingCod = 0;
        try {
          const codRow = await db.prepare(`
            SELECT COALESCE(SUM(d.cod_collected), 0) as total
            FROM deliveries d
            WHERE d.location_id = ?
              AND d.status = 'delivered'
              AND d.cod_collected > 0
              AND d.cod_status IN ('collected', 'partial')
              AND d.id NOT IN (SELECT delivery_id FROM delivery_settlement_items)
              AND d.km_settlement_id IS NULL
          `).get(location_id);
          pendingCod = Math.round(Number(codRow?.total || 0) * 100) / 100;
        } catch (_) { /* non-critical, preview still answers */ }

        // Every preview leaves a trail; apart from the count lock above it never changes the register.
        try {
          await db.prepare(`
            INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
            VALUES ('cash_register', ?, ?, 'register_close_preview', ?, ?, CURRENT_TIMESTAMP)
          `).run(
            register.id,
            req.user.id,
            JSON.stringify({ register_id: register.id }),
            JSON.stringify({ actual_cash: Number(actual_cash), expected_cash: expectedCash, discrepancy })
          );
        } catch (auditErr) { console.error('register close preview audit failed:', auditErr.message); }

        const shutTime = await computeShutTimePayments(db, register, location_id);
        // Shopping money still out from this shop: information only, closing
        // is not blocked (spec 4.6).
        const stillOut = (await db.prepare(`
          SELECT u.name AS user_name,
            SUM(GREATEST(mo.amount - COALESCE(mo.settled_amount, 0) - COALESCE(mo.returned_amount, 0), 0)) AS remaining
          FROM staff_money_out mo JOIN users u ON u.id = mo.user_id
          WHERE mo.location_id = ? AND mo.status = 'open'
          GROUP BY u.id, u.name
          ORDER BY MIN(mo.created_at) ASC, u.id ASC
        `).all(location_id))
          .map((r) => ({ user_name: r.user_name, remaining: Math.round((Number(r.remaining) || 0) * 100) / 100 }))
          .filter((r) => r.remaining > 0);
        return { status: 200, body: { success: true, data: { preview: true, expected_cash: expectedCash, actual_cash: Number(actual_cash), discrepancy, pending_cod: pendingCod, shut_time_payments: shutTime, shopping_still_out: stillOut } } };
      }

      // Cash still out with helpers (bag mode). Close goes ahead; the bags
      // stay open and carry over, and the audit log records who held what.
      let openBags = [];
      try {
        openBags = (await listBags(db, location_id))
          .filter((b) => Math.round(Number(b.held) * 100) !== 0)
          .map((b) => ({ staff_id: b.staff_id, name: b.name, held: b.held }));
      } catch (bagErr) { console.error('register close helper bag read failed:', bagErr.message); }

      const closeResult = await db.prepare(`
        UPDATE cash_registers SET
          total_cash_sales = ?, total_card_sales = ?, total_upi_sales = ?,
          total_refunds_cash = ?, expected_cash = ?,
          actual_cash = ?, discrepancy = ?,
          closing_balance = ?, closing_amount = ?,
          closed_by = ?, closing_notes = ?,
          closed_at = CURRENT_TIMESTAMP, closing_time = CURRENT_TIMESTAMP,
          status = 'closed'
        WHERE id = ? AND closed_at IS NULL
      `).run(
        paymentTotals.cash_total, paymentTotals.card_total, paymentTotals.upi_total,
        refundTotal, expectedCash,
        actual_cash, discrepancy,
        actual_cash, actual_cash,
        req.user.id, closing_notes || '', register.id
      );
      // Someone else closed it a moment ago: do not close it twice
      if (!closeResult || closeResult.changes === 0) {
        return { status: 409, body: { success: false, message: 'This register was just closed by someone else. Refresh to see it.' } };
      }
      return { status: 0, register, openBags };
      });
      if (outcome.status) return res.status(outcome.status).json(outcome.body);
      const { register, openBags } = outcome;

      if (openBags.length > 0) {
        try {
          db.prepare(`
            INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
            VALUES ('cash_register', ?, ?, 'register_closed_with_helper_cash', ?, ?, CURRENT_TIMESTAMP)
          `).run(
            register.id,
            req.user.id,
            JSON.stringify({ register_id: register.id }),
            JSON.stringify({ bags: openBags })
          );
        } catch (auditErr) { console.error('register close helper cash audit failed:', auditErr.message); }
      }

      const updated = db.prepare(`
        SELECT cr.*, u1.name as opened_by_name, u2.name as closed_by_name
        FROM cash_registers cr
        LEFT JOIN users u1 ON cr.opened_by = u1.id
        LEFT JOIN users u2 ON cr.closed_by = u2.id
        WHERE cr.id = ?
      `).get(register.id);

      res.json({ success: true, data: updated });
    } catch (err) { next(err); }
  }
);

// ─── GET /api/sales/register/history ─────────────────────────
router.get('/register/history', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, limit: lim } = req.query;

    let sql = `
      SELECT cr.*, l.name as location_name, u1.name as opened_by_name, u2.name as closed_by_name,
        COALESCE((SELECT SUM(m.expected_amount) FROM staff_cash_movements m
                  WHERE m.register_id = cr.id AND m.type = 'float_out'), 0) as helper_floats,
        COALESCE((SELECT SUM(m.counted_amount) FROM staff_cash_movements m
                  WHERE m.register_id = cr.id AND m.type = 'handover_in'), 0) as helper_handovers,
        COALESCE((SELECT SUM(mo.amount) FROM staff_money_out mo
                  WHERE mo.register_id = cr.id AND mo.payment_method = 'cash'), 0) as shopping_out,
        COALESCE((SELECT SUM(ms.returned_amount) FROM staff_money_settles ms
                  WHERE ms.register_id = cr.id AND ms.returned_method = 'cash'), 0) as shopping_in,
        COALESCE((SELECT SUM(op.amount) FROM shop_owes_payments op
                  WHERE op.register_id = cr.id AND op.method = 'cash'), 0) as owes_paid,
        COALESCE((SELECT SUM(k.moved_amount) FROM rider_km_settlements k
                  WHERE k.register_id = cr.id AND k.moved_method = 'cash' AND (k.action = 'pay' OR (k.action = 'salary' AND k.carried_in > 0))), 0) as km_paid_out,
        COALESCE((SELECT SUM(k.moved_amount) FROM rider_km_settlements k
                  WHERE k.register_id = cr.id AND k.moved_method = 'cash' AND (k.action = 'take' OR (k.action = 'salary' AND k.carried_in < 0))), 0) as km_taken_in
      FROM cash_registers cr
      LEFT JOIN locations l ON cr.location_id = l.id
      LEFT JOIN users u1 ON cr.opened_by = u1.id
      LEFT JOIN users u2 ON cr.closed_by = u2.id
      WHERE 1=1
    `;
    const params = [];
    if (location_id) { sql += ' AND cr.location_id = ?'; params.push(location_id); }
    sql += ' ORDER BY cr.date DESC';
    const limit = parseInt(lim) || 30;
    sql += ' LIMIT ?';
    params.push(limit);

    const registers = (await db.prepare(sql).all(...params)).map((r) => ({
      ...r,
      helper_floats: Math.round((Number(r.helper_floats) || 0) * 100) / 100,
      helper_handovers: Math.round((Number(r.helper_handovers) || 0) * 100) / 100,
      shopping_out: Math.round((Number(r.shopping_out) || 0) * 100) / 100,
      shopping_in: Math.round((Number(r.shopping_in) || 0) * 100) / 100,
      owes_paid: Math.round((Number(r.owes_paid) || 0) * 100) / 100,
      km_paid_out: Math.round((Number(r.km_paid_out) || 0) * 100) / 100,
      km_taken_in: Math.round((Number(r.km_taken_in) || 0) * 100) / 100,
    }));
    res.json({ success: true, data: registers });
  } catch (err) { next(err); }
});


// ─── GET /api/sales/register/sessions ────────────────────────
// Every register session (open or closed) for one location on one date —
// the data DateSessionHeader (app/src/components/orders/DateSessionHeader.js)
// needs to label which session an order's timestamp falls into. Deliberately
// its own route rather than widening /register/status (different semantics —
// that route answers "what's open right now", scoped to today only) or
// /register/history (owner/manager-only; this needs to work for
// counter_staff/employee too, since they use the Orders Inbox).
router.get('/register/sessions', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, date } = req.query;
    if (!location_id) return res.status(400).json({ success: false, message: 'location_id is required' });
    const targetDate = date || localToday();

    const sessions = await db.prepare(`
      SELECT cr.*, u1.name as opened_by_name, u2.name as closed_by_name
      FROM cash_registers cr
      LEFT JOIN users u1 ON cr.opened_by = u1.id
      LEFT JOIN users u2 ON cr.closed_by = u2.id
      WHERE cr.location_id = ? AND cr.date = ?
      ORDER BY cr.id ASC
    `).all(location_id, targetDate);

    res.json({ success: true, data: { sessions } });
  } catch (err) { next(err); }
});
// ─── GET /api/sales/production-queue ─────────────────────────
// Returns orders that need to be prepared (pending/preparing/ready)
router.get(
  '/production-queue',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'),
  async (req, res, next) => {
    try {
      const db = await getAsyncDb();
      const { location_id, status, order_type } = req.query;

      let sql = `SELECT s.*, l.name as location_name, u.name as created_by_name
             FROM sales s
             LEFT JOIN locations l ON s.location_id = l.id
             LEFT JOIN users u ON s.created_by = u.id
             WHERE s.status IN ('pending', 'confirmed', 'preparing', 'ready', 'completed')`;
      const params = [];

      if (location_id) {
        sql += ' AND s.location_id = ?';
        params.push(parseInt(location_id));
      }
      if (order_type) {
        sql += ' AND s.order_type = ?';
        params.push(order_type);
      }
      if (status) {
        if (status === 'pending') {
          sql += " AND s.status IN ('pending', 'confirmed')";
        } else if (status === 'ready') {
          sql += " AND s.status IN ('ready', 'completed')";
        } else {
          sql += ' AND s.status = ?';
          params.push(status);
        }
      }

      // Scope managers to their assigned locations
      if (req.user.role === 'manager' && !location_id) {
        const userLocs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(req.user.id)).map(r => r.location_id);
        if (userLocs.length > 0) {
          sql += ` AND s.location_id IN (${userLocs.map(() => '?').join(',')})`;
          params.push(...userLocs);
        }
      }

      sql += ' ORDER BY CASE s.status WHEN \'pending\' THEN 1 WHEN \'preparing\' THEN 2 WHEN \'ready\' THEN 3 END, s.scheduled_date ASC NULLS LAST, s.created_at ASC';

      const orders = await db.prepare(sql).all(...params);

      if (orders.length > 0) {
        const orderIds = orders.map((order) => order.id);
        const placeholders = orderIds.map(() => '?').join(',');

        const itemRows = await db.prepare(
          `SELECT sale_id, product_name, quantity, special_instructions as item_special_instructions, image_url as item_image_url, custom_materials
           FROM sale_items
           WHERE sale_id IN (${placeholders})`
        ).all(...orderIds);
        await signLineImages(db, req.user, itemRows, 'item_image_url');

        const taskRows = await db.prepare(
          `SELECT
             sale_id,
             COUNT(*) FILTER (WHERE status = 'pending') as pending_tasks,
             COUNT(*) FILTER (WHERE status = 'assigned') as assigned_tasks,
             COUNT(*) FILTER (WHERE status = 'in_progress') as in_progress_tasks,
             COUNT(*) FILTER (WHERE status = 'completed') as completed_tasks,
             COUNT(*) FILTER (WHERE status = 'cancelled') as cancelled_tasks,
             COUNT(*) as total_tasks
           FROM production_tasks
           WHERE sale_id IN (${placeholders})
           GROUP BY sale_id`
        ).all(...orderIds);

        const deliveryOrderIds = orders.filter((order) => order.order_type === 'delivery').map((order) => order.id);
        let deliveryRows = [];
        if (deliveryOrderIds.length > 0) {
          const deliveryPlaceholders = deliveryOrderIds.map(() => '?').join(',');
          deliveryRows = await db.prepare(
            `SELECT d.sale_id, d.id, d.status, u.name as partner_name
             FROM deliveries d
             LEFT JOIN users u ON d.delivery_partner_id = u.id
             WHERE d.sale_id IN (${deliveryPlaceholders})
             ORDER BY d.id DESC`
          ).all(...deliveryOrderIds);
        }

        const itemsBySaleId = new Map();
        for (const row of itemRows) {
          const current = itemsBySaleId.get(row.sale_id) || [];
          current.push({
            product_name: row.product_name,
            quantity: row.quantity,
            item_special_instructions: row.item_special_instructions,
            item_image_url: row.item_image_url,
            custom_materials: safeParseJSON(row.custom_materials, null),
          });
          itemsBySaleId.set(row.sale_id, current);
        }

        const taskSummaryBySaleId = new Map();
        for (const row of taskRows) {
          taskSummaryBySaleId.set(row.sale_id, row);
        }

        const deliveryBySaleId = new Map();
        for (const row of deliveryRows) {
          if (!deliveryBySaleId.has(row.sale_id)) {
            deliveryBySaleId.set(row.sale_id, {
              id: row.id,
              status: row.status,
              partner_name: row.partner_name,
            });
          }
        }

        for (const order of orders) {
          order.items = itemsBySaleId.get(order.id) || [];
          const rawTaskSummary = taskSummaryBySaleId.get(order.id) || {
            pending_tasks: 0,
            assigned_tasks: 0,
            in_progress_tasks: 0,
            completed_tasks: 0,
            cancelled_tasks: 0,
            total_tasks: 0,
          };
          const taskSummary = {
            pending_tasks: Number(rawTaskSummary.pending_tasks || 0),
            assigned_tasks: Number(rawTaskSummary.assigned_tasks || 0),
            in_progress_tasks: Number(rawTaskSummary.in_progress_tasks || 0),
            completed_tasks: Number(rawTaskSummary.completed_tasks || 0),
            cancelled_tasks: Number(rawTaskSummary.cancelled_tasks || 0),
            total_tasks: Number(rawTaskSummary.total_tasks || 0),
          };
          order.task_summary = taskSummary;
          order.all_tasks_done = (taskSummary.pending_tasks + taskSummary.assigned_tasks + taskSummary.in_progress_tasks) === 0;

          if (order.order_type === 'delivery') {
            order.delivery = deliveryBySaleId.get(order.id) || null;
          }
        }
      }

      if (req.user.role !== 'owner') {
        for (const order of orders) stripOwnerOnly(order, req.user.role);
      }

      res.json({ success: true, data: orders });
    } catch (err) { next(err); }
  }
);
// ─── GET /api/sales/:id/audit-logs ───────────────────────────
router.get('/:id/audit-logs', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const logs = await db.prepare(`
      SELECT a.*, u.name as user_name 
      FROM audit_logs a
      LEFT JOIN users u ON a.user_id = u.id
      WHERE a.entity_type = 'sale' AND a.entity_id = ?
      ORDER BY a.created_at DESC
    `).all(req.params.id);

    // vendor_name is owner-only on read. The audit trail itself keeps full
    // fidelity in storage (that's its whole purpose) — strip the key from
    // the JSON snapshots here, at read time only, never touching the DB.
    if (req.user.role !== 'owner') {
      for (const log of logs) {
        stripOwnerOnly(log, req.user.role);
      }
    }

    res.json({ success: true, data: logs });
  } catch (err) { next(err); }
});

// ─── PUT /api/sales/:id ──────────────────────────────────────
router.put('/:id', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const saleId = req.params.id;

    // Fetch existing sale state for the audit log
    const oldSale = await db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
    if (!oldSale) return res.status(404).json({ success: false, message: 'Sale not found' });
    // A paper bill filled in from a spare number keeps its payments outside
    // the register; it is changed only from Accounting (Spares tab).
    if (oldSale.entry_mode === 'spare') {
      return res.status(409).json({ success: false, message: 'Change this paper bill from Accounting.' });
    }
    if (oldSale.status === 'cancelled') {
      return res.status(400).json({ success: false, message: "This sale was undone or cancelled — it can't be changed." });
    }

    // A billed sale keeps its items and amounts: only the payment method
    // and the customer or note text may still change. Refund it instead.
    // Only a real bill (billed_at) locks it, until all paid is refunded; an
    // old auto-numbered sale edits as before.
    if (await isBillLocked(db, oldSale)) {
      const BILLED_EDIT_KEYS = ['payments', 'payment_status', 'customer_name', 'customer_phone', 'order_notes', 'customer_notes', 'delivery_address'];
      if (Object.keys(req.body || {}).some((k) => !BILLED_EDIT_KEYS.includes(k))) {
        return res.status(409).json({ success: false, message: BILLED_SALE_MESSAGE });
      }
    }

    // 1. Permission Check. Staff edit their own sales. A coworker's quick
    // sale is the exception: anyone working at that shop may switch its
    // Cash/UPI (only the payment, only while its register session is open,
    // checked below); the audit log records who changed it.
    const EDIT_FIELDS = ['customer_name', 'customer_phone', 'payment_status', 'order_notes', 'customer_notes', 'items', 'delivery_address'];
    const onlyPaymentChange = Array.isArray(req.body.payments) && EDIT_FIELDS.every((k) => req.body[k] === undefined);
    if (['employee', 'counter_staff'].includes(req.user.role) && Number(oldSale.created_by) !== Number(req.user.id)) {
      const worksHere = oldSale.entry_mode === 'quick' && onlyPaymentChange
        && await db.prepare('SELECT 1 AS ok FROM user_locations WHERE user_id = ? AND location_id = ?').get(req.user.id, oldSale.location_id);
      if (!worksHere) {
        return res.status(403).json({ success: false, message: 'Employees can only edit sales they created' });
      }
    }

    // 2. Time/Register Check
    const saleDate = localToday(parseServerDate(oldSale.created_at));
    const today = localToday();

    if (saleDate !== today) {
      return res.status(400).json({ success: false, message: 'Sales can only be edited on the same day they were created' });
    }

    const latestRegister = await db.prepare(`
      SELECT closed_at FROM cash_registers 
      WHERE location_id = ? AND date = ?
      ORDER BY id DESC LIMIT 1
    `).get(oldSale.location_id, saleDate);

    if (latestRegister && latestRegister.closed_at !== null) {
      return res.status(400).json({ success: false, message: 'Sale cannot be edited because the cash register for that day is already closed' });
    }

    const oldPayments = await db.prepare('SELECT * FROM payments WHERE sale_id = ?').all(saleId);
    const oldState = { ...oldSale, payments: oldPayments };
    const oldItems = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);
    oldState.items = oldItems;

    // We allow updating limited fields in this MVP
    const {
      customer_name, customer_phone,
      payment_status, order_notes, customer_notes,
      items, delivery_address
    } = req.body;
    // The notes column is customer_notes (order_notes is accepted as its old name)
    const notesValue = customer_notes !== undefined ? customer_notes : order_notes;
    let { payments } = req.body;

    // Held helper cash (bag mode): the payment rows carry held_by and their
    // cash never went through the register. Rewriting them would drop held_by
    // and move register cash that was never there, so a real payment change is
    // refused before anything on the sale is changed. Payments sent back
    // unchanged (same method and amount pairs) are ignored, so the other edits
    // (name, phone) still go through and held_by stays.
    if (Array.isArray(payments) && oldPayments.some((p) => p.held_by != null)) {
      if (!samePaymentSet(oldPayments, payments)) {
        return res.status(409).json({ success: false, message: HELD_CASH_EDIT_MESSAGE });
      }
      payments = undefined;
    }

    // Rider km account: a COD a km settlement already counted (netted against
    // the rider's km, deliveries.km_settlement_id) has moved its money there.
    // Changing the method now would move register cash that settlement never
    // put in the drawer, so a real payment change is refused the same way.
    if (Array.isArray(payments) && !samePaymentSet(oldPayments.filter((p) => p.method !== WRITE_OFF_METHOD), payments)) {
      const kmSettled = await db.prepare('SELECT 1 AS x FROM deliveries WHERE sale_id = ? AND km_settlement_id IS NOT NULL LIMIT 1').get(saleId);
      if (kmSettled) {
        return res.status(409).json({ success: false, message: KM_SETTLED_EDIT_MESSAGE });
      }
    }

    if (items && Array.isArray(items)) {
  // Validate every item before writing anything, so a bad item never
  // reaches the transaction below.
    for (const item of items) {
      if (!item.id) continue;
      if (item.quantity !== undefined && item.quantity !== null) {
        const qty = Number(item.quantity);
        if (!Number.isFinite(qty) || qty <= 0) {
          return res.status(400).json({ success: false, message: `Item ${item.id}: quantity must be a positive number` });
        }
      }
      if (item.unit_price !== undefined && item.unit_price !== null) {
        const price = Number(item.unit_price);
        if (!Number.isFinite(price) || price < 0) {
          return res.status(400).json({ success: false, message: `Item ${item.id}: price cannot be negative` });
        }
      }
    }
    }

    if (Array.isArray(payments)) {
      for (const pmt of payments) {
        const amt = Number(pmt && pmt.amount);
        if (!pmt || !['cash', 'card', 'upi'].includes(pmt.method) || !Number.isFinite(amt) || amt <= 0) {
          return res.status(400).json({ success: false, message: 'Each payment needs Cash, Card or UPI and an amount above ₹0.' });
        }
      }
    }

    // Every write below is one transaction. Lock order: the sale row, then
    // the open register (only when payments change).
    const newState = await withMoneyTx(async (db) => {
    const locked = await db.prepare("SELECT location_id, billed_at, to_char(bill_date, 'YYYY-MM-DD') AS bill_date FROM sales WHERE id = ? FOR UPDATE").get(saleId);
    // What the bill prints (name, phone, address, how it was paid) stays as
    // filed while the bill's month is locked. Notes still change.
    if (locked && locked.billed_at && ['customer_name', 'customer_phone', 'delivery_address', 'payments'].some((k) => req.body[k] !== undefined)) {
      await assertMonthOpen(db, locked.location_id, locked.bill_date || localToday(parseServerDate(locked.billed_at)));
    }
    // Owner money (an owner advance or an order-book payment) sits outside
    // the register. The rewrite below would drop outside_register and count
    // it as register money, so a real payment change is refused before any
    // write, and an unchanged list is skipped so the rows stay as they are.
    if (Array.isArray(payments)) {
      const moneyRows = await db.prepare('SELECT method, amount, outside_register FROM payments WHERE sale_id = ? AND method != ?').all(saleId, WRITE_OFF_METHOD);
      if (moneyRows.some((p) => Number(p.outside_register) === 1)) {
        if (!samePaymentSet(moneyRows, payments)) {
          const e = new Error(req.user.role === 'owner' ? OWNER_PAID_EDIT_MESSAGE : STAFF_OWNER_PAID_EDIT_MESSAGE);
          e.statusCode = 409;
          throw e;
        }
        payments = undefined;
      }
    }
    const updates = [];
    const params = [];

    if (customer_name !== undefined) { updates.push('customer_name = ?'); params.push(customer_name); }
    if (customer_phone !== undefined) { updates.push('customer_phone = ?'); params.push(customer_phone); }
    // Paid / partly paid / unpaid follows the money. A status sent on its own
    // that changes it to something the payments don't show is refused (it
    // used to be saved as typed, so an order could say Paid with no money).
    if (payment_status !== undefined && payment_status !== oldSale.payment_status && !Array.isArray(payments) && !(items && Array.isArray(items))) {
      const paidNow = oldPayments.reduce((t, p) => t + (Number(p.amount) || 0), 0);
      const gt = Number(oldSale.grand_total) || 0;
      const byMoney = paidNow >= gt - 0.009 ? 'paid' : (paidNow > 0.009 ? 'partial' : 'pending');
      if (payment_status !== byMoney && payment_status !== 'refunded') {
        const e = new Error(`This order has ₹${paidNow.toFixed(2)} paid of ₹${gt.toFixed(2)}. To take more money use Add Payment. To give money back use Refund.`);
        e.statusCode = 409;
        throw e;
      }
    }
    if (payment_status !== undefined && !Array.isArray(payments)) { updates.push('payment_status = ?'); params.push(payment_status); }
    if (notesValue !== undefined) { updates.push('customer_notes = ?'); params.push(notesValue); }
    if (delivery_address !== undefined) { updates.push('delivery_address = ?'); params.push(delivery_address); }

    if (updates.length > 0) {
      params.push(saleId);
      await db.prepare(`UPDATE sales SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(...params);
    }

    // Update payments if provided
    //
    // FIXED (2026-09-04): this used to delete + reinsert the payment rows
    // with zero interaction with cash_registers, and with no open-register
    // check at all — the only cash-write site in the codebase missing both.
    // Confirmed live in the dev DB's audit_logs: sale 122 (cash→card ₹56),
    // sale 120 (cash→upi ₹150), sale 126 (three method edits, ₹921) had all
    // already been edited this way with no corresponding register entry
    // ever reversed or credited. Now: compute what the OLD payments
    // contributed per method vs what the NEW ones do, and apply only the
    // difference to whichever register is currently open — the same
    // "credit the open register, don't touch closed ones" convention every
    // other add-on-payment route in this file already follows (there's no
    // register_id FK on `payments` to reverse into the exact original
    // session, so parity with that existing convention is the right scope
    // here, not a deeper redesign).
    //
    // The re-inserted rows also keep the EARLIEST old payment's created_at
    // (falling back to now only if there were no old payments) instead of
    // stamping "now" — an edit made in a later register session than the
    // one that actually collected the cash must not let that cash get
    // re-picked-up by the LATER session's own close recompute (which scans
    // payments by created_at >= sessionStart); preserving the original
    // timestamp keeps it correctly out of that later window.
    if (payments && Array.isArray(payments)) {
      // Only money methods can be edited here. Write-off lines are kept
      // exactly as they are (a write-off is never edited into a payment or
      // back), and none can be added this way past the write-off limit.
      if (payments.some((p) => !['cash', 'card', 'upi'].includes(p && p.method))) {
        const e = new Error('Pick Cash, Card or UPI for each payment.');
        e.statusCode = 400;
        throw e;
      }
      // Re-read under the lock (rows in the transaction's shape)
      const allLockedPayments = await db.prepare('SELECT * FROM payments WHERE sale_id = ?').all(saleId);
      const lockedOldPayments = allLockedPayments.filter((p) => p.method !== WRITE_OFF_METHOD);
      const writtenOff = allLockedPayments.filter((p) => p.method === WRITE_OFF_METHOD).reduce((t, p) => t + (Number(p.amount) || 0), 0);
      const sumByMethod = (rows) => rows.reduce((acc, p) => {
        const m = p.method === 'cash' || p.method === 'card' || p.method === 'upi' ? p.method : 'cash';
        acc[m] = (acc[m] || 0) + Number(p.amount || 0);
        return acc;
      }, { cash: 0, card: 0, upi: 0 });
      const oldTotals = sumByMethod(lockedOldPayments);
      const newTotals = sumByMethod(payments);
      const delta = {
        cash: newTotals.cash - oldTotals.cash,
        card: newTotals.card - oldTotals.card,
        upi: newTotals.upi - oldTotals.upi,
      };

      const changed = delta.cash !== 0 || delta.card !== 0 || delta.upi !== 0 || !samePaymentSet(lockedOldPayments, payments);
      const openRegister = changed ? await lockOpenRegister(db, oldSale.location_id) : null;

      if (delta.cash !== 0 && !openRegister) throw registerClosedError();

      // A payment taken in a register session that is already closed was
      // counted at that close. Changing it now would move cash in a different
      // session than the one that held it, so it is refused.
      // (Same created_at test close uses. With no register open at all, the
      // day has none yet, since a closed one stops the edit above, so no
      // session counted these payments.)
      if (changed && openRegister && lockedOldPayments.length > 0) {
        const fromClosedSession = await db.prepare("SELECT 1 AS x FROM payments WHERE sale_id = ? AND method != 'write_off' AND created_at < ? LIMIT 1")
          .get(saleId, openRegister.opening_time || openRegister.opened_at);
        if (fromClosedSession) {
          const e = new Error("This payment was counted when the register was closed, so it can't be changed here. Use Refund on the sale instead.");
          e.statusCode = 409;
          throw e;
        }
      }

      if (openRegister && (delta.cash !== 0 || delta.card !== 0 || delta.upi !== 0)) {
        await db.prepare(
          'UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ?, total_card_sales = total_card_sales + ?, total_upi_sales = total_upi_sales + ? WHERE id = ?'
        ).run(delta.cash, delta.cash, delta.card, delta.upi, openRegister.id);
      }

      const preservedCreatedAt = lockedOldPayments.length > 0
        ? lockedOldPayments.reduce((earliest, p) => (p.created_at < earliest ? p.created_at : earliest), lockedOldPayments[0].created_at)
        : nowLocal();

      await db.prepare('DELETE FROM payments WHERE sale_id = ? AND method != ?').run(saleId, WRITE_OFF_METHOD);
      const insertPayment = db.prepare('INSERT INTO payments (sale_id, method, amount, reference_number, received_by, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const pmt of payments) {
        await insertPayment.run(saleId, pmt.method, pmt.amount, pmt.reference_number || null, req.user.id, preservedCreatedAt);
      }

      // The paid total changed (e.g. an unpaid order marked paid). Item edits
      // below redo status, dues and COD from the new total themselves.
      // Settled amounts: money plus any write-off, as everywhere else
      const oldPaid = lockedOldPayments.reduce((t, p) => t + (Number(p.amount) || 0), 0) + writtenOff;
      const newPaid = payments.reduce((t, p) => t + (Number(p.amount) || 0), 0) + writtenOff;
      if (!(items && Array.isArray(items))) {
        const cur = await db.prepare('SELECT grand_total, order_type, sender_customer_id, customer_id, is_credit_sale, balance_open FROM sales WHERE id = ?').get(saleId);
        const gt = Number(cur.grand_total) || 0;
        if (newPaid - gt > 0.009 && newPaid - oldPaid > 0.009) {
          const e = new Error(`The payment (₹${newPaid.toFixed(2)}) is more than the bill (₹${gt.toFixed(2)}). Enter only the bill amount and give change from the drawer.`);
          e.statusCode = 400;
          throw e;
        }
        if (Math.abs(newPaid - oldPaid) > 0.009) {
          const status = newPaid >= gt - 0.009 ? 'paid' : (newPaid > 0.009 ? 'partial' : 'pending');
          await db.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, saleId);
          const duesCustomerId = (cur.order_type === 'delivery' && cur.sender_customer_id) ? cur.sender_customer_id : cur.customer_id;
          const unpaidBefore = Math.max(0, gt - oldPaid);
          const unpaidAfter = Math.max(0, gt - newPaid);
          if (duesCustomerId && affectsDues(cur) && Math.abs(unpaidBefore - unpaidAfter) > 0.009) {
            await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ? + ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .run(unpaidBefore, unpaidAfter, duesCustomerId);
          }
          if (cur.order_type === 'delivery' || cur.order_type === 'pre_order') {
            const cod = allowsCod(cur) ? unpaidAfter : 0;
            await db.prepare("UPDATE deliveries SET cod_amount = ?, cod_status = ? WHERE sale_id = ? AND status NOT IN ('delivered', 'cancelled')")
              .run(cod, cod > 0.01 ? 'pending' : 'collected', saleId);
          }
        }
      }
    }

    // Update items if provided (edit existing rows only; no add/remove in this task)
    if (items && Array.isArray(items)) {
      const billPlan = await planBill(db, saleId, {
        overrides: new Map(items.filter((it) => it.id).map((it) => [Number(it.id), {
          quantity: it.quantity ?? null, shelf_price: it.shelf_price ?? null, unit_price: it.unit_price ?? null,
        }])),
      });
      let newGrandTotal;
      let legacyTotals = null;
      if (billPlan) {
        // GST sale: the whole bill is worked out again (utils/sale-bill.js)
        for (const item of items) {
          if (item.id && item.product_name != null) {
            await db.prepare('UPDATE sale_items SET product_name = ? WHERE id = ? AND sale_id = ?').run(item.product_name, item.id, saleId);
          }
        }
        newGrandTotal = billPlan.grandTotal;
      } else {
        const updateItem = db.prepare('UPDATE sale_items SET quantity = COALESCE(?, quantity), unit_price = COALESCE(?, unit_price), product_name = COALESCE(?, product_name) WHERE id = ? AND sale_id = ?');
        for (const item of items) {
          if (!item.id) continue;
          await updateItem.run(item.quantity ?? null, item.unit_price ?? null, item.product_name ?? null, item.id, saleId);
        }
        // Recalculate totals after item edits, and their downstream consequences
        // (tax_total, percentage discount_amount, payment_status, deliveries.cod_amount).
        // NOTE: recalcSaleTotals() (defined near the top of this file) is written for the
        // sync db layer (db.prepare().run() without await) and must NOT be called from this
        // async route. Recompute inline using the async db instance instead — logic adapted
        // from the equivalent recalculation in POST /:id/payments further down this file.
        const updatedItems = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);
        // Guard each term with `|| 0`, not just the outer Number(...) call — a single row
        // with a non-numeric/garbled unit_price or quantity would otherwise turn the whole
        // reduce() into NaN and silently corrupt this sale's totals for every item, not just
        // the bad one.
        const newSubtotal = updatedItems.reduce((s, i) => s + ((Number(i.unit_price) || 0) * (Number(i.quantity) || 0)), 0);
        const newTaxTotal = updatedItems.reduce((s, i) => s + (Number(i.tax_amount) || 0), 0);
        const currentSale = await db.prepare('SELECT discount_amount, discount_type, discount_percentage, delivery_charges, order_type, is_credit_sale FROM sales WHERE id = ?').get(saleId);

        let newDiscountAmount = Number(currentSale.discount_amount || 0);
        if (currentSale.discount_type === 'percentage' && Number(currentSale.discount_percentage) > 0) {
          newDiscountAmount = newSubtotal * Number(currentSale.discount_percentage) / 100;
        }

        newGrandTotal = Math.max(0, newSubtotal - newDiscountAmount) + newTaxTotal + Number(currentSale.delivery_charges || 0);
        // The old (pre-GST) maths keeps writing its own figures below
        legacyTotals = { newSubtotal, newTaxTotal, newDiscountAmount };
      }
      const currentSale = await db.prepare('SELECT order_type, is_credit_sale, balance_open FROM sales WHERE id = ?').get(saleId);

      // Recalculate payment status by comparing total paid against the new grand total
      const totalPaidRow = await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(saleId);
      const totalPaid = Number(totalPaidRow.total || 0);
      const roundedGrandTotal = Math.round(newGrandTotal * 100) / 100;
      const roundedTotalPaid = Math.round(totalPaid * 100) / 100;
      let newPaymentStatus = 'pending';
      if (roundedTotalPaid >= roundedGrandTotal - 0.01) newPaymentStatus = 'paid';
      else if (roundedTotalPaid > 0) newPaymentStatus = 'partial';

      // Lowering an order below what was already paid would leave money to
      // give back with no refund record: refuse, same as convert-type
      const refundedRow = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS refunded FROM refunds WHERE sale_id = ?").get(saleId);
      if (Number(refundedRow.refunded) === 0 && totalPaid - newGrandTotal > 0.009) {
        const e = new Error(`This order is already paid ₹${totalPaid.toFixed(2)}, more than the new total of ₹${newGrandTotal.toFixed(2)}. Keep the item as it was, or use Refund to give money back.`);
        e.statusCode = 409;
        throw e;
      }
      // Dues and total spent follow the new total (same rule as a new sale:
      // the unpaid part sits on the sender for a delivery, else the customer)
      const before = await db.prepare('SELECT grand_total, order_type, sender_customer_id, customer_id, balance_open FROM sales WHERE id = ?').get(saleId);
      const duesCustomerId = (before.order_type === 'delivery' && before.sender_customer_id) ? before.sender_customer_id : before.customer_id;
      const oldTotal = Number(before.grand_total) || 0;
      if (duesCustomerId && Math.abs(oldTotal - newGrandTotal) > 0.009) {
        // An open-balance order keeps its unpaid part out of dues (utils/open-balance.js)
        const unpaidBefore = affectsDues(before) ? Math.max(0, oldTotal - totalPaid) : 0;
        const unpaidAfter = affectsDues(before) ? Math.max(0, newGrandTotal - totalPaid) : 0;
        await db.prepare('UPDATE users SET total_spent = GREATEST(0, total_spent - ? + ?), credit_balance = GREATEST(0, credit_balance - ? + ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(oldTotal, newGrandTotal, unpaidBefore, unpaidAfter, duesCustomerId);
      }
      if (billPlan) {
        await writeBill(db, billPlan);
        await db.prepare('UPDATE sales SET payment_status = ? WHERE id = ?').run(newPaymentStatus, saleId);
      } else {
        await db.prepare(
          'UPDATE sales SET subtotal = ?, tax_total = ?, discount_amount = ?, grand_total = ?, payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        ).run(legacyTotals.newSubtotal, legacyTotals.newTaxTotal, legacyTotals.newDiscountAmount, newGrandTotal, newPaymentStatus, saleId);
      }

      // Keep the delivery's COD amount in sync with the new outstanding balance
      if (currentSale.order_type === 'delivery' || currentSale.order_type === 'pre_order') {
        const newCodAmount = allowsCod(currentSale) ? Math.max(0, newGrandTotal - totalPaid) : 0;
        const codStatus = newCodAmount > 0.01 ? 'pending' : 'collected';
        await db.prepare('UPDATE deliveries SET cod_amount = ?, cod_status = ? WHERE sale_id = ?').run(newCodAmount, codStatus, saleId);
      }
    }

    // Fetch new sale state for the audit log
    const newSale = await db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
    const newPayments = await db.prepare('SELECT * FROM payments WHERE sale_id = ?').all(saleId);
    const newState = { ...newSale, payments: newPayments };
    const newItems = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);
    newState.items = newItems;

    // Record audit log
    await db.prepare(`
      INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
      VALUES ('sale', ?, ?, 'update', ?, ?, CURRENT_TIMESTAMP)
    `).run(saleId, req.user.id, JSON.stringify(oldState), JSON.stringify(newState));
    return newState;
    });

    stripOwnerOnly(newState, req.user.role);
    await signLineImages(await getAsyncDb(), req.user, newState.items, 'image_url');

    res.json({ success: true, message: 'Sale updated successfully', data: newState });
  } catch (err) { next(err); }
});


// ─── GET /api/sales/:id/invoice ──────────────────────────────
// What the printed bill shows (utils/invoice-view.js): shop details from the
// shop and owner bill settings, figures as saved on the sale. No cost data.
router.get('/:id/invoice', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const view = await buildInvoiceView(db, req.params.id);
    if (!view) return res.status(404).json({ success: false, message: 'Sale not found' });
    res.json({ success: true, data: view });
  } catch (err) { next(err); }
});

// ─── POST /api/sales/:id/bill ────────────────────────────────
// Bills on request (2026-11-29): gives a sale its bill number. Safe to repeat:
// a sale that already has one answers with it. Staff may only bill a sale
// whose bill day (the day it was fully paid) is today; the owner may bill any
// day: the bill takes that day's first open spare number and is dated that
// day, or, when none is left, a new number dated today.
router.post('/:id(\\d+)/bill', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const saleId = Number(req.params.id);
    const clean = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
    const buyerName = clean(req.body.buyer_name, 150);
    const legalName = clean(req.body.buyer_legal_name, 150);
    const gstin = clean(req.body.buyer_gstin, 15).toUpperCase();
    const address = clean(req.body.buyer_address, 500);
    const fail = (status, message) => ({ status, body: { success: false, message } });

    const outcome = await withMoneyTx(async (db) => {
      const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(saleId);
      if (!sale) return fail(404, 'Sale not found');
      if (sale.status === 'cancelled') return fail(409, "This sale was cancelled, so it can't get a bill.");
      if (gstin && !GSTIN_RE.test(gstin)) return fail(400, "That GSTIN doesn't look right. Check it with the customer, or leave it blank.");

      if (sale.invoice_number) {
        // Already billed: fill only the buyer details the sale does not have
        // (a change to the bill, so not in a locked month)
        const fills = (gstin && !sale.buyer_gstin) || (legalName && !sale.buyer_legal_name) || (address && !sale.buyer_address);
        if (fills) {
          const billDay = sale.bill_date ? String(sale.bill_date).slice(0, 10) : (sale.billed_at ? localToday(parseServerDate(sale.billed_at)) : localToday());
          await assertMonthOpen(db, sale.location_id, billDay);
        }
        await db.prepare(`
          UPDATE sales SET
            buyer_gstin = COALESCE(buyer_gstin, ?),
            buyer_legal_name = COALESCE(buyer_legal_name, ?),
            buyer_address = COALESCE(buyer_address, ?)
          WHERE id = ?
        `).run(gstin || null, legalName || null, address || null, saleId);
        const fromSpare = !!(await db.prepare("SELECT 1 AS ok FROM bill_spares WHERE sale_id = ? AND status = 'used' LIMIT 1").get(saleId));
        return { status: 200, body: { success: true, data: { invoice_number: sale.invoice_number, bill_date: sale.bill_date, already: true, from_spare: fromSpare } } };
      }

      // A refunded sale could never get its credit note, so it gets no bill
      if (await hasProcessedRefund(db, saleId)) return fail(409, REFUNDED_NO_BILL_MESSAGE);

      const shop = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(sale.location_id);
      if (!shop || !String(shop.gst_number || '').trim()) return fail(409, 'Add the shop GSTIN in Settings → Bill first');

      const today = localToday();
      const day = await billDayFor(db, saleId);
      if (req.user.role !== 'owner' && day !== today) return fail(403, 'Only the owner can make a bill for an earlier day.');

      // Bills PR 2: the owner billing an earlier day takes that day's first
      // open spare number, so the bill sits in its own day. Reserving first
      // makes sure that day has its spares (ruling R1).
      if (req.user.role === 'owner' && day < today) {
        await reserveDueSpares(db, { locationId: sale.location_id });
        const spare = await lockFirstOpenSpare(db, sale.location_id, day);
        if (spare) {
          // A locked month refuses (and rolls the reservation back with it)
          await assertMonthOpen(db, sale.location_id, day);
          const bill = await billFromSpare(db, {
            sale, spare, userId: req.user.id,
            buyer: { name: buyerName, legalName, gstin, address },
          });
          await db.prepare(`
            INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
            VALUES ('sale', ?, ?, 'bill_generated', ?, ?, CURRENT_TIMESTAMP)
          `).run(saleId, req.user.id, JSON.stringify({ invoice_number: null, spare_id: spare.id }), JSON.stringify({ invoice_number: bill.invoice_number, bill_date: bill.bill_date, spare_id: spare.id }));
          return { status: 200, body: { success: true, data: { invoice_number: bill.invoice_number, bill_date: bill.bill_date, already: false, from_spare: true } } };
        }
      }

      await assertMonthOpen(db, sale.location_id, today);
      const invoice = await nextInvoiceNumber(db, sale.location_id, 'invoice', today, { series: 'bill' });
      await db.prepare(`
        UPDATE sales SET
          invoice_number = ?, invoice_fy = ?, bill_date = ?, billed_at = ?, billed_by = ?,
          buyer_gstin = COALESCE(?, buyer_gstin),
          buyer_legal_name = COALESCE(?, buyer_legal_name),
          buyer_address = COALESCE(?, buyer_address),
          customer_name = CASE WHEN COALESCE(customer_name, '') = '' AND ? <> '' THEN ? ELSE customer_name END
        WHERE id = ?
      `).run(invoice.number, invoice.fy, today, nowLocal(), req.user.id,
        gstin || null, legalName || null, address || null, buyerName, buyerName, saleId);

      await db.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('sale', ?, ?, 'bill_generated', ?, ?, CURRENT_TIMESTAMP)
      `).run(saleId, req.user.id, JSON.stringify({ invoice_number: null }), JSON.stringify({ invoice_number: invoice.number, bill_date: today }));

      return { status: 200, body: { success: true, data: { invoice_number: invoice.number, bill_date: today, already: false, from_spare: false } } };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err) { next(err); }
});

// ─── GET /api/sales/:id/credit-note ──────────────────────────
// The printed credit note for this sale's refund (utils/invoice-view.js)
router.get('/:id/credit-note', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const view = await buildCreditNoteView(db, req.params.id);
    if (!view) return res.status(404).json({ success: false, message: 'This order has no refund to print.' });
    res.json({ success: true, data: view });
  } catch (err) { next(err); }
});

// ─── GET /api/sales/:id ──────────────────────────────────────
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const sale = await db.prepare(`
      SELECT s.*, l.name as location_name, l.address as location_address,
             l.phone as location_phone,
             u.name as created_by_name,
              c.name as customer_display_name, c.phone as customer_display_phone,
              snd.name as sender_display_name, snd.phone as sender_display_phone,
              rcv.name as receiver_display_name, rcv.phone as receiver_display_phone
      FROM sales s
      LEFT JOIN locations l ON s.location_id = l.id
      LEFT JOIN users u ON s.created_by = u.id
      LEFT JOIN users c ON s.customer_id = c.id
            LEFT JOIN users snd ON s.sender_customer_id = snd.id
            LEFT JOIN users rcv ON s.receiver_customer_id = rcv.id
      WHERE s.id = ?
    `).get(req.params.id);

    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
    // A customer opens only their own orders; another's answers as not found (UX-001)
    if (req.user.role === 'customer' && Number(sale.customer_id) !== Number(req.user.id)) {
      return res.status(404).json({ success: false, message: 'Sale not found' });
    }

    sale.items = await db.prepare(`
      SELECT si.*, p.sku as product_sku, p.image_url as product_image,
             COALESCE(si.product_name, p.name, m.name, 'Item') as display_name
      FROM sale_items si
      LEFT JOIN products p ON si.product_id = p.id
      LEFT JOIN materials m ON si.material_id = m.id
      WHERE si.sale_id = ?
      ORDER BY si.id ASC
    `).all(req.params.id);
    await signLineImages(db, req.user, sale.items, ['image_url', 'product_image']);

    // ─── BATCH QUERY OPTIMIZATION: Fetch all BOMs and tasks at once (eliminates N+1) ─────
    if (sale.items.length > 0) {
      const productIds = [...new Set(sale.items.map(i => i.product_id).filter(Boolean))];
      const saleItemIds = sale.items.map(i => i.id);

      // Batch fetch all BOMs at once instead of looping
      let bomsByProductId = new Map();
      if (productIds.length > 0) {
        const placeholders = productIds.map(() => '?').join(',');
        const allBoms = await db.prepare(`
          SELECT pm.product_id, pm.material_id, pm.quantity as qty_per_unit,
                 mat.name as material_name, mat.sku as material_sku,
                 mat.image_url as material_image,
                 mc.name as category_name, mc.unit
          FROM product_materials pm
          JOIN materials mat ON pm.material_id = mat.id
          LEFT JOIN material_categories mc ON mat.category_id = mc.id
          WHERE pm.product_id IN (${placeholders})
          ORDER BY mat.name
        `).all(...productIds);

        for (const bom of allBoms) {
          if (!bomsByProductId.has(bom.product_id)) {
            bomsByProductId.set(bom.product_id, []);
          }
          bomsByProductId.get(bom.product_id).push(bom);
        }
      }

      // Batch fetch all production tasks at once instead of looping
      let tasksBySaleItemId = new Map();
      if (saleItemIds.length > 0) {
        const placeholders = saleItemIds.map(() => '?').join(',');
        const allTasks = await db.prepare(`
          SELECT pt.sale_item_id, pt.id, pt.status, pt.quantity, pt.priority, pt.assigned_to, pt.picked_by,
                 pt.completed_at, pt.notes,
                 a.name as assigned_to_name, pk.name as picked_by_name
          FROM production_tasks pt
          LEFT JOIN users a ON pt.assigned_to = a.id
          LEFT JOIN users pk ON pt.picked_by = pk.id
          WHERE pt.sale_item_id IN (${placeholders}) AND pt.status != 'cancelled'
          ORDER BY pt.id DESC
        `).all(...saleItemIds);

        for (const task of allTasks) {
          if (!tasksBySaleItemId.has(task.sale_item_id)) {
            tasksBySaleItemId.set(task.sale_item_id, task);
          }
        }
      }

      // Attach materials and tasks to items (now in O(1) lookups)
      for (const item of sale.items) {
        item.custom_materials = safeParseJSON(item.custom_materials, null);
        item.materials = bomsByProductId.get(item.product_id) || [];
        item.production_task = tasksBySaleItemId.get(item.id) || null;
      }
    } else {
      for (const item of sale.items) {
        item.custom_materials = safeParseJSON(item.custom_materials, null);
        item.materials = [];
        item.production_task = null;
      }
    }

    // Per-item task indicator — only surfaced when it's actually relevant
    // (multiple items, multiple distinct assignees). See spec §4.
    const taskRows = (sale.items || [])
      .map(i => i.production_task)
      .filter(Boolean);
    const distinctAssignees = new Set(taskRows.map(t => t.assigned_to_name).filter(Boolean));
    sale.task_summary = (sale.items.length > 1 && distinctAssignees.size > 1)
      ? {
          total: taskRows.length,
          completed: taskRows.filter(t => t.status === 'completed').length,
          assignees: [...distinctAssignees],
        }
      : null;

    // Production task summary for the entire sale
    sale.production_summary = {
      total_tasks: 0,
      pending: 0,
      assigned: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
    };
    const taskCounts = await db.prepare(`
      SELECT status, COUNT(*) as cnt FROM production_tasks WHERE sale_id = ? GROUP BY status
    `).all(req.params.id);
    for (const tc of taskCounts) {
      // Number() because pg hands COUNT back as a STRING: `0 + "2"` was
      // producing total_tasks: "02", which SaleDetailScreen rendered
      // literally as "(0/02)". Found 2026-09-02 while adding open_task_count.
      sale.production_summary.total_tasks += Number(tc.cnt);
      if (sale.production_summary[tc.status] !== undefined) {
        sale.production_summary[tc.status] = Number(tc.cnt);
      }
    }
    sale.production_summary.all_done = sale.production_summary.pending === 0 &&
      sale.production_summary.assigned === 0 &&
      sale.production_summary.in_progress === 0;
    // The SAME number the list route computes as a correlated subquery, and a
    // verbatim application of the guard in PUT /:id/status: every task whose
    // status is NOT IN ('completed', 'cancelled'). Folded out of the histogram
    // above rather than issued as a second query — identical result, one less
    // round trip on an already query-heavy route.
    //
    // Deliberately NOT derived from production_summary.all_done, which is a
    // paraphrase: it names three statuses (pending/assigned/in_progress) and
    // would silently under-count if a fourth open status ever existed. The
    // production_tasks CHECK constraint is dropped and re-added on every boot
    // (top of this file), so "the constraint guarantees only five statuses" is
    // not a safe assumption to hang a staff-facing button on.
    sale.open_task_count = taskCounts.reduce(
      (n, tc) => (['completed', 'cancelled'].includes(tc.status) ? n : n + Number(tc.cnt)),
      0
    );

    const [payments, preOrder, refund, delivery] = await Promise.all([
      db.prepare(`
        SELECT p.*, u.name as received_by_name
        FROM payments p
        LEFT JOIN users u ON p.received_by = u.id
        WHERE p.sale_id = ?
        ORDER BY p.created_at ASC
      `).all(req.params.id),
      sale.order_type === 'pre_order'
        ? db.prepare('SELECT * FROM pre_orders WHERE sale_id = ?').get(req.params.id)
        : Promise.resolve(null),
      db.prepare('SELECT * FROM refunds WHERE sale_id = ?').get(req.params.id),
      db.prepare(`
        SELECT d.*, u.name as partner_name, u.phone as partner_phone
        FROM deliveries d LEFT JOIN users u ON d.delivery_partner_id = u.id
        WHERE d.sale_id = ?
      `).get(req.params.id),
    ]);

    sale.payments = payments;
    // Normalize before returning single sale
    sale.items = (sale.items || []).map(normalizeDateFields);
    sale.payments = (sale.payments || []).map(normalizeDateFields);
    normalizeDateFields(sale);
    if (sale.order_type === 'pre_order') {
      sale.pre_order = preOrder;
    }
    sale.refund = refund; // the first refund row (older screens read it)
    // Every processed refund (the owner may add one for owner money), and,
    // for the owner only, owner money still held on the sale.
    sale.refunded_total = round2((await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE sale_id = ? AND COALESCE(status, 'processed') = 'processed'").get(req.params.id)).total);
    if (req.user.role === 'owner') sale.owner_money_left = await ownerMoneyOn(db, req.params.id);
    sale.delivery = delivery;
    // Old dues the customer paid together with this order (not part of its total).
    sale.dues_collected = (await db.prepare(`
      SELECT payment_method AS method, amount
      FROM credit_payments
      WHERE collected_with_sale_id = ? AND payment_method IN ('cash', 'card', 'upi')
      ORDER BY id
    `).all(req.params.id)).map((r) => ({ method: r.method, amount: Number(r.amount) }));

    // Load-verify indicator — same fields/reasoning as GET /'s two
    // correlated subqueries (see that route). load_total_count comes off the
    // items already fetched above rather than a second query.
    sale.load_total_count = sale.items.length;
    // Number() is load-bearing, not defensive — pg returns COUNT as a string
    // (this file has already been bitten by that exact trap on
    // active_delivery_count and open_task_count).
    sale.load_checked_count = delivery
      ? Number((await db.prepare('SELECT COUNT(*) as cnt FROM delivery_load_checks WHERE delivery_id = ? AND checked = true').get(delivery.id)).cnt)
      : 0;

    sale.attachments = await db.prepare(`
      SELECT sa.*, u.name as uploaded_by_name
      FROM sale_attachments sa
      LEFT JOIN users u ON sa.uploaded_by = u.id
      WHERE sa.sale_id = ?
      ORDER BY sa.created_at ASC
    `).all(req.params.id);

    const totalPaidForStage = (sale.payments || []).reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const stageFlags = await getStageFlags(db);
    sale.display_stage = computeOrderStage({
      ...sale,
      delivery_id: sale.delivery?.id,
      cod_amount: sale.delivery?.cod_amount,
      cod_collected: sale.delivery?.cod_collected,
      delivery_status: sale.delivery?.status,
      total_paid: totalPaidForStage,
    }, req.user.role, stageFlags);

    stripOwnerOnly(sale, req.user.role);

    sale.tracking_url = buildTrackingUrl(sale.id);

    // Bills on request: has_bill, billed_at and bill_date say whether a bill
    // number was made; bill_day is the day the sale was fully paid
    sale.has_bill = !!sale.invoice_number;
    sale.bill_day = await billDayFor(db, sale.id);
    // can_bill and bill_locked are worked out here for this role and the
    // server day, so the screens never re-derive them (or trust a phone clock)
    Object.assign(sale, await billFlagsFor(db, sale.id, req.user.role));

    // Slip QR (spec 2026-10-28 §3.4): every role that can print the shop copy
    // gets it, riders included. Customers get neither field.
    if (req.user.role !== 'customer') {
      sale.slip_url = slipUrl(sale.id);
      sale.slip_qr_svg = await QRCode.toString(sale.slip_url, { type: 'svg', margin: 1 });
    }

    res.json({ success: true, data: sale });
  } catch (err) { next(err); }
});

// ─── Pickup load checklist (spec 2026-10-28 §3.3) ───────────
// Same rows the public slip page ticks (utils/load-checks.js). GET returns
// whatever checklist the order's current type gives (kind says which), PUT
// only writes when the order is a pickup.
const PICKUP_CHECK_ROLES = ['owner', 'manager', 'employee', 'counter_staff'];

router.get('/:id(\\d+)/pickup-checks', authenticate, authorize(...PICKUP_CHECK_ROLES), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const sale = await loadSaleForChecks(db, req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
    res.json({ success: true, data: await getChecklistForSale(db, sale) });
  } catch (err) { next(err); }
});

router.put('/:id(\\d+)/pickup-checks/:saleItemId(\\d+)', authenticate, authorize(...PICKUP_CHECK_ROLES), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const sale = await loadSaleForChecks(db, req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
    const checklist = await setCheck(db, sale, Number(req.params.saleItemId), !!req.body.checked, {
      userId: req.user.id, via: 'app', expectKind: 'pickup',
    });
    res.json({ success: true, data: checklist });
  } catch (err) {
    if (err.status === 404 || err.status === 409) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    next(err);
  }
});

// ─── POST /api/sales/helper-discount-ok ──────────────────────
// A1: the counter OKs a helper's over-limit discount before money is taken.
// Checks the counter person's code + PIN once and answers with a short-lived
// approval the helper's sale sends instead of the PIN (utils/helper-sale.js).
router.post('/helper-discount-ok', authenticate, authorize('helper'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const data = await approveHelperDiscount(db, req.user, req.body);
    res.json({ success: true, data });
  } catch (err) {
    if (err.helperSale || err.pinCheck) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    next(err);
  }
});

// ─── POST /api/sales ─────────────────────────────────────────
// Creates a completed sale with items and payments in one transaction.
// A helper's request is first rebuilt by helperSaleGate (utils/helper-sale.js):
// catalog prices, cash/UPI in full, discount limit or PIN OK, client_ref.

router.post(
  '/',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'helper'),
  helperSaleGate(getAsyncDb),
  [
    body('location_id').isInt().withMessage('Location is required'),
    body('order_type').isIn(['walk_in', 'pickup', 'delivery', 'pre_order']),
    body('channel').optional({ nullable: true }).isIn(['whatsapp', 'email', 'website', 'walk_in', 'phone', 'other_app']),
    // Which app an 'other_app' order came from ("Swiggy"), typed by staff
    body('channel_detail').optional({ nullable: true }).isString().isLength({ max: 60 }).withMessage('Keep the app name under 60 letters'),
    body('priority').optional({ nullable: true }).isIn(['normal', 'rush']),
    body('items').isArray({ min: 1 }).withMessage('At least one item is required'),
    body('items.*.product_id').optional({ nullable: true }).isInt(),
    body('items.*.material_id').optional({ nullable: true }).isInt(),
    // A stock kind sold as it is (stock PR 3): the line names the kind
    body('items.*.material_variant_id').optional({ nullable: true }).isInt({ min: 1 }),
    body('items.*.quantity').isInt({ min: 1 }),
    body('items.*.unit_price').isFloat({ min: 0 }),
    body('items.*.tax_rate').optional().isFloat({ min: 0, max: 100 }),
    body('items.*.tax_inclusive').optional().isBoolean().toBoolean(),
    body('payments').optional().isArray(),
    body('payments.*.method').optional().isIn(['cash', 'card', 'upi']),
    body('payments.*.amount').optional().isFloat({ min: 0.01 }),
    body('customer_id').optional({ nullable: true }).isInt(),
    body('customer_name').optional({ nullable: true }).trim(),
    body('customer_phone').optional({ nullable: true }).trim(),
    body('sender_customer_id').optional({ nullable: true }).isInt(),
    body('receiver_customer_id').optional({ nullable: true }).isInt(),
    body('discount_type').optional({ nullable: true }).isIn(['fixed', 'percentage']),
    body('discount_value').optional({ nullable: true }).isFloat({ min: 0 }),
    body('delivery_charges').optional().isFloat({ min: 0 }),
    body('delivery_address').optional({ nullable: true }).trim(),
    body('receiver_name').optional({ nullable: true }).trim(),
    body('receiver_phone').optional({ nullable: true }).trim(),
    body('sender_same_as_receiver').optional().isBoolean().toBoolean(),
    body('sender_address').optional({ nullable: true }).trim(),
    body('sender_address_label').optional({ nullable: true }).trim(),
    body('receiver_address_label').optional({ nullable: true }).trim(),
    body('notes').optional({ nullable: true }).trim(),
    body('special_instructions').optional().trim(),
    body('customer_notes').optional().trim(),
    // Pre-order fields
    body('scheduled_date').optional({ nullable: true }).trim(),
    body('scheduled_time').optional({ nullable: true }).trim(),
    body('advance_amount').optional().isFloat({ min: 0 }),
    body('sender_name').optional({ nullable: true }).trim(),
    body('sender_phone').optional({ nullable: true }).trim(),
    body('sender_message').optional({ nullable: true }).trim(),
    body('skip_assignment').optional().isBoolean().toBoolean(),
    body('vendor_name').optional({ nullable: true }).trim(),
    body('route_id').optional({ nullable: true }).isInt(),
    body('source_order_request_id').optional({ nullable: true }).isInt(),
    body('entry_mode').optional({ nullable: true }).isString(),
    body('sold_by').optional({ nullable: true }).isInt(),
    // Paste WhatsApp order (spec 2026-12-10 §6, §7)
    body('balance_open').optional({ nullable: true }).isBoolean().toBoolean(),
    body('vendor_id').optional({ nullable: true }).isInt(),
    body('vendor_order_ref').optional({ nullable: true }).trim(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const {
        location_id, order_type, channel, channel_detail, priority, items, payments,
        customer_id: customer_id_from_body, customer_name, customer_phone,
        sender_customer_id: sender_customer_id_from_body,
        receiver_customer_id: receiver_customer_id_from_body,
        discount_type, discount_value,
        delivery_charges, delivery_address, notes, special_instructions, customer_notes,
        receiver_name, receiver_phone, sender_same_as_receiver,
        sender_address, sender_address_label, receiver_address_label,
        scheduled_date, scheduled_time, advance_amount,
        sender_name, sender_phone, sender_message,
        is_credit_sale, skip_assignment,
        vendor_name, route_id, source_order_request_id,
      } = req.body;
      // A picture from the gallery on a line: only roles that may use the
      // gallery in an order. Anyone else's is dropped; the sale still goes through.
      if (!GALLERY_SELL.includes(req.user.role) && Array.isArray(items)) {
        for (const it of items) if (it && galleryRelOf(it.image_url)) it.image_url = null;
      }
      // Only known values are kept; anything else is stored as NULL
      const entryMode = ['quick', 'close_topup'].includes(req.body.entry_mode) ? req.body.entry_mode : null;
      // Seller: a validated sold_by, otherwise the caller. Checked before any write.
      let soldBy = req.user.id;
      if (req.body.sold_by != null && req.body.sold_by !== '') {
        try {
          assertValidSeller(db, req.body.sold_by, location_id);
        } catch (e) {
          return res.status(400).json({ success: false, message: e.message });
        }
        soldBy = Number(req.body.sold_by);
      }
      // Occasion (optional): only a known key is kept, anything else is left NULL and the order saves normally.
      // Stored by a separate UPDATE after the INSERT.
      let occasionToStore = null, occasionLabelToStore = null, occasionYearlyToStore = 0;
      if (occasionByKey(req.body.occasion)) {
        occasionToStore = req.body.occasion;
        if (occasionToStore === 'other') occasionLabelToStore = String(req.body.occasion_label || '').trim().slice(0, 60) || null;
        occasionYearlyToStore = isYearly(occasionToStore, req.body.occasion_yearly) ? 1 : 0;
        // Other with Every year needs a label; never block the order, just do not repeat it yearly.
        if (occasionToStore === 'other' && !occasionLabelToStore) occasionYearlyToStore = 0;
      }
      // Buyer GSTIN (optional, for a business customer who wants a GST bill)
      const buyerGstin = req.body.buyer_gstin ? String(req.body.buyer_gstin).trim().toUpperCase() : null;
      if (buyerGstin && !GSTIN_RE.test(buyerGstin)) {
        return res.status(400).json({ success: false, message: "That GSTIN doesn't look right. It has 15 letters and numbers, like 07ABCDE1234F1Z5. Check it or leave it empty." });
      }
      // Mutable alias — may be set by auto-create logic below
      let customer_id = customer_id_from_body || null;
      // Vendor fields are owner-only (paste-order spec §7): silently dropped
      // (not rejected) from any other role's request body. Managers could
      // set vendor_name before; that is a deliberate change.
      const isOwner = req.user.role === 'owner';
      const vendorNameToStore = isOwner ? (vendor_name || null) : null;
      const vendorIdToStore = isOwner && req.body.vendor_id != null && req.body.vendor_id !== '' ? Number(req.body.vendor_id) : null;
      const vendorRefToStore = isOwner ? (String(req.body.vendor_order_ref || '').trim().slice(0, 80) || null) : null;
      if (vendorIdToStore) {
        const vendorRow = await (await getAsyncDb()).prepare('SELECT id FROM vendors WHERE id = ?').get(vendorIdToStore);
        if (!vendorRow) return res.status(400).json({ success: false, message: 'That vendor was not found. Pick the vendor again.' });
      }

      // "Counter or owner" balance (spec §6.1): no rider COD, no customer dues.
      const balanceOpen = req.body.balance_open === true;
      if (balanceOpen && is_credit_sale) {
        return res.status(400).json({ success: false, message: "Pick one: Counter or owner, or Add to customer's dues." });
      }

      // Advance the owner already received (spec §6.2). Kept outside the
      // register: it never needs, locks or touches one.
      let ownerAdvance = null;
      if (req.body.owner_advance != null) {
        if (!isOwner) return res.status(403).json({ success: false, message: 'Only the owner can record money they received.' });
        const oa = req.body.owner_advance;
        const amount = Math.round(Number(oa && oa.amount) * 100) / 100;
        const method = oa && oa.method;
        if (!['cash', 'upi'].includes(method)) {
          return res.status(400).json({ success: false, message: 'Pick Cash or UPI for the advance.' });
        }
        if (!Number.isFinite(amount) || amount <= 0) {
          return res.status(400).json({ success: false, message: "Advance can't be more than the order total." });
        }
        ownerAdvance = { amount, method };
      }

      // Bag mode (helper sales only): the helper keeps the cash, so it is
      // stored with payments.held_by and never written to cash_registers.
      const heldBy = req.helperSale && req.helperSale.cashMode === 'bag' ? req.user.id : null;

      // Hard register-open check — only when this sale actually writes cash.
      // Card/UPI-only sales (or sales with no payment yet) are unaffected,
      // and so is held helper cash, which never reaches the register.
      if (!heldBy && payments && payments.some((p) => p.method === 'cash') && !hasOpenRegister(db, location_id)) {
        return res.status(400).json({ success: false, message: REGISTER_CLOSED_MESSAGE });
      }

      // Counter staff / employee discount over their limit: a manager or the
      // owner OKs it on the spot with their approver code + PIN
      // (discount_override, same shape as a helper sale). Checked here, before
      // the sale transaction: the PIN check saves its try count with its own
      // write, which a rolled-back transaction would undo. Whether the discount
      // really needs it, and whether this approver's limit covers it, is
      // decided inside, once the bill is worked out.
      let staffDiscountApprover = null;
      const override = req.body.discount_override;
      if (['counter_staff', 'employee'].includes(req.user.role) && override && typeof override === 'object' && override.employee_code && override.pin) {
        const code = String(override.employee_code).trim();
        const who = await db.prepare("SELECT id, role, is_active FROM users WHERE employee_code = ? AND role IN ('manager', 'owner')").get(code);
        if (!who || !Number(who.is_active)) {
          return res.status(403).json({ success: false, code: 'DISCOUNT_APPROVER', message: "That code isn't a manager or the owner. Ask a manager or the owner to type their own code and PIN." });
        }
        // A manager must work at this shop (checked before the PIN, so a
        // wrong-shop manager does not use up a try); the owner works anywhere
        if (who.role === 'manager') {
          const link = await db.prepare('SELECT 1 AS ok FROM user_locations WHERE user_id = ? AND location_id = ?').get(who.id, location_id);
          if (!link) return res.status(403).json({ success: false, code: 'DISCOUNT_APPROVER', message: "That manager doesn't work at this shop. Ask a manager from this shop or the owner." });
        }
        try {
          const approver = await verifyApprovalPin(await getAsyncDb(), code, String(override.pin));
          staffDiscountApprover = { id: approver.id, role: approver.role };
        } catch (e) {
          if (e && e.pinCheck) return res.status(e.status || 401).json({ success: false, code: 'DISCOUNT_PIN', message: e.message });
          throw e;
        }
      }

      const createSale = () => withMoneyTx(async (db) => {
        // Locks first (order: helper bag, then register). A helper's held cash
        // sale takes the bag lock so a handover can't count around it; any
        // payment that reaches the register locks it, so a close can't miss it.
        if (heldBy) await lockBag(db, req.user.id);
        const paysCashToRegister = !heldBy && (payments || []).some((p) => p.method === 'cash');
        const lockedRegister = (payments && payments.length > 0) ? await lockOpenRegister(db, location_id) : null;
        if (paysCashToRegister && !lockedRegister) throw registerClosedError();

        // Calculate line items — supports both products and raw materials
        const gstCfg = await readGstSettings(db);
        // Quick sale typed amounts are fresh flowers: 0% GST, the owner set HSN and name
        const quickCfg = entryMode === 'quick' ? await readQuickSaleBill(db) : null;
        const processedItems = [];
        for (const item of items) processedItems.push(await (async () => {
          let name, unitPrice, taxRate = 0, productId = null, materialId = null, hsn = null, variantId = null;

          if (item.material_variant_id) {
            // A stock kind sold as it is (spec §6.4). GST: materials carry no
            // HSN or rate of their own yet, so the custom-item rule applies
            // (what the line sends, else the shop default; spec §7.6).
            const v = await variantForSale(db, item.material_variant_id);
            name = item.product_name || variantLineName(v);
            unitPrice = item.unit_price != null ? item.unit_price : (priceOfVariant(v) || 0);
            taxRate = item.tax_rate != null && item.tax_rate !== '' ? Number(item.tax_rate) || 0 : gstCfg.defaultRate;
            hsn = cleanHsn(item.hsn_code);
            materialId = v.material_id;
            variantId = v.id;
          } else if (item.material_id) {
            // Raw material sale
            const material = await db.prepare('SELECT id, name FROM materials WHERE id = ? AND is_active = 1').get(item.material_id);
            if (!material) throw new Error(`Material ID ${item.material_id} not found or inactive`);
            name = item.product_name || material.name;
            unitPrice = item.unit_price;
            taxRate = item.tax_rate != null && item.tax_rate !== '' ? Number(item.tax_rate) || 0 : gstCfg.defaultRate;
            materialId = material.id;
          } else if (item.product_id) {
            // Product sale
            const product = await db.prepare('SELECT id, name, tax_rate_id, selling_price, hsn_code FROM products WHERE id = ? AND is_active = 1').get(item.product_id);
            if (!product && entryMode) {
              const inactiveErr = new Error("This item isn't sold any more — the buttons have been refreshed");
              inactiveErr.statusCode = 400;
              throw inactiveErr;
            }
            if (!product) throw new Error(`Product ID ${item.product_id} not found or inactive`);
            unitPrice = item.unit_price != null ? item.unit_price : product.selling_price;
            taxRate = 0;
            if (product.tax_rate_id) {
              const tr = await db.prepare('SELECT percentage FROM tax_rates WHERE id = ?').get(product.tax_rate_id);
              if (tr) taxRate = tr.percentage;
            }
            if (item.tax_rate !== undefined && item.tax_rate !== null && !Number.isNaN(Number(item.tax_rate))) {
              taxRate = Number(item.tax_rate);
            }
            name = item.product_name || product.name;
            productId = product.id;
            // A changed HSN typed at the counter wins over the product's own
            hsn = cleanHsn(item.hsn_code) || product.hsn_code || null;
          } else {
            // Custom ad-hoc item
            name = item.product_name || (quickCfg ? quickCfg.label : 'Custom Item');
            unitPrice = Number(item.unit_price) || 0;
            taxRate = item.tax_rate != null && item.tax_rate !== '' ? Number(item.tax_rate) || 0 : gstCfg.defaultRate;
            hsn = cleanHsn(item.hsn_code);
            if (quickCfg) {
              taxRate = 0;
              hsn = quickCfg.hsn;
            }
            productId = null;
            materialId = null;
          }

          const qty = item.quantity || 1;
          // Prices include GST. An older app sends the price without GST
          // (tax_inclusive: false); put GST back on to get the shelf price.
          const rate = Number(taxRate) || 0;
          const shelfPrice = item.tax_inclusive === false && rate > 0
            ? Math.round(Number(unitPrice || 0) * (100 + rate)) / 100
            : Math.round(Number(unitPrice || 0) * 100) / 100;

          return { product_id: productId, material_id: materialId, material_variant_id: variantId, product_name: name, quantity: qty, shelf_price: shelfPrice, tax_rate: rate, hsn_code: hsn || gstCfg.defaultHsn || null, special_instructions: item.special_instructions || null, image_url: item.image_url || null, custom_materials: item.custom_materials || null, fulfill_from_stock: item.fulfill_from_stock, gallery_design_id: item.gallery_design_id };
        })());

        // GST bill maths (utils/gst.js, shared with the app): discount off the
        // GST-inclusive price, shared over the lines, GST on what is left,
        // delivery taxed at its own rate, total rounded to the rupee.
        const bill = computeBill(
          processedItems.map((it) => ({ unitPrice: it.shelf_price, qty: it.quantity, taxRate: it.tax_rate })),
          discount_type && discount_value > 0 ? { type: discount_type, value: discount_value } : null,
          { amount: delivery_charges || 0, taxRate: gstCfg.deliveryRate },
          // Typed-amount sales (quick sale, close top-up) and helper sales are
          // never rounded: the sale must equal the money actually taken, and a
          // helper phone works the total out without the shop settings
          { roundOff: gstCfg.roundOff && !entryMode && !req.helperSale }
        );
        if (bill.error) {
          const e = new Error(bill.error);
          e.statusCode = 400;
          throw e;
        }
        bill.lines.forEach((l, i) => {
          const it = processedItems[i];
          it.unit_price = Math.round(l.unitTaxable * 100) / 100;
          it.tax_amount = l.taxP / 100;
          it.gross_amount = l.grossP / 100;
          it.discount_amount = l.discountP / 100;
          it.taxable_value = l.taxableP / 100;
          it.cgst_amount = l.cgstP / 100;
          it.sgst_amount = l.sgstP / 100;
          it.line_total = l.netP / 100;
        });
        const itemsTaxableP = bill.lines.reduce((t, l) => t + l.taxableP, 0);
        const itemsTaxP = bill.lines.reduce((t, l) => t + l.taxP, 0);
        // Kept so grand_total = subtotal - discount + tax + delivery + round_off
        // holds for every sale, old and new (reports rely on it).
        const subtotal = (itemsTaxableP + bill.discountP) / 100;
        const taxTotal = itemsTaxP / 100;

        // Discount — with threshold enforcement
        let discountAmount = 0;
        let discountPercentage = null;
        let discountApprovedBy = null;
        if (discount_type && discount_value > 0) {
          discountAmount = bill.discountP / 100;
          discountPercentage = discount_type === 'percentage' ? Number(discount_value) : Math.round(bill.discountPct * 100) / 100;

          // Enforce discount thresholds
          const mgrThreshold = parseFloat(
            (await db.prepare("SELECT value FROM settings WHERE key = 'discount_manager_threshold'").get() || {}).value || '25'
          );
          const ownerThreshold = parseFloat(
            (await db.prepare("SELECT value FROM settings WHERE key = 'discount_owner_threshold'").get() || {}).value || '30'
          );
          const effectivePct = discountPercentage || 0;

          if (req.helperSale) {
            // Limit and approver already checked by helperSaleGate
            if (effectivePct > req.helperSale.discountPct + 1e-9) {
              const e = new Error("This discount needs the counter's OK.");
              e.statusCode = 403;
              throw e;
            }
            discountApprovedBy = req.helperSale.approvedBy;
          } else if (effectivePct > mgrThreshold) {
            // Above the counter limit: the caller's own role, or the manager /
            // owner who typed their PIN, must cover it. Owner: any discount;
            // manager: up to the owner threshold.
            const covers = (role) => role === 'owner' || (role === 'manager' && effectivePct <= ownerThreshold);
            const needOwner = effectivePct > ownerThreshold;
            if (covers(req.user.role)) {
              discountApprovedBy = req.user.id;
            } else if (staffDiscountApprover && covers(staffDiscountApprover.role)) {
              discountApprovedBy = staffDiscountApprover.id;
            } else {
              const e = new Error(needOwner
                ? `${effectivePct.toFixed(1)}% off is more than ${ownerThreshold}%. Only the owner can OK this. Ask the owner to type their code and PIN, or lower the discount.`
                : `${effectivePct.toFixed(1)}% off is more than the ${mgrThreshold}% you can give. Ask a manager or the owner to type their code and PIN, or lower the discount.`);
              e.statusCode = 403;
              e.code = staffDiscountApprover ? 'DISCOUNT_NEEDS_OWNER' : 'DISCOUNT_NEEDS_OK';
              throw e;
            }
          }
        }

        const grandTotal = bill.payableP / 100;

        if (ownerAdvance && Math.round(ownerAdvance.amount * 100) > bill.payableP) {
          const e = new Error("Advance can't be more than the order total.");
          e.statusCode = 400;
          throw e;
        }

        // Determine payment status (the owner advance counts as paid)
        const totalPaid = (payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0)
          + (ownerAdvance ? ownerAdvance.amount : 0);
        const roundedTotalPaid = Math.round(Number(totalPaid || 0) * 100) / 100;
        // A helper sale is paid in full, to the paisa (checked before any write)
        if (req.helperSale && Math.round(totalPaid * 100) !== Math.round(grandTotal * 100)) {
          const e = new Error("The payment doesn't match the total. Check the amounts and try again.");
          e.statusCode = 400;
          throw e;
        }
        // More money than the bill is never recorded: change is given from
        // the drawer, and only the bill amount is entered
        if (Math.round(roundedTotalPaid * 100) > Math.round(grandTotal * 100)) {
          const e = new Error(`The payment (₹${roundedTotalPaid.toFixed(2)}) is more than the bill (₹${grandTotal.toFixed(2)}). Enter only the bill amount and give change from the drawer.`);
          e.statusCode = 400;
          throw e;
        }
        let paymentStatus = 'pending';
        if (roundedTotalPaid >= grandTotal - 0.01) paymentStatus = 'paid';
        else if (roundedTotalPaid > 0) paymentStatus = 'partial';

        const saleNumber = await generateSaleNumber(db, location_id);
        let saleCustomerName = customer_name || null;
        let saleCustomerPhone = customer_phone || null;
        let senderCustomerId = null;
        let receiverCustomerId = null;
        let senderNameForSale = sender_name || '';
        let senderPhoneForSale = sender_phone || '';
        let receiverNameForSale = receiver_name || '';
        let receiverPhoneForSale = receiver_phone || '';
        let senderReceiverSame = sender_same_as_receiver === true;

        const hasDeliveryReceiver = order_type === 'delivery' || (order_type === 'pre_order' && !!delivery_address);
        const senderExplicit = !!(sender_name || sender_phone || sender_customer_id_from_body);
        const receiverExplicit = !!(receiver_name || receiver_phone || receiver_customer_id_from_body);
        const customerExplicit = !!(customer_id_from_body || customer_name || customer_phone);

        if (hasDeliveryReceiver) {
          // Backward compatibility: old payload had customer as receiver + sender_* as sender.
          if (senderExplicit && !receiverExplicit && (customer_name || customer_phone)) {
            receiverNameForSale = receiverNameForSale || customer_name || '';
            receiverPhoneForSale = receiverPhoneForSale || customer_phone || '';
          }

          // Preferred model: customer_* is sender (order placer).
          senderNameForSale = senderNameForSale || customer_name || '';
          senderPhoneForSale = senderPhoneForSale || customer_phone || '';

          if (senderReceiverSame || (!receiverNameForSale && !receiverPhoneForSale)) {
            senderReceiverSame = true;
            receiverNameForSale = senderNameForSale;
            receiverPhoneForSale = senderPhoneForSale;
          }

          senderCustomerId = await resolveOrCreateCustomer(db, {
            customerId: sender_customer_id_from_body || (!senderExplicit ? customer_id_from_body : null),
            name: senderNameForSale || customer_name,
            phone: senderPhoneForSale || customer_phone,
          });

          receiverCustomerId = senderReceiverSame
            ? senderCustomerId
            : await resolveOrCreateCustomer(db, {
              customerId: receiver_customer_id_from_body || null,
              name: receiverNameForSale,
              phone: receiverPhoneForSale,
            });

          if (senderExplicit && customerExplicit) {
            customer_id = await resolveOrCreateCustomer(db, {
              customerId: customer_id_from_body || null,
              name: customer_name,
              phone: customer_phone,
            }) || null;
            saleCustomerName = customer_name || null;
            saleCustomerPhone = customer_phone || null;
          } else {
            customer_id = senderCustomerId || customer_id || null;
            saleCustomerName = senderNameForSale || customer_name || receiverNameForSale || null;
            saleCustomerPhone = senderPhoneForSale || customer_phone || receiverPhoneForSale || null;
          }
        } else {
          customer_id = await resolveOrCreateCustomer(db, {
            customerId: customer_id_from_body || null,
            name: customer_name,
            phone: customer_phone,
          });
          saleCustomerName = customer_name || null;
          saleCustomerPhone = customer_phone || null;
          senderReceiverSame = false;
          senderNameForSale = sender_name || '';
          senderPhoneForSale = sender_phone || '';
          receiverNameForSale = '';
          receiverPhoneForSale = '';
        }

        // ─── Hybrid Stock Logic ──────────────────────────
        // Walk-in: auto-deduct from product_stock if available → completed / preparing
        // Non-walk-in (delivery/pickup/pre_order): LAZY deduction — always create
        //   production tasks. Staff can later "fulfill from stock" manually.
        let initialStatus;
        let stockDeducted = 0;
        let needsProduction = false;

        if (order_type === 'walk_in') {
          const getReadyStockCheck = db.prepare('SELECT quantity FROM product_stock WHERE product_id = ? AND location_id = ?');
          let allSubmittableFromStock = true;

          for (const item of processedItems) {
            // Cannot satisfy from ready-made stock if customized
            if (item.special_instructions) {
              allSubmittableFromStock = false;
              break;
            }
            let customMats = item.custom_materials;
            if (typeof customMats === 'string') {
              try { customMats = JSON.parse(customMats); } catch { customMats = null; }
            }
            if (customMats && Array.isArray(customMats) && customMats.length > 0) {
              allSubmittableFromStock = false;
              break;
            }

            // Only try fulfilling from stock if user specifically requested it
            const requested = item.fulfill_from_stock === true || item.fulfill_from_stock === 'true';
            if (!requested) {
              allSubmittableFromStock = false;
              break;
            }

            if (item.product_id) {
              const ready = await getReadyStockCheck.get(item.product_id, location_id);
              if (!ready || ready.quantity < item.quantity) {
                allSubmittableFromStock = false;
                break;
              }
            } else {
              // Ad-hoc item with no product ID always needs some "production" or ad-hoc handling
              allSubmittableFromStock = false;
              break;
            }
          }

          if (allSubmittableFromStock) {
            initialStatus = 'completed';
            stockDeducted = 1;
            needsProduction = false;
          } else {
            initialStatus = 'preparing';
            needsProduction = true;
          }
        } else {
          // delivery / pickup / pre_order — always pending, production tasks created.
          // Fulfill-from-stock for these types is handled manually after sale creation.
          initialStatus = 'pending';
          needsProduction = true;
        }

        // Bill number (bills on request, 2026-11-29): no sale is numbered
        // automatically. Only a sale made with a buyer GSTIN at a shop that
        // has its own GSTIN is billed here, taken last inside this
        // transaction so a refused or failed sale never uses one up. The
        // buyer GSTIN is still saved when no number is taken.
        let invoice = { number: null, fy: null };
        let billedAt = null;
        let billedBy = null;
        let billDate = null;
        if (buyerGstin) {
          const shop = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(location_id);
          if (shop && String(shop.gst_number || '').trim()) {
            invoice = await nextInvoiceNumber(db, location_id, 'invoice', localToday(), { series: 'bill' });
            billedAt = nowLocal();
            billedBy = req.user.id;
            billDate = localToday();
          }
        }

        // Insert sale
        const saleResult = await db.prepare(`
          INSERT INTO sales (sale_number, location_id, customer_id, customer_name, customer_phone,
            subtotal, tax_total, discount_amount, discount_type, discount_percentage, discount_approved_by,
            delivery_charges, delivery_address, scheduled_date, scheduled_time,
            grand_total, payment_status, order_type, channel, priority, status, stock_deducted,
            special_instructions, customer_notes,
            sender_customer_id, receiver_customer_id, sender_same_as_receiver,
            sender_name, sender_phone, receiver_name, receiver_phone, sender_message,
            created_by, created_at, is_credit_sale, vendor_name, entry_mode, sold_by, client_ref,
            bill_version, round_off, delivery_tax, delivery_tax_rate, taxable_total, cgst_total, sgst_total,
            invoice_number, invoice_fy, buyer_gstin, buyer_legal_name, channel_detail,
            billed_at, billed_by, bill_date)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          saleNumber, location_id, customer_id || null, saleCustomerName || null, saleCustomerPhone || null,
          subtotal, taxTotal, discountAmount, discount_type || null, discountPercentage, discountApprovedBy,
          delivery_charges || 0, delivery_address || null,
          scheduled_date || (order_type === 'walk_in' ? localToday() : null),
          scheduled_time || (order_type === 'walk_in' ? nowTimeStr() : null),
          grandTotal, paymentStatus, order_type, channel || null, priority || 'normal', initialStatus, stockDeducted,
          notes || special_instructions || '', customer_notes || '',
          senderCustomerId || null, receiverCustomerId || null, senderReceiverSame ? 1 : 0,
          senderNameForSale || '', senderPhoneForSale || '', receiverNameForSale || '', receiverPhoneForSale || '', sender_message || '', req.user.id,
          nowLocal(), is_credit_sale ? 1 : 0, vendorNameToStore, entryMode, soldBy,
          req.helperSale ? req.helperSale.clientRef : null,
          2, bill.roundOffP / 100, bill.delivery.taxP / 100, bill.delivery.amountP > 0 ? bill.delivery.taxRate : null,
          bill.taxableP / 100, bill.cgstP / 100, bill.sgstP / 100,
          invoice.number, invoice.fy, buyerGstin, buyerGstin ? (String(req.body.buyer_legal_name || '').trim().slice(0, 150) || null) : null,
          channel === 'other_app' ? (String(channel_detail || '').trim().slice(0, 60) || null) : null,
          billedAt, billedBy, billDate
        );
        const saleId = saleResult.lastInsertRowid;
        if (balanceOpen || vendorIdToStore || vendorRefToStore) {
          await db.prepare('UPDATE sales SET balance_open = ?, vendor_id = ?, vendor_order_ref = ? WHERE id = ?')
            .run(balanceOpen ? 1 : 0, vendorIdToStore, vendorRefToStore, saleId);
        }
        if (occasionToStore) {
          await db.prepare('UPDATE sales SET occasion = ?, occasion_label = ?, occasion_yearly = ? WHERE id = ?')
            .run(occasionToStore, occasionLabelToStore, occasionYearlyToStore, saleId);
        }

        // Insert items — omit line_total (GENERATED ALWAYS on production; DEFAULT 0 on legacy)
        const insertItem = db.prepare(
          'INSERT INTO sale_items (sale_id, product_id, material_id, product_name, quantity, unit_price, tax_rate, tax_amount, materials_deducted, from_product_stock, special_instructions, image_url, custom_materials, hsn_code, gross_amount, discount_amount, taxable_value, cgst_amount, sgst_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const saleItemIds = [];
        for (const item of processedItems) {
          const res = await insertItem.run(
            saleId,
            item.product_id,
            item.material_id,
            item.product_name,
            item.quantity,
            item.unit_price,
            item.tax_rate,
            item.tax_amount,
            0,
            0,
            item.special_instructions || null,
            item.image_url || null,
            item.custom_materials ? JSON.stringify(item.custom_materials) : null,
            item.hsn_code || null, item.gross_amount, item.discount_amount, item.taxable_value, item.cgst_amount, item.sgst_amount
          );
          if (item.material_variant_id) {
            await db.prepare('UPDATE sale_items SET material_variant_id = ? WHERE id = ?').run(item.material_variant_id, res.lastInsertRowid);
          }
          if (item.gallery_design_id != null) {
            const galleryId = await resolveGalleryDesignId(db, item.gallery_design_id);
            if (galleryId) await db.prepare('UPDATE sale_items SET gallery_design_id = ? WHERE id = ?').run(galleryId, res.lastInsertRowid);
          }
          saleItemIds.push({ ...item, sale_item_id: res.lastInsertRowid });
        }

        // ─── Stock deduction & production task creation ───
        const deductProductStock = db.prepare('UPDATE product_stock SET quantity = GREATEST(0, quantity - ?), updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND location_id = ?');
        const deductMaterialStock = db.prepare('UPDATE material_stock SET quantity = GREATEST(0, quantity - ?), updated_at = CURRENT_TIMESTAMP WHERE material_id = ? AND location_id = ?');
        const logMaterialTx = db.prepare(`INSERT INTO material_transactions (material_id, location_id, type, quantity, reference_type, reference_id, notes, created_by) VALUES (?, ?, 'usage', ?, 'sale', ?, ?, ?)`);
        const getBOM = db.prepare('SELECT material_id, quantity FROM product_materials WHERE product_id = ?');
        const getReadyStock = db.prepare('SELECT quantity FROM product_stock WHERE product_id = ? AND location_id = ?');

        // A stock kind comes off its own count, even below 0 — a sale is never
        // refused for stock. stock_taken records the pieces so Undo / Cancel
        // give back exactly that (utils/sale-reversal.js). Item locks are taken
        // in id order first, so two sales can't wait on each other.
        const variantMaterialIds = [...new Set(saleItemIds.filter((it) => it.material_variant_id).map((it) => Number(it.material_id)))].sort((a, b) => a - b);
        for (const mid of variantMaterialIds) {
          await db.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(?, ?)) x').get(STOCK_LOCK_NS, mid);
        }
        const takeMaterial = async (item) => {
          if (item.material_variant_id) {
            await moveVariant(db, {
              variantId: item.material_variant_id, locationId: location_id, delta: -item.quantity, type: 'sold',
              userId: req.user.id, referenceType: 'sale', referenceId: saleId, notes: `Sale ${saleNumber}`,
            });
            await db.prepare('UPDATE sale_items SET materials_deducted = 1, stock_taken = ? WHERE id = ?').run(item.quantity, item.sale_item_id);
            return;
          }
          await deductMaterialStock.run(item.quantity, item.material_id, location_id);
          await logMaterialTx.run(item.material_id, location_id, item.quantity, saleId, `Sale ${saleNumber}`, req.user.id);
          await db.prepare('UPDATE sale_items SET materials_deducted = 1 WHERE id = ?').run(item.sale_item_id);
        };

        let assignedTaskIds = [];

        const insertTaskToDb = async (saleId, saleItemId, productId, locId, qty, priority, notes, createdAt) => {
          // Quick entries are goods already handed over: no production work
          if (entryMode) return;
          if (skip_assignment) {
            await db.prepare(
              `INSERT INTO production_tasks (sale_id, sale_item_id, product_id, location_id, quantity, priority, notes, status, assigned_to, picked_by, completed_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`
            ).run(saleId, saleItemId, productId, locId, qty, priority, notes, req.user.id, req.user.id, createdAt, createdAt, createdAt);
          } else if (req.body.assigned_to) {
            const res = await db.prepare(
              `INSERT INTO production_tasks (sale_id, sale_item_id, product_id, location_id, quantity, priority, notes, status, assigned_to, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?)`
            ).run(saleId, saleItemId, productId, locId, qty, priority, notes, req.body.assigned_to, createdAt);
            assignedTaskIds.push(res.lastInsertRowid);
          } else {
            await db.prepare(
              `INSERT INTO production_tasks (sale_id, sale_item_id, product_id, location_id, quantity, priority, notes, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(saleId, saleItemId, productId, locId, qty, priority, notes, createdAt);
          }
        };

        if (stockDeducted && !needsProduction) {
          // Walk-in, all products in stock: deduct from product_stock
          for (const item of saleItemIds) {
            if (item.material_id) {
              await takeMaterial(item);
            } else if (item.product_id) {
              await deductProductStock.run(item.quantity, item.product_id, location_id);
              await db.prepare('UPDATE sale_items SET from_product_stock = 1, materials_deducted = 1 WHERE id = ?').run(item.sale_item_id);
            }
          }
        } else if (needsProduction) {
          // Create production tasks — for walk-in, use partial ready stock; for others, always full production
          for (const item of saleItemIds) {
            if (item.material_id) {
              await takeMaterial(item);
            } else if (item.product_id) {
              let toMake = item.quantity;

              // At checkout time, fulfillment is strictly for walk-ins that requested it
              const shouldFulfill = order_type === 'walk_in' && (item.fulfill_from_stock === true || item.fulfill_from_stock === 'true');

              if (shouldFulfill) {
                const ready = await getReadyStock.get(item.product_id, location_id);
                const readyQty = ready ? ready.quantity : 0;
                if (readyQty > 0) {
                  const fromStock = Math.min(readyQty, item.quantity);
                  toMake = item.quantity - fromStock;
                  await deductProductStock.run(fromStock, item.product_id, location_id);
                  if (fromStock > 0) {
                    await db.prepare('UPDATE sale_items SET from_product_stock = 1, materials_deducted = 1 WHERE id = ?').run(item.sale_item_id);
                  }
                }
              }

              if (toMake > 0) {
                const priority = order_type === 'walk_in' ? 'urgent' : 'medium';
                await insertTaskToDb(saleId, item.sale_item_id, item.product_id, location_id, toMake, priority, '', nowLocal());
              }
            } else {
              // Ad-hoc item (no product_id) — still create a production task
              const priority = order_type === 'walk_in' ? 'urgent' : 'medium';
              await insertTaskToDb(saleId, item.sale_item_id, item.product_id || null, location_id, item.quantity, priority, item.special_instructions || '', nowLocal());
            }
          }
        }

        // Final status check: Auto-promote to 'completed' (for walk-in) or 'ready' (for others)
        // if everything was fulfilled from stock (i.e. zero production tasks created)
        if (needsProduction) {
          const taskCount = (await db.prepare("SELECT COUNT(*) as cnt FROM production_tasks WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')").get(saleId)).cnt;
          const unfulfilledItems = (await db.prepare("SELECT COUNT(*) as cnt FROM sale_items WHERE sale_id = ? AND product_id IS NOT NULL AND from_product_stock = 0").get(saleId)).cnt;

          if (taskCount === 0 && (unfulfilledItems === 0 || skip_assignment)) {
            let finalStatus = order_type === 'walk_in' ? 'completed' : 'ready';

            await db.prepare("UPDATE sales SET status = ?, stock_deducted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(finalStatus, saleId);
            if (order_type === 'pickup' && finalStatus === 'ready') {
              await db.prepare("UPDATE sales SET pickup_status = 'ready_for_pickup' WHERE id = ?").run(saleId);
            }
          }
        }

        // Insert payments
        if (payments && payments.length > 0) {
          const insertPayment = db.prepare(
            'INSERT INTO payments (sale_id, method, amount, reference_number, received_by, created_at, held_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
          );
          for (const pmt of payments) {
            const paymentHeldBy = heldBy && pmt.method === 'cash' ? heldBy : null;
            await insertPayment.run(saleId, pmt.method, pmt.amount, pmt.reference_number || null, req.user.id, nowLocal(), paymentHeldBy);
          }

          // Update the open register (locked at the start of this transaction)
          const register = lockedRegister;
          if (register) {
            for (const pmt of payments) {
              if (pmt.method === 'cash' && heldBy) {
                // Held in the helper bag: the register does not get this cash
                continue;
              } else if (pmt.method === 'cash') {
                await db.prepare('UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ? WHERE id = ?').run(pmt.amount, pmt.amount, register.id);
              } else if (pmt.method === 'card') {
                await db.prepare('UPDATE cash_registers SET total_card_sales = total_card_sales + ? WHERE id = ?').run(pmt.amount, register.id);
              } else if (pmt.method === 'upi') {
                await db.prepare('UPDATE cash_registers SET total_upi_sales = total_upi_sales + ? WHERE id = ?').run(pmt.amount, register.id);
              }
            }
          }
        }

        // Owner advance: outside the register, received by the owner
        if (ownerAdvance) {
          await db.prepare(
            'INSERT INTO payments (sale_id, method, amount, reference_number, received_by, created_at, outside_register) VALUES (?, ?, ?, ?, ?, ?, 1)'
          ).run(saleId, ownerAdvance.method, ownerAdvance.amount, 'OWNER-ADVANCE', req.user.id, nowLocal());
        }

        // Pre-order record
        if (order_type === 'pre_order' && scheduled_date) {
          const advPmt = advance_amount || totalPaid;
          const remaining = grandTotal - advPmt;
          await db.prepare(
            'INSERT INTO pre_orders (sale_id, scheduled_date, scheduled_time, advance_payment, remaining_amount) VALUES (?, ?, ?, ?, ?)'
          ).run(saleId, scheduled_date, scheduled_time || null, advPmt, Math.max(0, remaining));
        }

        // Auto-create delivery record for delivery orders
        const needsDeliveryRecord = order_type === 'delivery' || (order_type === 'pre_order' && delivery_address);
        if (needsDeliveryRecord && delivery_address) {
          const codAmount = allowsCod({ is_credit_sale: is_credit_sale ? 1 : 0, balance_open: balanceOpen ? 1 : 0 })
            ? Math.max(0, grandTotal - totalPaid) : 0;
          await db.prepare(`
            INSERT INTO deliveries (sale_id, location_id, delivery_address, customer_name, customer_phone,
              scheduled_date, scheduled_time, cod_amount, cod_status, route_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(saleId, location_id, delivery_address, receiverNameForSale || saleCustomerName || null, receiverPhoneForSale || saleCustomerPhone || null,
            scheduled_date || null, scheduled_time || null, codAmount, codAmount > 0 ? 'pending' : 'collected', route_id || null, nowLocal());
        }

        // Save sender/receiver addresses with labels when provided
        if (delivery_address) {
          if (receiverCustomerId) {
            await saveCustomerAddress(db, {
              customerId: receiverCustomerId,
              address: delivery_address,
              label: receiver_address_label,
              customerName: receiverNameForSale,
              fallbackLabel: 'Receiver Address',
            });
          }
          if (senderCustomerId && senderReceiverSame) {
            await saveCustomerAddress(db, {
              customerId: senderCustomerId,
              address: delivery_address,
              label: sender_address_label,
              customerName: senderNameForSale,
              fallbackLabel: 'Self Receive',
            });
          }
        }

        if (senderCustomerId && sender_address) {
          await saveCustomerAddress(db, {
            customerId: senderCustomerId,
            address: sender_address,
            label: sender_address_label,
            customerName: senderNameForSale,
            fallbackLabel: 'Sender Address',
          });
        }

        // Auto-set pickup_status for pickup orders (always waiting — lazy stock)
        if (order_type === 'pickup') {
          const currentSale = await db.prepare("SELECT pickup_status FROM sales WHERE id = ?").get(saleId);
          if (!currentSale.pickup_status || currentSale.pickup_status === 'waiting' || currentSale.pickup_status === 'pending') {
            await db.prepare("UPDATE sales SET pickup_status = 'waiting' WHERE id = ?").run(saleId);
          }
        }

        // Update customer total_spent and credit_balance
        const duesCustomerId = (order_type === 'delivery' && senderCustomerId) ? senderCustomerId : customer_id;
        if (duesCustomerId) {
          await db.prepare('UPDATE users SET total_spent = total_spent + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(grandTotal, duesCustomerId);
          // If not fully paid, add remaining to credit balance
          const unpaid = grandTotal - totalPaid;
          if (unpaid > 0 && affectsDues({ balance_open: balanceOpen ? 1 : 0 })) {
            await db.prepare('UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?').run(unpaid, duesCustomerId);
          }
        }

        // Return created sale along with assigned tasks
        const newSale = await db.prepare(`
          SELECT s.*, l.name as location_name, u.name as created_by_name
          FROM sales s
          LEFT JOIN locations l ON s.location_id = l.id
          LEFT JOIN users u ON s.created_by = u.id
          WHERE s.id = ?
        `).get(saleId);

        // Approve wiring (design doc §5): this UPDATE runs last, after
        // every other sale write in this handler has succeeded, so a
        // failure earlier means the request is never marked approved —
        // ordering-based safety, not a DB transaction rollback (this
        // route's db.transaction() is a plain pass-through with no
        // BEGIN/COMMIT — see CLAUDE.md's "two DB access layers" note).
        // The `status = 'pending'` guard makes a duplicate/retried
        // approve call a safe no-op that never overwrites an existing
        // created_sale_id.
        if (source_order_request_id) {
          await db.prepare(`
            UPDATE order_requests
            SET status = 'approved', created_sale_id = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'pending'
          `).run(saleId, req.user.id, source_order_request_id);
        }

        return { sale: newSale, assignedTaskIds };
      });

      let created;
      try {
        created = await createSale();
      } catch (e) {
        // Two first tries of one helper basket: the loser answers with the winner
        if (answerClientRefConflict(req, res, e)) return;
        throw e;
      }
      const { sale, assignedTaskIds: createdTaskIds } = created;
      
      if (createdTaskIds && createdTaskIds.length > 0 && req.body.assigned_to) {
        createNotification({
          userIds: req.body.assigned_to,
          title: 'New Tasks Assigned',
          body: `You've been assigned ${createdTaskIds.length} new task(s) for order ${sale.sale_number}`,
          type: 'production',
          data: { taskId: createdTaskIds[0], screen: 'ProductionQueue' },
        });
      }

      // Attach items & payments for response. ORDER BY id ASC matches insertion
      // order (processedItems is a 1:1, unreordered map of the request's items
      // array), so the client can pair request-array index i with sale.items[i].id
      // to attach per-item photos/voice notes right after creation.
      sale.items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id ASC').all(sale.id);
      sale.payments = db.prepare('SELECT * FROM payments WHERE sale_id = ?').all(sale.id);
      await signLineImages(await getAsyncDb(), req.user, sale.items, 'image_url');

      // Normalize date/time fields for consistent API output (uses shared normalizeDateFields from utils)

      normalizeDateFields(sale);
      sale.items = (sale.items || []).map(normalizeDateFields);
      sale.payments = (sale.payments || []).map(normalizeDateFields);
      if (sale.order_type === 'pre_order') {
        sale.pre_order = db.prepare('SELECT * FROM pre_orders WHERE sale_id = ?').get(sale.id);
      }

      // vendor_name is owner-only on read, even for the manager who just set it —
      // strip from the create response too, not just GET /, GET /:id.
      stripOwnerOnly(sale, req.user.role);

      res.status(201).json({ success: true, data: sale });

      // Fire notifications (non-blocking)
      if (source_order_request_id) settleAlerts({ requestId: source_order_request_id });
      alertNewOrder(sale, req.user.id);
      if (sale.customer_id) {
        createNotification({
          userIds: sale.customer_id,
          title: 'Order Placed',
          body: `Your order ${sale.sale_number} has been placed successfully! Total: ₹${(sale.grand_total || 0).toFixed(0)}`,
          type: 'order_status',
          data: { saleId: sale.id, screen: 'CustomerOrderDetail' },
        });
      }
    } catch (err) { next(err); }
  }
);

// ─── POST /api/sales/:id/payments ────────────────────────────
// Add additional payment to an existing sale (e.g. remaining balance)
router.post(
  '/:id/payments',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('payments').optional().isArray(),
    body('payments.*.method').optional().isIn(['cash', 'card', 'upi']),
    body('payments.*.amount').optional().isFloat({ min: 0.01 }),
    body('payments.*.reference_number').optional({ nullable: true }).trim(),
    body('method').optional().isIn(['cash', 'card', 'upi']),
    body('amount').optional().isFloat({ min: 0.01 }),
    body('reference_number').optional({ nullable: true }).trim(),
    body('write_off_amount').optional().isFloat({ min: 0.01 }),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
      if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });

      const { method, amount, reference_number, payments, write_off_amount } = req.body;
      const paymentList = payments || [];
      if (method && amount) {
        paymentList.push({ method, amount, reference_number });
      }

      if (paymentList.length === 0 && !write_off_amount) {
        return res.status(400).json({ success: false, message: 'No payments or write-off provided' });
      }

      if (paymentList.some((p) => p.method === 'cash') && !hasOpenRegister(db, sale.location_id)) {
        return res.status(400).json({ success: false, message: REGISTER_CLOSED_MESSAGE });
      }

      const tx = () => withMoneyTx(async (db) => {
        // Lock order: the sale row, then the open register.
        const locked = await db.prepare('SELECT id, grand_total FROM sales WHERE id = ? FOR UPDATE').get(sale.id);
        const register = paymentList.length > 0 ? await lockOpenRegister(db, sale.location_id) : null;
        if (paymentList.some((p) => p.method === 'cash') && !register) throw registerClosedError();
        // Never take more than is still due: extra money would leave the
        // customer's dues and the drawer out of step.
        const paidBefore = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total) || 0;
        // A write-off makes money due simply disappear, so it is capped: never
        // more than is still due, and staff only for small change.
        const woPaise = Math.round((Number(write_off_amount) || 0) * 100);
        const dueBeforeP = Math.round((Number(locked.grand_total) - paidBefore) * 100);
        if (woPaise > 0) {
          const woErr = writeOffError(req.user.role, woPaise, dueBeforeP);
          if (woErr) { const e = new Error(woErr); e.statusCode = woErr.startsWith('Only') ? 403 : 400; throw e; }
        }
        const dueNow = Math.round((Number(locked.grand_total) - paidBefore - (Number(write_off_amount) || 0)) * 100) / 100;
        const payingNow = Math.round(paymentList.reduce((t, p) => t + (Number(p.amount) || 0), 0) * 100) / 100;
        if (payingNow > Math.max(0, dueNow) + 0.009) {
          const e = new Error(dueNow > 0
            ? `That's more than the ₹${dueNow.toFixed(2)} still due on this order. Check the amount and try again.`
            : 'Nothing is due on this order any more. Refresh to see the latest.');
          e.statusCode = 400;
          throw e;
        }
        let totalAmountPaidNow = 0;
        for (const p of paymentList) {
          await db.prepare('INSERT INTO payments (sale_id, method, amount, reference_number, received_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(sale.id, p.method, p.amount, p.reference_number || null, req.user.id, nowLocal());
          totalAmountPaidNow += Number(p.amount);

          // Update the open register (locked above)
          if (register) {
            if (p.method === 'cash') {
              await db.prepare('UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ? WHERE id = ?').run(p.amount, p.amount, register.id);
            } else if (p.method === 'card') {
              await db.prepare('UPDATE cash_registers SET total_card_sales = total_card_sales + ? WHERE id = ?').run(p.amount, register.id);
            } else if (p.method === 'upi') {
              await db.prepare('UPDATE cash_registers SET total_upi_sales = total_upi_sales + ? WHERE id = ?').run(p.amount, register.id);
            }
          }
        }

        // Apply write_off_amount if provided
        if (write_off_amount > 0) {
          // Its own line, never a change to the bill (utils/write-off.js)
          await recordWriteOff(db, sale.id, write_off_amount, req.user.id);
          
          // Dues sit on the sender for a delivery (same rule as sale creation)
          const writeOffCustomerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
          if (writeOffCustomerId) {
            // An open-balance order never put the amount in dues
            await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?), total_spent = GREATEST(0, total_spent - ?) WHERE id = ?')
              .run(affectsDues(sale) ? write_off_amount : 0, write_off_amount, writeOffCustomerId);
          }
        }

        // Fetch updated sale grand total
        const updatedSale = await db.prepare('SELECT grand_total FROM sales WHERE id = ?').get(sale.id);

        // Recalculate payment status
        const totalPaid = (await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total;
        const roundedGrandTotal = Math.round(Number(updatedSale.grand_total || 0) * 100) / 100;
        const roundedTotalPaid = Math.round(Number(totalPaid || 0) * 100) / 100;
        let paymentStatus = 'pending';
        if (roundedTotalPaid >= roundedGrandTotal - 0.01) paymentStatus = 'paid';
        else if (roundedTotalPaid > 0) paymentStatus = 'partial';

        await db.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paymentStatus, sale.id);

        // Decrement customer credit balance for the payments made
        const duesCustomerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
        if (duesCustomerId && totalAmountPaidNow > 0 && affectsDues(sale)) {
          await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?) WHERE id = ?').run(totalAmountPaidNow, duesCustomerId);
        }

        if (sale.order_type === 'delivery' || sale.order_type === 'pre_order') {
          const newCodAmount = allowsCod(sale) ? Math.max(0, updatedSale.grand_total - totalPaid) : 0;
          const codStatus = newCodAmount > 0.01 ? 'pending' : 'collected';
          await db.prepare('UPDATE deliveries SET cod_amount = ?, cod_status = ? WHERE sale_id = ?').run(newCodAmount, codStatus, sale.id);
        }

        return { paymentStatus, totalPaid };
      });

      const { paymentStatus, totalPaid } = await tx();

      const allPayments = stripOwnerPayments(db.prepare('SELECT * FROM payments WHERE sale_id = ?').all(sale.id), req.user.role);
      res.status(201).json({ success: true, data: { payments: allPayments, payment_status: paymentStatus, total_paid: totalPaid } });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/sales/:id/cancel ───────────────────────────────
router.put(
  '/:id/cancel',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  async (req, res, next) => {
    try {
      const db = getDb();
      const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
      if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
      if (sale.status === 'cancelled') return res.status(400).json({ success: false, message: 'Sale already cancelled' });

      // A billed sale can only be cancelled once all that was paid on it has
      // been refunded (nothing paid: allowed). Old auto numbers do not lock.
      if (await isBillLocked(db, sale)) {
        return res.status(409).json({ success: false, message: BILLED_SALE_MESSAGE });
      }

      // A paid sale must be refunded, not silently cancelled. The old logic
      // here reversed cash_registers totals for whatever payments existed,
      // regardless of whether the sale was paid today or days ago — for a
      // past-day cash payment that's a phantom write against TODAY's
      // register (that cash was already counted/banked on a closed session
      // days ago; nothing physically moves today). POST /:id/refund already
      // gets this right (same-day vs past-day, and only touches the
      // register for refund_method='cash') — route through it instead of
      // duplicating that logic here with a bug.
      //
      // Block on UNREFUNDED balance, not on "a payment row exists" — a
      // payment row is never deleted by a refund (it's the audit trail),
      // so a plain paidCount>0 check would block cancel forever, even
      // right after the sale was fully refunded. Compare what was paid
      // against what's already been refunded instead.
      // Money actually taken: a write-off line was never received, so there
      // is nothing of it to give back (utils/write-off.js)
      const paymentTotal = Number(db.prepare(`SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ? AND method != 'write_off'`).get(sale.id).total);
      const refundTotal = Number(db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM refunds WHERE sale_id = ?').get(sale.id).total);
      const unrefundedBalance = paymentTotal - refundTotal;
      // Owner money still held: only the owner can give it back (Ruling 11)
      if (req.user.role !== 'owner' && ownerMoneyOn(db, sale.id) > 0.009) {
        return res.status(400).json({ success: false, message: OWNER_CANCEL_MESSAGE });
      }
      if (unrefundedBalance > 0.01) {
        return res.status(400).json({
          success: false,
          message: 'This sale has an unrefunded balance — refund it first, then cancel.',
        });
      }

      // A delivery actually out (assigned/picked_up/in_transit) must be
      // cancelled first — this route never touches the deliveries table, so
      // cancelling the sale underneath an active delivery previously left
      // the rider still "out" with an order the shop now considers
      // cancelled, with no signal to them at all (found live during the
      // 2026-09-04 order-flow audit). Keyed on the delivery's own status,
      // not order_type, matching this file's existing "data, not order_type"
      // idiom (see the completed-transition delivery guard below). 'pending'
      // and 'failed' are excluded — nobody is physically holding the order
      // in either state, so there's nothing to warn a rider about.
      const activeDelivery = db.prepare("SELECT id, status FROM deliveries WHERE sale_id = ? AND status IN ('assigned', 'picked_up', 'in_transit')").get(sale.id);
      if (activeDelivery) {
        return res.status(400).json({
          success: false,
          message: 'This order has an active delivery — cancel the delivery first, then cancel the order.',
        });
      }

      const cancelTx = () => withMoneyTx(async (db) => {
        // Re-check under the sale row lock: a payment or a second cancel
        // arriving at the same moment must not slip past the checks above.
        const lockedSale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(sale.id);
        if (!lockedSale || lockedSale.status === 'cancelled') {
          const e = new Error('Sale already cancelled'); e.statusCode = 400; throw e;
        }
        // paidNow (write-off lines too) settles dues in the reversal below;
        // only money actually taken has to be refunded first
        const paidNow = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total);
        const takenNow = Number((await db.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ? AND method != 'write_off'").get(sale.id)).total);
        const refundedNow = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM refunds WHERE sale_id = ?').get(sale.id)).total);
        if (req.user.role !== 'owner' && await ownerMoneyOn(db, sale.id) > 0.009) {
          const e = new Error(OWNER_CANCEL_MESSAGE); e.statusCode = 400; throw e;
        }
        if (takenNow - refundedNow > 0.01) {
          const e = new Error('This sale has an unrefunded balance — refund it first, then cancel.'); e.statusCode = 400; throw e;
        }
        await db.prepare("UPDATE sales SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);

        await reverseSaleEffects(db, lockedSale, { paymentTotal: paidNow, userId: req.user.id });

        // Cascade to any deliveries row still sitting 'pending' or 'failed'
        // for this sale — the guard above already blocked cancel outright
        // for an ACTIVE delivery (assigned/picked_up/in_transit), but
        // 'pending'/'failed' were deliberately let through (nobody is
        // physically holding the order, so no rider needs a warning). That
        // reasoning only covered whether a rider needs telling — it left the
        // deliveries row itself orphaned, still 'pending'/'failed' forever,
        // decoupled from the sale now being cancelled. Downstream this kept
        // showing up in DeliveriesScreen and, worse, let staff still tap
        // "Assign Partner" (DeliveryDetailScreen gates purely on
        // delivery.status === 'pending') and send a real rider after a
        // cancelled order. Same three fields PUT /deliveries/:id/cancel sets
        // — deliberately NOT its stock-return loop over completed
        // production tasks, since this transaction already ran its own
        // stock-return loop over sale_items above; re-running that one too
        // would double-credit stock for any item where both happen to be true.
        await db.prepare(`
          UPDATE deliveries SET status = 'cancelled', failure_reason = 'Order cancelled', updated_at = CURRENT_TIMESTAMP
          WHERE sale_id = ? AND status IN ('pending', 'failed')
        `).run(req.params.id);
      });
      await cancelTx();

      res.json({ success: true, message: 'Sale cancelled and stock handled' });
      settleAlerts({ saleId: sale.id });
    } catch (err) { next(err); }
  }
);

// Plain-language names for deliveries.status, for messages a counter staff
// member reads. Never interpolate the raw enum into a staff-facing string —
// "still 'in_transit'" is developer output, not an instruction. 'delivered'
// and 'cancelled' are absent on purpose: neither ever blocks anything, so
// neither is ever rendered here. 'failed' and 'pending' are handled by their
// own branches below because their next step is different: the generic
// sentence this map feeds ends in "Mark the delivery as delivered first",
// which is a dead end from either of those two — from 'pending' nobody is
// carrying the order yet, so a rider has to be assigned before it can be
// delivered at all. Unknown/new values fall back to a safe generic rather
// than leaking the enum.
const DELIVERY_STAGE_WORDS = {
  assigned: 'assigned to a rider',
  picked_up: 'with the rider',
  in_transit: 'on the way',
};

// ─── PUT /api/sales/:id/status ───────────────────────────────
// Order lifecycle: pending → preparing → ready → completed
// 'ready' is only allowed when ALL production tasks for this sale are completed/cancelled.
// 'completed' is only allowed when status is 'ready'.
router.put(
  '/:id/status',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('status').isIn(['pending', 'preparing', 'ready', 'completed']).withMessage('Invalid status'),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
      if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
      if (sale.status === 'cancelled') return res.status(400).json({ success: false, message: 'Cannot update cancelled order' });

      const { status } = req.body;
      const validTransitions = {
        pending: ['preparing', 'cancelled'],
        // 'confirmed' is pending-equivalent (written by PUT
        // /deliveries/:id/reattempt, allowed by the sales status CHECK,
        // counted as new work by production.js) but had no entry here, so a
        // confirmed order could not be advanced at all — every transition
        // 400'd with "Cannot transition from confirmed to ...". Added
        // 2026-09-01 alongside making computeOrderStage() treat 'confirmed'
        // as 'new'; without it the "Start Preparing" one-tap that stage now
        // offers would be a guaranteed dead end.
        confirmed: ['preparing', 'cancelled'],
        preparing: ['ready', 'cancelled'],
        ready: ['completed', 'cancelled'],
        completed: [],
      };

      const allowed = validTransitions[sale.status] || [];
      if (!allowed.includes(status)) {
        return res.status(400).json({ success: false, message: `Cannot transition from ${sale.status} to ${status}` });
      }

      // Optional: assign whoever will prepare this, in the same request that
      // starts preparation. Mirrors the permission line production.js already
      // draws — /tasks/:id/pick is open to everyone (self only), while
      // /tasks/:id/assign is owner/manager/counter_staff (anyone). Assigning
      // yourself is therefore allowed for every role that may set status;
      // assigning someone else is not.
      // Validated here, ahead of every write in this handler (the manager
      // override below already touches production_tasks), so a rejected
      // assignment cannot leave the order half-advanced.
      const assignedTo = req.body.assigned_to != null ? parseInt(req.body.assigned_to, 10) : null;
      if (assignedTo != null) {
        if (Number.isNaN(assignedTo)) {
          return res.status(400).json({ success: false, message: 'Could not tell who to assign this to. Please pick a person and try again.' });
        }
        const assigningSomeoneElse = assignedTo !== req.user.id;
        if (assigningSomeoneElse && !['owner', 'manager', 'counter_staff'].includes(req.user.role)) {
          return res.status(403).json({ success: false, message: 'You can take this on yourself, but only a manager or counter staff can hand it to someone else.' });
        }
        // Mirrors the target check PUT /production/tasks/:id/assign already
        // makes, same role list verbatim, so this path cannot record an
        // assignee that route would have refused: a deleted or made-up id, a
        // customer, a delivery partner. That route neither location-scopes nor
        // checks is_active, so neither does this — being stricter here than the
        // route we mirror would make the same assignment succeed through one
        // endpoint and fail through the other, for no stated reason.
        //
        // Note the pickers DO filter is_active = 1 (GET
        // /production/assignable-staff, production.js; GET /auth/staff-roster,
        // auth.js), so in practice a deactivated person is not offered to
        // anyone and this gap is unreachable from the UI. That makes adding the
        // check cheap AND low-value; it is deferred on the consistency argument
        // above, not on any claim that the pickers would surface such a person.
        // Runs ahead of every write, like the two checks above it.
        const assignee = db.prepare(
          "SELECT id FROM users WHERE id = ? AND role IN ('employee','counter_staff','florist_staff','manager','owner')"
        ).get(assignedTo);
        if (!assignee) {
          return res.status(400).json({ success: false, message: 'That person cannot be given prep work. Please pick someone from the staff list.' });
        }
      }

      // ── Manager Override Auto-Complete for Pickup and Delivery Orders ──
      const overrideSetting = db.prepare("SELECT value FROM settings WHERE key = 'pref_manager_override'").get();
      const managerOverrideOn = overrideSetting && overrideSetting.value === '1';

      if (managerOverrideOn && (sale.order_type === 'pickup' || sale.order_type === 'delivery')) {
        if (status === 'preparing') {
          // 'in_progress' has no material-deduction side effect in the real
          // /tasks/:id/start endpoint either — this is just a status label,
          // safe to flip directly.
          db.prepare("UPDATE production_tasks SET status = 'in_progress', picked_by = COALESCE(picked_by, ?), updated_at = CURRENT_TIMESTAMP WHERE sale_id = ? AND status IN ('pending', 'assigned')").run(req.user.id, sale.id);
        } else if (status === 'ready') {
          // Used to directly flip production_tasks.status = 'completed'
          // here, bypassing the real completion logic entirely — no
          // material deduction, no production log, and stock_deducted got
          // set to 1 further down regardless, falsely claiming inventory
          // was handled. This "manager override" is meant to save staff
          // the per-item pick/start/complete dance when they're confident
          // the order is actually done, not to skip inventory accounting —
          // run the same real logic /tasks/:id/complete uses, for every
          // task still open, in one transaction (found live, 2026-09-01;
          // the Dashboard's own "Mark Ready" quick action made this
          // shortcut more reachable without knowing what it was skipping).
          const incompleteTasks = db.prepare(
            "SELECT * FROM production_tasks WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')"
          ).all(sale.id);
          if (incompleteTasks.length > 0) {
            const bulkCompleteTx = db.transaction(() => {
              for (const t of incompleteTasks) {
                completeProductionTaskCore(db, t, req.user.id);
              }
            });
            bulkCompleteTx();
          }
        }
      }

      // ── Enforce production task completion before marking 'ready' ──
      if (status === 'ready') {
        const pendingTasks = db.prepare(
          "SELECT COUNT(*) as cnt FROM production_tasks WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')"
        ).get(sale.id);
        if (pendingTasks.cnt > 0) {
          return res.status(400).json({
            success: false,
            message: `Cannot mark as ready — ${pendingTasks.cnt} production task(s) still pending. Complete all tasks first.`,
          });
        }
      }

      // ── Enforce delivery completion before marking order 'completed' ──
      // Keyed on "does this sale have a delivery row", NOT on order_type: a
      // pre_order fulfilled by delivery bypassed this guard entirely and could
      // be one-tap completed with a rider still holding the flowers
      // (2026-09-02). order_type === 'delivery' is a subset of that condition,
      // so this is strictly wider than what it replaces.
      if (status === 'completed') {
        const delivery = db.prepare("SELECT status FROM deliveries WHERE sale_id = ? LIMIT 1").get(sale.id);
        if (delivery && !['delivered', 'cancelled'].includes(delivery.status)) {
          // A failed delivery CANNOT be marked delivered — PUT
          // /deliveries/:id/deliver only accepts 'picked_up'/'in_transit'
          // (deliveries.js). Its real recoveries are reattempt or cancel, so
          // it gets its own sentence; telling staff to "mark it delivered"
          // would send them at an action the API refuses.
          if (delivery.status === 'failed') {
            return res.status(400).json({
              success: false,
              message: "Cannot complete — this order's delivery did not go through. Send it out again, or cancel the delivery, then complete the order.",
            });
          }
          // 'pending' means nobody is carrying this order yet, so the generic
          // sentence below ("Mark the delivery as delivered first") pointed
          // staff at an action the API refuses from this state — PUT
          // /deliveries/:id/deliver only accepts 'picked_up'/'in_transit'. Its
          // real next step is to give the delivery to a rider, so it gets its
          // own sentence, the same way 'failed' does.
          if (delivery.status === 'pending') {
            return res.status(400).json({
              success: false,
              message: "Cannot complete — this order's delivery is not assigned to a rider yet. Assign a rider first, then complete the order once it has been delivered.",
            });
          }
          return res.status(400).json({
            success: false,
            message: `Cannot complete — this order's delivery is ${DELIVERY_STAGE_WORDS[delivery.status] || 'not finished yet'}. Mark the delivery as delivered first.`,
          });
        }
      }

      // ── Enforce payment before marking a non-delivery order 'completed' ──
      // Was `order_type === 'pickup'`, so a pre_order fulfilled by pickup could
      // be completed with money still owed (2026-09-02). Deliveries are excluded
      // because COD is collected by the rider at the door and reconciled through
      // settlements — a delivery legitimately completes with balance outstanding.
      if (status === 'completed' && sale.order_type !== 'delivery') {
        const totalPaid = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id).total;
        const balanceDue = sale.grand_total - totalPaid;
        if (balanceDue > 0.01 && !sale.is_credit_sale && !(Number(sale.balance_open) === 1 && sale.owner_paid_claim_at)) {
          return res.status(400).json({
            success: false,
            message: `Cannot complete — ₹${balanceDue.toFixed(2)} is still due. Please collect payment first.`,
          });
        }
      }

      db.prepare('UPDATE sales SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, sale.id);

      // A sale has one production task per line item, so assigning "the order"
      // means assigning its tasks. `assigned_to IS NULL` is the real guard —
      // never take work off someone who already holds it.
      //
      // 'in_progress' is in that status list because of `pref_manager_override`:
      // when that pref is on (it is, in the live shop), the override block ABOVE
      // has already flipped this sale's pending tasks to 'in_progress' before we
      // reach here, but only for pickup/delivery orders. Matching 'pending'
      // alone therefore assigned nobody on exactly those orders and still
      // returned 200 — a silent no-op, found live 2026-09-02. Do NOT "simplify"
      // this back to status = 'pending'; that restores the bug invisibly.
      //
      // The CASE keeps the promotion one-way. A task someone is already working
      // on gets its owner recorded without being dragged backwards to
      // 'assigned' — we are naming who owns it, not restarting it.
      if (assignedTo != null && status === 'preparing') {
        db.prepare(
          "UPDATE production_tasks SET assigned_to = ?, status = CASE WHEN status = 'pending' THEN 'assigned' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE sale_id = ? AND assigned_to IS NULL AND status IN ('pending', 'in_progress')"
        ).run(assignedTo, sale.id);
      }

      // If marking ready, also update stock_deducted flag
      if (status === 'ready') {
        db.prepare('UPDATE sales SET stock_deducted = 1 WHERE id = ?').run(sale.id);
        // Update pickup_status for pickup orders
        if (sale.order_type === 'pickup') {
          db.prepare("UPDATE sales SET pickup_status = 'ready_for_pickup' WHERE id = ?").run(sale.id);
        }
      }

      // If marking completed for pickup orders, update pickup_status
      if (status === 'completed' && sale.order_type === 'pickup') {
        db.prepare("UPDATE sales SET pickup_status = 'picked_up' WHERE id = ?").run(sale.id);
      }

      // Auto-cancel any remaining production tasks when order is completed
      if (status === 'completed') {
        db.prepare("UPDATE production_tasks SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')").run(sale.id);
      }

      const updated = db.prepare('SELECT * FROM sales WHERE id = ?').get(sale.id);
      stripOwnerOnly(updated, req.user.role);
      res.json({ success: true, data: updated });

      settleAlerts({ saleId: sale.id });

      // Notify customer on status change
      if (sale.customer_id && (status === 'ready' || status === 'completed')) {
        const statusLabel = status === 'ready' ? 'Ready' : 'Completed';
        createNotification({
          userIds: sale.customer_id,
          title: `Order ${statusLabel}`,
          body: `Your order ${sale.sale_number} is now ${statusLabel.toLowerCase()}${status === 'ready' && sale.order_type === 'pickup' ? '. You can pick it up now!' : '.'}`,
          type: 'order_status',
          data: { saleId: sale.id, screen: 'CustomerOrderDetail' },
        });
      }
    } catch (err) { next(err); }
  }
);

// ─── POST /api/sales/:id/fulfill-from-stock ──────────────────
// Manually fulfill a sale item from product_stock (lazy deduction).
// Deducts ready stock, marks item as from_product_stock, cancels/reduces production task.
// If ALL items are fulfilled → sale status becomes 'ready'.
router.post(
  '/:id/fulfill-from-stock',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('sale_item_id').isInt({ min: 1 }).withMessage('sale_item_id is required'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
      if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
      if (sale.status === 'cancelled' || sale.status === 'completed') {
        return res.status(400).json({ success: false, message: `Cannot fulfill items for ${sale.status} orders` });
      }

      const { sale_item_id } = req.body;
      const item = db.prepare('SELECT * FROM sale_items WHERE id = ? AND sale_id = ?').get(sale_item_id, sale.id);
      if (!item) return res.status(404).json({ success: false, message: 'Sale item not found' });
      if (!item.product_id) return res.status(400).json({ success: false, message: 'Only product items can be fulfilled from stock' });
      if (item.from_product_stock) return res.status(400).json({ success: false, message: 'Item already fulfilled from stock' });

      // Check available stock
      const stock = db.prepare('SELECT quantity FROM product_stock WHERE product_id = ? AND location_id = ?').get(item.product_id, sale.location_id);
      const available = stock ? stock.quantity : 0;
      if (available < item.quantity) {
        return res.status(400).json({
          success: false,
          message: `Insufficient stock. Available: ${available}, Required: ${item.quantity}`,
        });
      }

      const fulfillTx = db.transaction(() => {
        // Deduct from product_stock
        db.prepare('UPDATE product_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND location_id = ?')
          .run(item.quantity, item.product_id, sale.location_id);

        // Mark item as fulfilled from stock
        db.prepare('UPDATE sale_items SET from_product_stock = 1, materials_deducted = 1 WHERE id = ?').run(item.id);

        // Cancel/complete the production task for this item
        const task = db.prepare("SELECT id FROM production_tasks WHERE sale_item_id = ? AND status NOT IN ('completed', 'cancelled')").get(item.id);
        if (task) {
          db.prepare("UPDATE production_tasks SET status = 'cancelled', notes = 'Fulfilled from stock', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(task.id);
        }

        // Check if ALL product items are now fulfilled
        const unfulfilled = db.prepare(
          "SELECT COUNT(*) as cnt FROM sale_items WHERE sale_id = ? AND product_id IS NOT NULL AND from_product_stock = 0"
        ).get(sale.id);

        // Also check if there are remaining pending production tasks
        const pendingTasks = db.prepare(
          "SELECT COUNT(*) as cnt FROM production_tasks WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')"
        ).get(sale.id);

        if (unfulfilled.cnt === 0 && pendingTasks.cnt === 0) {
          // All items fulfilled → mark as ready
          db.prepare("UPDATE sales SET status = 'ready', stock_deducted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(sale.id);
          if (sale.order_type === 'pickup') {
            db.prepare("UPDATE sales SET pickup_status = 'ready_for_pickup' WHERE id = ?").run(sale.id);
          }
        }
      });
      fulfillTx();

      const updated = db.prepare('SELECT * FROM sales WHERE id = ?').get(sale.id);
      updated.items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(sale.id);
      await signLineImages(await getAsyncDb(), req.user, updated.items, 'image_url');
      stripOwnerOnly(updated, req.user.role);
      res.json({ success: true, message: 'Item fulfilled from stock', data: updated });
      settleAlerts({ saleId: sale.id });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/sales/:id/convert-type ─────────────────────────
// Convert between pickup ↔ delivery. Optionally add delivery charges & address.
router.put(
  '/:id/convert-type',
  authenticate,
  authorize('owner', 'manager'),
  [
    body('new_order_type').isIn(['pickup', 'delivery']).withMessage('Must be pickup or delivery'),
    body('delivery_address').optional({ nullable: true }).trim(),
    body('delivery_charges').optional().isFloat({ min: 0 }),
    body('sender_name').optional({ nullable: true }).trim(),
    body('sender_phone').optional({ nullable: true }).trim(),
    body('receiver_name').optional({ nullable: true }).trim(),
    body('receiver_phone').optional({ nullable: true }).trim(),
    body('sender_same_as_receiver').optional().isBoolean().toBoolean(),
    body('sender_address').optional({ nullable: true }).trim(),
    body('sender_address_label').optional({ nullable: true }).trim(),
    body('receiver_address_label').optional({ nullable: true }).trim(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
      if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
      if (sale.status === 'cancelled') return res.status(400).json({ success: false, message: 'Cannot convert cancelled order' });
      // Fixed (root-caused live, 2026-09-12): converting an already-completed
      // pickup order to delivery created a fresh `deliveries` row (defaulting
      // to status='pending', no rider assigned) but never touched
      // sales.status, which stayed 'completed' from the original pickup
      // fulfillment. computeOrderStage()'s delivery branch trusts
      // sale.status === 'completed' as a "Delivered" signal — so the order
      // displayed "Delivered" everywhere while its own newly-created delivery
      // sat at raw status 'pending' (never dispatched), a direct contradiction
      // found live on a real order. Converting a finished order doesn't match
      // any real workflow either way, so this is blocked outright rather than
      // trying to "fix" it by resetting status — matches the cancelled-order
      // guard right above.
      if (sale.status === 'completed') return res.status(400).json({ success: false, message: 'Cannot convert a completed order.' });
      // A billed sale keeps its delivery charge and total: refund it instead
      if (await isBillLocked(db, sale)) return res.status(409).json({ success: false, message: BILLED_SALE_MESSAGE });
      if (sale.order_type !== 'pickup' && sale.order_type !== 'delivery') {
        return res.status(400).json({ success: false, message: 'Can only convert between pickup and delivery' });
      }
      if (sale.order_type === req.body.new_order_type) {
        return res.status(400).json({ success: false, message: `Order is already ${sale.order_type}` });
      }

      const {
        new_order_type, delivery_address, delivery_charges,
        sender_name, sender_phone, receiver_name, receiver_phone,
        sender_same_as_receiver, sender_address, sender_address_label, receiver_address_label,
      } = req.body;

      if (new_order_type === 'delivery' && !delivery_address && !sale.delivery_address) {
        return res.status(400).json({ success: false, message: 'Delivery address is required when converting to delivery' });
      }

      const convertTx = () => withMoneyTx(async (db) => {
        // Lock the sale and work from its current row
        const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(req.params.id);
        const addr = delivery_address || sale.delivery_address || '';
        const charges = delivery_charges != null ? delivery_charges : 0;
        const senderNameFinal = sender_name || sale.sender_name || sale.customer_name || '';
        const senderPhoneFinal = sender_phone || sale.sender_phone || sale.customer_phone || '';
        const senderExplicit = !!(sender_name || sender_phone);

        let senderSame = sender_same_as_receiver === true;
        let receiverNameFinal = receiver_name || sale.receiver_name || '';
        let receiverPhoneFinal = receiver_phone || sale.receiver_phone || '';
        if (senderSame || (!receiverNameFinal && !receiverPhoneFinal)) {
          senderSame = true;
          receiverNameFinal = senderNameFinal;
          receiverPhoneFinal = senderPhoneFinal;
        }

        const senderCustomerId = await resolveOrCreateCustomer(db, {
          customerId: senderExplicit
            ? null
            : (sale.sender_customer_id || sale.customer_id || null),
          name: senderNameFinal,
          phone: senderPhoneFinal,
        });
        const receiverCustomerId = senderSame
          ? senderCustomerId
          : await resolveOrCreateCustomer(db, {
            customerId: sale.receiver_customer_id || null,
            name: receiverNameFinal,
            phone: receiverPhoneFinal,
          });

        // Update order type. The total changes by the delivery charge, so the
        // dues and total spent move with it (same rule as a new sale: dues
        // hold the unpaid part, on the sender for a delivery).
        // A GST sale works its whole bill out again (GST inside the delivery
        // charge, round-off); an older sale moves by the charge only
        const convertPlan = await planBill(db, sale.id, { deliveryCharges: Number(charges) || 0 });
        const newGrandTotal = convertPlan
          ? convertPlan.grandTotal
          : Math.round((Number(sale.grand_total) - (Number(sale.delivery_charges) || 0) + Number(charges)) * 100) / 100;
        const paidSoFar = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total) || 0;
        const refundedSoFar = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM refunds WHERE sale_id = ?').get(sale.id)).total) || 0;
        if (refundedSoFar === 0 && paidSoFar - newGrandTotal > 0.009) {
          const e = new Error(`This order is already paid ₹${paidSoFar.toFixed(2)}, more than the new total of ₹${newGrandTotal.toFixed(2)}. Keep the delivery charge, or refund the difference first.`);
          e.statusCode = 400;
          throw e;
        }
        const duesBefore = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
        const newCustomerId = sale.customer_id || senderCustomerId || null;
        const duesAfter = (new_order_type === 'delivery' && senderCustomerId) ? senderCustomerId : newCustomerId;
        const unpaidBefore = Math.max(0, Number(sale.grand_total) - paidSoFar);
        const unpaidAfter = Math.max(0, newGrandTotal - paidSoFar);
        // An open-balance order keeps its unpaid part out of dues (utils/open-balance.js)
        const duesOn = affectsDues(sale);
        if (duesBefore) {
          await db.prepare('UPDATE users SET total_spent = GREATEST(0, total_spent - ?), credit_balance = GREATEST(0, credit_balance - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(Number(sale.grand_total) || 0, duesOn ? unpaidBefore : 0, duesBefore);
        }
        if (duesAfter) {
          await db.prepare('UPDATE users SET total_spent = total_spent + ?, credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(newGrandTotal, duesOn ? unpaidAfter : 0, duesAfter);
        }
        await db.prepare(`
          UPDATE sales
          SET order_type = ?,
              delivery_address = ?,
              delivery_charges = ?,
              grand_total = ?,
              customer_id = ?,
              customer_name = ?,
              customer_phone = ?,
              sender_customer_id = ?,
              receiver_customer_id = ?,
              sender_same_as_receiver = ?,
              sender_name = ?,
              sender_phone = ?,
              receiver_name = ?,
              receiver_phone = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          new_order_type,
          new_order_type === 'delivery' ? addr : sale.delivery_address,
          charges,
          newGrandTotal,
          sale.customer_id || senderCustomerId || null,
          sale.customer_name || senderNameFinal || null,
          sale.customer_phone || senderPhoneFinal || null,
          senderCustomerId || null,
          receiverCustomerId || null,
          senderSame ? 1 : 0,
          senderNameFinal || '',
          senderPhoneFinal || '',
          receiverNameFinal || '',
          receiverPhoneFinal || '',
          sale.id
        );
        // GST sale: save the rest of the new bill (delivery GST, round-off)
        if (convertPlan) await writeBill(db, convertPlan);

        if (new_order_type === 'delivery') {
          // Pickup → Delivery: clear pickup_status, create delivery record
          await db.prepare("UPDATE sales SET pickup_status = NULL, picked_up_at = NULL WHERE id = ?").run(sale.id);

          // Check if delivery record already exists
          const existingDelivery = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(sale.id);
          if (!existingDelivery) {
            const totalPaid = (await db.prepare('SELECT COALESCE(SUM(amount),0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total;
            // Only an open-balance order skips COD here; a credit sale keeps
            // its old behaviour on this path (controller ruling 8)
            const codAmount = affectsDues(sale) ? Math.max(0, newGrandTotal - totalPaid) : 0;
            await db.prepare(`
              INSERT INTO deliveries (sale_id, location_id, delivery_address, customer_name, customer_phone,
                scheduled_date, scheduled_time, cod_amount, cod_status, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(sale.id, sale.location_id, addr,
              receiverNameFinal || senderNameFinal || sale.customer_name || null,
              receiverPhoneFinal || senderPhoneFinal || sale.customer_phone || null,
              sale.scheduled_date || null, sale.scheduled_time || null,
              codAmount, codAmount > 0 ? 'pending' : 'collected', nowLocal());
          } else {
            // Update existing delivery record, and its COD to the new balance
            await db.prepare('UPDATE deliveries SET delivery_address = ?, customer_name = ?, customer_phone = ?, updated_at = CURRENT_TIMESTAMP WHERE sale_id = ?')
              .run(addr, receiverNameFinal || senderNameFinal || sale.customer_name || null, receiverPhoneFinal || senderPhoneFinal || sale.customer_phone || null, sale.id);
            const codNow = allowsCod(sale) ? unpaidAfter : 0;
            await db.prepare("UPDATE deliveries SET cod_amount = ?, cod_status = ? WHERE sale_id = ? AND status NOT IN ('delivered', 'cancelled')")
              .run(codNow, codNow > 0.01 ? 'pending' : 'collected', sale.id);
          }

          if (receiverCustomerId && addr) {
            await saveCustomerAddress(db, {
              customerId: receiverCustomerId,
              address: addr,
              label: receiver_address_label,
              customerName: receiverNameFinal,
              fallbackLabel: 'Receiver Address',
            });
          }
          if (senderCustomerId && senderSame && addr) {
            await saveCustomerAddress(db, {
              customerId: senderCustomerId,
              address: addr,
              label: sender_address_label,
              customerName: senderNameFinal,
              fallbackLabel: 'Self Receive',
            });
          }
          if (senderCustomerId && sender_address) {
            await saveCustomerAddress(db, {
              customerId: senderCustomerId,
              address: sender_address,
              label: sender_address_label,
              customerName: senderNameFinal,
              fallbackLabel: 'Sender Address',
            });
          }
        } else {
          // Delivery → Pickup: set pickup_status, cancel pending delivery
          let pickupStatus = 'waiting';
          if (sale.status === 'ready') pickupStatus = 'ready_for_pickup';
          else if (sale.status === 'completed') pickupStatus = 'picked_up';
          await db.prepare("UPDATE sales SET pickup_status = ? WHERE id = ?").run(pickupStatus, sale.id);

          // Cancel any pending/assigned delivery
          const delivery = await db.prepare("SELECT id, status FROM deliveries WHERE sale_id = ?").get(sale.id);
          if (delivery && !['delivered', 'cancelled'].includes(delivery.status)) {
            await db.prepare("UPDATE deliveries SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(delivery.id);
          }
        }
      });
      await convertTx();

      // Return updated sale with delivery/items
      const updated = db.prepare(`
        SELECT s.*, l.name as location_name FROM sales s
        LEFT JOIN locations l ON s.location_id = l.id WHERE s.id = ?
      `).get(sale.id);
      updated.items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(sale.id);
      await signLineImages(await getAsyncDb(), req.user, updated.items, 'image_url');
      const delivery = db.prepare('SELECT * FROM deliveries WHERE sale_id = ?').get(sale.id);
      if (delivery) updated.delivery = delivery;
      stripOwnerOnly(updated, req.user.role);
      res.json({ success: true, message: `Order converted to ${new_order_type}`, data: updated });
      settleAlerts({ saleId: sale.id });
    } catch (err) { next(err); }
  }
);

// ═══════════════════════════════════════════════════════════════
// REFUNDS
// ═══════════════════════════════════════════════════════════════

// ─── POST /api/sales/:id/refund ──────────────────────────────
router.post(
  '/:id/refund',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  [
    body('amount').isFloat({ min: 0.01 }),
    body('reason').trim().notEmpty().withMessage('Reason is required'),
    body('refund_method').isIn(['cash', 'card', 'upi', 'store_credit']),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
      if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });

      const { amount, reason, refund_method } = req.body;
      // One refund per sale, except that the owner may then give back owner
      // money still held (after staff refunded the register part, so the
      // order can still be cancelled). That follow-up is all owner money.
      const existing = db.prepare('SELECT id FROM refunds WHERE sale_id = ?').get(req.params.id);
      const isFollowUp = !!existing;
      if (existing && req.user.role !== 'owner') return res.status(409).json({ success: false, message: 'Refund already exists for this sale' });
      if (existing) {
        const left = ownerMoneyOn(db, req.params.id);
        if (Number(amount) > left + 0.009) {
          return res.status(409).json({ success: false, message: left > 0.009 ? ownerLeftMessage(left) : 'Refund already exists for this sale' });
        }
      }
      // Capped against what was actually PAID, not the sale's grand_total —
      // those two only match on a fully-paid sale. A sale paid ₹100 of ₹300
      // could previously be "refunded" ₹300, pulling ₹200 more out of
      // expected_cash than that drawer ever actually held for this sale
      // (found live during the 2026-09-04 order-flow audit). A second refund
      // is only ever owner money still held (capped above), so paymentTotal
      // stays the outer ceiling.
      // A write-off line is not money taken, so it can never be refunded
      const paymentTotal = Number(db.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ? AND method != 'write_off'").get(req.params.id).total);
      if (Number(amount) > paymentTotal) {
        return res.status(400).json({ success: false, message: `Refund amount cannot exceed what was actually paid (₹${paymentTotal.toFixed(2)}).` });
      }
      // Owner money (an owner advance or an order-book payment) never went
      // into the drawer, so only the owner can give it back (Ruling 11).
      // Everyone else is capped at the register money.
      const ownerMoney = ownerMoneyOn(db, req.params.id);
      if (req.user.role !== 'owner' && ownerMoney > 0.009 && Number(amount) > round2(paymentTotal - ownerMoney) + 0.009) {
        return res.status(400).json({ success: false, message: OWNER_REFUND_MESSAGE });
      }
      // The owner gives back owner money first; the rest is register money.
      const ownerPart = isFollowUp ? round2(Number(amount))
        : (req.user.role === 'owner' ? round2(Math.min(Number(amount), ownerMoney)) : 0);
      const registerPart = round2(Number(amount) - ownerPart);

      // Enforce refund limit for managers and counter staff (same cap —
      // counter_staff granted refund/cancel access 2026-08-31, reusing this
      // existing limit rather than inventing a separate one).
      if (req.user.role === 'manager' || req.user.role === 'counter_staff') {
        const refundLimit = parseFloat(
          (db.prepare("SELECT value FROM settings WHERE key = 'refund_manager_limit'").get() || {}).value || '10000'
        );
        if (amount > refundLimit) {
          return res.status(403).json({
            success: false,
            message: `Refund of ₹${amount} exceeds the limit (₹${refundLimit}). Only an owner can approve this refund.`,
          });
        }
      }

      // A cash refund always touches today's register directly — both the
      // same-day and past-day branches below (a past-day refund is real
      // cash leaving TODAY's drawer, logged as an expense instead of a
      // same-day refund line, but it's still today's physical cash).
      const drawerCash = refund_method === 'cash' && registerPart > 0.009;
      if (drawerCash && !hasOpenRegister(db, sale.location_id)) {
        return res.status(400).json({ success: false, message: REGISTER_CLOSED_MESSAGE });
      }

      // One transaction. Lock order: the sale row, then the open register.
      await withMoneyTx(async (db) => {
        await db.prepare('SELECT id FROM sales WHERE id = ? FOR UPDATE').get(req.params.id);
        // Re-checked under the lock, so two taps can't refund twice and the
        // owner share can't be given back twice
        const hasRefund = !!(await db.prepare('SELECT id FROM refunds WHERE sale_id = ?').get(req.params.id));
        const ownerNow = await ownerMoneyOn(db, req.params.id);
        if (hasRefund && !isFollowUp) {
          const e = new Error('Refund already exists for this sale'); e.statusCode = 409; throw e;
        }
        if (hasRefund && Number(amount) > ownerNow + 0.009) {
          const e = new Error(ownerNow > 0.009 ? ownerLeftMessage(ownerNow) : 'Refund already exists for this sale'); e.statusCode = 409; throw e;
        }
        if (ownerPart > ownerNow + 0.009
          || (req.user.role !== 'owner' && Number(amount) > round2(paymentTotal - ownerNow) + 0.009)) {
          const e = new Error('This order changed in the meantime. Refresh and try again.'); e.statusCode = 409; throw e;
        }
        const register = drawerCash ? await lockOpenRegister(db, sale.location_id) : null;
        if (drawerCash && !register) throw registerClosedError();

        // A refund on a sale that has a bill gets a credit note number (new
        // bill series, old bills too; taken in this transaction so a failed
        // refund never uses one up). An unbilled sale gets none.
        // Dated today, so not while this month is locked
        if (sale.invoice_number) await assertMonthOpen(db, sale.location_id, localToday());
        const creditNote = sale.invoice_number ? await nextInvoiceNumber(db, sale.location_id, 'credit_note', localToday(), { series: 'bill' }) : null;
        await db.prepare(
          `INSERT INTO refunds (sale_id, amount, reason, status, requested_by, approved_by, refund_method, credit_note_number, owner_amount)
           VALUES (?, ?, ?, 'processed', ?, ?, ?, ?, ?)`
        ).run(req.params.id, amount, reason, req.user.id, req.user.id, refund_method, creditNote ? creditNote.number : null, ownerPart > 0 ? ownerPart : null);

        await db.prepare("UPDATE sales SET payment_status = 'refunded', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);

        // Money given back is no longer money spent: lower the customer's
        // total_spent by it (dues customer, as at creation). Cancelling the
        // sale later takes off only the rest (utils/sale-reversal.js).
        const refundCustomerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
        if (refundCustomerId) {
          await db.prepare('UPDATE users SET total_spent = GREATEST(0, total_spent - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amount, refundCustomerId);
        }

        // A cash refund is cash leaving today's drawer, whatever day the sale
        // was. It is recorded once, as this refund row: close subtracts cash
        // refunds made in the session. (It used to add an expense row too for
        // a past-day sale, and close subtracted both.)
        // Only the register part: owner money given back never leaves the drawer.
        if (drawerCash) {
          await db.prepare('UPDATE cash_registers SET total_refunds_cash = total_refunds_cash + ?, expected_cash = expected_cash - ? WHERE id = ?').run(registerPart, registerPart, register.id);
        }
      });

      const refund = db.prepare('SELECT * FROM refunds WHERE sale_id = ? ORDER BY id DESC LIMIT 1').get(req.params.id);
      res.status(201).json({ success: true, data: refund });
    } catch (err) { next(err); }
  }
);

// ─── POST /api/sales/customer-order ──────────────────────────
// Customer places an order from the customer app (delivery or pickup only)
router.post(
  '/customer-order',
  authenticate,
  [
    body('location_id').isInt().withMessage('Location is required'),
    body('order_type').isIn(['pickup', 'delivery']).withMessage('Order type must be pickup or delivery'),
    body('items').isArray({ min: 1 }).withMessage('At least one item is required'),
    body('items.*.product_id').isInt(),
    body('items.*.quantity').isInt({ min: 1 }),
    body('delivery_address').optional({ nullable: true }).trim(),
    body('scheduled_date').optional({ nullable: true }).trim(),
    body('scheduled_time').optional({ nullable: true }).trim(),
    body('notes').optional({ nullable: true }).trim(),
    body('sender_name').optional({ nullable: true }).trim(),
    body('sender_phone').optional({ nullable: true }).trim(),
    body('sender_message').optional({ nullable: true }).trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const {
        location_id, order_type, items, delivery_address,
        scheduled_date, scheduled_time, notes,
        sender_name, sender_phone, sender_message,
      } = req.body;

      if (order_type === 'delivery' && !delivery_address) {
        return res.status(400).json({ success: false, message: 'Delivery address is required for delivery orders' });
      }

      const createOrder = db.transaction(() => {
        let subtotal = 0;
        let taxTotal = 0;
        const processedItems = items.map((item) => {
          const product = db.prepare('SELECT id, name, selling_price, tax_rate_id FROM products WHERE id = ? AND is_active = 1').get(item.product_id);
          if (!product) throw new Error(`Product not found or inactive`);

          const unitPrice = product.selling_price;
          let taxRate = 0;
          if (product.tax_rate_id) {
            const tr = db.prepare('SELECT percentage FROM tax_rates WHERE id = ?').get(product.tax_rate_id);
            if (tr) taxRate = tr.percentage;
          }
          const qty = item.quantity;
          const taxAmount = (unitPrice * qty * taxRate) / 100;
          const lineTotal = (unitPrice * qty) + taxAmount;
          subtotal += unitPrice * qty;
          taxTotal += taxAmount;
          return { product_id: product.id, product_name: product.name, quantity: qty, unit_price: unitPrice, tax_rate: taxRate, tax_amount: taxAmount, line_total: lineTotal };
        });

        const grandTotal = subtotal + taxTotal;
        const saleNumber = generateSaleNumber(db, location_id);

        const saleResult = db.prepare(`
          INSERT INTO sales (sale_number, location_id, customer_id, customer_name, customer_phone,
            subtotal, tax_total, discount_amount, delivery_charges,
            delivery_address, scheduled_date, scheduled_time,
            grand_total, payment_status, order_type, status, stock_deducted,
            special_instructions, customer_notes, sender_name, sender_phone, sender_message, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 'pending', ?, 'pending', 0, '', ?, ?, ?, ?, ?, ?, ?)
        `).run(
          saleNumber, location_id, req.user.id, req.user.name, req.user.phone,
          subtotal, taxTotal,
          delivery_address || null, scheduled_date || null, scheduled_time || null,
          grandTotal, order_type,
          notes || '',
          sender_name || '', sender_phone || '', sender_message || '', req.user.id, nowLocal()
        );
        const saleId = saleResult.lastInsertRowid;

        const insertItem = db.prepare(
          'INSERT INTO sale_items (sale_id, product_id, material_id, product_name, quantity, unit_price, tax_rate, tax_amount, materials_deducted, from_product_stock, special_instructions, image_url) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0, 0, ?, ?)'
        );
        const insertTask = db.prepare(
          `INSERT INTO production_tasks (sale_id, sale_item_id, product_id, location_id, quantity, priority, notes, created_at) VALUES (?, ?, ?, ?, ?, 'medium', '', ?)`
        );

        for (const item of processedItems) {
          const res = insertItem.run(saleId, item.product_id, item.product_name, item.quantity, item.unit_price, item.tax_rate, item.tax_amount, item.special_instructions || null, item.image_url || null);
          // Create production task for all items
          insertTask.run(saleId, res.lastInsertRowid, item.product_id || null, location_id, item.quantity, nowLocal());
        }

        // Auto-create delivery record
        if (order_type === 'delivery' && delivery_address) {
          db.prepare(`
            INSERT INTO deliveries (sale_id, location_id, delivery_address, customer_name, customer_phone,
              scheduled_date, scheduled_time, cod_amount, cod_status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
          `).run(saleId, location_id, delivery_address, req.user.name, req.user.phone,
            scheduled_date || null, scheduled_time || null, grand_total, nowLocal());
        }

        // Update customer credit balance
        db.prepare('UPDATE users SET credit_balance = credit_balance + ?, total_spent = total_spent + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(grandTotal, grandTotal, req.user.id);

        return { id: saleId, sale_number: saleNumber, grand_total: grandTotal };
      });

      const result = createOrder();
      res.status(201).json({ success: true, data: result });
    } catch (err) { next(err); }
  }
);

// ─── POST /api/sales/custom-item ─────────────────────────────
// Create a customized product variant during sale (add/remove materials, custom charges).
// Returns the product_id and adjusted price for the POS to add to the cart.
router.post(
  '/custom-item',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('base_product_id').optional({ nullable: true }).isInt(),
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('base_price').isFloat({ min: 0 }).withMessage('Base price is required'),
    body('custom_charge').optional().isFloat(),
    body('location_id').isInt().withMessage('Location is required'),
    body('materials').optional().isArray(),
    body('materials.*.material_id').optional().isInt(),
    body('materials.*.quantity').optional().isFloat({ min: 0.01 }),
    body('add_materials').optional().isArray(),
    body('add_materials.*.material_id').optional().isInt(),
    body('add_materials.*.quantity').optional().isFloat({ min: 0.01 }),
    body('remove_material_ids').optional().isArray(),
    body('notes').optional().trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const {
        base_product_id, name, base_price, custom_charge,
        location_id, materials, add_materials, remove_material_ids, notes,
      } = req.body;

      const loc = db.prepare('SELECT id FROM locations WHERE id = ?').get(location_id);
      if (!loc) return res.status(404).json({ success: false, message: 'Location not found' });

      const createCustom = db.transaction(() => {
        // 1. Create custom product variant
        const sku = 'CUST-' + Date.now().toString(36).toUpperCase();
        const finalPrice = (base_price || 0) + (custom_charge || 0);

        const prodResult = db.prepare(
          `INSERT INTO products (name, sku, category, type, selling_price, is_active, created_by)
           VALUES (?, ?, 'other', 'custom', ?, 0, ?)`
        ).run(name, sku, finalPrice, req.user.id);
        const productId = prodResult.lastInsertRowid;

        // 2. Build BOM from base product + modifications
        let finalMaterials = [];

        if (base_product_id) {
          // Start with base product's BOM
          const baseBOM = db.prepare(
            'SELECT material_id, quantity FROM product_materials WHERE product_id = ?'
          ).all(base_product_id);
          finalMaterials = baseBOM.map(b => ({ material_id: b.material_id, quantity: b.quantity }));

          // Remove specified materials
          if (remove_material_ids && remove_material_ids.length > 0) {
            finalMaterials = finalMaterials.filter(m => !remove_material_ids.includes(m.material_id));
          }

          // Add new materials
          if (add_materials && add_materials.length > 0) {
            for (const am of add_materials) {
              const existing = finalMaterials.find(m => m.material_id === am.material_id);
              if (existing) {
                existing.quantity += am.quantity;
              } else {
                finalMaterials.push({ material_id: am.material_id, quantity: am.quantity });
              }
            }
          }
        } else if (materials && materials.length > 0) {
          // Fully custom — use provided materials directly
          finalMaterials = materials;
        }

        // 3. Insert BOM for custom product
        const insertBom = db.prepare(
          'INSERT INTO product_materials (product_id, material_id, quantity) VALUES (?, ?, ?)'
        );
        for (const m of finalMaterials) {
          if (m.material_id && m.quantity > 0) {
            insertBom.run(productId, m.material_id, m.quantity);
          }
        }

        return {
          product_id: productId,
          sku,
          name,
          selling_price: finalPrice,
          base_price,
          custom_charge: custom_charge || 0,
          materials: finalMaterials,
          type: 'custom',
        };
      });

      const result = createCustom();
      res.status(201).json({ success: true, data: result });
    } catch (err) { next(err); }
  }
);

// ─── DELETE /api/sales/:id — Delete a sale (owner only) ───────
router.delete('/:id', authenticate, authorize('owner'), (req, res, next) => {
  try {
    const db = getDb();
    const sale = db.prepare('SELECT id FROM sales WHERE id = ?').get(req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });

    const goneDeliveryIds = db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').all(sale.id).map((d) => d.id);

    // Cascade delete
    db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(sale.id);
    db.prepare('DELETE FROM deliveries WHERE sale_id = ?').run(sale.id);
    db.prepare('DELETE FROM payments WHERE sale_id = ?').run(sale.id);
    db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(sale.id);
    db.prepare('DELETE FROM sales WHERE id = ?').run(sale.id);

    res.json({ success: true, message: 'Sale deleted' });
    settleAlerts({ saleId: sale.id, goneDeliveryIds });
  } catch (err) { next(err); }
});

// ─── POST /api/sales/admin/reset — Reset all transactional data (owner only) ───
router.post('/admin/reset', authenticate, authorize('owner'), (req, res, next) => {
  try {
    const { confirm } = req.body;
    if (!confirm) return res.status(400).json({ success: false, message: 'Confirmation required' });

    const db = getDb();
    // Delete in dependency order
    const tables = [
      'delivery_settlement_items', 'delivery_settlements', 'delivery_collections',
      'delivery_locations', 'delivery_partner_daily', 'delivery_proofs',
      'production_tasks', 'production_logs', 'product_stock',
      'payments', 'sale_items', 'deliveries', 'sales',
      'cash_registers', 'attendance', 'outdoor_duty_requests', 'geofence_events',
      'credit_payments', 'expenses', 'salary_payments', 'salary_advances',
      'stock_transfers', 'notifications', 'customers', 'customer_addresses',
    ];

    for (const table of tables) {
      try { db.prepare(`DELETE FROM ${table} WHERE 1=1`).run(); } catch (e) {
        console.log(`Reset: skip ${table}:`, e.message);
      }
    }

    res.json({ success: true, message: 'All transactional data reset.' });
  } catch (err) { next(err); }
});


// ─── Resolve Balance (Write-off or Credit) ───────────────
router.post('/:id/resolve-balance', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const { action } = req.body;
    if (action !== 'credit' && action !== 'write_off') {
      return res.status(400).json({ success: false, message: 'Invalid action' });
    }
    // One transaction with the sale row locked, so a payment arriving at the
    // same moment can't make the write-off bigger than what is really due.
    const outcome = await withMoneyTx(async (db) => {
      const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(req.params.id);
      if (!sale) return { status: 404, body: { success: false, message: 'Sale not found' } };

      const totalPaid = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total) || 0;
      const balanceDue = Math.round((Number(sale.grand_total) - totalPaid) * 100) / 100;
      if (balanceDue <= 0.01) {
        return { status: 400, body: { success: false, message: 'No balance due on this sale' } };
      }

      if (action === 'credit') {
        if (!sale.customer_id) {
          return { status: 400, body: { success: false, message: 'Cannot convert to credit sale: No customer attached to this order. Please edit the sale to add a customer first.' } };
        }
        await db.prepare('UPDATE sales SET is_credit_sale = 1, balance_open = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(sale.id);
        // An open-balance order never put its balance in dues: it goes in now
        if (!affectsDues(sale)) {
          const duesCustomerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
          await db.prepare('UPDATE users SET credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(balanceDue, duesCustomerId);
        }
        if (sale.order_type === 'delivery' || sale.order_type === 'pre_order') {
          await db.prepare("UPDATE deliveries SET cod_amount = 0, cod_status = 'collected' WHERE sale_id = ?").run(sale.id);
        }
        return { status: 200, body: { success: true, message: 'Converted to Credit Sale successfully' } };
      }

      // Its own line, never a change to the bill (utils/write-off.js)
      await recordWriteOff(db, sale.id, balanceDue, req.user.id);
      await db.prepare("UPDATE sales SET payment_status = 'paid', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(sale.id);
      // Dues sit on the sender for a delivery (same rule as sale creation)
      const duesCustomerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
      if (duesCustomerId) {
        // An open-balance order never put the balance in dues
        await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?), total_spent = GREATEST(0, total_spent - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(affectsDues(sale) ? balanceDue : 0, balanceDue, duesCustomerId);
      }
      if (sale.order_type === 'delivery' || sale.order_type === 'pre_order') {
        await db.prepare("UPDATE deliveries SET cod_amount = 0, cod_status = 'collected' WHERE sale_id = ?").run(sale.id);
      }
      return { status: 200, body: { success: true, message: 'Balance written off successfully' } };
    });
    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
