const express = require('express');
const { body, validationResult } = require('express-validator');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb, withMoneyTx, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { createNotification, notifyByRole } = require('./notifications');
const { nowLocal, todayStr } = require('../utils/time');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const router = express.Router();
const { normalizeDateFields } = require('../utils/normalizeDates');
const { hasOpenRegister, lockOpenRegister, registerClosedError, REGISTER_CLOSED_MESSAGE } = require('../utils/register-guard');
const { computeOrderStage, getStageFlags } = require('../utils/order-stage');
const { sumCollectionsByMethod, codExceedsRemaining } = require('../utils/settlement-math');
const { buildTrackingUrl } = require('../utils/tracking-token');
const { alertAssigned, alertFailed, settleAlerts } = require('../utils/alert-events');
const { lateDeliveriesSql, shopNow } = require('../utils/late-deliveries');
const { setCheck, loadSaleForChecks } = require('../utils/load-checks');
const { affectsDues } = require('../utils/open-balance');
const { stripOwnerPayments } = require('../utils/owner-only');
const { signLineImages } = require('../utils/gallery-signed');

// Use todayStr() from time.js for timezone-aware date strings

// False when this rider already had the delivery waiting for them.
const isNewForRider = (d, riderId) => !(d.old_status === 'assigned' && Number(d.old_rider) === Number(riderId));

// Generate unique settlement number: SETL-DDMMYY-{seq}
async function generateSettlementNumber(db, locationId) {
  const db2 = db;
  // One number at a time per shop inside a money transaction
  if (db.isMoneyTx) await db.prepare('SELECT pg_advisory_xact_lock(?::int, ?::int) AS locked').get(41003, Number(locationId) || 0);
  const todayDate = todayStr(); // YYYY-MM-DD in shop timezone
  const dd = todayDate.slice(8, 10);
  const mm = todayDate.slice(5, 7);
  const yy = todayDate.slice(2, 4);
  const dateCode = `${dd}${mm}${yy}`;

  // Get max sequence number for today
  const maxSeq = await db2.prepare(
    `SELECT MAX(CAST(RIGHT(settlement_number, 3) AS INTEGER)) as max_seq
     FROM delivery_settlements
     WHERE location_id = ? AND settlement_date = ?`
  ).get(locationId, todayStr());

  const nextSeq = (maxSeq?.max_seq || 0) + 1;
  return `SETL-${dateCode}-${String(nextSeq).padStart(3, '0')}`;
}

