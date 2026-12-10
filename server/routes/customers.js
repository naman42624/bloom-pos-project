const express = require('express');
const router = express.Router();

function localDateStr(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
}
const { body, validationResult } = require('express-validator');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb, withMoneyTx } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { safeParseJSON } = require('../utils/json');
const { hasOpenRegister, lockOpenRegister, registerClosedError, REGISTER_CLOSED_MESSAGE } = require('../utils/register-guard');
const { generateOrderRequestToken, buildOrderRequestUrl } = require('../utils/order-request-token');
const { writeOffError, recordWriteOff } = require('../utils/write-off');
const { getTimezone, todayStr } = require('../utils/time');
const { loadSettings, subtractMonths } = require('../utils/reminders');
const { toStoredDate, toMonthDay, BAD_DATE_MESSAGE } = require('../utils/special-date');

// What counts as an order: not cancelled, not undone, not a register close top-up.
const ORDER_RULE_SQL = "status <> 'cancelled' AND undone_at IS NULL AND entry_mode IS DISTINCT FROM 'close_topup'";

// ─── GET /api/customers ─────────────────────────────────────
// List all customers (users with role='customer') + any unique phones from sales
// ids whose slips match a search word (sender, receiver, address or card message); fixed SQL, values bound
const DEEP_SEARCH_IDS = `SELECT sender_customer_id FROM customer_slips WHERE sender_customer_id IS NOT NULL
  AND (sender_name ILIKE ? OR receiver_name ILIKE ? OR address ILIKE ? OR card_message ILIKE ?)
  UNION SELECT receiver_customer_id FROM customer_slips WHERE receiver_customer_id IS NOT NULL
  AND (sender_name ILIKE ? OR receiver_name ILIKE ? OR address ILIKE ? OR card_message ILIKE ?)`;

// Orders per customer as sender (slips plus qualifying sales), computed once and joined, not per row.
const ORDER_COUNTS_SQL = `SELECT cid, COUNT(*) AS n FROM (
    SELECT sender_customer_id AS cid FROM customer_slips WHERE sender_customer_id IS NOT NULL
    UNION ALL
    SELECT COALESCE(sender_customer_id, customer_id) AS cid FROM sales
      WHERE ${ORDER_RULE_SQL} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL
  ) x GROUP BY cid`;
const ORDERS_SORT_SQL = 'COALESCE(oc.n, 0)';

// Latest order date per customer as sender: dated slips (year unknown ones skipped) and qualifying sales by shop-local day.
// Has one ? for the time zone.
const LAST_ORDER_SQL = `SELECT cid, MAX(d) AS last_d FROM (
    SELECT sender_customer_id AS cid, slip_date AS d FROM customer_slips
      WHERE sender_customer_id IS NOT NULL AND slip_date IS NOT NULL AND COALESCE(year_unknown, 0) = 0
    UNION ALL
    SELECT COALESCE(sender_customer_id, customer_id) AS cid, COALESCE(scheduled_date, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date) AS d FROM sales
      WHERE ${ORDER_RULE_SQL} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL
  ) x GROUP BY cid`;

const SHOP_DAY = `COALESCE(scheduled_date, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date)`;

// Builds ` AND id IN (...)` clauses for the registered CTE from occasion, month, last_order and needs_review.
async function buildHistoryFilters(db, q) {
  const out = { sql: '', params: [], registeredOnly: false };
  const tz = getTimezone();
  const month = parseInt(q.month, 10);
  const hasMonth = month >= 1 && month <= 12;
  const occ = typeof q.occasion === 'string' && q.occasion.trim() ? q.occasion.trim().slice(0, 40) : '';

  if (occ || hasMonth) {
    const slipConds = ['sender_customer_id IS NOT NULL', 'occasion IS NOT NULL', 'slip_date IS NOT NULL'];
    const saleConds = [ORDER_RULE_SQL, 'COALESCE(sender_customer_id, customer_id) IS NOT NULL', 'occasion IS NOT NULL'];
    const slipP = []; const saleP = [];
    if (occ) { slipConds.push('occasion = ?'); saleConds.push('occasion = ?'); slipP.push(occ); saleP.push(occ); }
    if (hasMonth) {
      slipConds.push('EXTRACT(MONTH FROM slip_date) = ?');
      saleConds.push(`EXTRACT(MONTH FROM ${SHOP_DAY}) = ?`);
      slipP.push(month); saleP.push(tz, month);
    }
    out.sql += ` AND id IN (SELECT sender_customer_id FROM customer_slips WHERE ${slipConds.join(' AND ')}
      UNION SELECT COALESCE(sender_customer_id, customer_id) FROM sales WHERE ${saleConds.join(' AND ')})`;
    out.params.push(...slipP, ...saleP);
    out.registeredOnly = true;
  }

  if (['active', 'quiet', 'app_never'].includes(q.last_order)) {
    if (q.last_order === 'app_never') {
      out.sql += ` AND id NOT IN (SELECT COALESCE(sender_customer_id, customer_id) FROM sales WHERE ${ORDER_RULE_SQL} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL)`;
    } else {
      const st = await loadSettings(db);
      const cutoff = subtractMonths(todayStr(), st.quietMonths);
      const lastOrders = `SELECT cid FROM (
          SELECT sender_customer_id AS cid, CASE WHEN COALESCE(year_unknown, 0) = 0 THEN slip_date END AS d FROM customer_slips WHERE sender_customer_id IS NOT NULL AND slip_date IS NOT NULL
          UNION ALL
          SELECT COALESCE(sender_customer_id, customer_id) AS cid, ${SHOP_DAY} AS d FROM sales
            WHERE ${ORDER_RULE_SQL} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL
        ) x GROUP BY cid HAVING MAX(d) ${q.last_order === 'quiet' ? '<' : '>='} ?::date`;
      out.sql += ` AND id IN (${lastOrders})`;
      out.params.push(tz, cutoff);
    }
    out.registeredOnly = true;
  }

  if (String(q.needs_review) === '1') {
    out.sql += ` AND id IN (SELECT sender_customer_id FROM customer_slips WHERE sender_clash = 1 AND review_status = 'name_clash' AND sender_customer_id IS NOT NULL
      UNION SELECT receiver_customer_id FROM customer_slips WHERE receiver_clash = 1 AND review_status = 'name_clash' AND receiver_customer_id IS NOT NULL)`;
    out.registeredOnly = true;
  }
  return out;
}

