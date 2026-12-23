const express = require('express');
const { body, query, validationResult } = require('express-validator');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { createNotification, notifyByRole } = require('./notifications');
const { settleAlerts } = require('../utils/alert-events');
const { todayStr: localToday, nowLocal } = require('../utils/time');
const { safeParseJSON } = require('../utils/json');
const { signLineImages } = require('../utils/gallery-signed');

const router = express.Router();

// Batch-attaches a `materials` array (recipe/BOM or custom materials, with
// live stock levels) to each task in place. Requires each task to already
// carry `product_id`, `quantity`, `location_id`, and `custom_materials_json`
// (aliased from sale_items.custom_materials) from the caller's SELECT.
// Extracted from GET /tasks so GET /my-tasks (used by the Dashboard's
// florist/employee task cards) can show the same "what to grab" info
// without duplicating this batch-fetch logic (2026-08-31 follow-up).
async function attachMaterialsToTasks(db, tasks) {
  // ⚡ OPTIMIZATION: Batch fetch all BOMs at once (not per task)
  const productIds = [...new Set(tasks.filter(t => t.product_id).map(t => t.product_id))];
  const allBomsData = {};
  if (productIds.length > 0) {
    const placeholders = productIds.map(() => '?').join(',');
    const boms = await db.prepare(`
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

    for (const bom of boms) {
      if (!allBomsData[bom.product_id]) allBomsData[bom.product_id] = [];
      allBomsData[bom.product_id].push(bom);
    }
  }

  // ⚡ OPTIMIZATION: Batch fetch ALL material stock at once (not per task per material)
  const materialIds = new Set();
  for (const task of tasks) {
    if (task.custom_materials) {
      for (const cm of task.custom_materials) materialIds.add(cm.material_id);
    }
  }
  for (const bom of Object.values(allBomsData).flat()) {
    materialIds.add(bom.material_id);
  }

  const stockMap = new Map(); // Key: "materialId-locationId"
  if (materialIds.size > 0) {
    const locationIds = [...new Set(tasks.map(t => t.location_id))];
    const matPlaceholders = [...materialIds].map(() => '?').join(',');
    const locPlaceholders = locationIds.map(() => '?').join(',');
    const stocks = await db.prepare(`
      SELECT material_id, location_id, quantity
      FROM material_stock
      WHERE material_id IN (${matPlaceholders}) AND location_id IN (${locPlaceholders})
    `).all(...materialIds, ...locationIds);

    for (const stock of stocks) {
      stockMap.set(`${stock.material_id}-${stock.location_id}`, stock.quantity);
    }
  }

  // Attach materials to tasks with O(1) lookups
  for (const task of tasks) {
    task.custom_materials = safeParseJSON(task.custom_materials_json, null);
    delete task.custom_materials_json;

    if (task.custom_materials && task.custom_materials.length > 0) {
      task.materials = task.custom_materials.map(cm => {
        const quantity = stockMap.get(`${cm.material_id}-${task.location_id}`) || 0;
        const needed = (cm.qty_per_unit || cm.qty || cm.quantity || 1) * task.quantity;
        return {
          material_id: cm.material_id,
          material_name: cm.name || cm.material_name || 'Material',
          qty_per_unit: cm.qty_per_unit || cm.qty || cm.quantity || 1,
          total_needed: needed,
          in_stock: quantity,
          sufficient: quantity >= needed,
        };
      });
    } else if (task.product_id && allBomsData[task.product_id]) {
      task.materials = allBomsData[task.product_id].map(b => {
        const quantity = stockMap.get(`${b.material_id}-${task.location_id}`) || 0;
        const needed = b.qty_per_unit * task.quantity;
        return {
          ...b,
          total_needed: needed,
          in_stock: quantity,
          sufficient: quantity >= needed,
        };
      });
    } else {
      task.materials = [];
    }
  }
  return tasks;
}

// Batch-attaches a `voice_notes` array (from sale_attachments, type=voice_note)
// to each task in place, keyed by the task's sale_id. A sale can carry more
// than one voice note (e.g. a follow-up call changing instructions), so this
// is a one-to-many fan-out done as a single grouped query, not per-task.
async function attachVoiceNotesToTasks(db, tasks) {
  const saleIds = [...new Set(tasks.filter(t => t.sale_id).map(t => t.sale_id))];
  // Keyed by sale_id for order-level notes (sale_item_id IS NULL — a
  // general instruction relevant to everyone prepping this order), and by
  // "saleId:itemId" for notes tied to one specific item. Without this
  // split every task on a multi-item order showed every voice note
  // attached to the sale, regardless of which item it was actually about
  // (2026-08-31 fix — sale_attachments.sale_item_id exists precisely to
  // avoid this, it just wasn't being used here yet).
  const orderLevelNotes = {};
  const itemLevelNotes = {};
  if (saleIds.length > 0) {
    const placeholders = saleIds.map(() => '?').join(',');
    const notes = await db.prepare(`
      SELECT sa.id, sa.sale_id, sa.sale_item_id, sa.file_url, sa.duration_seconds, sa.created_at,
             u.name as uploaded_by_name
      FROM sale_attachments sa
      LEFT JOIN users u ON sa.uploaded_by = u.id
      WHERE sa.sale_id IN (${placeholders}) AND sa.type = 'voice_note'
      ORDER BY sa.created_at ASC
    `).all(...saleIds);
    for (const note of notes) {
      if (note.sale_item_id) {
        const key = `${note.sale_id}:${note.sale_item_id}`;
        if (!itemLevelNotes[key]) itemLevelNotes[key] = [];
        itemLevelNotes[key].push(note);
      } else {
        if (!orderLevelNotes[note.sale_id]) orderLevelNotes[note.sale_id] = [];
        orderLevelNotes[note.sale_id].push(note);
      }
    }
  }
  for (const task of tasks) {
    const itemKey = `${task.sale_id}:${task.sale_item_id}`;
    task.voice_notes = [
      ...(orderLevelNotes[task.sale_id] || []),
      ...(task.sale_item_id ? (itemLevelNotes[itemKey] || []) : []),
    ];
  }
  return tasks;
}

// ═══════════════════════════════════════════════════════════════
// PRODUCE — Staff makes products for display (not tied to an order)
// ═══════════════════════════════════════════════════════════════

router.post(
  '/produce',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'),
  [
    body('product_id').isInt().withMessage('Product is required'),
    body('location_id').isInt().withMessage('Location is required'),
    body('quantity').isInt({ min: 1 }).withMessage('Quantity must be at least 1'),
    body('notes').optional().trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { product_id, location_id, quantity, notes } = req.body;

      // Get product & BOM
      const product = db.prepare('SELECT id, name FROM products WHERE id = ? AND is_active = 1').get(product_id);
      if (!product) return res.status(404).json({ success: false, message: 'Product not found' });

      const bom = db.prepare('SELECT material_id, quantity as qty_needed FROM product_materials WHERE product_id = ?').all(product_id);
      if (bom.length === 0) return res.status(400).json({ success: false, message: 'Product has no BOM — cannot produce' });

      // Check material availability
      const getStock = db.prepare('SELECT quantity FROM material_stock WHERE material_id = ? AND location_id = ?');
      for (const b of bom) {
        const needed = b.qty_needed * quantity;
        const stock = getStock.get(b.material_id, location_id);
        if (!stock || stock.quantity < needed) {
          const mat = db.prepare('SELECT name FROM materials WHERE id = ?').get(b.material_id);
          return res.status(400).json({
            success: false,
            message: `Insufficient ${mat?.name || 'material'}: need ${needed}, have ${stock?.quantity || 0}`,
          });
        }
      }

      const produce = db.transaction(() => {
        // 1. Deduct materials
        const deductStock = db.prepare('UPDATE material_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE material_id = ? AND location_id = ?');
        const logMaterialTx = db.prepare(
          `INSERT INTO material_transactions (material_id, location_id, type, quantity, reference_type, reference_id, notes, created_by, created_at)
           VALUES (?, ?, 'usage', ?, 'production', ?, ?, ?, ?)`
        );
        for (const b of bom) {
          const usedQty = b.qty_needed * quantity;
          deductStock.run(usedQty, b.material_id, location_id);
          logMaterialTx.run(b.material_id, location_id, usedQty, product_id, `Produced ${quantity}x ${product.name}`, req.user.id, nowLocal());
        }

        // 2. Add to product_stock
        const existing = db.prepare('SELECT id, quantity FROM product_stock WHERE product_id = ? AND location_id = ?').get(product_id, location_id);
        if (existing) {
          db.prepare('UPDATE product_stock SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(quantity, existing.id);
        } else {
          db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, ?)').run(product_id, location_id, quantity);
        }

        // 3. Log production
        const logResult = db.prepare(
          'INSERT INTO production_logs (product_id, location_id, quantity, produced_by, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(product_id, location_id, quantity, req.user.id, notes || '', nowLocal());

        return logResult.lastInsertRowid;
      });

      const logId = produce();
      const log = db.prepare(`
        SELECT pl.*, p.name as product_name, u.name as produced_by_name
        FROM production_logs pl
        JOIN products p ON pl.product_id = p.id
        JOIN users u ON pl.produced_by = u.id
        WHERE pl.id = ?
      `).get(logId);

      // Return updated stock
      const stock = db.prepare('SELECT quantity FROM product_stock WHERE product_id = ? AND location_id = ?').get(product_id, location_id);

      res.status(201).json({ success: true, data: { log, ready_qty: stock?.quantity || 0 } });
    } catch (err) { next(err); }
  }
);

// ═══════════════════════════════════════════════════════════════
// CUSTOM PRODUCE — Create a product on the fly and add to stock
// ═══════════════════════════════════════════════════════════════

router.post(
  '/produce/custom',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'),
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('location_id').isInt().withMessage('Location is required'),
    body('quantity').isInt({ min: 1 }).withMessage('Quantity must be at least 1'),
    body('selling_price').isFloat({ min: 0 }).withMessage('Price is required'),
    body('category').optional().trim(),
    body('materials').optional().isArray(),
    body('notes').optional().trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { name, location_id, quantity, selling_price, category, materials, notes } = req.body;

      const loc = db.prepare('SELECT id FROM locations WHERE id = ?').get(location_id);
      if (!loc) return res.status(404).json({ success: false, message: 'Location not found' });

      const result = db.transaction(() => {
        // 1. Create the product
        const sku = 'CUST-' + Date.now().toString(36).toUpperCase();
        const prodResult = db.prepare(
          `INSERT INTO products (name, sku, category, type, selling_price, is_active, created_by)
           VALUES (?, ?, ?, 'standard', ?, 1, ?)`
        ).run(name, sku, category || 'other', selling_price, req.user.id);
        const productId = prodResult.lastInsertRowid;

        // 2. Add BOM materials and deduct stock if provided
        if (materials && materials.length > 0) {
          const getStock = db.prepare('SELECT quantity FROM material_stock WHERE material_id = ? AND location_id = ?');
          const deductStock = db.prepare('UPDATE material_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE material_id = ? AND location_id = ?');
          const logTx = db.prepare(
            `INSERT INTO material_transactions (material_id, location_id, type, quantity, reference_type, reference_id, notes, created_by, created_at)
             VALUES (?, ?, 'usage', ?, 'production', ?, ?, ?, ?)`
          );
          const insertBom = db.prepare('INSERT INTO product_materials (product_id, material_id, quantity) VALUES (?, ?, ?)');

          for (const m of materials) {
            if (!m.material_id || !m.quantity || m.quantity <= 0) continue;
            insertBom.run(productId, m.material_id, m.quantity);

            const totalNeeded = m.quantity * quantity;
            const stock = getStock.get(m.material_id, location_id);
            if (stock && stock.quantity >= totalNeeded) {
              deductStock.run(totalNeeded, m.material_id, location_id);
              logTx.run(m.material_id, location_id, totalNeeded, productId, `Custom produced ${quantity}x ${name}`, req.user.id, nowLocal());
            }
          }
        }

        // 3. Add to product_stock
        db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, ?)').run(productId, location_id, quantity);

        // 4. Log production
        const logResult = db.prepare(
          'INSERT INTO production_logs (product_id, location_id, quantity, produced_by, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(productId, location_id, quantity, req.user.id, notes || `Custom: ${name}`, nowLocal());

        return { productId, logId: logResult.lastInsertRowid };
      })();

      const product = db.prepare('SELECT * FROM products WHERE id = ?').get(result.productId);
      const stock = db.prepare('SELECT quantity FROM product_stock WHERE product_id = ? AND location_id = ?').get(result.productId, location_id);

      res.status(201).json({
        success: true,
        data: { product, ready_qty: stock?.quantity || 0 },
      });
    } catch (err) { next(err); }
  }
);

// ═══════════════════════════════════════════════════════════════
// PRODUCT STOCK — Adjust ready product inventory
// ═══════════════════════════════════════════════════════════════

// GET /api/production/product-stock — Get all product stock across locations
router.get('/product-stock', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;

    let sql = `
      SELECT ps.*, p.name as product_name, p.sku, p.selling_price, p.image_url,
             l.name as location_name
      FROM product_stock ps
      JOIN products p ON ps.product_id = p.id
      JOIN locations l ON ps.location_id = l.id
      WHERE p.is_active = 1
    `;
    const params = [];
    if (location_id) { sql += ' AND ps.location_id = ?'; params.push(Number(location_id)); }
    sql += ' ORDER BY p.name ASC';

    const stock = await db.prepare(sql).all(...params);
    res.json({ success: true, data: stock });
  } catch (err) { next(err); }
});

// POST /api/production/product-stock/adjust — Manual stock adjustment (wastage, correction)
router.post(
  '/product-stock/adjust',
  authenticate,
  authorize('owner', 'manager'),
  [
    body('product_id').isInt(),
    body('location_id').isInt(),
    body('adjustment').isNumeric().withMessage('Adjustment amount is required'),
    body('reason').optional().trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { product_id, location_id, adjustment, reason } = req.body;

      const existing = db.prepare('SELECT id, quantity FROM product_stock WHERE product_id = ? AND location_id = ?').get(product_id, location_id);
      const currentQty = existing ? existing.quantity : 0;
      const newQty = Math.max(0, currentQty + adjustment);

      if (existing) {
        db.prepare('UPDATE product_stock SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newQty, existing.id);
      } else {
        db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, ?)').run(product_id, location_id, newQty);
      }

      // Log as production with notes indicating adjustment
      db.prepare(
        'INSERT INTO production_logs (product_id, location_id, quantity, produced_by, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(product_id, location_id, adjustment, req.user.id, `Adjustment: ${reason}`, nowLocal());

      res.json({ success: true, data: { product_id, location_id, previous_qty: currentQty, new_qty: newQty } });
    } catch (err) { next(err); }
  }
);

// ═══════════════════════════════════════════════════════════════
// PRODUCTION TASKS — Order-driven task management
// ═══════════════════════════════════════════════════════════════

// GET /api/production/tasks — Get all production tasks (queue)
router.get('/tasks', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, status, assigned_to, sale_id } = req.query;

    let sql = `
      SELECT pt.*,
             p.name as product_name, p.sku as product_sku, p.image_url as product_image,
             s.sale_number, s.order_type, s.customer_name, s.scheduled_date, s.scheduled_time, s.special_instructions as order_special_instructions,
             si.product_name AS item_product_name, si.special_instructions AS item_special_instructions, si.image_url AS item_image_url, si.custom_materials AS custom_materials_json,
             l.name as location_name,
             a.name as assigned_to_name,
             pk.name as picked_by_name
      FROM production_tasks pt
      LEFT JOIN products p ON pt.product_id = p.id
      JOIN sales s ON pt.sale_id = s.id
      LEFT JOIN sale_items si ON pt.sale_item_id = si.id
      JOIN locations l ON pt.location_id = l.id
      LEFT JOIN users a ON pt.assigned_to = a.id
      LEFT JOIN users pk ON pt.picked_by = pk.id
      WHERE 1=1
    `;
    const params = [];

    // If no explicit status filter, default to active queue:
    // - hide cancelled tasks
    // - hide tasks whose associated order/sale is already 'completed' or 'cancelled'
    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        sql += ' AND pt.status = ?';
        params.push(statuses[0]);
      } else if (statuses.length > 1) {
        sql += ` AND pt.status IN (${statuses.map(() => '?').join(',')})`;
        params.push(...statuses);
      }
    } else {
      sql += " AND pt.status != 'cancelled'";
      sql += " AND s.status NOT IN ('completed', 'cancelled')";
    }

    if (location_id) { sql += ' AND pt.location_id = ?'; params.push(Number(location_id)); }
    if (assigned_to) { sql += ' AND (pt.assigned_to = ? OR pt.picked_by = ?)'; params.push(Number(assigned_to), Number(assigned_to)); }
    if (sale_id) { sql += ' AND pt.sale_id = ?'; params.push(Number(sale_id)); }

    // Scope by location for employees and managers
    if (['employee', 'counter_staff', 'florist_staff', 'manager'].includes(req.user.role)) {
      const userLocs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(req.user.id)).map(r => r.location_id);
      if (userLocs.length > 0 && !location_id) {
        sql += ` AND pt.location_id IN (${userLocs.map(() => '?').join(',')})`;
        params.push(...userLocs);
      }
    }

    sql += ` ORDER BY
      CASE WHEN pt.status = 'completed' THEN 1 ELSE 0 END,
      CASE pt.priority WHEN 'urgent' THEN 0 ELSE 1 END,
      CASE pt.status WHEN 'in_progress' THEN 0 WHEN 'assigned' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
      s.scheduled_date ASC NULLS LAST,
      pt.created_at DESC`;

    const tasks = await db.prepare(sql).all(...params);

    await attachMaterialsToTasks(db, tasks);
    await attachVoiceNotesToTasks(db, tasks);
    // A gallery picture on a line goes out as a signed link to its watermarked copy.
    await signLineImages(db, req.user, tasks, ['item_image_url', 'product_image']);

    res.json({ success: true, data: tasks });
  } catch (err) { next(err); }
});

// GET /api/production/my-tasks — Current employee's tasks
router.get('/my-tasks', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const tasks = await db.prepare(`
      SELECT pt.*,
             p.name as product_name, p.sku as product_sku, p.image_url as product_image,
             s.sale_number, s.order_type, s.customer_name, s.scheduled_date, s.scheduled_time, s.special_instructions as order_special_instructions,
             si.product_name AS item_product_name, si.special_instructions AS item_special_instructions, si.image_url AS item_image_url,
             si.custom_materials AS custom_materials_json,
             l.name as location_name
      FROM production_tasks pt
      LEFT JOIN products p ON pt.product_id = p.id
      JOIN sales s ON pt.sale_id = s.id
      LEFT JOIN sale_items si ON pt.sale_item_id = si.id
      JOIN locations l ON pt.location_id = l.id
      WHERE (pt.assigned_to = ? OR pt.picked_by = ?)
        AND (
          pt.status IN ('assigned', 'in_progress')
          -- "Done Today" on the dashboard needs same-day completions too --
          -- the original query only ever returned assigned/in_progress,
          -- so that stat was silently always zero (2026-08-31 fix).
          -- NOTE: no apostrophes in this comment block, ever -- database-async.js's
          -- bindParams() toggles its "inside a string" flag on every single quote
          -- character with no awareness of -- comments, so one stray apostrophe
          -- here desyncs placeholder counting for the rest of the query and 500s
          -- this endpoint for every caller (found live, 2026-09-01: this exact
          -- typo -- "today's" -- broke every florist/employee's My Tasks).
          OR (pt.status = 'completed' AND pt.completed_at::date = (?)::date)
        )
      ORDER BY
        CASE pt.priority WHEN 'urgent' THEN 0 ELSE 1 END,
        pt.created_at ASC
    `).all(req.user.id, req.user.id, localToday());

    // Dashboard task cards show materials-to-grab + voice-note playback
    // inline (2026-08-31 follow-up) — same batch helpers GET /tasks uses.
    await attachMaterialsToTasks(db, tasks);
    await attachVoiceNotesToTasks(db, tasks);
    // A gallery picture on a line goes out as a signed link to its watermarked copy.
    await signLineImages(db, req.user, tasks, ['item_image_url', 'product_image']);

    res.json({ success: true, data: tasks });
  } catch (err) { next(err); }
});

// GET /api/production/assignable-staff — who can be given production work,
// for the "who is preparing this?" picker.
//
// Deliberately NOT GET /auth/staff-roster: that endpoint is callable
// unauthenticated (LockScreen uses it pre-login) and filters
// `employee_code IS NOT NULL`, which is right for PIN entry and wrong here —
// all four of this shop's live `employee` accounts have no code, so the roster
// excludes exactly the people who do the prep work. It also returns no `role`,
// so callers cannot filter to prep staff. Same narrow-endpoint precedent as
// GET /deliveries/partners.
//
// The role list is NOT a judgement call — it is a transcription of the roles
// PUT /production/tasks/:id/assign actually accepts as a task target (see its
// `SELECT ... WHERE id = ? AND role IN (...)` guard below). The two must stay
// in sync in BOTH directions: a role here that assign rejects is a dead option
// that 404s the moment someone taps it, and a role assign accepts but that is
// missing here is an ability silently taken away from whoever holds it today.
//
// It deliberately returns MORE than either caller shows, and does NOT
// pre-filter. Both screens narrow client-side, to different subsets, on the
// `role` this returns with every row. Both lists live in
// app/src/constants/orderDisplay.js:
//
//   returned here            owner, manager, employee, counter_staff, florist_staff
//   SaleDetailScreen shows          employee, counter_staff, florist_staff  <- ASSIGNABLE_STAFF_ROLES
//   DashboardScreen shows           employee, florist_staff                 <- PREP_ROLES
//
// Manager and owner are genuinely assignable here (verified live: both return
// 200 from the assign route) and are left off BOTH screens on purpose — a
// picker read at counter speed gets worse with every name that is not the
// answer. Counter staff can hold a task, which is why SaleDetail offers them,
// but they do not make bouquets, which is why the dashboard does not.
//
// Those are per-screen editorial choices, and that is exactly why neither is a
// query parameter: pushing one screen's subset into the server would put its
// choice into a shared contract and break the other caller. One endpoint, one
// meaning ("who may hold a production task"), and each screen decides how much
// of it to show.
//
// DISTINCT is load-bearing, not decoration: the LEFT JOIN on user_locations
// emits one row per location a person is attached to, so anyone assigned to
// two shops would otherwise appear twice in the picker.
router.get(
  '/assignable-staff',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  async (req, res, next) => {
    try {
      const db = await getAsyncDb();
      const { location_id } = req.query;
      let sql = `
        SELECT DISTINCT u.id, u.name, u.role, u.job_title
        FROM users u
        LEFT JOIN user_locations ul ON ul.user_id = u.id
        WHERE u.role IN ('owner', 'manager', 'employee', 'counter_staff', 'florist_staff')
          AND u.is_active = 1
      `;
      const params = [];
      if (location_id) { sql += ' AND ul.location_id = ?'; params.push(parseInt(location_id, 10)); }
      sql += ' ORDER BY u.name ASC';
      const staff = await db.prepare(sql).all(...params);
      res.json({ success: true, staff });
    } catch (err) { next(err); }
  }
);

// PUT /api/production/tasks/:id/assign — Manager/counter staff assigns a
// task to prep staff. Counter staff granted this 2026-08-31 — they're the
// ones logging orders and are the natural person to hand a task to a
// florist, and the assignable-staff picker already listed florist_staff
// as an option without this actually working server-side.
router.put(
  '/tasks/:id/assign',
  authenticate,
  authorize('owner', 'manager', 'counter_staff'),
  [body('assigned_to').isInt().withMessage('Employee is required')],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const task = db.prepare('SELECT * FROM production_tasks WHERE id = ?').get(req.params.id);
      if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
      if (task.status === 'completed' || task.status === 'cancelled') {
        return res.status(400).json({ success: false, message: 'Cannot assign a finished task' });
      }

      const { assigned_to } = req.body;
      const employee = db.prepare("SELECT id, name FROM users WHERE id = ? AND role IN ('employee','counter_staff','florist_staff','manager','owner')").get(assigned_to);
      if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });

      db.prepare("UPDATE production_tasks SET assigned_to = ?, status = 'assigned', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(assigned_to, task.id);

      const updated = db.prepare(`
        SELECT pt.*, p.name as product_name, a.name as assigned_to_name
        FROM production_tasks pt
        JOIN products p ON pt.product_id = p.id
        LEFT JOIN users a ON pt.assigned_to = a.id
        WHERE pt.id = ?
      `).get(task.id);

      res.json({ success: true, data: updated });

      // Notify assigned employee
      createNotification({
        userIds: assigned_to,
        title: 'Task Assigned',
        body: `You've been assigned: ${task.quantity || ''}x ${updated.product_name || 'product'}`,
        type: 'production',
        data: { taskId: task.id, screen: 'ProductionQueue' },
      });
    } catch (err) { next(err); }
  }
);