// ─── Photo upload config ────────────────────────────────────
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = path.join(__dirname, '..', 'uploads', 'delivery-proofs');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `proof_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = /jpeg|jpg|png|webp/;
    if (allowed.test(path.extname(file.originalname).toLowerCase()) && allowed.test(file.mimetype.split('/')[1])) {
      cb(null, true);
    } else {
      cb(new Error('Only JPEG/PNG/WebP images allowed'));
    }
  },
});

// ═══════════════════════════════════════════════════════════════
// DELIVERY MANAGEMENT
// ═══════════════════════════════════════════════════════════════

// ─── GET /api/deliveries/partners ────────────────────────────
// Active delivery_partner accounts, for the assign-a-rider picker.
// counter_staff gained assign/batch-assign permission 2026-09-01
// (sub-project 5, user confirmed) but the picker was still calling
// GET /api/users (owner/manager-only — the full account directory,
// including owner/manager/customer, far more than this needs). Rather
// than widen that, or misuse /auth/staff-roster (built specifically for
// the PIN-login roster — requires employee_code, doesn't select phone),
// this is a small purpose-built endpoint matching the id/name/phone the
// assign modal actually renders, same narrow-endpoint pattern as
// staff-roster.
router.get('/partners', authenticate, authorize('owner', 'manager', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;
    const locFilter = location_id ? 'AND ul.location_id = ?' : '';
    const params = location_id ? [location_id] : [];
    const users = await db.prepare(`
      SELECT DISTINCT u.id, u.name, u.phone, u.avatar,
        (SELECT COUNT(*) FROM deliveries d
          WHERE d.delivery_partner_id = u.id
            AND d.status IN ('assigned','picked_up','in_transit')) as active_delivery_count
      FROM users u
      LEFT JOIN user_locations ul ON ul.user_id = u.id
      WHERE u.role = 'delivery_partner' AND u.is_active = 1
        ${locFilter}
      ORDER BY u.name ASC
    `).all(...params);
    res.json({ success: true, data: { users } });
  } catch (err) { next(err); }
});

// ─── GET /api/deliveries ─────────────────────────────────────
// List deliveries with filters
router.get('/', authenticate, authorize('owner', 'manager', 'delivery_partner', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, status, delivery_partner_id, date_from, date_to, search, sort, limit: lim, offset: off } = req.query;

    // `open_task_count` is a verbatim copy of the production-task guard in
    // PUT /sales/:id/status ("Enforce production task completion before marking
    // 'ready'") — same table, same NOT IN predicate, and character-identical to
    // the copy in sales.js's GET / and GET /:id. computeOrderStage() reads it to
    // decide whether a Mark Ready button is safe to offer; this route is its
    // THIRD caller and was the one missed when the field was added, so a
    // 'preparing' delivery with open tasks kept being handed a Mark Ready the
    // endpoint is guaranteed to reject. All three copies MUST stay identical.
    // `has_unassigned_open_task` is a fourth copy of the same kind of guard field,
    // added 2026-09-10 (Deliveries redesign). Must stay identical to sales.js.
    // Deliberately NOT a comment inside the SQL string below: bindParams() in
    // database-async.js cannot tell an apostrophe in a SQL comment from a
    // string boundary and would desync every ? placeholder after it
    // (see CLAUDE.md, "Known structural debt").
    let sql = `
      SELECT d.*, s.sale_number, s.grand_total, s.payment_status, s.order_type,
             s.status as order_status, s.pickup_status, s.special_instructions, s.is_credit_sale,
             COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id = d.sale_id), 0) as total_paid,
             (SELECT COUNT(*) FROM production_tasks pt WHERE pt.sale_id = s.id AND pt.status NOT IN ('completed', 'cancelled')) as open_task_count,
             EXISTS(
               SELECT 1 FROM production_tasks ptu
               WHERE ptu.sale_id = s.id AND ptu.assigned_to IS NULL
                 AND ptu.status IN ('pending', 'in_progress')
             ) as has_unassigned_open_task,
             -- Load-verify indicator — same fields/reasoning as sales.js's
             -- GET / and GET /:id (see either for the full comment).
             (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) as load_total_count,
             (SELECT COUNT(*) FROM delivery_load_checks dlc WHERE dlc.delivery_id = d.id AND dlc.checked = true) as load_checked_count,
             u.name as partner_name, u.phone as partner_phone,
             l.name as location_name,
             ab.name as assigned_by_name,
             r.name as route_name
      FROM deliveries d
      LEFT JOIN sales s ON d.sale_id = s.id
      LEFT JOIN users u ON d.delivery_partner_id = u.id
      LEFT JOIN locations l ON d.location_id = l.id
      LEFT JOIN users ab ON d.assigned_by = ab.id
      LEFT JOIN delivery_routes r ON r.id = d.route_id
      WHERE 1=1
    `;
    const params = [];

    // Delivery partners see only their own deliveries
    if (req.user.role === 'delivery_partner') {
      sql += ' AND d.delivery_partner_id = ?';
      params.push(req.user.id);
    }

    if (location_id) { sql += ' AND d.location_id = ?'; params.push(parseInt(location_id)); }
    if (status) {
      if (status === 'active') {
        sql += " AND d.status IN ('pending', 'assigned', 'picked_up', 'in_transit')";
      } else {
        sql += ' AND d.status = ?'; params.push(status);
      }
    }
    if (delivery_partner_id && req.user.role !== 'delivery_partner') {
      sql += ' AND d.delivery_partner_id = ?'; params.push(parseInt(delivery_partner_id));
    }
    // Fixed 2026-09-11 (whole-branch review finding A1): this used to filter
    // on d.created_at (when the delivery ROW was created) instead of
    // d.scheduled_date (when the delivery is actually due) — reproduced live
    // against delivery 96 (created 2026-09-01, scheduled 2026-09-03): a
    // "Today" filter on 09-03 wrongly excluded it. 13 of 38 live scheduled
    // deliveries had created_at != scheduled_date. A delivery with no
    // scheduled_date is correctly excluded from a date-range filter (there's
    // no date to match), matching how "Today"/"This Week" already read
    // elsewhere in this file (e.g. the at-risk query above).
    if (date_from) { sql += ' AND DATE(d.scheduled_date) >= ?'; params.push(date_from); }
    if (date_to) { sql += ' AND DATE(d.scheduled_date) <= ?'; params.push(date_to); }

    if (search) {
      const s = `%${search}%`;
      sql += ` AND (
        s.sale_number ILIKE ?
        OR d.customer_name ILIKE ?
        OR d.customer_phone ILIKE ?
        OR d.delivery_address ILIKE ?
        OR u.name ILIKE ?
      )`;
      params.push(s, s, s, s, s);
    }

    // Scope managers to their locations
    if (req.user.role === 'manager' && !location_id) {
      const userLocs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(req.user.id)).map(r => r.location_id);
      if (userLocs.length > 0) {
        sql += ` AND d.location_id IN (${userLocs.map(() => '?').join(',')})`;
        params.push(...userLocs);
      }
    }

    // Snapshot sql/params right before ORDER BY/LIMIT/OFFSET are appended, and
    // wrap that snapshot as a subquery to count matching rows — this
    // guarantees the count always uses the exact same filters as the list,
    // with zero duplicated WHERE-condition logic to drift out of sync later.
    const countRow = await db.prepare(`SELECT COUNT(*) as total FROM (${sql}) as filtered`).get(...params);
    const total = Number(countRow?.total || 0);

    // sort==='urgency' (added for the "Urgent first" toolbar option —
    // previously silently ignored here, see CLAUDE.md-linked spec accuracy
    // note): mirrors GET /sales's own urgency ORDER BY (server/routes/
    // sales.js, search `sort === 'urgency'`), adapted to this route's
    // deliveries/sales join — priority lives on `s` (sales), scheduled
    // date/time and created_at live on `d` (deliveries), not `s`.
    if (sort === 'urgency') {
      sql += ` ORDER BY
        (s.priority = 'rush') DESC,
        (d.scheduled_date IS NOT NULL) DESC,
        d.scheduled_date ASC NULLS LAST,
        d.scheduled_time ASC NULLS LAST,
        d.created_at ASC`;
    } else {
      sql += ' ORDER BY CASE d.status WHEN \'pending\' THEN 1 WHEN \'assigned\' THEN 2 WHEN \'picked_up\' THEN 3 WHEN \'in_transit\' THEN 4 WHEN \'delivered\' THEN 5 WHEN \'failed\' THEN 6 WHEN \'cancelled\' THEN 7 END, d.scheduled_date ASC NULLS LAST, d.created_at DESC';
    }

    const limit = parseInt(lim) || 200;
    const offset = parseInt(off) || 0;
    sql += ' LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const deliveries = await db.prepare(sql).all(...params);

    // Get items for each delivery (include special instructions and image) in one batched query
    if (deliveries.length > 0) {
      const saleIds = [...new Set(deliveries.map((d) => d.sale_id))];
      const placeholders = saleIds.map(() => '?').join(',');
      const itemRows = await db.prepare(
        `SELECT sale_id, product_name, quantity, special_instructions as item_special_instructions, image_url as item_image_url, custom_materials
         FROM sale_items
         WHERE sale_id IN (${placeholders})`
      ).all(...saleIds);
      // A gallery picture on a line goes out as a signed link to its watermarked copy.
      await signLineImages(db, req.user, itemRows, 'item_image_url');

      const itemsBySaleId = new Map();
      for (const row of itemRows) {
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

      for (const delivery of deliveries) {
        delivery.items = itemsBySaleId.get(delivery.sale_id) || [];
      }
    }

    // Normalize date/time fields
    const normalized = (deliveries || []).map(d => {
      d.items = d.items || [];
      d.items = d.items.map(normalizeDateFields);
      return normalizeDateFields(d);
    });

    // computeOrderStage() expects a SALE-shaped object. A delivery row is not
    // one: its `status` is the delivery's status, the sale's is aliased to
    // `order_status`, `id` is the delivery id and the sale id is `sale_id`.
    // Passing the row through directly silently yields a wrong stage on every
    // row, so map explicitly. Same adapter pattern as sales.js's GET /:id.
    // `total_paid` must be a real number, never null: the shared
    // walk_in/pre_order ladder is reachable from here (a pre_order whose
    // delivery is cancelled or delivered but which still has a balance), and a
    // null there reads as "nothing due" and emits a one-tap Complete that
    // PUT /sales/:id/status would reject.
    const stageFlags = await getStageFlags(db);
    const withStage = normalized.map((row) => {
      // Number() is not optional: pg hands COUNT back as a STRING and "0" is
      // truthy, so an uncoerced "0" would block Mark Ready on every order whose
      // prep work IS finished — the exact inverse of the bug being fixed.
      // Coerced once and written back onto the row too, so the field this route
      // puts on the wire is a real number for any future consumer.
      const openTaskCount = Number(row.open_task_count || 0);
      return {
        ...row,
        open_task_count: openTaskCount,
        display_stage: computeOrderStage({
          id: row.sale_id,
          status: row.order_status,
          order_type: row.order_type,
          pickup_status: row.pickup_status,
          delivery_status: row.status,
          delivery_id: row.id,
          grand_total: row.grand_total,
          total_paid: row.total_paid,
          is_credit_sale: row.is_credit_sale,
          cod_amount: row.cod_amount,
          cod_collected: row.cod_collected,
          open_task_count: openTaskCount,
        }, req.user.role, stageFlags),
      };
    });
    withStage.forEach((d) => { d.tracking_url = buildTrackingUrl(d.sale_id); });
    res.json({ success: true, data: { deliveries: withStage, total } });
  } catch (err) { next(err); }
});

// ─── GET /api/deliveries/at-risk ─────────────────────────────
// Orders/deliveries not ready within 30 min of scheduled time
router.get('/at-risk', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;

    const now = shopNow();
    // The delivery half is shared with the late sweep (utils/late-deliveries.js)
    const half = lateDeliveriesSql({ locationId: location_id ? parseInt(location_id) : undefined, now });
    let { sql } = half;
    const { params } = half;

    sql += `
      UNION ALL
      SELECT NULL as delivery_id, s2.id as sale_id, s2.scheduled_date, s2.scheduled_time,
             NULL as delivery_status, NULL as delivery_address, s2.customer_name, s2.customer_phone,
             s2.sale_number, s2.status as order_status, s2.order_type, s2.grand_total,
             'pickup' as type
      FROM sales s2
      WHERE s2.order_type = 'pickup'
        AND s2.pickup_status IN ('waiting')
        AND s2.status NOT IN ('ready', 'completed', 'cancelled')
        AND s2.scheduled_date IS NOT NULL
        AND (
          s2.scheduled_date < ? OR
          (s2.scheduled_date = ? AND s2.scheduled_time IS NOT NULL AND s2.scheduled_time <= ?)
        )
    `;
    params.push(now.date, now.date, now.time);

    if (location_id) {
      sql += ' AND s2.location_id = ?';
      params.push(parseInt(location_id));
    }

    sql += ' ORDER BY scheduled_date ASC, scheduled_time ASC';

    const atRisk = await db.prepare(sql).all(...params);

    res.json({ success: true, data: atRisk });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════
// BATCH ASSIGN — assign multiple deliveries to one partner
// ═══════════════════════════════════════════════════════════════
// Widened to counter_staff 2026-09-01 (sub-project 5, user confirmed) —
// same reasoning as settlements/expenses/pickup: counter staff run the
// floor day-to-day and shouldn't need a manager on hand to dispatch a
// rider.
router.post(
  '/batch-assign',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  async (req, res, next) => {
    try {
      const db = getDb();
      const { delivery_ids, delivery_partner_id } = req.body;

      if (!Array.isArray(delivery_ids) || delivery_ids.length === 0) {
        return res.status(400).json({ success: false, message: 'delivery_ids array required.' });
      }
      if (!delivery_partner_id) {
        return res.status(400).json({ success: false, message: 'delivery_partner_id required.' });
      }

      const partner = db.prepare("SELECT id, name, role FROM users WHERE id = ? AND role = 'delivery_partner' AND is_active = 1").get(Number(delivery_partner_id));
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Delivery partner not found or inactive.' });
      }

      const batchId = `BATCH-${Date.now()}-${req.user.id}`;
      const now = nowLocal();
      let assigned = 0;
      let skipped = 0;

      // Each row is locked and read before it changes, so a delivery this
      // rider already had is not alerted again. In id order, so two batches at
      // once cannot block each other.
      const changed = [];
      await withTransaction(async (tx) => {
        const assignStmt = tx.prepare(`
          UPDATE deliveries d
          SET delivery_partner_id = ?, status = 'assigned', assigned_by = ?, assigned_at = ?,
              batch_id = ?, failure_reason = NULL,
              late_alerted_at = CASE WHEN old.status = 'assigned' AND old.delivery_partner_id = ? THEN d.late_alerted_at ELSE NULL END
          FROM (SELECT id, status, delivery_partner_id FROM deliveries WHERE id = ? FOR UPDATE) old
          WHERE d.id = old.id AND d.status IN ('pending', 'assigned', 'failed')
          RETURNING d.id, d.sale_id, d.delivery_address, old.status AS old_status, old.delivery_partner_id AS old_rider
        `);
        for (const id of delivery_ids.map(Number).sort((x, y) => x - y)) {
          const row = await assignStmt.get(Number(delivery_partner_id), req.user.id, now, batchId, Number(delivery_partner_id), id);
          if (row) { assigned++; changed.push(row); } else skipped++;
        }
      });

      res.json({
        success: true,
        message: `Assigned ${assigned} deliveries to ${partner.name}. ${skipped > 0 ? `${skipped} skipped (invalid status).` : ''}`,
        data: { batch_id: batchId, assigned, skipped, partner_name: partner.name },
      });

      settleAlerts({ saleId: changed.map((d) => d.sale_id) });
      alertAssigned(partner.id, changed.filter((d) => isNewForRider(d, partner.id)));
    } catch (err) { next(err); }
  }
);

// ─── POST /api/deliveries/batch-assign-route ─────────────────
// Bulk route assignment — mirrors /batch-assign's exact per-id
// WHERE-filtered UPDATE + affected-row counting pattern. Excludes only
// the two terminal statuses (a route tag on a finished/cancelled delivery
// is meaningless); every other status is eligible, wider than
// /batch-assign's rider allow-list since a route tag stays meaningful
// through picked_up/in_transit. This wider allow-list is currently
// reachable only via direct API calls — DeliveriesScreen.js gates its
// selection UI more narrowly via ASSIGNABLE_STATUSES (pending/assigned/failed),
// so picked_up/in_transit deliveries never reach this endpoint from the UI.
// Widening the UI's selection gate to match is a deliberate future follow-up.
router.post(
  '/batch-assign-route',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  (req, res, next) => {
    try {
      const { delivery_ids } = req.body;
      if (!Array.isArray(delivery_ids) || delivery_ids.length === 0) {
        return res.status(400).json({ success: false, message: 'delivery_ids array required.' });
      }
      if (!('route_id' in req.body)) {
        return res.status(400).json({ success: false, message: 'route_id is required (pass null to clear).' });
      }
      const { route_id } = req.body;
      if (route_id != null && !Number.isInteger(route_id)) {
        return res.status(400).json({ success: false, message: 'route_id must be an integer or null.' });
      }

      const db = getDb();
      if (route_id != null) {
        const route = db.prepare('SELECT id FROM delivery_routes WHERE id = ?').get(route_id);
        if (!route) return res.status(404).json({ success: false, message: 'Route not found.' });
      }

      let assigned = 0;
      let skipped = 0;

      const assignStmt = db.prepare(`
        UPDATE deliveries SET route_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status NOT IN ('delivered', 'cancelled')
      `);

      const assignAll = db.transaction(() => {
        for (const id of delivery_ids) {
          const result = assignStmt.run(route_id, Number(id));
          if (result.changes > 0) assigned++;
          else skipped++;
        }
      });

      assignAll();

      res.json({
        success: true,
        message: `Assigned route to ${assigned} deliver${assigned === 1 ? 'y' : 'ies'}.${skipped > 0 ? ` ${skipped} skipped (delivered/cancelled).` : ''}`,
        data: { assigned, skipped },
      });
    } catch (err) { next(err); }
  }
);

// ─── GET /api/deliveries/:id ─────────────────────────────────
router.get('/:id(\\d+)', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const delivery = await db.prepare(`
      SELECT d.*, s.sale_number, s.grand_total, s.payment_status, s.subtotal, s.tax_total,
             s.discount_amount, s.delivery_charges, s.order_type, s.special_instructions,
             s.customer_notes, s.sender_name, s.sender_phone, s.sender_message, s.is_credit_sale,
             s.status as sale_status,
             u.name as partner_name, u.phone as partner_phone,
             l.name as location_name, l.address as location_address, l.phone as location_phone,
             ab.name as assigned_by_name
      FROM deliveries d
      LEFT JOIN sales s ON d.sale_id = s.id
      LEFT JOIN users u ON d.delivery_partner_id = u.id
      LEFT JOIN locations l ON d.location_id = l.id
      LEFT JOIN users ab ON d.assigned_by = ab.id
      WHERE d.id = ?
    `).get(req.params.id);

    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
    // Riders open only their own deliveries, customers only their own orders'
    // (flow analysis UX-102); anyone else's answers as not found.
    if (req.user.role === 'delivery_partner' && Number(delivery.delivery_partner_id) !== Number(req.user.id)) {
      return res.status(404).json({ success: false, message: 'Delivery not found' });
    }
    if (req.user.role === 'customer') {
      const owner = await db.prepare('SELECT customer_id FROM sales WHERE id = ?').get(delivery.sale_id);
      if (!owner || Number(owner.customer_id) !== Number(req.user.id)) {
        return res.status(404).json({ success: false, message: 'Delivery not found' });
      }
    }

    // Sale items
    delivery.items = await db.prepare(`
      SELECT si.*, p.sku as product_sku
      FROM sale_items si LEFT JOIN products p ON si.product_id = p.id
      WHERE si.sale_id = ?
    `).all(delivery.sale_id);
    await signLineImages(db, req.user, delivery.items, 'image_url');

    // Payments on this sale
    delivery.payments = await db.prepare(`
      SELECT p.*, u.name as received_by_name
      FROM payments p LEFT JOIN users u ON p.received_by = u.id
      WHERE p.sale_id = ?
    `).all(delivery.sale_id);
    stripOwnerPayments(delivery.payments, req.user.role);

    // Refunded so far: with payments above, the panel works out whether the
    // order still holds money (PUT /sales/:id/cancel refuses if it does).
    // Same sum that route compares against.
    const refundRow = await db.prepare(
      'SELECT COALESCE(SUM(amount), 0) as total FROM refunds WHERE sale_id = ?'
    ).get(delivery.sale_id);
    delivery.refunded_total = Number(refundRow?.total || 0);

    // Delivery proof
    delivery.proofs = await db.prepare(`
      SELECT dp.*, u.name as created_by_name
      FROM delivery_proofs dp LEFT JOIN users u ON dp.created_by = u.id
      WHERE dp.delivery_id = ?
    `).all(delivery.id);

    // COD collections
    delivery.collections = await db.prepare(`
      SELECT dc.*, u.name as collected_by_name
      FROM delivery_collections dc LEFT JOIN users u ON dc.collected_by = u.id
      WHERE dc.delivery_id = ?
    `).all(delivery.id);

    // Mirrors pref_counter_marks_pickup / pref_counter_marks_delivered, which
    // /pickup and /deliver already check for counter_staff.
    const flags = await getStageFlags(db);
    delivery.counter_can_mark_picked_up = flags.counterCanMarkPickedUp.length > 0;
    delivery.counter_can_mark_delivered = flags.counterCanMarkDelivered.length > 0;

    res.json({ success: true, data: delivery });
  } catch (err) { next(err); }
});

// GET /api/deliveries/:id/checklist — lazily creates one row per sale_item
// on this delivery's sale, so an item added after assignment still shows
// up next time this is viewed (spec §11, item 2's recommendation).
router.get('/:id(\\d+)/checklist', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'delivery_partner'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const delivery = await db.prepare('SELECT id, sale_id, delivery_partner_id, location_id FROM deliveries WHERE id = ?').get(req.params.id);
    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
    if (req.user.role === 'delivery_partner' && delivery.delivery_partner_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Not your delivery' });
    }

    const items = await db.prepare('SELECT id, product_name, quantity FROM sale_items WHERE sale_id = ?').all(delivery.sale_id);
    for (const item of items) {
      await db.prepare(
        'INSERT INTO delivery_load_checks (delivery_id, sale_item_id) VALUES (?, ?) ON CONFLICT (delivery_id, sale_item_id) DO NOTHING'
      ).run(delivery.id, item.id);
    }

    const checklist = await db.prepare(`
      SELECT dlc.sale_item_id, dlc.checked, dlc.checked_by, dlc.checked_at, si.product_name, si.quantity, u.name as checked_by_name
      FROM delivery_load_checks dlc
      JOIN sale_items si ON si.id = dlc.sale_item_id
      LEFT JOIN users u ON u.id = dlc.checked_by
      WHERE dlc.delivery_id = ?
      ORDER BY si.id ASC
    `).all(delivery.id);

    res.json({ success: true, data: checklist });
  } catch (err) { next(err); }
});

// PUT /api/deliveries/:id/checklist/:saleItemId — toggle checked
router.put('/:id(\\d+)/checklist/:saleItemId(\\d+)', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'delivery_partner'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const delivery = await db.prepare('SELECT id, sale_id, delivery_partner_id FROM deliveries WHERE id = ?').get(req.params.id);
    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
    if (req.user.role === 'delivery_partner' && delivery.delivery_partner_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Not your delivery' });
    }
    // Same implementation as the public slip page's tick (utils/load-checks.js),
    // so both paths write the same rows; this one records checked_via='app'.
    const sale = await loadSaleForChecks(db, delivery.sale_id);
    if (!sale) return res.status(404).json({ success: false, message: 'Order not found' });
    const checklist = await setCheck(db, sale, Number(req.params.saleItemId), !!req.body.checked, {
      userId: req.user.id, via: 'app', deliveryId: delivery.id,
    });
    res.json({ success: true, data: checklist });
  } catch (err) {
    if (err.status === 404 || err.status === 409) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    next(err);
  }
});

// ─── PUT /api/deliveries/:id/assign ──────────────────────────
// Widened to counter_staff 2026-09-01 (sub-project 5, user confirmed).
router.put(
  '/:id(\\d+)/assign',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  [body('delivery_partner_id').isInt().withMessage('Delivery partner ID required')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      // 'cancelled' is included so a delivery cancelled via PUT /:id/cancel
      // ("Cancel Delivery Only" on DeliveryDetailScreen — cancels the
      // attempt, deliberately leaves the sale alive) can be handed to a new
      // rider. Without it, that button was a dead end: the sale was never
      // touched, but there was no way back to a working delivery for it —
      // the assign endpoint rejected every attempt to reassign (found live
      // during the 2026-09-04 order-flow audit).
      if (!['pending', 'assigned', 'failed', 'cancelled'].includes(delivery.status)) {
        return res.status(400).json({ success: false, message: `Cannot assign delivery in ${delivery.status} status` });
      }

      const { delivery_partner_id } = req.body;

      // Verify delivery partner exists and has correct role
      const partner = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'delivery_partner' AND is_active = 1").get(delivery_partner_id);
      if (!partner) return res.status(404).json({ success: false, message: 'Delivery partner not found or inactive' });

      // Locked and read before it changes, so two taps alert the rider once
      const changed = await (await getAsyncDb()).prepare(`
        UPDATE deliveries d SET
          delivery_partner_id = ?, status = 'assigned', assigned_by = ?, assigned_at = ?,
          failure_reason = '',
          late_alerted_at = CASE WHEN old.status = 'assigned' AND old.delivery_partner_id = ? THEN d.late_alerted_at ELSE NULL END, updated_at = CURRENT_TIMESTAMP
        FROM (SELECT id, status, delivery_partner_id FROM deliveries WHERE id = ? FOR UPDATE) old
        WHERE d.id = old.id AND d.status IN ('pending', 'assigned', 'failed', 'cancelled')
        RETURNING d.id, d.sale_id, d.delivery_address, old.status AS old_status, old.delivery_partner_id AS old_rider
      `).get(partner.id, req.user.id, nowLocal(), partner.id, delivery.id);
      if (!changed) return res.status(409).json({ success: false, message: 'This delivery just changed. Refresh to see it.' });

      const updated = db.prepare(`
        SELECT d.*, u.name as partner_name FROM deliveries d
        LEFT JOIN users u ON d.delivery_partner_id = u.id WHERE d.id = ?
      `).get(delivery.id);

      res.json({ success: true, data: updated });

      settleAlerts({ saleId: delivery.sale_id });
      if (isNewForRider(changed, partner.id)) alertAssigned(partner.id, [changed]);
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/deliveries/:id/route ───────────────────────────
// Assign, reassign, or clear a delivery's route tag — a manual dispatch
// grouping label (delivery_routes), not a routing/stop-sequencing feature.
// Mirrors /:id/assign's exact validation shape. Unlike rider assignment,
// route assignment is not status-sensitive except at the two terminal
// states — a route tag stays meaningful through picked_up/in_transit.
router.put(
  '/:id(\\d+)/route',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  (req, res, next) => {
    try {
      if (!('route_id' in req.body)) {
        return res.status(400).json({ success: false, message: 'route_id is required (pass null to clear).' });
      }
      const { route_id } = req.body;
      if (route_id != null && !Number.isInteger(route_id)) {
        return res.status(400).json({ success: false, message: 'route_id must be an integer or null.' });
      }

      const db = getDb();
      const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      if (['delivered', 'cancelled'].includes(delivery.status)) {
        return res.status(400).json({ success: false, message: `Cannot assign a route to a delivery in ${delivery.status} status` });
      }

      if (route_id != null) {
        const route = db.prepare('SELECT id FROM delivery_routes WHERE id = ?').get(route_id);
        if (!route) return res.status(404).json({ success: false, message: 'Route not found' });
      }

      db.prepare('UPDATE deliveries SET route_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(route_id, delivery.id);

      const updated = db.prepare(`
        SELECT d.*, r.name as route_name FROM deliveries d
        LEFT JOIN delivery_routes r ON r.id = d.route_id WHERE d.id = ?
      `).get(delivery.id);

      res.json({ success: true, data: updated });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/deliveries/:id/pickup ──────────────────────────
// Delivery partner picks up order from shop
router.put(
  '/:id(\\d+)/pickup',
  authenticate,
  // counter_staff is in this list unconditionally — the real gate is the
  // pref_counter_marks_pickup check just inside the handler below, same
  // idiom as the ownership check right after it. authorize() itself can't
  // read settings, so it stays coarse and the handler does the precise
  // check, matching computeOrderStage()'s ENDPOINT_ROLES.DELIVERY_PICKUP +
  // getStageFlags() mirror of this exact route (order-stage.js).
  authorize('delivery_partner', 'owner', 'manager', 'counter_staff'),
  (req, res, next) => {
    try {
      const db = getDb();
      const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      if (req.user.role === 'counter_staff') {
        const prefRow = db.prepare("SELECT value FROM settings WHERE key = 'pref_counter_marks_pickup'").get();
        if (prefRow?.value !== '1') {
          return res.status(403).json({ success: false, message: 'Not assigned to you' });
        }
      } else if (delivery.delivery_partner_id !== req.user.id && req.user.role !== 'owner' && req.user.role !== 'manager') {
        return res.status(403).json({ success: false, message: 'Not assigned to you' });
      }
      if (delivery.status !== 'assigned') {
        return res.status(400).json({ success: false, message: `Cannot pick up delivery in ${delivery.status} status` });
      }

      // Check sale status — should be 'ready' before pickup
      const sale = db.prepare('SELECT status FROM sales WHERE id = ?').get(delivery.sale_id);
      if (sale && !['ready', 'completed'].includes(sale.status)) {
        return res.status(400).json({ success: false, message: 'Order is not ready for pickup yet' });
      }

      db.prepare(`
        UPDATE deliveries SET status = 'picked_up', pickup_time = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(nowLocal(), delivery.id);

      const updated = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id);
      res.json({ success: true, data: updated });
      settleAlerts({ saleId: delivery.sale_id });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/deliveries/:id/in-transit ──────────────────────