router.get('/', authenticate, authorize('owner', 'manager', 'employee', 'counter_staff', 'delivery_partner'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    // The history filters and sorts are for owner and manager only. Other roles get the list exactly as before.
    const privileged = ['owner', 'manager'].includes(req.user.role);
    const query = privileged ? req.query : { ...req.query, deep: undefined, occasion: undefined, month: undefined, last_order: undefined, needs_review: undefined };
    const { search, limit = 50, offset = 0, has_due } = query;
    let sort = query.sort || 'name_asc';
    if (!privileged && (sort === 'orders_desc' || sort === 'last_order_desc')) sort = 'name_asc';

    // Optional deeper filters. Without any of them the SQL below is exactly what it always was.
    const extra = await buildHistoryFilters(db, query);

    let baseSql = `
      WITH registered AS (
        SELECT id, name, phone, email, birthday, anniversary, custom_dates::text as custom_dates,
               total_spent, credit_balance, notes, is_active, created_at,
               1 as is_registered
        FROM users
        WHERE role = 'customer'${extra.sql}
      ),
      unregistered AS (
        SELECT NULL::integer as id, MAX(customer_name) as name, customer_phone as phone, NULL::varchar as email,
               NULL::date as birthday, NULL::date as anniversary, '[]'::text as custom_dates,
               SUM(grand_total) as total_spent, 0::numeric as credit_balance, '' as notes, 1 as is_active,
               MIN(created_at) as created_at, 0 as is_registered
        FROM sales
        WHERE customer_id IS NULL AND customer_phone IS NOT NULL AND status != 'cancelled'
          AND customer_phone NOT IN (SELECT phone FROM registered WHERE phone IS NOT NULL)
        GROUP BY customer_phone
      ),
      combined AS (
        SELECT * FROM registered
        UNION ALL
        SELECT * FROM unregistered
      )
    `;

    const byOrders = sort === 'orders_desc';
    const byLast = sort === 'last_order_desc';
    // sort_orders / last_order_date come from the same numbers the sort uses, so the row never contradicts the order.
    let sql = byOrders
      ? `${baseSql} SELECT combined.*, COALESCE(oc.n, 0) AS sort_orders FROM combined LEFT JOIN (${ORDER_COUNTS_SQL}) oc ON oc.cid = combined.id WHERE 1=1`
      : byLast
        ? `${baseSql} SELECT combined.*, lo.last_d::text AS last_order_date FROM combined LEFT JOIN (${LAST_ORDER_SQL}) lo ON lo.cid = combined.id WHERE 1=1`
        : `${baseSql} SELECT * FROM combined WHERE 1=1`;
    let countSql = `${baseSql} SELECT COUNT(*) as total FROM combined WHERE 1=1`;
    const params = [...extra.params];
    const countParams = [...extra.params];
    if (byLast) params.push(getTimezone());

    if (extra.registeredOnly) {
      sql += ' AND is_registered = 1';
      countSql += ' AND is_registered = 1';
    }

    if (search) {
      const deep = String(query.deep) === '1';
      const searchClause = deep
        ? ` AND (name ILIKE ? OR phone ILIKE ? OR email ILIKE ? OR id IN (${DEEP_SEARCH_IDS}))`
        : ` AND (name ILIKE ? OR phone ILIKE ? OR email ILIKE ?)`;
      sql += searchClause;
      countSql += searchClause;
      const sp = [`%${search}%`, `%${search}%`, `%${search}%`];
      if (deep) sp.push(...Array(8).fill(`%${search}%`));
      params.push(...sp); countParams.push(...sp);
    }

    if (has_due === 'true') {
      const dueClause = ` AND credit_balance > 0`;
      sql += dueClause;
      countSql += dueClause;
    }

    let sortCol = 'name';
    let sortDir = 'ASC';
    if (sort === 'name_desc') { sortCol = 'name'; sortDir = 'DESC'; }
    else if (sort === 'spent_desc') { sortCol = 'total_spent'; sortDir = 'DESC'; }
    else if (sort === 'due_desc') { sortCol = 'credit_balance'; sortDir = 'DESC'; }
    else if (sort === 'recent_desc') { sortCol = 'created_at'; sortDir = 'DESC'; }
    else if (sort === 'orders_desc') { sortCol = ORDERS_SORT_SQL; sortDir = 'DESC'; }
    else if (sort === 'last_order_desc') { sortCol = 'lo.last_d'; sortDir = 'DESC'; }

    sql += ` ORDER BY ${sortCol} ${sortDir} NULLS LAST${byOrders || byLast ? ', name ASC' : ''} LIMIT ? OFFSET ?`;
    
    const queryParams = [...params, parseInt(limit), parseInt(offset)];
    
    let customers = await db.prepare(sql).all(...queryParams);
    const { total } = await db.prepare(countSql).get(...countParams);

    // Attach order count for each customer using batched lookups
    const registeredIds = customers.filter((customer) => customer.is_registered && customer.id).map((customer) => customer.id);
    const unregisteredPhones = customers.filter((customer) => !customer.is_registered && customer.phone).map((customer) => customer.phone);

    const orderCountById = new Map();
    const orderCountByPhone = new Map();

    if (registeredIds.length > 0) {
      const placeholders = registeredIds.map(() => '?').join(',');
      const registeredRows = await db.prepare(
        `SELECT customer_id as key_id, COUNT(*) as c
         FROM sales
         WHERE customer_id IN (${placeholders}) AND status != 'cancelled'
         GROUP BY customer_id`
      ).all(...registeredIds);
      for (const row of registeredRows) {
        orderCountById.set(row.key_id, Number(row.c || 0));
      }
    }

    if (unregisteredPhones.length > 0) {
      const placeholders = unregisteredPhones.map(() => '?').join(',');
      const unregisteredRows = await db.prepare(
        `SELECT phone, SUM(c) as c FROM (
           SELECT customer_phone as phone, COUNT(*) as c
           FROM sales
           WHERE customer_id IS NULL AND customer_phone IN (${placeholders}) AND status != 'cancelled'
           GROUP BY customer_phone
           UNION ALL
           SELECT sender_phone as phone, COUNT(*) as c
           FROM sales
           WHERE sender_customer_id IS NULL AND sender_phone IN (${placeholders}) AND status != 'cancelled'
           GROUP BY sender_phone
         ) x
         GROUP BY phone`
      ).all(...unregisteredPhones, ...unregisteredPhones);
      for (const row of unregisteredRows) {
        orderCountByPhone.set(row.phone, Number(row.c || 0));
      }
    }

    const enriched = customers.map(c => {
      try {
        const { sort_orders, ...row } = c;
        return {
          ...row,
          custom_dates: safeParseJSON(c.custom_dates, []),
          // Most orders sort: show the count the sort used (slips plus sales), not the sales-only number.
          order_count: byOrders && c.is_registered ? Number(c.sort_orders || 0)
            : c.is_registered ? (orderCountById.get(c.id) || 0) : (orderCountByPhone.get(c.phone) || 0),
          ...(byLast ? { last_order_date: c.last_order_date || null } : {}),
        };
      } catch (e) {
        console.error(`Error enriching customer ${c.id || c.phone}:`, e.message);
        return { ...c, custom_dates: [], order_count: 0 };
      }
    });

    res.json({ success: true, data: enriched, total: Math.max(total, enriched.length), limit: parseInt(limit), offset: parseInt(offset) });
  } catch (err) { next(err); }
});

// ─── GET /api/customers/lookup ───────────────────────────────
// Phone-based lookup — checks users table first, then sales history
router.get('/lookup', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { phone } = req.query;
    if (!phone || phone.length < 4) return res.json({ success: true, data: null });

    // Check if registered customer exists
    const user = await db.prepare(
      `SELECT id, name, phone, email, credit_balance, total_spent FROM users WHERE phone = ? AND role = 'customer'`
    ).get(phone);

    if (user) {
      const countRow = await db.prepare(
        `SELECT COUNT(*) as c FROM sales WHERE (customer_id = ? OR sender_customer_id = ?) AND status != 'cancelled'`
      ).get(user.id, user.id);
      const orderCount = Number(countRow?.c || 0);
      const lastOrder = await db.prepare(
        `SELECT created_at FROM sales WHERE (customer_id = ? OR sender_customer_id = ?) AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1`
      ).get(user.id, user.id);
      return res.json({
        success: true,
        data: { ...user, order_count: orderCount, last_order: lastOrder?.created_at || null, is_registered: true },
      });
    }

    // Fallback: check sales history for unregistered customers
    const salesCustomer = await db.prepare(`
      SELECT MAX(name) as name, phone, COUNT(*) as order_count,
             SUM(grand_total) as total_spent, MAX(created_at) as last_order
      FROM (
        SELECT customer_name as name, customer_phone as phone, grand_total, created_at
        FROM sales
        WHERE customer_id IS NULL AND customer_phone = ? AND status != 'cancelled'
        UNION ALL
        SELECT sender_name as name, sender_phone as phone, grand_total, created_at
        FROM sales
        WHERE sender_customer_id IS NULL AND sender_phone = ? AND status != 'cancelled'
      ) x
      GROUP BY phone
      LIMIT 1
    `).get(phone, phone);

    res.json({ success: true, data: salesCustomer ? { ...salesCustomer, order_count: Number(salesCustomer.order_count || 0), is_registered: false } : null });
  } catch (err) { next(err); }
});