// PUT /api/production/tasks/:id/pick — Employee self-picks a task
router.put(
  '/tasks/:id/pick',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'),
  (req, res, next) => {
    try {
      const db = getDb();
      const task = db.prepare('SELECT * FROM production_tasks WHERE id = ?').get(req.params.id);
      if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
      if (task.status !== 'pending') {
        return res.status(400).json({ success: false, message: 'Only pending tasks can be picked' });
      }

      db.prepare("UPDATE production_tasks SET picked_by = ?, assigned_to = ?, status = 'assigned', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(req.user.id, req.user.id, task.id);

      const updated = db.prepare(`
        SELECT pt.*, p.name as product_name, a.name as assigned_to_name
        FROM production_tasks pt
        JOIN products p ON pt.product_id = p.id
        LEFT JOIN users a ON pt.assigned_to = a.id
        WHERE pt.id = ?
      `).get(task.id);

      res.json({ success: true, data: updated });
    } catch (err) { next(err); }
  }
);

// PUT /api/production/tasks/:id/start — Begin working on a task
router.put(
  '/tasks/:id/start',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'),
  (req, res, next) => {
    try {
      const db = getDb();
      const task = db.prepare('SELECT * FROM production_tasks WHERE id = ?').get(req.params.id);
      if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
      if (task.status !== 'assigned') {
        return res.status(400).json({ success: false, message: 'Only assigned tasks can be started' });
      }
      // Only the assigned person or a manager can start — UNLESS
      // pref_flexible_task_assignment is on (default), which restores the
      // any-staff-can-work-any-task behavior this project had before this
      // gate shipped. Owner can turn it off for strict per-assignee
      // enforcement. Missing row (never seeded yet) reads as ON, matching
      // the seed default below and SaleDetailScreen.js's identical check.
      const flexRow = db.prepare("SELECT value FROM settings WHERE key = 'pref_flexible_task_assignment'").get();
      const flexibleAssignment = flexRow?.value !== '0';
      if (!flexibleAssignment && ['employee', 'counter_staff', 'florist_staff'].includes(req.user.role) && task.assigned_to !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Not your task' });
      }

      db.prepare("UPDATE production_tasks SET status = 'in_progress', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(task.id);

      // Also update the sale to 'preparing' if not already
      const sale = db.prepare('SELECT status FROM sales WHERE id = ?').get(task.sale_id);
      if (sale && sale.status === 'pending') {
        db.prepare("UPDATE sales SET status = 'preparing', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(task.sale_id);
      }

      res.json({ success: true, message: 'Task started' });
    } catch (err) { next(err); }
  }
);

// Real completion work for one task — material deduction (custom or BOM),
// production logging, marking the task completed. Extracted 2026-09-01 so
// the same TRUTHFUL logic can run from both a single-task complete and a
// bulk "manager override" advance (see PUT /sales/:id/status), instead of
// the override directly flipping production_tasks.status and claiming
// stock_deducted=1 without ever actually deducting anything (found live —
// a real, silent inventory-accuracy bug, not just a UX shortcut). Never
// opens its own transaction — the caller wraps this (and, for a bulk
// call, the loop over multiple tasks) in one db.transaction() so a
// multi-task advance is atomic together. Returns the list of material_ids
// touched, for the caller's own low-stock-alert check.
function completeProductionTaskCore(db, task, userId) {
  const standardBom = db.prepare('SELECT material_id, quantity as qty_needed FROM product_materials WHERE product_id = ?').all(task.product_id || 0);
  const sale = db.prepare('SELECT sale_number FROM sales WHERE id = ?').get(task.sale_id);

  let customMats = null;
  if (task.sale_item_id) {
    const si = db.prepare('SELECT custom_materials FROM sale_items WHERE id = ?').get(task.sale_item_id);
    customMats = safeParseJSON(si?.custom_materials, null);
  }

  const materialsToDeduct = (customMats && customMats.length > 0)
    ? customMats.map(cm => ({ material_id: cm.material_id, qty_needed: cm.qty_per_unit || cm.qty || cm.quantity || 1 }))
    : standardBom;

  if (materialsToDeduct.length > 0) {
    const logPlaceholders = materialsToDeduct.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const logParams = [];
    for (const b of materialsToDeduct) {
      const usedQty = b.qty_needed * task.quantity;
      logParams.push(b.material_id, task.location_id, 'usage', usedQty, 'sale', task.sale_id, `Task #${task.id} for ${sale?.sale_number || ''}`, userId, nowLocal());
    }
    db.prepare(`INSERT INTO material_transactions (material_id, location_id, type, quantity, reference_type, reference_id, notes, created_by, created_at) VALUES ${logPlaceholders}`).run(...logParams);

    let updateCases = '';
    const updateParams = [];
    for (const b of materialsToDeduct) {
      const usedQty = b.qty_needed * task.quantity;
      updateCases += ' WHEN material_id = ? THEN ?';
      updateParams.push(b.material_id, usedQty);
    }
    const matIdPlaceholders = materialsToDeduct.map(() => '?').join(',');
    const caseQuery = `UPDATE material_stock SET quantity = GREATEST(0, quantity - CASE ${updateCases} ELSE 0 END), updated_at = CURRENT_TIMESTAMP WHERE location_id = ? AND material_id IN (${matIdPlaceholders})`;
    db.prepare(caseQuery).run(...updateParams, task.location_id, ...materialsToDeduct.map(b => b.material_id));
  }

  if (task.sale_item_id) {
    db.prepare('UPDATE sale_items SET materials_deducted = 1 WHERE id = ?').run(task.sale_item_id);
  }

  db.prepare(
    'INSERT INTO production_logs (product_id, location_id, quantity, sale_id, task_id, produced_by, notes) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(task.product_id, task.location_id, task.quantity, task.sale_id, task.id, userId, `Order ${sale?.sale_number || ''}`);

  db.prepare("UPDATE production_tasks SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(task.id);

  return materialsToDeduct.map((m) => m.material_id);
}

// PUT /api/production/tasks/:id/complete — Task done: deduct materials, log production
router.put(
  '/tasks/:id/complete',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'),
  (req, res, next) => {
    try {
      const db = getDb();
      const task = db.prepare('SELECT * FROM production_tasks WHERE id = ?').get(req.params.id);
      if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
      if (task.status === 'completed' || task.status === 'cancelled') {
        return res.status(400).json({ success: false, message: 'Task already finished' });
      }
      // Same pref_flexible_task_assignment gate as /tasks/:id/start above —
      // see that comment for the reasoning. Kept as its own read rather than
      // sharing one across routes, matching this file's existing per-route
      // settings-lookup style (e.g. pref_walkin_auto_complete below).
      const flexRow = db.prepare("SELECT value FROM settings WHERE key = 'pref_flexible_task_assignment'").get();
      const flexibleAssignment = flexRow?.value !== '0';
      if (!flexibleAssignment && ['employee', 'counter_staff', 'florist_staff'].includes(req.user.role) && task.assigned_to !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Not your task' });
      }

      let deductedMaterialIds = [];
      const completeTx = db.transaction(() => {
        deductedMaterialIds = completeProductionTaskCore(db, task, req.user.id);

        // ⚡ OPTIMIZED: Use single JOIN query instead of COUNT subquery + multiple updates
        //    Determine sale status in one query: if any tasks remain (not completed/cancelled)
        //
        // pickup_status is updated alongside status for the same auto-ready
        // transition — added 2026-09-11 after finding a live pickup order
        // (sale 305) stuck showing under "Preparing" on PickupOrdersScreen
        // with status already 'ready': this route only ever updated the
        // generic `status` column, while PUT /deliveries/pickup/:saleId/ready
        // (the screen's OWN separate "Mark Ready" endpoint) is the only path
        // that also sets pickup_status — so a pickup order whose tasks all
        // completed through the normal per-task flow (confirmed the common
        // case against live data) never got its pickup_status advanced
        // unless someone ALSO happened to tap that other button. Guarded on
        // order_type = 'pickup' so this is a true no-op for every other
        // order type.
        const sql = `
          UPDATE sales SET
            status = CASE
              WHEN NOT EXISTS (
                SELECT 1 FROM production_tasks
                WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')
              ) THEN 'ready'
              ELSE status
            END,
            pickup_status = CASE
              WHEN order_type = 'pickup' AND NOT EXISTS (
                SELECT 1 FROM production_tasks
                WHERE sale_id = ? AND status NOT IN ('completed', 'cancelled')
              ) THEN 'ready_for_pickup'
              ELSE pickup_status
            END,
            stock_deducted = 1,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `;
        db.prepare(sql).run(task.sale_id, task.sale_id, task.sale_id);
      });

      completeTx();
      res.json({ success: true, message: 'Task completed' });
      settleAlerts({ saleId: task.sale_id });

      // Check for low stock alerts after material deduction (BATCHED)
      try {
        const db2 = getDb();
        const matIds = deductedMaterialIds;
        if (matIds.length > 0) {
          const placeholders = matIds.map(() => '?').join(',');
          const lowStocks = db2.prepare(`
            SELECT ms.quantity, m.min_stock_alert, m.name, ms.material_id
            FROM material_stock ms JOIN materials m ON ms.material_id = m.id
            WHERE ms.material_id IN (${placeholders}) AND ms.location_id = ? AND ms.quantity <= m.min_stock_alert AND m.min_stock_alert > 0
          `).all(...matIds, task.location_id);
          
          for (const lowStock of lowStocks) {
            notifyByRole({
              roles: ['owner', 'manager'],
              locationId: task.location_id,
              title: 'Low Stock Alert',
              body: `${lowStock.name} is low: ${lowStock.quantity} remaining (alert threshold: ${lowStock.min_stock_alert})`,
              type: 'low_stock',
              data: { materialId: lowStock.material_id, screen: 'MaterialDetail' },
            });
          }
        }
      } catch (e) { console.error('Low stock check error:', e.message); }

      // Post-completion checks (notifications + auto-complete walk-in)
      try {
        const db2 = getDb();
        const remaining = db2.prepare("SELECT COUNT(*) as cnt FROM production_tasks WHERE sale_id = ? AND status NOT IN ('completed','cancelled')").get(task.sale_id);
        if (remaining.cnt === 0) {
          const sale = db2.prepare('SELECT customer_id, sale_number, order_type, status FROM sales WHERE id = ?').get(task.sale_id);

          // ─── Notify customer order is ready ───────────────────────
          if (sale?.customer_id) {
            createNotification({
              userIds: sale.customer_id,
              title: 'Order Ready',
              body: `Your order ${sale.sale_number} is ready${sale.order_type === 'pickup' ? ' for pickup!' : '!'}`,
              type: 'order_status',
              data: { saleId: task.sale_id, screen: 'CustomerOrderDetail' },
            });
          }

          // ─── Auto-complete walk-in orders if preference is enabled ─
          if (sale?.status === 'ready' && sale.order_type === 'walk_in') {
            const prefRow = db2.prepare("SELECT value FROM settings WHERE key = 'pref_walkin_auto_complete'").get();
            if (prefRow?.value === '1') {
              db2.prepare("UPDATE sales SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(task.sale_id);
              console.log(`[AutoComplete] walk_in order ${sale.sale_number} auto-completed`);
            }
          }
        }
      } catch (e) { console.error('Post-completion check error:', e.message); }
    } catch (err) { next(err); }
  }
);

// ═══════════════════════════════════════════════════════════════
// DASHBOARD SUMMARY — Counts for action items
// ═══════════════════════════════════════════════════════════════

router.get('/dashboard-summary', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;
    const role = req.user.role;

    let locFilter = '';
    const locParams = [];

    if (location_id) {
      locFilter = ' AND location_id = ?';
      locParams.push(Number(location_id));
    } else if (role === 'manager') {
      const userLocs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(req.user.id)).map(r => r.location_id);
      if (userLocs.length > 0) {
        locFilter = ` AND location_id IN (${userLocs.map(() => '?').join(',')})`;
        locParams.push(...userLocs);
      }
    }

    // Pending orders count
    const pendingOrders = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sales WHERE status IN ('pending', 'confirmed')${locFilter}`
    ).get(...locParams);

    // Preparing orders count
    const preparingOrders = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sales WHERE status = 'preparing'${locFilter}`
    ).get(...locParams);

    // Ready orders count
    const readyOrders = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sales WHERE status IN ('ready', 'completed')${locFilter}`
    ).get(...locParams);

    // Unassigned tasks (for managers/owners)
    let taskLocFilter = locFilter.replace(/location_id/g, 'pt.location_id');
    let taskLocParams = [...locParams];
    const unassignedTasks = await db.prepare(
      `SELECT COUNT(*) as cnt FROM production_tasks pt WHERE pt.status = 'pending' AND pt.assigned_to IS NULL${taskLocFilter}`
    ).get(...taskLocParams);

    // Total pending tasks (not completed/cancelled)
    const pendingTasks = await db.prepare(
      `SELECT COUNT(*) as cnt FROM production_tasks pt WHERE pt.status IN ('pending', 'assigned', 'in_progress')${taskLocFilter}`
    ).get(...taskLocParams);

    // Material shortage count (for managers/owners)
    let materialShortages = 0;
    if (role === 'owner' || role === 'manager') {
      let orderLocFilter = '';
      const orderLocParams = [];
      if (location_id) {
        orderLocFilter = ' AND s.location_id = ?';
        orderLocParams.push(Number(location_id));
      } else if (locParams.length > 0) {
        orderLocFilter = ` AND s.location_id IN (${locParams.map(() => '?').join(',')})`;
        orderLocParams.push(...locParams);
      }
      const pendingItems = await db.prepare(`
        SELECT si.product_id, si.quantity, s.location_id
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        WHERE s.status IN ('pending', 'preparing')${orderLocFilter}
          AND si.product_id IS NOT NULL AND si.materials_deducted = 0
      `).all(...orderLocParams);

      // ⚡ OPTIMIZATION: Batch fetch ALL BOMs at once (not per product)
      const productIds = [...new Set(pendingItems.map(item => item.product_id))];
      const bomsMap = {}; // Key: product_id, Value: array of BOM items
      if (productIds.length > 0) {
        const placeholders = productIds.map(() => '?').join(',');
        const boms = await db.prepare(`
          SELECT product_id, material_id, quantity as qty_needed
          FROM product_materials
          WHERE product_id IN (${placeholders})
        `).all(...productIds);
        
        for (const b of boms) {
          if (!bomsMap[b.product_id]) bomsMap[b.product_id] = [];
          bomsMap[b.product_id].push(b);
        }
      }

      // Calculate total material needs per location/material combo
      const materialNeeds = {}; // Key: "material_id_location_id"
      for (const item of pendingItems) {
        const bom = bomsMap[item.product_id] || [];
        for (const b of bom) {
          const key = `${b.material_id}_${item.location_id}`;
          if (!materialNeeds[key]) materialNeeds[key] = { material_id: b.material_id, location_id: item.location_id, needed: 0 };
          materialNeeds[key].needed += b.qty_needed * item.quantity;
        }
      }

      // ⚡ OPTIMIZATION: Batch fetch ALL stock at once (not per material)
      const stockNeeds = Object.values(materialNeeds);
      if (stockNeeds.length > 0) {
        // Fetch all material_stock records in one query
        const pairs = stockNeeds.map(need => [need.material_id, need.location_id]);
        const stockPlaceholders = pairs.map(() => '(?,?)').join(',');
        const stockParams = pairs.flat();
        
        const stocks = await db.prepare(`
          SELECT material_id, location_id, quantity
          FROM material_stock
          WHERE (material_id, location_id) IN (${stockPlaceholders})
        `).all(...stockParams);
        
        const stockMap = new Map();
        for (const stock of stocks) {
          stockMap.set(`${stock.material_id}_${stock.location_id}`, stock.quantity || 0);
        }
        
        // Count shortages with O(1) lookups
        for (const need of stockNeeds) {
          const key = `${need.material_id}_${need.location_id}`;
          const quantity = stockMap.get(key) || 0;
          if (quantity < need.needed) materialShortages++;
        }
      }
    }

    res.json({
      success: true,
      data: {
        pending_orders: pendingOrders.cnt,
        preparing_orders: preparingOrders.cnt,
        ready_orders: readyOrders.cnt,
        unassigned_tasks: unassignedTasks.cnt,
        pending_tasks: pendingTasks.cnt,
        material_shortages: materialShortages,
      },
    });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════
// PRODUCTION STATS — Employee production tracking (incentives)
// ═══════════════════════════════════════════════════════════════

router.get('/stats', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, date_from, date_to, user_id } = req.query;

    const today = localToday();
    const from = date_from || today;
    const to = date_to || today;

    let userFilter = '';
    const params = [from, to];
    if (user_id) { userFilter = ' AND pl.produced_by = ?'; params.push(Number(user_id)); }

    let locFilter = '';
    if (location_id) { locFilter = ' AND pl.location_id = ?'; params.push(Number(location_id)); }

    // Per-employee breakdown
    const byEmployee = await db.prepare(`
      SELECT pl.produced_by, u.name as employee_name,
             COUNT(*) as total_logs,
             SUM(pl.quantity) as total_produced,
             COUNT(DISTINCT pl.product_id) as unique_products
      FROM production_logs pl
      JOIN users u ON pl.produced_by = u.id
      WHERE DATE(pl.created_at) >= ? AND DATE(pl.created_at) <= ?
        AND pl.notes NOT LIKE 'Adjustment:%'
        ${userFilter}${locFilter}
      GROUP BY pl.produced_by, u.name
      ORDER BY total_produced DESC
    `).all(...params);

    // Per-product breakdown
    const params2 = [from, to];
    if (user_id) params2.push(Number(user_id));
    if (location_id) params2.push(Number(location_id));

    const byProduct = await db.prepare(`
      SELECT pl.product_id, p.name as product_name,
             SUM(pl.quantity) as total_produced
      FROM production_logs pl
      JOIN products p ON pl.product_id = p.id
      WHERE DATE(pl.created_at) >= ? AND DATE(pl.created_at) <= ?
        AND pl.notes NOT LIKE 'Adjustment:%'
        ${userFilter}${locFilter}
      GROUP BY pl.product_id, p.name
      ORDER BY total_produced DESC
    `).all(...params2);

    res.json({ success: true, data: { byEmployee, byProduct } });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════
// MATERIAL ALERTS — Check materials needed for upcoming orders
// ═══════════════════════════════════════════════════════════════

router.get('/material-alerts', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id } = req.query;

    // Get all pending/preparing orders' items and their BOM requirements
    let orderFilter = "s.status IN ('pending', 'preparing')";
    const params = [];
    if (location_id) { orderFilter += ' AND s.location_id = ?'; params.push(Number(location_id)); }

    const pendingItems = await db.prepare(`
      SELECT si.product_id, si.quantity, s.location_id, s.sale_number, s.scheduled_date,
             si.materials_deducted
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      WHERE ${orderFilter} AND si.product_id IS NOT NULL AND si.materials_deducted = 0
    `).all(...params);

    // Calculate total materials needed
    const materialNeeds = {};
    const getBOM = db.prepare('SELECT material_id, quantity as qty_needed FROM product_materials WHERE product_id = ?');

    for (const item of pendingItems) {
      const bom = await getBOM.all(item.product_id);
      for (const b of bom) {
        const key = `${b.material_id}_${item.location_id}`;
        if (!materialNeeds[key]) {
          materialNeeds[key] = { material_id: b.material_id, location_id: item.location_id, needed: 0, orders: [] };
        }
        materialNeeds[key].needed += b.qty_needed * item.quantity;
        if (!materialNeeds[key].orders.includes(item.sale_number)) {
          materialNeeds[key].orders.push(item.sale_number);
        }
      }
    }

    // Compare with current stock
    const alerts = [];
    for (const key of Object.keys(materialNeeds)) {
      const need = materialNeeds[key];
      const stock = await db.prepare('SELECT quantity FROM material_stock WHERE material_id = ? AND location_id = ?').get(need.material_id, need.location_id);
      const currentQty = stock ? stock.quantity : 0;
      const shortage = need.needed - currentQty;

      const material = await db.prepare(`
        SELECT m.name, m.sku, mc.unit, mc.name as category_name
        FROM materials m JOIN material_categories mc ON m.category_id = mc.id
        WHERE m.id = ?
      `).get(need.material_id);

      const location = await db.prepare('SELECT name FROM locations WHERE id = ?').get(need.location_id);

      alerts.push({
        material_id: need.material_id,
        material_name: material?.name || 'Unknown',
        material_sku: material?.sku || '',
        unit: material?.unit || 'pcs',
        category: material?.category_name || '',
        location_id: need.location_id,
        location_name: location?.name || 'Unknown',
        needed: need.needed,
        in_stock: currentQty,
        shortage: Math.max(0, shortage),
        sufficient: shortage <= 0,
        order_count: need.orders.length,
      });
    }

    // Sort: shortages first, then by severity
    alerts.sort((a, b) => {
      if (a.sufficient !== b.sufficient) return a.sufficient ? 1 : -1;
      return b.shortage - a.shortage;
    });

    res.json({ success: true, data: alerts });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════
// PRODUCTION LOGS — View production history
// ═══════════════════════════════════════════════════════════════

router.get('/logs', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { location_id, user_id, product_id, date_from, date_to, limit: lim } = req.query;

    let sql = `
      SELECT pl.*, p.name as product_name, p.sku as product_sku,
             u.name as produced_by_name, l.name as location_name,
             s.sale_number
      FROM production_logs pl
      JOIN products p ON pl.product_id = p.id
      JOIN users u ON pl.produced_by = u.id
      JOIN locations l ON pl.location_id = l.id
      LEFT JOIN sales s ON pl.sale_id = s.id
      WHERE 1=1
    `;
    const params = [];

    if (location_id) { sql += ' AND pl.location_id = ?'; params.push(Number(location_id)); }
    if (user_id) { sql += ' AND pl.produced_by = ?'; params.push(Number(user_id)); }
    if (product_id) { sql += ' AND pl.product_id = ?'; params.push(Number(product_id)); }
    if (date_from) { sql += ' AND DATE(pl.created_at) >= ?'; params.push(date_from); }
    if (date_to) { sql += ' AND DATE(pl.created_at) <= ?'; params.push(date_to); }

    sql += ' ORDER BY pl.created_at DESC';
    sql += ` LIMIT ?`;
    params.push(parseInt(lim) || 50);

    const logs = await db.prepare(sql).all(...params);
    res.json({ success: true, data: logs });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports.completeProductionTaskCore = completeProductionTaskCore;