// Delivery partner marks they're on the way
router.put(
  '/:id(\\d+)/in-transit',
  authenticate,
  authorize('delivery_partner', 'owner', 'manager'),
  (req, res, next) => {
    try {
      const db = getDb();
      const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      if (delivery.delivery_partner_id !== req.user.id && req.user.role !== 'owner' && req.user.role !== 'manager') {
        return res.status(403).json({ success: false, message: 'Not assigned to you' });
      }
      if (delivery.status !== 'picked_up') {
        return res.status(400).json({ success: false, message: `Cannot mark in-transit from ${delivery.status} status` });
      }

      db.prepare("UPDATE deliveries SET status = 'in_transit', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(delivery.id);

      const updated = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id);
      res.json({ success: true, data: updated });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/deliveries/:id/deliver ─────────────────────────
// Mark as delivered — optionally with proof + COD collection
router.put(
  '/:id(\\d+)/deliver',
  authenticate,
  // counter_staff is in this list unconditionally — see the matching comment
  // on PUT /:id/pickup above; same idiom, same pref_counter_marks_delivered
  // check just inside the handler, same ENDPOINT_ROLES.DELIVERY_DELIVER +
  // getStageFlags() mirror in order-stage.js.
  authorize('delivery_partner', 'owner', 'manager', 'counter_staff'),
  [
    body('delivery_notes').optional().trim(),
    body('cod_collected').optional().isFloat({ min: 0 }),
    body('cod_method').optional().isIn(['cash', 'upi']),
    body('cod_reference').optional().trim(),
    body('latitude').optional().isFloat(),
    body('longitude').optional().isFloat(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const deliveryRow = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      const delivery = deliveryRow;
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      if (req.user.role === 'counter_staff') {
        const prefRow = db.prepare("SELECT value FROM settings WHERE key = 'pref_counter_marks_delivered'").get();
        if (prefRow?.value !== '1') {
          return res.status(403).json({ success: false, message: 'Not assigned to you' });
        }
      } else if (delivery.delivery_partner_id !== req.user.id && req.user.role !== 'owner' && req.user.role !== 'manager') {
        return res.status(403).json({ success: false, message: 'Not assigned to you' });
      }
      if (!['picked_up', 'in_transit'].includes(delivery.status)) {
        return res.status(400).json({ success: false, message: `Cannot deliver from ${delivery.status} status` });
      }

      const { delivery_notes, cod_collected, cod_method, cod_reference, latitude, longitude } = req.body;

      const deliverTx = () => withMoneyTx(async (db) => {
        // Lock order: the sale row, then the delivery row. Re-read under the
        // lock so a second tap can't record the COD twice.
        await db.prepare('SELECT id FROM sales WHERE id = ? FOR UPDATE').get(deliveryRow.sale_id);
        const delivery = await db.prepare('SELECT * FROM deliveries WHERE id = ? FOR UPDATE').get(deliveryRow.id);
        if (!delivery || !['picked_up', 'in_transit'].includes(delivery.status)) {
          const e = new Error('This delivery was already marked. Refresh to see it.'); e.statusCode = 409; throw e;
        }
        // Record COD collection if any
        let totalCodCollected = Number(delivery.cod_collected) || 0;
        if (cod_collected && cod_collected > 0) {
          if (codExceedsRemaining(cod_collected, delivery.cod_amount, delivery.cod_collected)) {
            throw new Error('COD collection exceeds remaining amount');
          }
          await db.prepare(
            'INSERT INTO delivery_collections (delivery_id, amount, method, reference_number, collected_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(delivery.id, cod_collected, cod_method || 'cash', cod_reference || null, req.user.id, nowLocal());
          totalCodCollected = Math.round((totalCodCollected + Number(cod_collected)) * 100) / 100;

          // Create payment record on the sale
          await db.prepare(
            'INSERT INTO payments (sale_id, method, amount, reference_number, received_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(delivery.sale_id, cod_method || 'cash', cod_collected, cod_reference ? `COD-${cod_reference}` : 'COD', req.user.id, nowLocal());

          // Reduce customer credit balance
          const saleData = await db.prepare('SELECT customer_id, sender_customer_id, order_type, balance_open FROM sales WHERE id = ?').get(delivery.sale_id);
          const duesCustomerId = (saleData.order_type === 'delivery' && saleData.sender_customer_id) ? saleData.sender_customer_id : saleData.customer_id;
          if (duesCustomerId && affectsDues(saleData)) {
            await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .run(cod_collected, duesCustomerId);
          }

          // Recalculate payment status on the sale
          const sale = await db.prepare('SELECT grand_total FROM sales WHERE id = ?').get(delivery.sale_id);
          const totalPaid = (await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(delivery.sale_id)).total;
          let paymentStatus = 'pending';
          // Whole paise, same as the payments route
          if (Math.round(Number(totalPaid) * 100) >= Math.round(Number(sale.grand_total) * 100) - 1) paymentStatus = 'paid';
          else if (totalPaid > 0) paymentStatus = 'partial';
          await db.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paymentStatus, delivery.sale_id);
        }

        // Determine COD status
        let codStatus = delivery.cod_status;
        if (Number(delivery.cod_amount) > 0) {
          if (Math.round(totalCodCollected * 100) >= Math.round(Number(delivery.cod_amount) * 100)) codStatus = 'collected';
          else if (totalCodCollected > 0) codStatus = 'partial';
          else codStatus = 'pending';
        }

        // Record delivery proof
        if (latitude || longitude) {
          await db.prepare(
            'INSERT INTO delivery_proofs (delivery_id, latitude, longitude, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(delivery.id, latitude || null, longitude || null, delivery_notes || '', req.user.id, nowLocal());
        }

        // Update delivery
        await db.prepare(`
          UPDATE deliveries SET
            status = 'delivered', delivered_time = ?,
            cod_collected = ?, cod_status = ?,
            delivery_notes = COALESCE(?, delivery_notes),
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nowLocal(), totalCodCollected, codStatus, delivery_notes || null, delivery.id);

        // Mark sale as completed
        await db.prepare("UPDATE sales SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(delivery.sale_id);
      });

      await deliverTx();

      const updated = db.prepare(`
        SELECT d.*, s.sale_number, s.payment_status
        FROM deliveries d LEFT JOIN sales s ON d.sale_id = s.id
        WHERE d.id = ?
      `).get(delivery.id);

      res.json({ success: true, data: updated });

      settleAlerts({ saleId: delivery.sale_id });

      // Notify customer about delivery completion
      const sale = db.prepare('SELECT customer_id, sale_number FROM sales WHERE id = ?').get(delivery.sale_id);
      if (sale?.customer_id) {
        createNotification({
          userIds: sale.customer_id,
          title: 'Order Delivered',
          body: `Your order ${sale.sale_number} has been delivered successfully!`,
          type: 'order_status',
          data: { saleId: delivery.sale_id, screen: 'CustomerOrderDetail' },
        });
      }

      // Notify counter staff the moment cash/UPI actually changes hands —
      // this was the core gap sub-project 4 set out to close: staff had no
      // way to know a payment was collected until someone happened to check
      // the register screen. Only fires when this call actually collected
      // something (cod_collected > 0), not on every "marked delivered."
      if (cod_collected && cod_collected > 0) {
        notifyByRole({
          roles: ['owner', 'manager', 'employee', 'counter_staff'],
          locationId: delivery.location_id,
          title: 'COD collected',
          body: `${req.user.name} collected ₹${cod_collected} (${cod_method || 'cash'}) for ${sale?.sale_number || 'an order'} — not settled yet.`,
          type: 'cod_collected',
          data: { saleId: delivery.sale_id, deliveryId: delivery.id, screen: 'CashRegister' },
        });
      }
    } catch (err) {
      if (err.message.includes('COD collection exceeds')) {
        return res.status(400).json({ success: false, message: err.message });
      }
      next(err);
    }
  }
);

// ─── PUT /api/deliveries/:id/fail ────────────────────────────
// Delivery failed (customer not home, refused, wrong address, etc.)
router.put(
  '/:id(\\d+)/fail',
  authenticate,
  authorize('delivery_partner', 'owner', 'manager'),
  [body('failure_reason').trim().notEmpty().withMessage('Reason required')],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      if (delivery.delivery_partner_id !== req.user.id && req.user.role !== 'owner' && req.user.role !== 'manager') {
        return res.status(403).json({ success: false, message: 'Not assigned to you' });
      }
      if (!['picked_up', 'in_transit'].includes(delivery.status)) {
        return res.status(400).json({ success: false, message: `Cannot fail delivery from ${delivery.status} status` });
      }

      db.prepare(`
        UPDATE deliveries SET status = 'failed', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(req.body.failure_reason, delivery.id);

      // Set sale back to ready so it can be re-assigned
      db.prepare("UPDATE sales SET status = 'ready', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(delivery.sale_id);

      const updated = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id);
      res.json({ success: true, data: updated });
      settleAlerts({ saleId: delivery.sale_id });
      alertFailed(delivery, req.body.failure_reason, req.user.id);
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/deliveries/:id/reattempt ───────────────────────
// Reset a failed delivery back to 'assigned' for another attempt
// Widened to counter_staff 2026-09-01 (sub-project 5, user confirmed).
router.put('/:id(\\d+)/reattempt', authenticate, authorize('owner', 'manager', 'counter_staff'), (req, res, next) => {
  try {
    const db = getDb();
    const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
    if (delivery.status !== 'failed') {
      return res.status(400).json({ success: false, message: 'Only failed deliveries can be reattempted' });
    }

    db.prepare(`
      UPDATE deliveries
      SET status = 'assigned', failure_reason = NULL, pickup_time = NULL, late_alerted_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(delivery.id);

    // Set sale back to 'confirmed' so it's queued again
    db.prepare("UPDATE sales SET status = 'confirmed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(delivery.sale_id);

    const updated = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id);
    res.json({ success: true, data: updated, message: 'Delivery reset for reattempt' });
    settleAlerts({ saleId: delivery.sale_id });
    alertAssigned(delivery.delivery_partner_id, [delivery]);
  } catch (err) { next(err); }
});

// ─── POST /api/deliveries/:id/convert-payment ─────────────────
// Convert a delivery payment method (Credit <-> COD)
router.post('/:id(\\d+)/convert-payment', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const db = getDb();
    const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
    if (['delivered', 'cancelled'].includes(delivery.status)) {
      return res.status(400).json({ success: false, message: `Cannot modify a ${delivery.status} delivery` });
    }

    const saleRow = db.prepare('SELECT * FROM sales WHERE id = ?').get(delivery.sale_id);
    if (!saleRow) return res.status(404).json({ success: false, message: 'Sale not found' });

    // One transaction, the sale row locked first
    const tx = () => withMoneyTx(async (db) => {
      const sale = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(saleRow.id);
      const { action } = req.body; // 'to_cod' or 'to_credit'

      if (action === 'to_cod') {
        if (!sale.is_credit_sale) throw Object.assign(new Error('Sale is not a credit sale'), { statusCode: 400 });

        // Total paid on the sale via other methods
        const totalPaid = (await db.prepare('SELECT SUM(amount) as sum FROM payments WHERE sale_id = ?').get(sale.id)).sum || 0;
        const unpaidAmount = Math.max(0, sale.grand_total - totalPaid);

        // Update sale to NOT credit
        const newPaymentStatus = unpaidAmount > 0 ? (totalPaid > 0 ? 'partial' : 'pending') : 'paid';
        await db.prepare('UPDATE sales SET is_credit_sale = 0, payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(newPaymentStatus, sale.id);

        // Update delivery COD amount
        await db.prepare('UPDATE deliveries SET cod_amount = ?, cod_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(unpaidAmount, unpaidAmount > 0 ? 'pending' : 'collected', delivery.id);

      } else if (action === 'to_credit') {
        if (sale.is_credit_sale) throw Object.assign(new Error('Sale is already a credit sale'), { statusCode: 400 });

        // Find customer
        let customerId = (sale.order_type === 'delivery' && sale.sender_customer_id) ? sale.sender_customer_id : sale.customer_id;
        let isNewlyLinked = false;
        
        if (!customerId) {
          if (!delivery.customer_name && !delivery.customer_phone && !sale.customer_name && !sale.customer_phone) {
            throw Object.assign(new Error('Customer details required to convert to credit'), { statusCode: 400 });
          }
          const cName = sale.customer_name || delivery.customer_name || 'Guest';
          const cPhone = sale.customer_phone || delivery.customer_phone || null;

          let existing;
          if (cPhone) {
            existing = await db.prepare('SELECT id FROM users WHERE role = ? AND phone = ?').get('customer', cPhone);
          } else {
            existing = await db.prepare('SELECT id FROM users WHERE role = ? AND name = ?').get('customer', cName);
          }

          if (existing) {
            customerId = existing.id;
          } else {
            // Customers never log in with this; a random password keeps the
            // required column filled (users has no password_hash column).
            const bcrypt = require('bcryptjs');
            const randomHash = bcrypt.hashSync(`bloom_${Date.now()}_${Math.random()}`, 10);
            const ins = await db.prepare(`
              INSERT INTO users (role, name, phone, password, created_at, updated_at)
              VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            `).run('customer', cName, cPhone, randomHash);
            customerId = ins.lastInsertRowid;
          }
          isNewlyLinked = true;
          // Link customer to sale
          await db.prepare('UPDATE sales SET customer_id = ?, sender_customer_id = ? WHERE id = ?').run(customerId, customerId, sale.id);
        }

        const totalPaid = (await db.prepare('SELECT SUM(amount) as sum FROM payments WHERE sale_id = ?').get(sale.id)).sum || 0;
        const unpaidAmount = Math.max(0, sale.grand_total - totalPaid);

        if (isNewlyLinked) {
          // Add to customer credit balance since it was never added during sale creation
          await db.prepare('UPDATE users SET total_spent = total_spent + ?, credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(sale.grand_total, unpaidAmount, customerId);
        } else if (!affectsDues(sale)) {
          // An open-balance order never put its balance in dues: it goes in now
          await db.prepare('UPDATE users SET credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(unpaidAmount, customerId);
        }

        // Update sale
        await db.prepare('UPDATE sales SET is_credit_sale = 1, balance_open = 0, payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run('pending', sale.id); 

        // Update delivery COD
        await db.prepare("UPDATE deliveries SET cod_amount = 0, cod_status = 'collected', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(delivery.id);

      } else {
        throw Object.assign(new Error('Invalid action. Use to_cod or to_credit'), { statusCode: 400 });
      }
    });

    await tx();

    const updated = db.prepare(`
      SELECT d.*, s.sale_number, s.grand_total, s.payment_status, s.order_type,
             s.status as order_status, s.special_instructions, s.is_credit_sale
      FROM deliveries d
      JOIN sales s ON d.sale_id = s.id
      WHERE d.id = ?
    `).get(req.params.id);

    res.json({ success: true, data: updated, message: 'Payment method converted' });
  } catch (err) { next(err); }
});

// ─── PUT /api/deliveries/:id/cancel ──────────────────────────
// Cancel a delivery (manager/owner). Adds prepared items to product_stock.
// Widened to counter_staff 2026-09-01 (sub-project 5, user confirmed).
router.put('/:id(\\d+)/cancel', authenticate, authorize('owner', 'manager', 'counter_staff'), async (req, res, next) => {
  try {
    const db = getDb();
    const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
    if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
    if (['delivered', 'cancelled'].includes(delivery.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel a ${delivery.status} delivery` });
    }

    const cancelTx = () => withMoneyTx(async (db) => {
      // Lock order: sale row, then the delivery. Re-check under the lock so
      // two taps can't return the stock twice.
      await db.prepare('SELECT id FROM sales WHERE id = ? FOR UPDATE').get(delivery.sale_id);
      const current = await db.prepare('SELECT status FROM deliveries WHERE id = ? FOR UPDATE').get(delivery.id);
      if (!current || ['delivered', 'cancelled'].includes(current.status)) {
        const e = new Error(`Cannot cancel a ${current ? current.status : 'missing'} delivery`); e.statusCode = 400; throw e;
      }
      await db.prepare(`
        UPDATE deliveries SET status = 'cancelled', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(req.body.reason || 'Cancelled by manager', delivery.id);

      // Add prepared products back to stock (for walk-in resale)
      const completedTasks = await db.prepare(`
        SELECT pt.*, si.product_id, si.quantity
        FROM production_tasks pt
        JOIN sale_items si ON pt.sale_item_id = si.id
        WHERE pt.sale_id = ? AND pt.status = 'completed' AND si.product_id IS NOT NULL
      `).all(delivery.sale_id);

      for (const task of completedTasks) {
        if (task.product_id && task.quantity) {
          const existing = await db.prepare('SELECT id FROM product_stock WHERE product_id = ? AND location_id = ?')
            .get(task.product_id, delivery.location_id || 1);
          if (existing) {
            await db.prepare('UPDATE product_stock SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .run(task.quantity, existing.id);
          } else {
            try {
              await db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, ?)')
                .run(task.product_id, delivery.location_id || 1, task.quantity);
            } catch (e) { /* product_stock may not exist */ }
          }
        }
      }
    });

    await cancelTx();
    const updated = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id);
    res.json({ success: true, data: updated, message: 'Delivery cancelled' });
    settleAlerts({ saleId: delivery.sale_id });
  } catch (err) { next(err); }
});

// ─── POST /api/deliveries/:id/proof ──────────────────────────
// Upload delivery proof photo
router.post(
  '/:id(\\d+)/proof',
  authenticate,
  authorize('delivery_partner', 'owner', 'manager'),
  upload.single('photo'),
  (req, res, next) => {
    try {
      const db = getDb();
      const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
      if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found' });
      if (delivery.delivery_partner_id !== req.user.id && req.user.role !== 'owner' && req.user.role !== 'manager') {
        return res.status(403).json({ success: false, message: 'Not assigned to you' });
      }

      const photoUrl = req.file ? `/uploads/delivery-proofs/${req.file.filename}` : null;
      const { latitude, longitude, notes } = req.body;

      const result = db.prepare(
        'INSERT INTO delivery_proofs (delivery_id, photo_url, latitude, longitude, notes, created_by) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(delivery.id, photoUrl, latitude || null, longitude || null, notes || '', req.user.id);

      const proof = db.prepare('SELECT * FROM delivery_proofs WHERE id = ?').get(result.lastInsertRowid);
      res.status(201).json({ success: true, data: proof });
    } catch (err) { next(err); }
  }
);

// ═══════════════════════════════════════════════════════════════
// COD SETTLEMENT
// ═══════════════════════════════════════════════════════════════

// ─── GET /api/deliveries/settlements/pending-summary ─────────
// Returns total unsettled COD grouped by partner for a location.
// Used by the cash register banner and dashboard notice (no partner_id needed).
// Widened to counter_staff/employee 2026-09-01 (sub-project 4): it's
// counter staff, not owner/manager, who physically take the cash handoff
// from a delivery partner in this shop's real workflow — the permission
// model previously assumed otherwise, leaving them with no visibility
// into what's outstanding at all.
router.get('/settlements/pending-summary', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;
    const locFilter = location_id ? 'AND d.location_id = ?' : '';
    const params = location_id ? [location_id] : [];

    const partners = await db.prepare(`
      SELECT
        d.delivery_partner_id,
        u.name as partner_name,
        u.phone as partner_phone,
        COUNT(d.id)            as delivery_count,
        SUM(d.cod_collected)   as total_cod
      FROM deliveries d
      LEFT JOIN users u ON d.delivery_partner_id = u.id
      WHERE d.status = 'delivered'
        AND d.cod_collected > 0
        AND d.cod_status IN ('collected', 'partial')
        AND d.id NOT IN (SELECT delivery_id FROM delivery_settlement_items)
        AND d.km_settlement_id IS NULL
        ${locFilter}
      GROUP BY d.delivery_partner_id, u.name, u.phone
      ORDER BY total_cod DESC
    `).all(...params);

    const totalPending = partners.reduce((s, p) => s + Number(p.total_cod || 0), 0);
    const totalDeliveries = partners.reduce((s, p) => s + Number(p.delivery_count || 0), 0);

    res.json({ success: true, data: { partners, total_pending: totalPending, total_deliveries: totalDeliveries } });
  } catch (err) { next(err); }
});

// ─── GET /api/deliveries/settlements/unsettled ───────────────
// Get deliveries with COD that haven't been settled yet (for a partner)
router.get('/settlements/unsettled', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'delivery_partner'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { delivery_partner_id } = req.query;

    const partnerId = req.user.role === 'delivery_partner' ? req.user.id : parseInt(delivery_partner_id);
    if (!partnerId) return res.status(400).json({ success: false, message: 'delivery_partner_id required' });
    // Optional shop filter: the Settlements screen lists only the chosen
    // shop, so its "Settle" total can only ever go into that shop register.
    // It used to list a rider's COD from every shop, all ticked (2026-11-06).
    const locationId = req.query.location_id ? parseInt(req.query.location_id, 10) : null;

    const unsettled = await db.prepare(`
      SELECT d.id, d.sale_id, d.location_id, d.cod_amount, d.cod_collected, d.cod_status, d.delivered_time,
             s.sale_number, d.customer_name, d.customer_phone
      FROM deliveries d
      LEFT JOIN sales s ON d.sale_id = s.id
      WHERE d.delivery_partner_id = ? AND d.status = 'delivered'
        AND d.cod_collected > 0 AND d.cod_status IN ('collected', 'partial')
        AND d.id NOT IN (SELECT delivery_id FROM delivery_settlement_items)
        AND d.km_settlement_id IS NULL
        ${locationId ? 'AND d.location_id = ?' : ''}
      ORDER BY d.delivered_time ASC
    `).all(...(locationId ? [partnerId, locationId] : [partnerId]));

    // Summed in paise: the pool returns money columns as text, and adding
    // text joined the amounts ("0500.00177.00") instead of adding them.
    const totalUnsettled = unsettled.reduce((sum, d) => sum + Math.round((Number(d.cod_collected) || 0) * 100), 0) / 100;

    res.json({ success: true, data: { deliveries: unsettled, total_unsettled: totalUnsettled } });
  } catch (err) { next(err); }
});

// NOTE: the old two-step "POST /settlements (create as pending) then PUT
// /settlements/:id/verify" flow was removed 2026-09-01 (sub-project 4
// simplification pass). Checked every call site in app/src and server —
// nothing called either endpoint, and the live DB has zero settlements
// with status='pending' (all 20 existing rows are already 'verified'),
// confirming it was genuinely dead, not just unused in this session.
// settle-now (below) is the only settlement-creation path and always has
// been from the frontend's perspective — one atomic action instead of two
// permission-gated steps to reason about.

// ─── POST /api/deliveries/settlements/settle-now ─────────────
// Atomic: create + immediately verify in one step. Supports:
//   - Settling ALL unsettled for a partner (pass delivery_partner_id, no delivery_ids)
//   - Settling SELECTED deliveries (pass delivery_ids array)
// Credits the FULL cod_collected amount to the cash register immediately.
router.post(
  '/settlements/settle-now',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('delivery_partner_id').isInt(),
    body('delivery_ids').optional().isArray({ min: 1 }),
    body('location_id').optional({ nullable: true }).isInt(),
    body('notes').optional().trim(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { delivery_partner_id, notes } = req.body;
      let { delivery_ids, location_id } = req.body;

      // If no specific delivery_ids provided → settle ALL unsettled for this partner
      if (!delivery_ids || delivery_ids.length === 0) {
        const asyncDb = await getAsyncDb();
        const locFilter = location_id ? 'AND d.location_id = ?' : '';
        const locParam = location_id ? [delivery_partner_id, location_id] : [delivery_partner_id];
        const allUnsettled = await asyncDb.prepare(`
          SELECT d.id FROM deliveries d
          WHERE d.delivery_partner_id = ? AND d.status = 'delivered'
            AND d.cod_collected > 0 AND d.cod_status IN ('collected', 'partial')
            AND d.id NOT IN (SELECT delivery_id FROM delivery_settlement_items)
            AND d.km_settlement_id IS NULL
            ${locFilter}
        `).all(...locParam);
        delivery_ids = allUnsettled.map(d => d.id);
      }

      if (!delivery_ids || delivery_ids.length === 0) {
        return res.status(400).json({ success: false, message: 'No eligible unsettled deliveries found for this partner' });
      }

      // Every delivery in one settlement must belong to one shop, and to the
      // shop asked for: all of its cash goes into that shop register. The
      // shop used to be taken from the first delivery, so a mixed set put
      // another shop COD into this drawer (2026-11-06).
      {
        const placeholders = delivery_ids.map(() => '?').join(',');
        const locRows = await (await getAsyncDb()).prepare(
          `SELECT DISTINCT d.location_id, l.name AS location_name FROM deliveries d LEFT JOIN locations l ON l.id = d.location_id WHERE d.id IN (${placeholders})`
        ).all(...delivery_ids.map(Number));
        if (locRows.length > 1) {
          return res.status(400).json({ success: false, message: 'These deliveries are from different shops. Settle each shop on its own: pick the shop at the top, then tap Settle.' });
        }
        const deliveryLoc = locRows[0] ? Number(locRows[0].location_id) : null;
        if (location_id && deliveryLoc && Number(location_id) !== deliveryLoc) {
          return res.status(400).json({ success: false, message: `This delivery belongs to ${locRows[0].location_name || 'another shop'}. Pick that shop at the top of Settlements, then settle it there.` });
        }
        if (!location_id) location_id = deliveryLoc;
      }

      const settleTx = () => withMoneyTx(async (db) => {
        let totalAmount = 0;

        // Lock order: the delivery rows (in id order), then the register.
        // A second settle-now for the same deliveries waits here, then finds
        // them already settled.
        const orderedIds = [...new Set(delivery_ids.map(Number))].sort((a, b) => a - b);
        for (const did of orderedIds) {
          await db.prepare('SELECT id FROM deliveries WHERE id = ? FOR UPDATE').get(did);
        }
        for (const did of delivery_ids) {
          // Read under the row lock. A COD already netted in a rider km
          // settlement (km_settlement_id) is done and is not eligible here.
          const d = await db.prepare(
            "SELECT * FROM deliveries WHERE id = ? AND delivery_partner_id = ? AND status = 'delivered' AND cod_collected > 0 AND km_settlement_id IS NULL"
          ).get(did, delivery_partner_id);
          if (!d) throw new Error(`Delivery #${did} not eligible for settlement`);
          // Checked again under the row lock (the check above ran before it).
          if (Number(d.location_id) !== Number(location_id)) throw new Error('This delivery belongs to another shop. Settle it from that shop.');

          const already = await db.prepare('SELECT id FROM delivery_settlement_items WHERE delivery_id = ?').get(did);
          if (already) throw new Error(`Delivery #${did} is already settled`);

          totalAmount = Math.round((totalAmount + Number(d.cod_collected)) * 100) / 100;
        }

        const settlementNumber = await generateSettlementNumber(db, location_id);
        const today = todayStr();

        // Create settlement record (commission = 0, full amount to store)
        const result = await db.prepare(`
          INSERT INTO delivery_settlements
            (partner_id, delivery_partner_id, location_id, total_amount, total_deliveries, status, notes,
             settlement_number, settlement_date, period_start, period_end,
             commission_percentage, commission_amount, net_amount,
             verified_by, verified_at,
             successful_deliveries, failed_deliveries)
          VALUES (?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?, 0, 0, ?, ?, CURRENT_TIMESTAMP, ?, 0)
        `).run(
          delivery_partner_id, delivery_partner_id, location_id,
          totalAmount, delivery_ids.length, notes || '',
          settlementNumber, today, today, today,
          totalAmount,   // net_amount = total_amount (no commission)
          req.user.id,   // verified_by = the acting manager
          delivery_ids.length // successful_deliveries
        );

        const settlementId = result.lastInsertRowid;

        // Link deliveries and mark each as settled
        const insertItem = db.prepare(
          'INSERT INTO delivery_settlement_items (settlement_id, delivery_id, amount) VALUES (?, ?, ?)'
        );
        for (const did of delivery_ids) {
          const d = await db.prepare('SELECT cod_collected FROM deliveries WHERE id = ?').get(did);
          await insertItem.run(settlementId, did, d.cod_collected);
          await db.prepare("UPDATE deliveries SET cod_status = 'settled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(did);
        }

        // Credit the register with only the portion actually collected as cash —
        // UPI collections must not inflate expected_cash (see sumCollectionsByMethod).
        // Hard-blocked if there's cash to credit and no open register — UPI-only
        // settlements never need a register at all.
        const register = await lockOpenRegister(db, location_id);
        const byMethod = await sumCollectionsByMethod(db, delivery_ids, totalAmount);
        if (byMethod.cash > 0 && !register) {
          throw new Error(REGISTER_CLOSED_MESSAGE);
        }
        if (byMethod.cash > 0) {
          await db.prepare(
            'UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ? WHERE id = ?'
          ).run(byMethod.cash, byMethod.cash, register.id);
        }
        if (byMethod.upi > 0 && register) {
          await db.prepare('UPDATE cash_registers SET total_upi_sales = total_upi_sales + ? WHERE id = ?')
            .run(byMethod.upi, register.id);
        }

        return { settlementId, byMethod };
      });

      const { settlementId, byMethod } = await settleTx();

      const settlement = db.prepare(`
        SELECT ds.*, u.name as partner_name, v.name as verified_by_name
        FROM delivery_settlements ds
        LEFT JOIN users u ON ds.delivery_partner_id = u.id
        LEFT JOIN users v ON ds.verified_by = v.id
        WHERE ds.id = ?
      `).get(settlementId);

      // by_method lets the client say what actually happened to the cash
      // drawer instead of always claiming "added to cash register" — a
      // UPI-only settlement never touches expected_cash (see
      // sumCollectionsByMethod above), so that copy was actively wrong for
      // exactly the case that prompted this (found live, 2026-09-04: a
      // counter_staff selected UPI on Mark Delivered and the Settlements
      // screen still described the whole amount as going to cash).
      res.status(201).json({ success: true, data: { ...settlement, by_method: byMethod } });
    } catch (err) {
      if (err.message?.includes('not eligible') || err.message?.includes('already settled') || err.message?.includes("Register isn't open") || err.message?.includes('belongs to another shop')) {
        return res.status(400).json({ success: false, message: err.message });
      }
      next(err);
    }
  }
);

// NOTE: PUT /settlements/:id/verify (the second half of the old two-step
// flow) was removed alongside POST /settlements above, 2026-09-01 — see
// the comment there.

// ─── GET /api/deliveries/settlements ─────────────────────────
// List settlements
router.get('/settlements', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { delivery_partner_id, status, limit: lim } = req.query;

    let sql = `
      SELECT ds.*, u.name as partner_name, v.name as verified_by_name
      FROM delivery_settlements ds
      LEFT JOIN users u ON ds.delivery_partner_id = u.id
      LEFT JOIN users v ON ds.verified_by = v.id
      WHERE 1=1
    `;
    const params = [];

    if (delivery_partner_id) { sql += ' AND ds.delivery_partner_id = ?'; params.push(parseInt(delivery_partner_id)); }
    if (status) { sql += ' AND ds.status = ?'; params.push(status); }

    sql += ' ORDER BY ds.created_at DESC LIMIT ?';
    params.push(parseInt(lim) || 50);

    const settlements = await db.prepare(sql).all(...params);

    if (settlements.length > 0) {
      const settlementIds = settlements.map(s => s.id);
      const placeholders = settlementIds.map(() => '?').join(',');
      const itemsSql = `
        SELECT dsi.settlement_id, dsi.amount, d.id as delivery_id, s.sale_number, d.customer_name, d.customer_phone
        FROM delivery_settlement_items dsi
        JOIN deliveries d ON dsi.delivery_id = d.id
        LEFT JOIN sales s ON d.sale_id = s.id
        WHERE dsi.settlement_id IN (${placeholders})
      `;
      const items = await db.prepare(itemsSql).all(...settlementIds);
      
      const itemsBySettlement = {};
      for (const item of items) {
        if (!itemsBySettlement[item.settlement_id]) itemsBySettlement[item.settlement_id] = [];
        itemsBySettlement[item.settlement_id].push(item);
      }
      
      for (const settlement of settlements) {
        settlement.deliveries = itemsBySettlement[settlement.id] || [];
      }
    }

    res.json({ success: true, data: settlements });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════
// PICKUP ORDERS
// ═══════════════════════════════════════════════════════════════

// ─── PUT /api/deliveries/pickup/:saleId/ready ────────────────
// Mark a pickup order as ready for customer pickup
router.put(
  '/pickup/:saleId/ready',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  (req, res, next) => {
    try {
      const db = getDb();
      const sale = db.prepare("SELECT * FROM sales WHERE id = ? AND order_type = 'pickup'").get(req.params.saleId);
      if (!sale) return res.status(404).json({ success: false, message: 'Pickup order not found' });

      const markReadyTx = db.transaction(() => {
        const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(sale.id);
        const getMaterialStock = db.prepare('SELECT quantity FROM material_stock WHERE material_id = ? AND location_id = ?');
        const deductMaterialStock = db.prepare('UPDATE material_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE material_id = ? AND location_id = ?');
        const getProductStock = db.prepare('SELECT quantity FROM product_stock WHERE product_id = ? AND location_id = ?');
        const deductProductStock = db.prepare('UPDATE product_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND location_id = ?');
        const getBom = db.prepare('SELECT material_id, quantity FROM product_materials WHERE product_id = ?');
        const markDeducted = db.prepare('UPDATE sale_items SET materials_deducted = 1 WHERE id = ?');
        const markFromStock = db.prepare('UPDATE sale_items SET from_product_stock = 1, materials_deducted = 1 WHERE id = ?');
        const logMaterialTx = db.prepare(`
          INSERT INTO material_transactions
          (material_id, location_id, type, quantity, reference_type, reference_id, notes, created_by)
          VALUES (?, ?, 'usage', ?, 'sale', ?, ?, ?)
        `);

        for (const item of items) {
          if (item.materials_deducted) continue;

          if (item.material_id) {
            const stock = getMaterialStock.get(item.material_id, sale.location_id);
            const available = stock ? Number(stock.quantity || 0) : 0;
            const required = Number(item.quantity || 0);
            if (available < required) {
              throw new Error(`Insufficient material stock for ${item.product_name || 'item'}. Available ${available}, required ${required}`);
            }
            deductMaterialStock.run(required, item.material_id, sale.location_id);
            logMaterialTx.run(item.material_id, sale.location_id, required, sale.id, `Pickup ready ${sale.sale_number}`, req.user.id);
            markDeducted.run(item.id);
            continue;
          }

          if (item.product_id) {
            const required = Number(item.quantity || 0);
            const readyStock = getProductStock.get(item.product_id, sale.location_id);
            const availableProduct = readyStock ? Number(readyStock.quantity || 0) : 0;

            if (availableProduct >= required) {
              deductProductStock.run(required, item.product_id, sale.location_id);
              markFromStock.run(item.id);
              continue;
            }

            const bom = getBom.all(item.product_id);
            if (!bom.length) {
              throw new Error(`Insufficient product stock for ${item.product_name || 'item'} and no BOM configured`);
            }

            for (const bomItem of bom) {
              const reqQty = Number(bomItem.quantity || 0) * required;
              const mStock = getMaterialStock.get(bomItem.material_id, sale.location_id);
              const mAvailable = mStock ? Number(mStock.quantity || 0) : 0;
              if (mAvailable < reqQty) {
                throw new Error(`Insufficient BOM stock for ${item.product_name || 'item'}. Required ${reqQty}, available ${mAvailable}`);
              }
            }

            for (const bomItem of bom) {
              const reqQty = Number(bomItem.quantity || 0) * required;
              deductMaterialStock.run(reqQty, bomItem.material_id, sale.location_id);
              logMaterialTx.run(bomItem.material_id, sale.location_id, reqQty, sale.id, `Pickup ready ${sale.sale_number}`, req.user.id);
            }
            markDeducted.run(item.id);
          }
        }

        db.prepare(`
          UPDATE sales
          SET pickup_status = 'ready_for_pickup', status = 'ready', stock_deducted = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(sale.id);
      });

      markReadyTx();

      res.json({ success: true, message: 'Order marked as ready for pickup' });
      settleAlerts({ saleId: sale.id });
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.toLowerCase().includes('insufficient')) {
        return res.status(400).json({ success: false, message: msg });
      }
      next(err);
    }
  }
);

const PAY_AT_COUNTER_MESSAGE = 'This order has to be paid at the counter. Collect the money first.';

// ─── PUT /api/deliveries/pickup/:saleId/picked-up ────────────
// Customer has picked up the order
router.put(
  '/pickup/:saleId/picked-up',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  async (req, res, next) => {
    try {
      const db = getDb();
      const sale = db.prepare("SELECT * FROM sales WHERE id = ? AND order_type = 'pickup'").get(req.params.saleId);
      if (!sale) return res.status(404).json({ success: false, message: 'Pickup order not found' });

      // Validate: sale must be ready before pickup
      if (sale.status !== 'ready' && sale.status !== 'completed') {
        // Check if all production tasks are done
        const incompleteTasks = db.prepare(
          "SELECT COUNT(*) as cnt FROM production_tasks WHERE sale_id = ? AND status != 'completed'"
        ).get(sale.id);
        if (incompleteTasks.cnt > 0) {
          return res.status(400).json({
            success: false,
            message: `Cannot complete pickup: ${incompleteTasks.cnt} production task(s) still pending. Complete production first.`,
          });
        }
      }

      // Validate: stock must be deducted
      if (!sale.stock_deducted) {
        return res.status(400).json({
          success: false,
          message: 'Cannot complete pickup: inventory has not been deducted. Please fulfill stock from production queue first.',
        });
      }

      const { payment_method, payment_amount, payment_reference } = req.body || {};
      const ownerPaidClaim = req.body && req.body.owner_paid_claim === true;

      const pickupTx = () => withMoneyTx(async (db) => {
        // Lock order: the sale row, then the register. Re-check under the lock
        // so two taps can't take the payment twice.
        const locked = await db.prepare('SELECT status, pickup_status, grand_total FROM sales WHERE id = ? FOR UPDATE').get(sale.id);
        if (locked && locked.pickup_status === 'picked_up') return;
        // If there's a balance due, require payment (manager/owner only can confirm)
        const totalPaid = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale.id)).total) || 0;
        const balanceDue = Math.round((Number(locked.grand_total) - totalPaid) * 100) / 100;

        // Credit sales are deliberately unpaid at pickup time — the balance is
        // settled later, out of band. computeOrderStage() (order-stage.js) and
        // PUT /sales/:id/status already exclude is_credit_sale from this same
        // gate; this route was the one place it was missed, so a credit order's
        // own "Confirm Pickup" one-tap action (which the stage layer correctly
        // offers) 400'd the moment it was tapped. Found live, 2026-09-04.
        let claimedOwnerPaid = false;
        if (ownerPaidClaim) {
          // Customer says they paid the owner: only a counter or owner order
          // with a balance still due may be handed over this way. No money is
          // taken here and the register is not touched.
          if (Number(sale.balance_open) !== 1 || balanceDue <= 0.01) {
            throw new Error(PAY_AT_COUNTER_MESSAGE);
          }
          claimedOwnerPaid = true;
        } else if (balanceDue > 0.01 && !sale.is_credit_sale) {
          // The route's own authorize() already allows counter_staff, but
          // this inline check was never updated to match — missed by
          // sub-project 2's counter_staff parity pass. Extended to match
          // the exact precedent already set for refund/cancel (same trust
          // as manager), rather than leaving counter staff — who actually
          // run the counter and collect pickup payment in practice — hard
          // blocked from confirming their own sale (found live during the
          // sub-project 4 audit, 2026-09-01).
          if (!['owner', 'manager', 'counter_staff'].includes(req.user.role)) {
            throw new Error('Only manager/owner/counter staff can confirm pickup payment');
          }
          const paidNow = parseFloat(payment_amount) || 0;
          if (paidNow <= 0) {
            throw new Error(`Balance due: ₹${balanceDue.toFixed(2)}. Please collect payment before marking as picked up.`);
          }
          if (paidNow > balanceDue + 0.009) {
            throw new Error(`Balance due: ₹${balanceDue.toFixed(2)}. That's more than is due. Check the amount and try again.`);
          }
          const register = await lockOpenRegister(db, sale.location_id);
          if ((payment_method || 'cash') === 'cash' && !register) {
            throw new Error(REGISTER_CLOSED_MESSAGE);
          }
          // Record the payment
          await db.prepare(
            'INSERT INTO payments (sale_id, method, amount, reference_number, received_by) VALUES (?, ?, ?, ?, ?)'
          ).run(sale.id, payment_method || 'cash', paidNow, payment_reference ? `PICKUP-${payment_reference}` : 'PICKUP', req.user.id);

          // Update the open register (locked above)
          if (register) {
            if ((payment_method || 'cash') === 'cash') {
              // Adds the cash, like every other payment route. (It used to
              // rebuild expected_cash from the running totals, which dropped
              // the session's cash expenses.)
              await db.prepare('UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ? WHERE id = ?')
                .run(paidNow, paidNow, register.id);
            } else if (payment_method === 'card') {
              await db.prepare('UPDATE cash_registers SET total_card_sales = total_card_sales + ? WHERE id = ?').run(paidNow, register.id);
            } else if (payment_method === 'upi') {
              await db.prepare('UPDATE cash_registers SET total_upi_sales = total_upi_sales + ? WHERE id = ?').run(paidNow, register.id);
            }
          }

          // Recalculate payment status
          const newTotalPaid = totalPaid + paidNow;
          let paymentStatus = 'pending';
          if (Math.round(newTotalPaid * 100) >= Math.round(Number(locked.grand_total) * 100) - 1) paymentStatus = 'paid';
          else if (newTotalPaid > 0) paymentStatus = 'partial';
          await db.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paymentStatus, sale.id);

          // Update customer credit if applicable (a pickup has no sender, so
          // the dues customer is the customer)
          if (sale.customer_id && paidNow > 0 && affectsDues(sale)) {
            await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paidNow, sale.customer_id);
          }
        }

        await db.prepare(`
          UPDATE sales SET pickup_status = 'picked_up', picked_up_at = ?,
            status = 'completed', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nowLocal(), sale.id);
        if (claimedOwnerPaid) {
          await db.prepare('UPDATE sales SET owner_paid_claim_at = ?, owner_paid_claim_by = ? WHERE id = ?')
            .run(nowLocal(), req.user.id, sale.id);
        }
      });

      await pickupTx();

      res.json({ success: true, message: 'Order picked up by customer' });
      settleAlerts({ saleId: sale.id });
    } catch (err) {
      if (err.message.includes('Balance due') || err.message === PAY_AT_COUNTER_MESSAGE || err.message.includes('Only manager') || err.message.includes("Register isn't open")) {
        return res.status(400).json({ success: false, message: err.message });
      }
      next(err);
    }
  }
);

// ═══════════════════════════════════════════════════════════════
// CUSTOMER ORDER VIEWS
// ═══════════════════════════════════════════════════════════════

// ─── GET /api/deliveries/customer/orders ─────────────────────
// Customer views their own orders with payment status & dues
router.get('/customer/orders', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const customerId = req.user.id;

    const orders = await db.prepare(`
      SELECT s.id, s.sale_number, s.order_type, s.status, s.grand_total,
             s.payment_status, s.delivery_address, s.scheduled_date, s.scheduled_time,
             s.pickup_status, s.created_at,
             l.name as location_name,
             COALESCE(SUM(p.amount), 0) as total_paid
      FROM sales s
      LEFT JOIN locations l ON s.location_id = l.id
      LEFT JOIN payments p ON p.sale_id = s.id
      WHERE s.customer_id = ? AND s.status != 'cancelled'
      GROUP BY s.id
      ORDER BY s.created_at DESC
    `).all(customerId);

    // Calculate balance due per order
    const result = orders.map(o => ({
      ...o,
      balance_due: Math.max(0, o.grand_total - o.total_paid),
    }));

    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// ─── GET /api/deliveries/customer/dues ───────────────────────
// Customer or manager views outstanding dues per order for a customer
router.get('/customer/dues', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    let customerId = req.user.id;

    // Manager/owner can query for a specific customer
    if (['owner', 'manager', 'employee', 'counter_staff'].includes(req.user.role) && req.query.customer_id) {
      customerId = parseInt(req.query.customer_id);
    }

    const orders = await db.prepare(`
      SELECT s.id, s.sale_number, s.order_type, s.status, s.grand_total,
             s.payment_status, s.created_at,
             COALESCE(SUM(p.amount), 0) as total_paid
      FROM sales s
      LEFT JOIN payments p ON p.sale_id = s.id
      WHERE s.customer_id = ? AND s.payment_status IN ('pending', 'partial') AND s.status != 'cancelled'
      GROUP BY s.id
      ORDER BY s.created_at ASC
    `).all(customerId);

    const result = orders.map(o => ({
      ...o,
      balance_due: Math.max(0, o.grand_total - o.total_paid),
    }));

    const totalDue = result.reduce((s, o) => s + o.balance_due, 0);

    res.json({ success: true, data: { orders: result, total_due: totalDue } });
  } catch (err) { next(err); }
});

module.exports = router;