// ─── GET /api/customers/search ───────────────────────────────
// Autocomplete search by partial phone or name (for checkout dropdown)
router.get('/search', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { q } = req.query;
    if (!q || q.length < 3) return res.json({ success: true, data: [] });

    const term = `%${q}%`;

    // Search registered customers
    const registered = await db.prepare(`
      SELECT id, name, phone, credit_balance, total_spent
      FROM users WHERE role = 'customer' AND is_active = 1
        AND (phone ILIKE ? OR name ILIKE ?)
      ORDER BY total_spent DESC LIMIT 10
    `).all(term, term);

    // Search unregistered customers from sales history
    const unregistered = await db.prepare(`
      SELECT NULL as id, MAX(name) as name, phone,
             0 as credit_balance, SUM(grand_total) as total_spent
      FROM (
        SELECT customer_name as name, customer_phone as phone, grand_total
        FROM sales
        WHERE status != 'cancelled' AND customer_phone IS NOT NULL AND customer_id IS NULL
        UNION ALL
        SELECT sender_name as name, sender_phone as phone, grand_total
        FROM sales
        WHERE status != 'cancelled' AND sender_phone IS NOT NULL AND sender_customer_id IS NULL
      ) s
      WHERE (phone ILIKE ? OR name ILIKE ?)
      GROUP BY phone
      ORDER BY total_spent DESC LIMIT 5
    `).all(term, term);

    // Merge, deduplicate by phone
    const seen = new Set();
    const results = [];
    for (const c of [...registered, ...unregistered]) {
      if (c.phone && !seen.has(c.phone)) {
        seen.add(c.phone);
        results.push(c);
      }
    }

    res.json({ success: true, data: results.slice(0, 10) });
  } catch (err) { next(err); }
});

// ─── GET /api/customers/upcoming-dates ───────────────────────
// Special dates coming up in the next N days
router.get('/upcoming-dates', authenticate, authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { days = 30 } = req.query;

    // Get all customers with birthday/anniversary/custom_dates
    const customers = await db.prepare(`
      SELECT id, name, phone, birthday, anniversary, custom_dates
      FROM users
      WHERE role = 'customer' AND is_active = 1
        AND (birthday IS NOT NULL OR anniversary IS NOT NULL OR (custom_dates IS NOT NULL AND custom_dates != '[]'))
    `).all();

    const today = new Date();
    const upcoming = [];

    for (const c of customers) {
      // Check birthday
      if (c.birthday) {
        const bd = new Date(c.birthday);
        const thisYear = new Date(today.getFullYear(), bd.getMonth(), bd.getDate());
        if (thisYear < today) thisYear.setFullYear(thisYear.getFullYear() + 1);
        const diff = Math.ceil((thisYear - today) / (1000 * 60 * 60 * 24));
        if (diff <= parseInt(days)) {
          upcoming.push({ customer_id: c.id, customer_name: c.name, phone: c.phone, label: 'Birthday', date: localDateStr(thisYear), days_away: diff });
        }
      }
      // Check anniversary
      if (c.anniversary) {
        const an = new Date(c.anniversary);
        const thisYear = new Date(today.getFullYear(), an.getMonth(), an.getDate());
        if (thisYear < today) thisYear.setFullYear(thisYear.getFullYear() + 1);
        const diff = Math.ceil((thisYear - today) / (1000 * 60 * 60 * 24));
        if (diff <= parseInt(days)) {
          upcoming.push({ customer_id: c.id, customer_name: c.name, phone: c.phone, label: 'Anniversary', date: localDateStr(thisYear), days_away: diff });
        }
      }
      // Check custom dates
      if (c.custom_dates) {
        const custom = safeParseJSON(c.custom_dates, []);
        for (const cd of custom) {
          if (cd.date) {
              const parts = cd.date.split('-'); // MM-DD format
              const thisYear = new Date(today.getFullYear(), parseInt(parts[0]) - 1, parseInt(parts[1]));
              if (thisYear < today) thisYear.setFullYear(thisYear.getFullYear() + 1);
              const diff = Math.ceil((thisYear - today) / (1000 * 60 * 60 * 24));
              if (diff <= parseInt(days)) {
                upcoming.push({ customer_id: c.id, customer_name: c.name, phone: c.phone, label: cd.label || 'Special Date', date: localDateStr(thisYear), days_away: diff });
              }
            }
        }
      }
    }

    upcoming.sort((a, b) => a.days_away - b.days_away);
    res.json({ success: true, data: upcoming });
  } catch (err) { next(err); }
});

// ─── GET /api/customers/:id ─────────────────────────────────
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const customer = await db.prepare(`
      SELECT id, name, phone, email, birthday, anniversary, custom_dates,
             total_spent, credit_balance, notes, is_active, created_at, updated_at
      FROM users WHERE id = ? AND role = 'customer'
    `).get(req.params.id);

    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

    customer.custom_dates = safeParseJSON(customer.custom_dates, []);

    // Addresses
    const addresses = await db.prepare(
      'SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC'
    ).all(req.params.id);

    // Order history (recent 20)
    const orders = await db.prepare(`
      SELECT s.id, s.sale_number, s.grand_total, s.order_type, s.status, s.payment_status, s.created_at,
             s.receiver_name, s.receiver_phone, s.sender_same_as_receiver,
             s.delivery_address, s.sender_name, s.sender_phone,
             COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id = s.id), 0) as total_paid
      FROM sales s
      WHERE (s.customer_id = ? OR s.sender_customer_id = ?) AND s.status != 'cancelled'
      ORDER BY s.created_at DESC LIMIT 20
    `).all(req.params.id, req.params.id);

    // Calculate balance due per order
    const ordersWithDues = orders.map(o => ({
      ...o,
      balance_due: Math.max(0, o.grand_total - o.total_paid),
    }));

    // Credit payments
    const creditPayments = await db.prepare(`
      SELECT cp.*, cp.payment_method as method, u.name as received_by_name
      FROM credit_payments cp
      LEFT JOIN users u ON cp.recorded_by = u.id
      WHERE cp.customer_id = ?
      ORDER BY cp.created_at DESC LIMIT 20
    `).all(req.params.id);

    // Special dates from separate table
    const specialDates = await db.prepare(
      'SELECT * FROM special_dates WHERE customer_id = ? ORDER BY date ASC'
    ).all(req.params.id);

    res.json({
      success: true,
      data: {
        ...customer, addresses, orders: ordersWithDues, credit_payments: creditPayments,
        special_dates: specialDates.map((d) => ({ ...d, date: toMonthDay(d.date) })),
      },
    });
  } catch (err) { next(err); }
});

// ─── POST /api/customers/:id/order-request-link ──────────────────────
// Lazily generates (or returns the existing) shareable order-request link
// for a registered customer. See server/routes/order-request-public.js for
// the public page this URL points to.
router.post(
  '/:id/order-request-link',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  async (req, res, next) => {
    try {
      const db = await getAsyncDb();
      const customer = await db.prepare(
        "SELECT id, order_request_token FROM users WHERE id = ? AND role = 'customer'"
      ).get(req.params.id);
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

      let token = customer.order_request_token;
      if (!token) {
        token = generateOrderRequestToken();
        await db.prepare('UPDATE users SET order_request_token = ? WHERE id = ?').run(token, customer.id);
      }

      res.json({ success: true, data: { token, url: buildOrderRequestUrl(token) } });
    } catch (err) { next(err); }
  }
);

// ─── POST /api/customers ────────────────────────────────────
// Create a customer (from POS/manager side, not self-registration)
router.post(
  '/',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('phone').trim().matches(/^[6-9]\d{9}$/).withMessage('Valid 10-digit phone required'),
    body('email').optional({ nullable: true, checkFalsy: true }).isEmail(),
    body('birthday').optional({ nullable: true, checkFalsy: true }),
    body('anniversary').optional({ nullable: true, checkFalsy: true }),
    body('notes').optional().trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { name, phone, email, birthday, anniversary, notes } = req.body;
      const bcrypt = require('bcryptjs');

      // Check phone uniqueness
      const existing = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
      if (existing) return res.status(409).json({ success: false, message: 'A user with this phone number already exists' });

      // Create with a random password (customer can set via app later)
      const salt = bcrypt.genSaltSync(10);
      const hashedPassword = bcrypt.hashSync(`bloom_${Date.now()}`, salt);

      const result = db.prepare(
        `INSERT INTO users (name, phone, email, password, role, birthday, anniversary, notes, created_by)
         VALUES (?, ?, ?, ?, 'customer', ?, ?, ?, ?)`
      ).run(name, phone, email || null, hashedPassword, birthday || null, anniversary || null, notes || '', req.user.id);

      const customer = db.prepare(
        `SELECT id, name, phone, email, birthday, anniversary, total_spent, credit_balance, notes, created_at
         FROM users WHERE id = ?`
      ).get(result.lastInsertRowid);

      res.status(201).json({ success: true, data: customer });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/customers/:id ─────────────────────────────────
router.put(
  '/:id',
  authenticate,
  authorize('owner', 'manager'),
  [
    body('name').optional().trim().notEmpty(),
    body('phone').optional().trim().matches(/^[6-9]\d{9}$/),
    body('email').optional({ nullable: true, checkFalsy: true }).isEmail(),
    body('birthday').optional({ nullable: true }),
    body('anniversary').optional({ nullable: true }),
    body('notes').optional().trim(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const existing = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
      if (!existing) return res.status(404).json({ success: false, message: 'Customer not found' });

      // Phone uniqueness check
      if (req.body.phone && req.body.phone !== existing.phone) {
        const dup = db.prepare('SELECT id FROM users WHERE phone = ? AND id != ?').get(req.body.phone, req.params.id);
        if (dup) return res.status(409).json({ success: false, message: 'Phone number already in use' });
      }

      const fields = ['name', 'phone', 'email', 'birthday', 'anniversary', 'notes'];
      const updates = [];
      const values = [];

      for (const field of fields) {
        if (req.body[field] !== undefined) {
          updates.push(`${field} = ?`);
          values.push(req.body[field]);
        }
      }

      if (updates.length === 0) return res.status(400).json({ success: false, message: 'No fields to update' });

      updates.push('updated_at = CURRENT_TIMESTAMP');
      values.push(req.params.id);

      db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...values);

      const customer = db.prepare(
        `SELECT id, name, phone, email, birthday, anniversary, total_spent, credit_balance, notes, created_at, updated_at
         FROM users WHERE id = ?`
      ).get(req.params.id);

      res.json({ success: true, data: customer });
    } catch (err) { next(err); }
  }
);

// ─── GET /api/customers/:id/addresses ────────────────────────
router.get('/:id/addresses', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const addresses = await db.prepare(
      'SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC'
    ).all(req.params.id);
    res.json({ success: true, data: addresses });
  } catch (err) { next(err); }
});

// ─── POST /api/customers/:id/addresses ───────────────────────
router.post(
  '/:id/addresses',
  authenticate,
  [
    body('label').trim().notEmpty().withMessage('Label is required'),
    body('address_line_1').trim().notEmpty().withMessage('Address is required'),
    body('address_line_2').optional().trim(),
    body('city').optional().trim(),
    body('state').optional().trim(),
    body('pincode').optional().trim(),
    body('is_default').optional().isInt({ min: 0, max: 1 }),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const customerId = req.params.id;

      // Verify customer exists
      const customer = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'customer'").get(customerId);
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

      const { label, address_line_1, address_line_2, city, state, pincode, is_default, latitude, longitude } = req.body;

      // If setting as default, unset others
      if (is_default) {
        db.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?').run(customerId);
      }

      const result = db.prepare(
        `INSERT INTO customer_addresses (customer_id, label, address_line_1, address, address_line_2, city, state, pincode, latitude, longitude, is_default)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(customerId, label, address_line_1, address_line_1, address_line_2 || '', city || '', state || '', pincode || '', latitude || null, longitude || null, is_default || 0);

      const address = db.prepare('SELECT * FROM customer_addresses WHERE id = ?').get(result.lastInsertRowid);
      res.status(201).json({ success: true, data: address });
    } catch (err) { next(err); }
  }
);

// ─── PUT /api/customers/:id/addresses/:addressId ────────────
router.put(
  '/:id/addresses/:addressId',
  authenticate,
  (req, res, next) => {
    try {
      const db = getDb();
      const { id: customerId, addressId } = req.params;
      const existing = db.prepare('SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?').get(addressId, customerId);
      if (!existing) return res.status(404).json({ success: false, message: 'Address not found' });

      const fields = ['label', 'address_line_1', 'address_line_2', 'city', 'state', 'pincode', 'latitude', 'longitude', 'is_default'];
      const updates = [];
      const values = [];

      for (const field of fields) {
        if (req.body[field] !== undefined) {
          updates.push(`${field} = ?`);
          values.push(req.body[field]);
        }
      }
      // Keep the older address column (NOT NULL on production) in step.
      if (req.body.address_line_1 !== undefined) {
        updates.push('address = ?');
        values.push(req.body.address_line_1);
      }

      if (req.body.is_default) {
        db.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ? AND id != ?').run(customerId, addressId);
      }

      if (updates.length > 0) {
        updates.push('updated_at = CURRENT_TIMESTAMP');
        values.push(addressId, customerId);
        db.prepare(`UPDATE customer_addresses SET ${updates.join(', ')} WHERE id = ? AND customer_id = ?`).run(...values);
      }

      const address = db.prepare('SELECT * FROM customer_addresses WHERE id = ?').get(addressId);
      res.json({ success: true, data: address });
    } catch (err) { next(err); }
  }
);

// ─── DELETE /api/customers/:id/addresses/:addressId ──────────
router.delete('/:id/addresses/:addressId', authenticate, (req, res, next) => {
  try {
    const db = getDb();
    const { id: customerId, addressId } = req.params;
    const existing = db.prepare('SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?').get(addressId, customerId);
    if (!existing) return res.status(404).json({ success: false, message: 'Address not found' });

    db.prepare('DELETE FROM customer_addresses WHERE id = ?').run(addressId);
    res.json({ success: true, message: 'Address deleted' });
  } catch (err) { next(err); }
});

// ─── POST /api/customers/:id/credits ─────────────────────────
// Record a credit payment from customer
router.post(
  '/:id/credits',
  authenticate,
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('payments').optional().isArray(),
    body('payments.*.method').optional().isIn(['cash', 'card', 'upi']),
    body('payments.*.amount').optional().isFloat({ min: 0.01 }),
    body('amount').optional().isFloat({ min: 0.01 }),
    body('method').optional().isIn(['cash', 'card', 'upi']),
    body('write_off_amount').optional().isFloat({ min: 0.01 }),
    body('sale_id').optional({ nullable: true }).isInt(),
    body('exclude_sale_id').optional({ nullable: true }).isInt(),
    body('location_id').isInt({ min: 1 }).withMessage('Location ID is required'),
    body('notes').optional().trim(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const customerId = req.params.id;
      // Optional: a sale the auto-allocation must skip (the order just created
      // at checkout, so dues money never lands on it).
      const excludeSaleId = parseInt(req.body.exclude_sale_id, 10) || 0;

      const customer = db.prepare("SELECT id, credit_balance FROM users WHERE id = ? AND role = 'customer'").get(customerId);
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
      // Shown on that order's details only when it really is this customer's order.
      const collectedWithSale = excludeSaleId
        ? db.prepare('SELECT id FROM sales WHERE id = ? AND (customer_id = ? OR sender_customer_id = ?)').get(excludeSaleId, customerId, customerId)
        : null;
      const collectedWithSaleId = collectedWithSale ? collectedWithSale.id : null;

      const { amount, method, notes, sale_id, location_id, payments, write_off_amount } = req.body;
      const numLocationId = parseInt(location_id, 10);
      
      const paymentList = payments || [];
      if (amount && method) {
        paymentList.push({ amount, method });
      }
      const woAmount = Number(write_off_amount || 0);

      const totalPaymentAmount = paymentList.reduce((sum, p) => sum + Number(p.amount), 0);
      const totalReduction = totalPaymentAmount + woAmount;

      if (totalReduction <= 0) {
        return res.status(400).json({ success: false, message: 'Total amount must be greater than 0' });
      }

      // Same write-off limits as Add Payment (utils/write-off.js): staff only
      // for small change. The "not more than owed" part is the check below.
      if (woAmount > 0) {
        const woErr = writeOffError(req.user.role, Math.round(woAmount * 100), Number.MAX_SAFE_INTEGER);
        if (woErr) return res.status(403).json({ success: false, message: woErr });
      }

      // A "Counter or owner" order (sales.balance_open) never sits on the
      // customer's dues: money aimed at one is capped by what is left on that
      // order instead, and dues stay as they are.
      const targetSale = sale_id
        ? db.prepare('SELECT id, grand_total, balance_open FROM sales WHERE id = ? AND (customer_id = ? OR sender_customer_id = ?)').get(sale_id, customerId, customerId)
        : null;
      const targetOpen = !!(targetSale && Number(targetSale.balance_open) === 1);
      if (targetOpen) {
        const paidRow = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE sale_id = ?').get(targetSale.id);
        const left = Math.round((Number(targetSale.grand_total) - Number(paidRow.total)) * 100) / 100;
        if (totalReduction > left + 0.01) {
          return res.status(400).json({ success: false, message: `Only ₹${Math.max(0, left)} is left on this order. Change the amount and try again.` });
        }
      } else if (totalReduction > customer.credit_balance + 0.01) {
        return res.status(400).json({ success: false, message: `Total reduction (₹${totalReduction}) exceeds outstanding balance (₹${customer.credit_balance})` });
      }

      // FIXED (2026-09-04): this was the one cash-write site in the codebase
      // with no hasOpenRegister check — a cash credit-payment could be
      // recorded (credit_balance reduced, sale marked paid) with the
      // register closed or never opened, and the cash amount silently never
      // reached any cash_registers row (the `if (register)` guard further
      // below just skips crediting when none is open, with nothing telling
      // the caller that happened). Same guard, same message, as every other
      // add-on-payment route in this codebase.
      if (paymentList.some((p) => p.method === 'cash') && !hasOpenRegister(db, numLocationId)) {
        return res.status(400).json({ success: false, message: REGISTER_CLOSED_MESSAGE });
      }

      const creditTx = () => withMoneyTx(async (db) => {
        let lastInsertId = null;

        // Lock order (same as every money route): sale rows (in id order),
        // then the open register, then the customer row. Then re-check the
        // dues under the lock, so two taps can't both take the same dues.
        const lockSaleIds = sale_id
          ? [Number(sale_id)]
          : (await db.prepare(`
              SELECT s.id FROM sales s
              WHERE (s.customer_id = ? OR s.sender_customer_id = ?) AND s.status != 'cancelled' AND s.payment_status != 'paid' AND s.id <> ?
                AND COALESCE(s.balance_open, 0) = 0
              ORDER BY s.id
            `).all(customerId, customerId, excludeSaleId)).map((r) => Number(r.id));
        for (const sid of [...new Set(lockSaleIds)].sort((a, b) => a - b)) {
          await db.prepare('SELECT id FROM sales WHERE id = ? FOR UPDATE').get(sid);
        }
        const register = paymentList.length > 0 ? await lockOpenRegister(db, numLocationId) : null;
        if (paymentList.some((p) => p.method === 'cash') && !register) throw registerClosedError();
        const lockedCustomer = await db.prepare('SELECT credit_balance FROM users WHERE id = ? FOR UPDATE').get(customerId);
        if (targetOpen) {
          const paidNow = Number((await db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE sale_id = ?').get(targetSale.id)).total);
          if (totalReduction > Number(targetSale.grand_total) - paidNow + 0.01) {
            const e = new Error('This order was paid in the meantime. Refresh and try again.');
            e.statusCode = 400;
            throw e;
          }
        } else if (totalReduction > Number(lockedCustomer.credit_balance) + 0.01) {
          const e = new Error(`Total reduction (₹${totalReduction}) exceeds outstanding balance (₹${lockedCustomer.credit_balance})`);
          e.statusCode = 400;
          throw e;
        }

        // 1. Record credit payments (cash, card, upi)
        for (const p of paymentList) {
          const result = await db.prepare(
            'INSERT INTO credit_payments (customer_id, amount, payment_method, recorded_by, notes, sale_id, location_id, collected_with_sale_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          ).run(customerId, p.amount, p.method, req.user.id, notes || '', sale_id || null, numLocationId, collectedWithSaleId);
          lastInsertId = result.lastInsertRowid;
        }

        // 2. Record write_off in credit_payments if > 0
        if (woAmount > 0) {
          const result = await db.prepare(
            'INSERT INTO credit_payments (customer_id, amount, payment_method, recorded_by, notes, sale_id, location_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).run(customerId, woAmount, 'write_off', req.user.id, notes || 'Write-off', sale_id || null, numLocationId);
          lastInsertId = lastInsertId || result.lastInsertRowid;
        }

        // Reduce customer credit balance (not for a "Counter or owner" order: it was never on the dues)
        if (!targetOpen) {
          await db.prepare('UPDATE users SET credit_balance = GREATEST(0, credit_balance - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(totalReduction, customerId);
        }

        // If linked to a sale, also add as a payment on that sale
        if (sale_id) {
          for (const p of paymentList) {
            await db.prepare(
              'INSERT INTO payments (sale_id, method, amount, reference_number, received_by) VALUES (?, ?, ?, ?, ?)'
            ).run(sale_id, p.method, p.amount, `Credit-${lastInsertId}`, req.user.id);
          }

          if (woAmount > 0) {
            // Its own line, never a change to the bill (utils/write-off.js)
            await recordWriteOff(db, sale_id, woAmount, req.user.id, `Credit-${lastInsertId}`);
          }

          // Recalculate sale payment status
          const sale = await db.prepare('SELECT grand_total FROM sales WHERE id = ?').get(sale_id);
          if (sale) {
            const totalPaid = (await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(sale_id)).total;
            const roundedGrandTotal = Math.round(Number(sale.grand_total || 0) * 100) / 100;
            const roundedTotalPaid = Math.round(Number(totalPaid || 0) * 100) / 100;
            let paymentStatus = 'pending';
            if (roundedTotalPaid >= roundedGrandTotal - 0.01) paymentStatus = 'paid';
            else if (roundedTotalPaid > 0) paymentStatus = 'partial';
            await db.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paymentStatus, sale_id);
          }
        } else {
          // Auto-allocate general credit payment to the oldest unpaid sales
          let remainingCash = totalPaymentAmount;
          let remainingWo = woAmount;
          let totalRemaining = remainingCash + remainingWo;

          const unpaidSales = await db.prepare(`
            SELECT s.id, s.grand_total, COALESCE((SELECT SUM(amount) FROM payments WHERE sale_id = s.id), 0) as total_paid
            FROM sales s
            WHERE (s.customer_id = ? OR s.sender_customer_id = ?) AND s.status != 'cancelled' AND s.payment_status != 'paid' AND s.id <> ?
              AND COALESCE(s.balance_open, 0) = 0
            ORDER BY s.created_at ASC
          `).all(customerId, customerId, excludeSaleId);

          for (const s of unpaidSales) {
            if (totalRemaining <= 0.01) break;
            let saleUnpaid = Math.max(0, s.grand_total - s.total_paid);
            if (saleUnpaid <= 0) continue;

            // Allocate write-off first
            if (remainingWo > 0.01 && saleUnpaid > 0.01) {
              const allocWo = Math.min(saleUnpaid, remainingWo);
              await recordWriteOff(db, s.id, allocWo, req.user.id, `Credit-${lastInsertId}`);
              remainingWo -= allocWo;
              totalRemaining -= allocWo;
              saleUnpaid -= allocWo;
            }

            // Allocate cash
            if (remainingCash > 0.01 && saleUnpaid > 0.01) {
              const allocCash = Math.min(saleUnpaid, remainingCash);
              const autoMethod = paymentList.length > 0 ? paymentList[0].method : 'cash';
              await db.prepare('INSERT INTO payments (sale_id, method, amount, reference_number, received_by) VALUES (?, ?, ?, ?, ?)').run(s.id, autoMethod, allocCash, `Credit-${lastInsertId}`, req.user.id);
              remainingCash -= allocCash;
              totalRemaining -= allocCash;
              saleUnpaid -= allocCash;
            }
              
            // Update status
            const updatedSale = await db.prepare('SELECT grand_total FROM sales WHERE id = ?').get(s.id);
            const newTotalPaid = (await db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE sale_id = ?').get(s.id)).total;
            const roundedGrandTotal = Math.round(Number(updatedSale.grand_total || 0) * 100) / 100;
            const roundedTotalPaid = Math.round(Number(newTotalPaid || 0) * 100) / 100;
            let paymentStatus = 'pending';
            if (roundedTotalPaid >= roundedGrandTotal - 0.01) paymentStatus = 'paid';
            else if (roundedTotalPaid > 0) paymentStatus = 'partial';
            await db.prepare('UPDATE sales SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(paymentStatus, s.id);
          }
        }

        // Update the open register (locked above)
        if (register) {
          for (const p of paymentList) {
            if (p.method === 'cash') {
              await db.prepare('UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ? WHERE id = ?').run(p.amount, p.amount, register.id);
            } else if (p.method === 'card') {
              await db.prepare('UPDATE cash_registers SET total_card_sales = total_card_sales + ? WHERE id = ?').run(p.amount, register.id);
            } else if (p.method === 'upi') {
              await db.prepare('UPDATE cash_registers SET total_upi_sales = total_upi_sales + ? WHERE id = ?').run(p.amount, register.id);
            }
          }
        }

        return lastInsertId;
      });

      const paymentId = await creditTx();

      const payment = db.prepare(`
        SELECT cp.*, cp.payment_method as method, u.name as received_by_name, l.name as location_name
        FROM credit_payments cp
        LEFT JOIN users u ON cp.recorded_by = u.id
        LEFT JOIN locations l ON cp.location_id = l.id
        WHERE cp.id = ?
      `).get(paymentId);

      const updated = db.prepare('SELECT credit_balance FROM users WHERE id = ?').get(customerId);

      res.status(201).json({ success: true, data: payment, new_balance: updated.credit_balance });
    } catch (err) { next(err); }
  }
);

// ─── POST /api/customers/:id/add-due ─────────────────────────
// Add previous/historical dues for a customer
router.post(
  '/:id/add-due',
  authenticate,
  // Counter staff add dues a customer owed from before the app (2026-11-16,
  // owner asked). No cash moves; recorded_by keeps who added it; editing or
  // deleting a record stays owner-only.
  authorize('owner', 'manager', 'employee', 'counter_staff'),
  [
    body('amount').isFloat({ min: 0.01 }).withMessage('Amount must be positive'),
    body('date').optional().trim(),
    body('notes').optional().trim(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const customerId = req.params.id;

      const customer = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'customer'").get(customerId);
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

      const { amount, date, notes } = req.body;
      const parsedAmount = parseFloat(amount);
      const negativeAmount = -Math.abs(parsedAmount);

      const dueTx = () => withMoneyTx(async (db) => {
        // Insert record into credit_payments to log the addition of dues
        // Using payment_method = 'previous_due'
        let insertQuery = 'INSERT INTO credit_payments (customer_id, amount, payment_method, recorded_by, notes) VALUES (?, ?, ?, ?, ?)';
        const params = [customerId, negativeAmount, 'previous_due', req.user.id, notes || 'Added previous due'];
        
        if (date) {
           insertQuery = 'INSERT INTO credit_payments (customer_id, amount, payment_method, recorded_by, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)';
           params.push(date + (date.length === 10 ? ' 00:00:00' : ''));
        }

        const result = await db.prepare(insertQuery).run(...params);

        // Increase customer credit balance
        await db.prepare('UPDATE users SET credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(parsedAmount, customerId);

        return result.lastInsertRowid;
      });

      const paymentId = await dueTx();

      const payment = db.prepare(`
        SELECT cp.*, cp.payment_method as method, u.name as received_by_name, l.name as location_name
        FROM credit_payments cp
        LEFT JOIN users u ON cp.recorded_by = u.id
        LEFT JOIN locations l ON cp.location_id = l.id
        WHERE cp.id = ?
      `).get(paymentId);

      const updated = db.prepare('SELECT credit_balance FROM users WHERE id = ?').get(customerId);

      res.status(201).json({ success: true, data: payment, new_balance: updated.credit_balance });
    } catch (err) { next(err); }
  }
);

// ─── GET /api/customers/:id/credits ──────────────────────────
router.get('/:id/credits', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { limit = 50, offset = 0, search, startDate, endDate, method, type, sort = 'date_desc', includeAllOrders = 'false' } = req.query;
    const includeAll = includeAllOrders === 'true';

    const customerId = req.params.id;

    // The sales filter ensures that if we don't include all orders, we only include credit orders.
    // Owner money (an advance the owner took, OWNER-... references) is owner
    // wording: hide who took it and its reference from everyone else. A fixed
    // true/false literal, never user input.
    const hideOwner = req.user.role === 'owner' ? 'FALSE' : 'TRUE';
    const saleFilter = !includeAll 
      ? `AND (s.is_credit_sale = 1 OR s.payment_status != 'paid')` 
      : ``;

    let baseSql = `
      WITH combined_ledger AS (
        -- 1. Manual Credit Payments & Generic Payments
        SELECT 
          cp.id as id,
          cp.customer_id,
          cp.sale_id,
          cp.amount,
          cp.payment_method as method,
          NULL as reference_number,
          cp.notes,
          cp.recorded_by,
          cp.created_at,
          (
            SELECT string_agg('Applied ₹' || p.amount || ' to Order #' || s.sale_number, ', ') 
            FROM payments p JOIN sales s ON p.sale_id = s.id 
            WHERE p.reference_number = 'Credit-' || cp.id
          ) as allocation_details,
          NULL as remaining_due,
          NULL as sale_number,
          'credit_payment' as source_table,
          u.name as received_by_name,
          l.name as location_name
        FROM credit_payments cp
        LEFT JOIN users u ON cp.recorded_by = u.id
        LEFT JOIN locations l ON cp.location_id = l.id
        WHERE cp.customer_id = ?
        
        UNION ALL
        
        -- 2. Sales Invoices (Debts)
        SELECT 
          s.id as id,
          ? as customer_id,
          s.id as sale_id,
          -(s.grand_total) as amount,
          'order_debt' as method,
          s.sale_number as reference_number,
          'Order Placed' as notes,
          s.created_by as recorded_by,
          s.created_at,
          NULL as allocation_details,
          -(s.grand_total - (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = s.id)) as remaining_due,
          s.sale_number as sale_number,
          'sales' as source_table,
          u.name as received_by_name,
          l.name as location_name
        FROM sales s
        LEFT JOIN users u ON s.created_by = u.id
        LEFT JOIN locations l ON s.location_id = l.id
        WHERE (s.customer_id = ? OR s.sender_customer_id = ?) AND s.status != 'cancelled'
          ${saleFilter}

        UNION ALL
        
        -- 3. Payments for Sales
        SELECT 
          p.id as id,
          ? as customer_id,
          p.sale_id,
          p.amount,
          p.method,
          CASE WHEN ${hideOwner} AND p.reference_number LIKE 'OWNER-%' THEN NULL ELSE p.reference_number END as reference_number,
          'Order Payment' as notes,
          CASE WHEN ${hideOwner} AND p.outside_register = 1 THEN NULL ELSE p.received_by END as recorded_by,
          p.created_at,
          NULL as allocation_details,
          NULL as remaining_due,
          s.sale_number as sale_number,
          'payments' as source_table,
          CASE WHEN ${hideOwner} AND p.outside_register = 1 THEN NULL ELSE u.name END as received_by_name,
          l.name as location_name
        FROM payments p
        JOIN sales s ON p.sale_id = s.id
        LEFT JOIN users u ON p.received_by = u.id
        LEFT JOIN locations l ON s.location_id = l.id
        WHERE (s.customer_id = ? OR s.sender_customer_id = ?) AND s.status != 'cancelled'
          AND (p.reference_number IS NULL OR p.reference_number NOT LIKE 'Credit-%')
          ${saleFilter}
      )
      SELECT * FROM combined_ledger
    `;

    // 7 question marks in baseSql
    let baseParams = [customerId, customerId, customerId, customerId, customerId, customerId, customerId];

    let whereFilters = [];
    if (search) {
      whereFilters.push(`(notes ILIKE ? OR received_by_name ILIKE ?)`);
      baseParams.push(`%${search}%`, `%${search}%`);
    }
    if (startDate) {
      whereFilters.push(`DATE(created_at) >= ?`);
      baseParams.push(startDate);
    }
    if (endDate) {
      whereFilters.push(`DATE(created_at) <= ?`);
      baseParams.push(endDate);
    }
    
    if (method && method !== 'all') {
      if (method === 'previous_due') whereFilters.push(`method = 'previous_due'`);
      else {
        whereFilters.push(`method = ?`);
        baseParams.push(method);
      }
    }

    if (type === 'payment') whereFilters.push(`amount > 0`);
    else if (type === 'due') whereFilters.push(`amount < 0 AND (remaining_due IS NULL OR ROUND(remaining_due::numeric, 2) != 0)`);

    const whereClause = whereFilters.length > 0 ? `WHERE ${whereFilters.join(' AND ')}` : '';

    let sortClause = 'ORDER BY created_at DESC';
    if (sort === 'date_asc') sortClause = 'ORDER BY created_at ASC';
    else if (sort === 'amount_desc') sortClause = 'ORDER BY ABS(amount) DESC';

    const countSql = `SELECT COUNT(*) as total FROM (${baseSql}) as t ${whereClause}`;
    const dataSql = `${baseSql} ${whereClause} ${sortClause} LIMIT ? OFFSET ?`;

    const dataParams = [...baseParams, parseInt(limit), parseInt(offset)];

    console.log("SQL:", countSql);
    console.log("PARAMS:", baseParams);

    const { total } = await db.prepare(countSql).get(...baseParams);
    const payments = await db.prepare(dataSql).all(...dataParams);

    const customer = await db.prepare("SELECT credit_balance FROM users WHERE id = ? AND role = 'customer'").get(customerId);
    res.json({ success: true, data: payments, total, credit_balance: customer?.credit_balance || 0, limit: parseInt(limit), offset: parseInt(offset) });
  } catch (err) { next(err); }
});

// A dues payment taken in cash/card/UPI is already in a register session and
// may already have been applied to orders ("Credit-<id>" payments). Changing
// its amount or method, or deleting it, is only safe while it is still in the
// open session and not applied to any order. Returns the locked open register
// when allowed; throws a plain-language 409 otherwise.
const REAL_METHODS = ['cash', 'card', 'upi'];
async function assertDuesPaymentChangeable(tx, record) {
  const allocated = await tx.prepare("SELECT 1 AS x FROM payments WHERE reference_number = ? LIMIT 1").get(`Credit-${record.id}`);
  const register = record.location_id ? await lockOpenRegister(tx, record.location_id) : null;
  const inOpenSession = register
    ? await tx.prepare('SELECT 1 AS x FROM credit_payments WHERE id = ? AND created_at >= ?').get(record.id, register.opening_time || register.opened_at)
    : null;
  if (allocated || !inOpenSession) {
    const e = new Error(allocated
      ? "This payment was already applied to orders, so it can't be changed or deleted. To correct the dues, use Add due or a write-off."
      : "This payment was counted when the register was closed, so it can't be changed or deleted. To correct the dues, use Add due or a write-off.");
    e.statusCode = 409;
    throw e;
  }
  return register;
}

async function moveRegisterTotals(tx, register, method, amount) {
  if (!register || !amount) return;
  if (method === 'cash') {
    await tx.prepare('UPDATE cash_registers SET total_cash_sales = total_cash_sales + ?, expected_cash = expected_cash + ? WHERE id = ?').run(amount, amount, register.id);
  } else if (method === 'card') {
    await tx.prepare('UPDATE cash_registers SET total_card_sales = total_card_sales + ? WHERE id = ?').run(amount, register.id);
  } else if (method === 'upi') {
    await tx.prepare('UPDATE cash_registers SET total_upi_sales = total_upi_sales + ? WHERE id = ?').run(amount, register.id);
  }
}

// ─── PUT /api/customers/:id/credits/:creditId ─────────────────
router.put(
  '/:id/credits/:creditId',
  authenticate,
  authorize('owner'),
  [
    body('amount').optional().isFloat().withMessage('Invalid amount'),
    body('method').optional().isIn(['cash', 'card', 'upi', 'previous_due']).withMessage('Invalid method'),
    body('notes').optional().trim(),
    body('date').optional().trim()
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const { id: customerId, creditId } = req.params;
      const { amount, method, notes, date } = req.body;

      const record = db.prepare('SELECT * FROM credit_payments WHERE id = ? AND customer_id = ?').get(creditId, customerId);
      if (!record) return res.status(404).json({ success: false, message: 'Credit record not found' });

      if (record.sale_id && (amount !== undefined && Number(amount) !== Number(record.amount) || method !== undefined && method !== record.payment_method)) {
        return res.status(400).json({ success: false, message: 'Cannot edit amount or method for payments linked to a sale. Edit the sale instead.' });
      }

      const editTx = () => withMoneyTx(async (db) => {
        const locked = await db.prepare('SELECT * FROM credit_payments WHERE id = ? FOR UPDATE').get(creditId);
        if (!locked) { const e = new Error('Credit record not found'); e.statusCode = 404; throw e; }
        const isReal = REAL_METHODS.includes(locked.payment_method);
        const amountChanges = amount !== undefined && Number(amount) !== Number(locked.amount);
        const methodChanges = method !== undefined && method !== locked.payment_method;
        let register = null;
        if (isReal && (amountChanges || methodChanges || date !== undefined)) {
          if (date !== undefined) {
            const e = new Error("The date of a cash, card or UPI payment can't be changed: it would move the money to a different register session."); e.statusCode = 409; throw e;
          }
          if (methodChanges && !REAL_METHODS.includes(method)) {
            const e = new Error("A payment can't be turned into a previous due. Delete it and use Add due instead."); e.statusCode = 400; throw e;
          }
          register = await assertDuesPaymentChangeable(db, locked);
          // Register: take the old payment out, put the new one in
          await moveRegisterTotals(db, register, locked.payment_method, -Number(locked.amount));
          await moveRegisterTotals(db, register, methodChanges ? method : locked.payment_method, amountChanges ? Number(amount) : Number(locked.amount));
        } else if (!isReal && methodChanges && REAL_METHODS.includes(method)) {
          const e = new Error("A due or write-off can't be turned into a payment. Record the payment with Collect instead."); e.statusCode = 400; throw e;
        }
        await db.prepare('SELECT id FROM users WHERE id = ? FOR UPDATE').get(customerId);
        let updates = [];
        let params = [];
        
        let amountDelta = 0;
        let newAmount = record.amount;

        if (amount !== undefined && Number(amount) !== Number(record.amount)) {
          newAmount = Number(amount);
          amountDelta = Number(record.amount) - newAmount;
          updates.push('amount = ?');
          params.push(newAmount);
        }

        if (method !== undefined) {
          updates.push('payment_method = ?');
          params.push(method);
        }
        if (notes !== undefined) {
          updates.push('notes = ?');
          params.push(notes);
        }
        if (date !== undefined) {
          updates.push('created_at = ?');
          params.push(date + (date.length === 10 ? ' 00:00:00' : ''));
        }

        if (updates.length > 0) {
          params.push(creditId);
          await db.prepare(`UPDATE credit_payments SET ${updates.join(', ')} WHERE id = ?`).run(...params);

          if (amountDelta !== 0) {
            await db.prepare('UPDATE users SET credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(amountDelta, customerId);
          }
        }
      });

      await editTx();

      const updatedRecord = db.prepare(`
        SELECT cp.*, cp.payment_method as method, u.name as received_by_name, l.name as location_name
        FROM credit_payments cp
        LEFT JOIN users u ON cp.recorded_by = u.id
        LEFT JOIN locations l ON cp.location_id = l.id
        WHERE cp.id = ?
      `).get(creditId);

      const customer = db.prepare('SELECT credit_balance FROM users WHERE id = ?').get(customerId);
      res.json({ success: true, data: updatedRecord, new_balance: customer.credit_balance });
    } catch (err) { next(err); }
  }
);

// ─── DELETE /api/customers/:id/credits/:creditId ──────────────
router.delete('/:id/credits/:creditId', authenticate, authorize('owner'), async (req, res, next) => {
  try {
    const db = getDb();
    const { id: customerId, creditId } = req.params;

    const record = db.prepare('SELECT * FROM credit_payments WHERE id = ? AND customer_id = ?').get(creditId, customerId);
    if (!record) return res.status(404).json({ success: false, message: 'Credit record not found' });

    if (record.sale_id) {
      return res.status(400).json({ success: false, message: 'Cannot delete payments linked to a sale directly. Modify the sale instead.' });
    }

    const deleteTx = () => withMoneyTx(async (db) => {
      const locked = await db.prepare('SELECT * FROM credit_payments WHERE id = ? FOR UPDATE').get(creditId);
      if (!locked) return;
      if (REAL_METHODS.includes(locked.payment_method)) {
        const register = await assertDuesPaymentChangeable(db, locked);
        await moveRegisterTotals(db, register, locked.payment_method, -Number(locked.amount));
      }
      await db.prepare('UPDATE users SET credit_balance = credit_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(locked.amount, customerId);
      await db.prepare('DELETE FROM credit_payments WHERE id = ?').run(creditId);
    });

    await deleteTx();

    const customer = db.prepare('SELECT credit_balance FROM users WHERE id = ?').get(customerId);
    res.json({ success: true, message: 'Record deleted successfully', new_balance: customer.credit_balance });
  } catch (err) { next(err); }
});

// ─── POST /api/customers/:id/special-dates ───────────────────
router.post(
  '/:id/special-dates',
  authenticate,
  [
    body('label').trim().notEmpty().withMessage('Label is required'),
    body('date').trim().notEmpty().withMessage('Date is required'),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });

      const db = getDb();
      const customerId = req.params.id;
      const customer = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'customer'").get(customerId);
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

      const { label } = req.body;
      const date = toStoredDate(req.body.date);
      if (!date) return res.status(400).json({ success: false, message: BAD_DATE_MESSAGE });
      const result = db.prepare('INSERT INTO special_dates (customer_id, label, date) VALUES (?, ?, ?)').run(customerId, label, date);
      const sd = db.prepare('SELECT * FROM special_dates WHERE id = ?').get(result.lastInsertRowid);

      res.status(201).json({ success: true, data: { ...sd, date: toMonthDay(sd.date) } });
    } catch (err) { next(err); }
  }
);

// ─── DELETE /api/customers/:id/special-dates/:dateId ─────────
router.delete('/:id/special-dates/:dateId', authenticate, (req, res, next) => {
  try {
    const db = getDb();
    const existing = db.prepare('SELECT * FROM special_dates WHERE id = ? AND customer_id = ?').get(req.params.dateId, req.params.id);
    if (!existing) return res.status(404).json({ success: false, message: 'Special date not found' });

    db.prepare('DELETE FROM special_dates WHERE id = ?').run(req.params.dateId);
    res.json({ success: true, message: 'Special date removed' });
  } catch (err) { next(err); }
});

// ─── GET /api/customers/:id/orders ───────────────────────────
router.get('/:id/orders', authenticate, async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const { limit = 30, offset = 0 } = req.query;

    const orders = await db.prepare(`
      SELECT s.id, s.sale_number, s.grand_total, s.order_type, s.status,
             s.discount_amount, s.payment_status, s.created_at,
             l.name as location_name
      FROM sales s
      LEFT JOIN locations l ON s.location_id = l.id
      WHERE (s.customer_id = ? OR s.sender_customer_id = ?) AND s.status != 'cancelled'
      ORDER BY s.created_at DESC
      LIMIT ? OFFSET ?
    `).all(req.params.id, req.params.id, parseInt(limit), parseInt(offset));

    const { total } = await db.prepare(
      "SELECT COUNT(*) as total FROM sales WHERE (customer_id = ? OR sender_customer_id = ?) AND status != 'cancelled'"
    ).get(req.params.id, req.params.id);

    res.json({ success: true, data: orders, total });
  } catch (err) { next(err); }
});

module.exports = router;
