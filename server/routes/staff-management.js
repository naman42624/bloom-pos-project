const express = require('express');
const router = express.Router();
const { getDb } = require('../config/database');
const { getDb: getAsyncDb, withMoneyTx, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { nowLocal, todayStr } = require('../utils/time');
const { payVisibleIds, canSeePay } = require('../utils/pay-access');
const { computeShiftWork, findPartialDays, normalizeSegments, matchSegmentForTime, lateMinutesFor, timestampToMinutes } = require('../utils/shift-work');
const { hasOpenRegister, lockOpenRegister, REGISTER_CLOSED_MESSAGE } = require('../utils/register-guard');
const { createNotification } = require('./notifications');
const AE = require('../utils/attendance-edit');
const { payrollShopping, remainingPaise } = require('../utils/staff-money');
const { payrollKm, lockCarryForPayroll, applyCarryAtPayroll, SETTLE_MSG: KM_MSG } = require('../utils/rider-km-data');

router.use(authenticate);

// ═══════════════════════════════════════════════════════════════
// PAY VIEWERS (owner picks whose pay a manager may see)
// ═══════════════════════════════════════════════════════════════
const PAY_PICKABLE_ROLES = ['manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'helper'];

router.get('/pay-viewers/:managerId', authorize('owner'), async (req, res) => {
  try {
    const db = await getAsyncDb();
    const managerId = Number(req.params.managerId);
    const mgr = Number.isInteger(managerId)
      ? await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'manager' AND is_active = 1").get(managerId)
      : null;
    if (!mgr) return res.status(400).json({ success: false, message: 'Pick a manager.' });
    const rows = await db.prepare(`
      SELECT pv.employee_id, u.name, u.role, u.is_active
        FROM pay_viewers pv LEFT JOIN users u ON u.id = pv.employee_id
       WHERE pv.manager_id = ? ORDER BY pv.employee_id
    `).all(managerId);
    // people: names for the saved ids, so the owner can switch off someone
    // who left the shop or stopped working (pickable false).
    res.json({
      success: true,
      data: {
        employee_ids: rows.map((r) => Number(r.employee_id)),
        people: rows.map((r) => ({
          id: Number(r.employee_id), name: r.name || null, role: r.role || null,
          pickable: !!r.is_active && PAY_PICKABLE_ROLES.includes(r.role),
        })),
      },
    });
  } catch (error) {
    console.error('Get pay viewers error:', error);
    res.status(500).json({ success: false, message: 'Could not load this list. Try again.' });
  }
});

router.put('/pay-viewers/:managerId', authorize('owner'), async (req, res) => {
  try {
    const managerId = Number(req.params.managerId);
    const raw = req.body && req.body.employee_ids;
    if (!Array.isArray(raw)) return res.status(400).json({ success: false, message: 'One of those people can\'t be picked. Refresh and try again.' });
    let ids = [...new Set(raw.map(Number))];
    const result = await withTransaction(async (tx) => {
      const mgr = Number.isInteger(managerId)
        ? await tx.prepare("SELECT id FROM users WHERE id = ? AND role = 'manager' AND is_active = 1").get(managerId)
        : null;
      if (!mgr) return { error: 'Pick a manager.' };
      if (ids.some((i) => !Number.isInteger(i) || i <= 0)) return { error: 'One of those people can\'t be picked. Refresh and try again.' };
      const before = (await tx.prepare('SELECT employee_id FROM pay_viewers WHERE manager_id = ? ORDER BY employee_id').all(managerId)).map((r) => Number(r.employee_id));
      if (ids.length) {
        const ok = new Set((await tx.prepare(
          `SELECT id FROM users WHERE is_active = 1 AND role IN (${PAY_PICKABLE_ROLES.map(() => '?').join(',')}) AND id IN (${ids.map(() => '?').join(',')})`
        ).all(...PAY_PICKABLE_ROLES, ...ids)).map((r) => Number(r.id)));
        // A new id must be pickable. An id already saved that has since left
        // or changed role is dropped quietly, so the owner is never locked out.
        if (ids.some((i) => !ok.has(i) && !before.includes(i))) return { error: 'One of those people can\'t be picked. Refresh and try again.' };
        ids = ids.filter((i) => ok.has(i));
      }
      await tx.prepare('DELETE FROM pay_viewers WHERE manager_id = ?').run(managerId);
      for (const id of ids) {
        await tx.prepare('INSERT INTO pay_viewers (manager_id, employee_id, created_by) VALUES (?, ?, ?)').run(managerId, id, req.user.id);
      }
      const after = [...ids].sort((a, b) => a - b);
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('pay_viewers', ?, ?, 'pay_viewers_set', ?, ?, CURRENT_TIMESTAMP)
      `).run(managerId, req.user.id, JSON.stringify({ employee_ids: before }), JSON.stringify({ employee_ids: after }));
      return { employee_ids: after };
    });
    if (result.error) return res.status(400).json({ success: false, message: result.error });
    res.json({ success: true, data: { employee_ids: result.employee_ids } });
  } catch (error) {
    console.error('Set pay viewers error:', error);
    res.status(500).json({ success: false, message: 'Could not save this list. Try again.' });
  }
});

// Whose pay the caller may see: { all: true } for the owner, else the ids
// (their own first). The app uses it to decide what to show.
router.get('/pay-access', authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'), async (req, res) => {
  try {
    const db = await getAsyncDb();
    const visible = await payVisibleIds(db, req.user);
    res.json({ success: true, data: visible === 'all' ? { all: true, ids: [] } : { all: false, ids: visible } });
  } catch (error) {
    console.error('Get pay access error:', error);
    res.status(500).json({ success: false, message: 'Could not load this. Try again.' });
  }
});

// ═══════════════════════════════════════════════════════════════
// EMPLOYEE SHIFTS / SCHEDULES
// ═══════════════════════════════════════════════════════════════

// Get shift for a specific user (or all shifts)
router.get('/shifts', authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'), async (req, res) => {
  try {
    const db = await getAsyncDb();
    const { user_id, location_id } = req.query;

    // Employees/DP can only see their own shift
    if (['employee', 'counter_staff', 'florist_staff', 'delivery_partner'].includes(req.user.role)) {
      const shifts = await db.prepare(`
        SELECT es.*, u.name as user_name, u.phone as user_phone, u.role as user_role, l.name as location_name
        FROM employee_shifts es
        JOIN users u ON es.user_id = u.id
        JOIN locations l ON es.location_id = l.id
        WHERE es.user_id = ? AND es.is_active = 1
      `).all(req.user.id);
      return res.json({ success: true, data: shifts });
    }

    let where = ['es.is_active = 1'];
    const params = [];

    if (user_id) {
      where.push('es.user_id = ?');
      params.push(Number(user_id));
    }
    if (location_id) {
      where.push('es.location_id = ?');
      params.push(Number(location_id));
    }

    // Managers see only assigned locations
    if (req.user.role === 'manager') {
      const locs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(req.user.id)).map(l => l.location_id);
      if (locs.length > 0) {
        where.push(`es.location_id IN (${locs.map(() => '?').join(',')})`);
        params.push(...locs);
      }
    }

    const shifts = await db.prepare(`
      SELECT es.*, u.name as user_name, u.phone as user_phone, u.role as user_role, l.name as location_name
      FROM employee_shifts es
      JOIN users u ON es.user_id = u.id
      JOIN locations l ON es.location_id = l.id
      WHERE ${where.join(' AND ')}
      ORDER BY u.name
    `).all(...params);

    res.json({ success: true, data: shifts });
  } catch (error) {
    console.error('Get shifts error:', error);
    res.status(500).json({ success: false, message: 'Failed to get shifts.' });
  }
});

// Create/update shift for an employee
router.post('/shifts', authorize('owner', 'manager'), (req, res) => {
  try {
    const db = getDb();
    const { user_id, location_id, shift_start, shift_end, days_of_week, geofence_timeout_minutes, shift_segments } = req.body;

    if (Array.isArray(shift_segments)) {
      for (const seg of shift_segments) {
        if (seg?.start && seg?.end && seg.end <= seg.start) {
          return res.status(400).json({ success: false, message: `A shift segment can't end before it starts (${seg.start}–${seg.end}). Split an overnight shift into two segments on separate days instead.` });
        }
      }
    }

    if (!user_id || !location_id) {
      return res.status(400).json({ success: false, message: 'user_id and location_id are required.' });
    }

    const user = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(user_id);
    if (!user || user.role === 'owner' || user.role === 'customer') {
      return res.status(400).json({ success: false, message: 'Invalid staff member.' });
    }

    // Validate shift_segments if provided
    const segmentsJson = shift_segments
      ? (typeof shift_segments === 'string' ? shift_segments : JSON.stringify(shift_segments))
      : null;

    // Check existing shift for this user+location
    const existing = db.prepare('SELECT id FROM employee_shifts WHERE user_id = ? AND location_id = ? AND is_active = 1').get(user_id, location_id);

    if (existing) {
      // Update
      db.prepare(`
        UPDATE employee_shifts 
        SET shift_start = ?, shift_end = ?, days_of_week = ?, geofence_timeout_minutes = ?, shift_segments = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        shift_start || '09:00',
        shift_end || '18:00',
        JSON.stringify(days_of_week || [0,1,2,3,4,5]),
        geofence_timeout_minutes || 15,
        segmentsJson,
        existing.id
      );
      const updated = db.prepare(`
        SELECT es.*, u.name as user_name, l.name as location_name
        FROM employee_shifts es JOIN users u ON es.user_id = u.id JOIN locations l ON es.location_id = l.id
        WHERE es.id = ?
      `).get(existing.id);
      return res.json({ success: true, data: updated, message: 'Shift updated.' });
    }

    // Create
    const result = db.prepare(`
      INSERT INTO employee_shifts (user_id, location_id, shift_start, shift_end, days_of_week, geofence_timeout_minutes, shift_segments, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      user_id, location_id,
      shift_start || '09:00',
      shift_end || '18:00',
      JSON.stringify(days_of_week || [0,1,2,3,4,5]),
      geofence_timeout_minutes || 15,
      segmentsJson,
      req.user.id
    );

    const shift = db.prepare(`
      SELECT es.*, u.name as user_name, l.name as location_name
      FROM employee_shifts es JOIN users u ON es.user_id = u.id JOIN locations l ON es.location_id = l.id
      WHERE es.id = ?
    `).get(result.lastInsertRowid);

    res.status(201).json({ success: true, data: shift });
  } catch (error) {
    console.error('Create shift error:', error);
    res.status(500).json({ success: false, message: 'Failed to create shift.' });
  }
});

// Delete shift
router.delete('/shifts/:id', authorize('owner', 'manager'), (req, res) => {
  try {
    const db = getDb();
    db.prepare('UPDATE employee_shifts SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.params.id);
    res.json({ success: true, message: 'Shift removed.' });
  } catch (error) {
    console.error('Delete shift error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete shift.' });
  }
});

// ═══════════════════════════════════════════════════════════════
// EMPLOYEE SALARIES (Owner only for viewing all, staff sees own)
// ═══════════════════════════════════════════════════════════════

// Get salaries — owner sees all, staff sees own
// The advance limit is for the owner only. Every non-owner return in the
// GET /salaries route must go through withoutOwnerOnly.
function withoutOwnerOnly(row) {
  if (!row) return row;
  const { advance_limit, ...rest } = row;
  return rest;
}

router.get('/salaries', authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'), async (req, res) => {
  try {
    const db = await getAsyncDb();

    if (req.user.role === 'owner') {
      // Owner sees all staff salaries
      const salaries = await db.prepare(`
        SELECT es.*, u.name as user_name, u.phone as user_phone, u.role as user_role,
               up.name as updater_name,
               COALESCE((
                 SELECT SUM(sa.amount - sa.repaid_amount) FROM salary_advances sa
                 WHERE sa.user_id = es.user_id AND sa.status = 'approved' AND sa.repaid_amount < sa.amount
               ), 0) as pending_advance_amount
        FROM employee_salaries es
        JOIN users u ON es.user_id = u.id
        LEFT JOIN users up ON es.updated_by = up.id
        WHERE u.role IN ('manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner') AND u.is_active = 1
        ORDER BY u.name
      `).all();

      // Also get users without salary records
      const usersWithout = await db.prepare(`
        SELECT u.id, u.name, u.phone, u.role
        FROM users u
        WHERE u.role IN ('manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner') AND u.is_active = 1
        AND u.id NOT IN (SELECT user_id FROM employee_salaries)
        ORDER BY u.name
      `).all();

      return res.json({ success: true, data: { salaries, unset: usersWithout } });
    }

    // Staff sees only their own
    const salary = await db.prepare(`
      SELECT es.*, u.name as user_name
      FROM employee_salaries es
      JOIN users u ON es.user_id = u.id
      WHERE es.user_id = ?
    `).get(req.user.id);

    if (req.user.role === 'manager') {
      // Managers also see the people the owner switched on for them (never the
      // owner-only advance limit)
      const allowed = (await payVisibleIds(db, req.user)).filter(id => id !== Number(req.user.id));
      const salaries = allowed.length ? await db.prepare(`
        SELECT es.*, u.name as user_name, u.phone as user_phone, u.role as user_role,
               up.name as updater_name,
               COALESCE((
                 SELECT SUM(sa.amount - sa.repaid_amount) FROM salary_advances sa
                 WHERE sa.user_id = es.user_id AND sa.status = 'approved' AND sa.repaid_amount < sa.amount
               ), 0) as pending_advance_amount
        FROM employee_salaries es
        JOIN users u ON es.user_id = u.id
        LEFT JOIN users up ON es.updated_by = up.id
        WHERE u.role IN ('manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner') AND u.is_active = 1
          AND es.user_id IN (${allowed.map(() => '?').join(',')})
        ORDER BY u.name
      `).all(...allowed) : [];
      return res.json({ success: true, data: { salary: salary ? withoutOwnerOnly(salary) : null, salaries: salaries.map(withoutOwnerOnly) } });
    }

    res.json({ success: true, data: { salary: salary ? withoutOwnerOnly(salary) : null } });
  } catch (error) {
    console.error('Get salaries error:', error);
    res.status(500).json({ success: false, message: 'Failed to get salaries.' });
  }
});

// Set/update salary — Owner only
router.post('/salaries', authorize('owner'), (req, res) => {
  try {
    const db = getDb();
    const { user_id, monthly_salary, salary_type, notes } = req.body;

    if (!user_id || monthly_salary === undefined || monthly_salary < 0) {
      return res.status(400).json({ success: false, message: 'user_id and valid monthly_salary are required.' });
    }

    const user = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(user_id);
    if (!user || user.role === 'owner' || user.role === 'customer') {
      return res.status(400).json({ success: false, message: 'Invalid staff member.' });
    }

    const existing = db.prepare('SELECT * FROM employee_salaries WHERE user_id = ?').get(user_id);

    // Pay account (final review M7): the salary of a person on it changes
    // only on the salary card (PUT /api/pay/card), which applies it from the
    // next pay month.
    if (existing && existing.pay_account_from) {
      const samePay = Math.round(Number(monthly_salary) * 100) === Math.round(Number(existing.monthly_salary) * 100);
      const sameType = (salary_type || 'monthly') === existing.salary_type;
      if (!samePay || !sameType) {
        return res.status(409).json({ success: false, message: 'This person is on the pay account. Change their salary on the salary card.' });
      }
    }

    if (existing) {
      // Record history
      db.prepare(`
        INSERT INTO salary_history (user_id, old_salary, new_salary, salary_type, reason, changed_by)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(user_id, existing.monthly_salary, monthly_salary, salary_type || 'monthly', notes || '', req.user.id);

      // Update
      db.prepare(`
        UPDATE employee_salaries 
        SET monthly_salary = ?, salary_type = ?, notes = ?, effective_from = DATE('now'), updated_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = ?
      `).run(monthly_salary, salary_type || 'monthly', notes || '', req.user.id, user_id);
    } else {
      // Create
      db.prepare(`
        INSERT INTO employee_salaries (user_id, monthly_salary, salary_type, notes, updated_by)
        VALUES (?, ?, ?, ?, ?)
      `).run(user_id, monthly_salary, salary_type || 'monthly', notes || '', req.user.id);

      // Record in history
      db.prepare(`
        INSERT INTO salary_history (user_id, old_salary, new_salary, salary_type, reason, changed_by)
        VALUES (?, 0, ?, ?, ?, ?)
      `).run(user_id, monthly_salary, salary_type || 'monthly', 'Initial salary set', req.user.id);
    }

    const salary = db.prepare(`
      SELECT es.*, u.name as user_name, u.role as user_role
      FROM employee_salaries es JOIN users u ON es.user_id = u.id
      WHERE es.user_id = ?
    `).get(user_id);

    res.json({ success: true, data: salary });
  } catch (error) {
    console.error('Set salary error:', error);
    res.status(500).json({ success: false, message: 'Failed to set salary.' });
  }
});

// Set a person's monthly advance limit — Owner only. Empty clears it (shop limit applies).
const LIMIT_INPUT_MESSAGE = 'Type the monthly advance limit in rupees, or leave it empty to use the shop limit.';
const LIMIT_NO_SALARY_MESSAGE = 'Set a salary for this person first, then their advance limit.';
const LIMIT_CLEAR = Symbol('clear');
const LIMIT_BAD = Symbol('bad');
function parseAdvanceLimit(v) {
  if (v === undefined || v === null) return LIMIT_CLEAR;
  let n;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return LIMIT_CLEAR;
    if (!/^\d+(\.\d{1,2})?$/.test(t)) return LIMIT_BAD;
    n = Number(t);
  } else if (typeof v === 'number') {
    n = v;
  } else {
    return LIMIT_BAD;
  }
  if (!Number.isFinite(n) || n < 0 || n > 10000000) return LIMIT_BAD;
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return LIMIT_BAD;
  return Math.round(n * 100) / 100;
}

router.put('/salaries/:userId/advance-limit', authorize('owner'), async (req, res) => {
  try {
    const limit = parseAdvanceLimit(req.body ? req.body.advance_limit : undefined);
    if (limit === LIMIT_BAD) return res.status(400).json({ success: false, message: LIMIT_INPUT_MESSAGE });
    if (!/^[1-9]\d*$/.test(String(req.params.userId))) {
      return res.status(400).json({ success: false, message: LIMIT_NO_SALARY_MESSAGE });
    }
    const userId = Number(req.params.userId);
    const value = limit === LIMIT_CLEAR ? null : limit;
    const out = await withMoneyTx(async (tx) => {
      const row = await tx.prepare('SELECT advance_limit FROM employee_salaries WHERE user_id = ? FOR UPDATE').get(userId);
      if (!row) return null;
      const before = row.advance_limit === null || row.advance_limit === undefined ? null : Number(row.advance_limit);
      await tx.prepare('UPDATE employee_salaries SET advance_limit = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?')
        .run(value, req.user.id, userId);
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('employee_salary', ?, ?, 'advance_limit_set', ?, ?, CURRENT_TIMESTAMP)
      `).run(userId, req.user.id, JSON.stringify({ advance_limit: before }), JSON.stringify({ advance_limit: value }));
      return true;
    });
    if (!out) return res.status(400).json({ success: false, message: LIMIT_NO_SALARY_MESSAGE });
    res.json({ success: true, data: { user_id: userId, advance_limit: value } });
  } catch (error) {
    console.error('Set advance limit error:', error);
    res.status(500).json({ success: false, message: 'Could not save the advance limit. Please try again.' });
  }
});

// Get salary history for a user — Owner only
router.get('/salaries/:userId/history', authorize('owner'), async (req, res) => {
  try {
    const db = await getAsyncDb();
    const history = await db.prepare(`
      SELECT sh.*, u.name as user_name, c.name as changed_by_name
      FROM salary_history sh
      JOIN users u ON sh.user_id = u.id
      JOIN users c ON sh.changed_by = c.id
      WHERE sh.user_id = ?
      ORDER BY sh.created_at DESC
    `).all(req.params.userId);

    res.json({ success: true, data: history });
  } catch (error) {
    console.error('Get salary history error:', error);
    res.status(500).json({ success: false, message: 'Failed to get salary history.' });
  }
});

// ═══════════════════════════════════════════════════════════════
// GEOFENCE EVENTS (from client-side geofence monitoring)
// ═══════════════════════════════════════════════════════════════

// Haversine distance in meters — a local copy rather than importing
// delivery-tracking.js's own (kilometers, a different unit, and not
// exported) — matches geofence_radius's stored unit (meters) directly.
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Record geofence enter/exit event
router.post('/geofence-event', authorize('manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'), (req, res) => {
  try {
    const db = getDb();
    const { location_id, event_type, latitude, longitude } = req.body;

    if (!location_id || !event_type || !['enter', 'exit'].includes(event_type)) {
      return res.status(400).json({ success: false, message: 'location_id and valid event_type (enter/exit) required.' });
    }

    const result = db.prepare(`
      INSERT INTO geofence_events (user_id, location_id, event_type, latitude, longitude)
      VALUES (?, ?, ?, ?, ?)
    `).run(req.user.id, location_id, event_type, latitude || null, longitude || null);

    const event = db.prepare('SELECT * FROM geofence_events WHERE id = ?').get(result.lastInsertRowid);

    if (event_type === 'enter') {
      // Proximity check — refuse to auto clock in if we can't verify this
      // claim server-side, rather than trusting the client's coordinates.
      const location = db.prepare('SELECT latitude, longitude, geofence_radius FROM locations WHERE id = ?').get(location_id);
      if (!location || location.latitude == null || location.longitude == null || latitude == null || longitude == null) {
        return res.json({ success: true, data: event, action: 'unverified', message: 'Could not verify your location — use Clock In instead.' });
      }
      const distance = haversineMeters(Number(location.latitude), Number(location.longitude), Number(latitude), Number(longitude));
      if (distance > (location.geofence_radius || 500)) {
        return res.json({ success: true, data: event, action: 'out_of_range', message: 'You do not appear to be at this location.' });
      }

      const today = todayStr();
      const openSession = db.prepare('SELECT id FROM attendance WHERE user_id = ? AND date = ? AND clock_out IS NULL').get(req.user.id, today);

      if (!openSession) {
        const now = nowLocal();
        const shift = db.prepare('SELECT shift_start, shift_end, shift_segments FROM employee_shifts WHERE user_id = ? AND location_id = ? AND is_active = 1').get(req.user.id, location_id);
        let late = 0;
        if (shift && (shift.shift_start || shift.shift_segments)) {
          const segments = normalizeSegments(shift.shift_start, shift.shift_end, shift.shift_segments);
          const clockInMinutes = timestampToMinutes(now);
          const segment = matchSegmentForTime(clockInMinutes, segments);
          late = lateMinutesFor(clockInMinutes, segment) > 0 ? 1 : 0;
        }

        const insertResult = db.prepare(`
          INSERT INTO attendance (user_id, location_id, date, clock_in, clock_in_method, clock_in_latitude, clock_in_longitude, late_arrival, status)
          VALUES (?, ?, ?, ?, 'auto_geofence', ?, ?, ?, 'present')
        `).run(req.user.id, location_id, today, now, latitude || null, longitude || null, late);
        const attendanceId = insertResult.lastInsertRowid;

        db.prepare('UPDATE geofence_events SET processed = 1, auto_action = ? WHERE id = ?').run('clock_in', event.id);

        const locationRow = db.prepare('SELECT name FROM locations WHERE id = ?').get(location_id);
        const friendlyTime = new Intl.DateTimeFormat('en-IN', {
          timeZone: require('../utils/time').getTimezone(), hour: 'numeric', minute: '2-digit', hour12: true,
        }).format(new Date(now));
        let kmNote = '';
        if (req.user.role === 'delivery_partner') {
          const kmSetting = db.prepare("SELECT value FROM settings WHERE key = 'rider_km_required'").get();
          if (kmSetting && String(kmSetting.value) === '1') kmNote = ' Add your bike meter reading now.';
        }
        createNotification({
          userIds: req.user.id,
          title: 'Clocked in automatically',
          body: `${locationRow ? locationRow.name : 'Shop'}, ${friendlyTime} — not working? Tap to undo.${kmNote}`,
          type: 'attendance_auto_clockin',
          data: { screen: 'Attendance', attendanceId, action: 'undo_auto_clockin' },
        }).catch(() => {});

        // attendance_id is returned EXPLICITLY — `data` above is the
        // geofence_events row, not the attendance row, and their id ranges
        // can collide (confirmed on the live dev DB: geofence_events was
        // empty, so its sequence starts at 1, squarely inside real
        // attendance's id range). Any caller needing the attendance row
        // must use this field, never `data.id`.
        return res.json({ success: true, data: event, attendance_id: attendanceId, action: 'auto_clock_in' });
      }
    }

    if (event_type === 'exit') {
      db.prepare('UPDATE geofence_events SET processed = 0 WHERE id = ?').run(event.id);
      return res.json({ success: true, data: event, action: 'exit_recorded' });
    }

    res.json({ success: true, data: event });
  } catch (error) {
    console.error('Geofence event error:', error);
    res.status(500).json({ success: false, message: 'Failed to record geofence event.' });
  }
});

// ═══════════════════════════════════════════════════════════════
// PAYROLL — Calculate & Disburse Salary
// ═══════════════════════════════════════════════════════════════

// Calculate salary for a pay period (preview — does not save)
router.post('/payroll/calculate', authorize('owner'), async (req, res) => {
  try {
    const db = getDb();
    const { user_id, period_start, period_end } = req.body;

    if (!user_id || !period_start || !period_end) {
      return res.status(400).json({ success: false, message: 'user_id, period_start and period_end are required.' });
    }

    const salary = db.prepare('SELECT * FROM employee_salaries WHERE user_id = ?').get(user_id);
    if (!salary) {
      return res.status(404).json({ success: false, message: 'No salary record found for this user.' });
    }

    const user = db.prepare('SELECT id, name, role, phone FROM users WHERE id = ?').get(user_id);

    // Count days in period
    const start = new Date(period_start + 'T00:00:00');
    const end = new Date(period_end + 'T00:00:00');
    const daysInPeriod = Math.round((end - start) / (1000 * 60 * 60 * 24)) + 1;

    // Get attendance records for this period
    const attendance = db.prepare(`
      SELECT * FROM attendance
      WHERE user_id = ? AND date >= ? AND date <= ?
      ORDER BY date
    `).all(user_id, period_start, period_end);

    const uniqueByDate = new Map();
    for (const row of attendance) {
      const existing = uniqueByDate.get(row.date);
      if (!existing || (row.clock_in && row.clock_in > (existing.clock_in || ''))) {
        uniqueByDate.set(row.date, row);
      }
    }
    const uniqueAttendance = Array.from(uniqueByDate.values());
    const daysWorked = uniqueAttendance.filter(a => a.status === 'present' || a.status === 'half_day').length;
    // NOTE: the clock-in paths always write status 'present'. Status
    // 'half_day' is written only by the Payroll tab day edit
    // (PUT /payroll/attendance-day); half days are counted below from
    // confirmed partial days plus rows saved as half_day.
    // Only rows saved as present or half day (or never given a status) count
    // for hours, late days, shift work and partial-day detection. Leave and
    // Absent rows changed from the Payroll tab keep their clock times but must
    // not pay for them or carry a half-day cut.
    const payableRows = attendance.filter((a) => a.status == null || a.status === 'present' || a.status === 'half_day');
    const lateDays = uniqueAttendance
      .filter((a) => (a.status == null || a.status === 'present' || a.status === 'half_day') && a.late_arrival === 1).length;
    const totalHours = payableRows
      .reduce((sum, a) => sum + (a.effective_hours || 0), 0);
    const shift = db.prepare(
      'SELECT shift_start, shift_end, shift_segments FROM employee_shifts WHERE user_id = ? AND is_active = 1 ORDER BY updated_at DESC, id DESC LIMIT 1'
    ).get(user_id);
    // includeInProgress explicitly OMITTED (defaults to false) — this is a
    // money-computation path. An in-progress OT figure changes on every
    // recomputation, which is fine for a live display but wrong to bake
    // into a disbursement amount; only a session's real, final clock_out
    // should ever count toward payroll.
    const shiftWork = computeShiftWork(payableRows, shift || null, { includeInProgress: false });
    // Detection only — every candidate partial day, regardless of whether
    // the caller has confirmed any of them yet. Computed from the SAME
    // payable rows (absent and leave days are never candidates) (has .date and .clock_in on
    // every row).
    const partialDays = findPartialDays(payableRows, shift || null);
    // A plain calculate call with no confirmed_half_day_dates must produce
    // EXACTLY today's output — nothing has been confirmed yet, so this
    // defaults to [] / 0 and every downstream formula behaves unchanged.
    // Only a date genuinely present in partialDays counts — a stale or
    // manipulated client-supplied date can never inflate the half-day count
    // beyond what was actually detected. Deduped (Set) so the same valid
    // date repeated in the request body can't double-count its deduction.
    const confirmedHalfDayDates = [...new Set(
      Array.isArray(req.body.confirmed_half_day_dates)
        ? req.body.confirmed_half_day_dates.filter((d) => partialDays.some((p) => p.date === d))
        : []
    )];
    // A day counts as a half day once: either confirmed as a partial-day
    // candidate, or saved with status half_day (Payroll tab edit). Deduped
    // by date so a day that is both is not counted twice.
    const halfDayDateSet = new Set(confirmedHalfDayDates);
    for (const a of uniqueAttendance) {
      if (a.status === 'half_day') halfDayDateSet.add(String(a.date).slice(0, 10));
    }
    const confirmedHalfDaysCount = halfDayDateSet.size;
    const leaveDays = uniqueAttendance.filter(a => a.status === 'on_leave').length;
    const absentDays = Math.max(0, daysInPeriod - daysWorked - leaveDays);

    // Calculate base pay
    let basePay = 0;
    if (salary.salary_type === 'monthly') {
      basePay = salary.monthly_salary;
    } else if (salary.salary_type === 'daily') {
      basePay = salary.monthly_salary * (daysWorked - (confirmedHalfDaysCount * 0.5));
    } else if (salary.salary_type === 'hourly') {
      basePay = salary.monthly_salary * totalHours;
    }

    // Calculate deductions for absences (monthly salary), plus a half-day
    // deduction for any confirmed partial day — additive alongside the
    // existing absence deduction, not a replacement for it.
    let deductions = 0;
    if (salary.salary_type === 'monthly') {
      const perDayRate = salary.monthly_salary / 30;
      // absentDays already excludes leave days (daysInPeriod - worked - leave),
      // so a Leave day is paid and an Absent day costs one day of pay.
      deductions += perDayRate * absentDays;
      deductions += perDayRate * 0.5 * confirmedHalfDaysCount;
    }

    // Get pending advances to deduct
    const advances = db.prepare(`
      SELECT * FROM salary_advances
      WHERE user_id = ? AND status = 'approved' AND repaid_amount < amount
    `).all(user_id);
    const pendingAdvances = advances.reduce((sum, a) => sum + (a.amount - a.repaid_amount), 0);

    const netAmount = Math.max(0, basePay - deductions);

    // Spec 5.6: open shopping money shown as its own line (never part of
    // net_amount). 0 for riders; the screen offers Take from pay only when > 0.
    const openShopping = await payrollShopping(await getAsyncDb(), { userId: Number(user_id) });
    // Riders: the km carried balance (the only km figure payroll may apply)
    // and whether anything still needs Settle km first. Others: no km key.
    const km = user && user.role === 'delivery_partner'
      ? await payrollKm(await getAsyncDb(), Number(user_id), user.name)
      : null;

    res.json({
      success: true,
      data: {
        ...(km ? { km } : {}),
        user,
        salary_config: salary,
        period: { start: period_start, end: period_end, days: daysInPeriod },
        attendance_summary: {
          days_worked: daysWorked,
          half_days: confirmedHalfDaysCount,
          absent_days: absentDays,
          late_days: lateDays,
          leave_days: leaveDays,
          total_hours: Math.round(totalHours * 100) / 100,
          total_late_minutes: shiftWork.totalLateMinutes,
          overtime_minutes: shiftWork.totalOvertimeMinutes,
        },
        // Full list of detected partial-day candidates, regardless of
        // confirmation state — what a future frontend renders as a
        // checklist for the caller to confirm/reject before disbursing.
        partial_days: partialDays,
        days: AE.buildPayrollDays({ periodStart: period_start, periodEnd: period_end, attendance }),
        default_times: {
          clock_in: shift && /^\d{2}:\d{2}/.test(shift.shift_start || '') ? shift.shift_start.slice(0, 5) : '09:00',
          clock_out: shift && /^\d{2}:\d{2}/.test(shift.shift_end || '') ? shift.shift_end.slice(0, 5) : '18:00',
        },
        calculation: {
          base_pay: Math.round(basePay * 100) / 100,
          deductions: Math.round(deductions * 100) / 100,
          pending_advances: Math.round(pendingAdvances * 100) / 100,
          net_amount: Math.round(netAmount * 100) / 100,
          open_shopping_money_total: openShopping.totalPaise / 100,
        },
      },
    });
  } catch (error) {
    console.error('Calculate payroll error:', error);
    res.status(500).json({ success: false, message: 'Failed to calculate payroll.' });
  }
});

// Change one attendance day while paying (Payroll tab). Writes the real
// attendance record, audited. Owner only. See
// docs/superpowers/plans/2026-11-28-payroll-attendance-edit.md.
router.put('/payroll/attendance-day', authorize('owner'), async (req, res) => {
  const bad = (code, message) => res.status(code).json({ success: false, message });
  try {
    const { user_id: rawUser, date, status } = req.body || {};
    const userId = Number(rawUser);
    if (!Number.isInteger(userId) || userId <= 0 || !AE.DAY_STATUSES.includes(status)
      || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || Number.isNaN(new Date(date + 'T00:00:00Z').getTime())) {
      return bad(400, AE.DAY_INPUT_MESSAGE);
    }
    if (date >= todayStr()) return bad(400, AE.DAY_TODAY_MESSAGE);

    const wantsTimes = status === 'present' || status === 'half_day';
    const given = (v) => v !== undefined && v !== null && v !== '';
    const timesGiven = wantsTimes && (given(req.body.clock_in) || given(req.body.clock_out));
    let inMin = null; let outMin = null;
    if (timesGiven) {
      inMin = AE.parseHHMM(req.body.clock_in);
      outMin = AE.parseHHMM(req.body.clock_out);
      if (inMin == null || outMin == null || outMin <= inMin) return bad(400, AE.DAY_TIMES_MESSAGE);
    }

    const result = await withTransaction(async (tx) => {
      const person = await tx.prepare('SELECT id FROM users WHERE id = ?').get(userId);
      if (!person) return { code: 404, message: 'Person not found.' };
      await tx.prepare('SELECT pg_advisory_xact_lock(?::int, ?::int) AS locked').get(7306, userId);
      const rows = await tx.prepare(
        'SELECT * FROM attendance WHERE user_id = ? AND date = ? ORDER BY id FOR UPDATE'
      ).all(userId, date);

      const paid = await tx.prepare(
        'SELECT id FROM salary_payments WHERE user_id = ? AND status != ? AND period_start <= ? AND period_end >= ? ORDER BY id LIMIT 1'
      ).get(userId, 'cancelled', date, date);
      if (paid) return { code: 409, message: AE.DAY_PAID_MESSAGE(paid.id) };

      if (rows.length >= 2 && timesGiven) return { code: 400, message: AE.DAY_SESSIONS_MESSAGE(rows.length) };

      let firstId = null;
      if (rows.length === 0) {
        if (status === 'absent') return { code: 200, rows: [] };
        const loc = await tx.prepare(
          'SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC NULLS LAST, id LIMIT 1'
        ).get(userId);
        if (!loc) return { code: 400, message: AE.DAY_NO_SHOP_MESSAGE };
        let clockIn = null; let clockOut = null; let hours = 0;
        if (wantsTimes) {
          if (!timesGiven) return { code: 400, message: AE.DAY_TIMES_MESSAGE };
          clockIn = AE.localTimeToUtc(date, req.body.clock_in);
          clockOut = AE.localTimeToUtc(date, req.body.clock_out);
          hours = Math.round(((outMin - inMin) / 60) * 100) / 100;
        }
        const ins = await tx.prepare(`
          INSERT INTO attendance (user_id, location_id, date, clock_in, clock_out, clock_in_method, clock_out_method,
            total_hours, outdoor_hours, effective_hours, status, late_arrival, early_departure,
            edited_by, edited_at, edit_note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, ?, CURRENT_TIMESTAMP, 'Changed in Payroll')
        `).run(userId, loc.location_id, date, clockIn, clockOut,
          clockIn ? 'manual' : null, clockOut ? 'manual' : null, hours, hours, status, req.user.id);
        firstId = ins.lastInsertRowid;
      } else {
        firstId = rows[0].id;
        for (const row of rows) {
          if (timesGiven) {
            const clockIn = AE.localTimeToUtc(date, req.body.clock_in);
            const clockOut = AE.localTimeToUtc(date, req.body.clock_out);
            const hours = Math.round(((outMin - inMin) / 60) * 100) / 100;
            const outdoor = Number(row.outdoor_hours) || 0;
            await tx.prepare(`
              UPDATE attendance SET status = ?, clock_in = ?, clock_out = ?,
                clock_in_method = COALESCE(clock_in_method, 'manual'), clock_out_method = COALESCE(clock_out_method, 'manual'),
                total_hours = ?, effective_hours = ?,
                edited_by = ?, edited_at = CURRENT_TIMESTAMP, edit_note = 'Changed in Payroll', updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(status, clockIn, clockOut, hours, Math.round((hours + outdoor) * 100) / 100, req.user.id, row.id);
          } else {
            if (wantsTimes && !row.clock_in) return { code: 400, message: AE.DAY_TIMES_MESSAGE };
            await tx.prepare(`
              UPDATE attendance SET status = ?,
                edited_by = ?, edited_at = CURRENT_TIMESTAMP, edit_note = 'Changed in Payroll', updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(status, req.user.id, row.id);
          }
        }
      }

      const after = await tx.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ? ORDER BY id').all(userId, date);
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('attendance', ?, ?, 'attendance_day_edited', ?, ?, CURRENT_TIMESTAMP)
      `).run(firstId, req.user.id,
        JSON.stringify({ user_id: userId, date, rows }),
        JSON.stringify({ user_id: userId, date, rows: after }));
      return { code: 200, rows: after };
    });

    if (result.code !== 200) return bad(result.code, result.message);
    res.json({
      success: true,
      data: {
        date,
        status,
        rows: result.rows.map((r) => ({
          id: r.id,
          status: r.status,
          clock_in: AE.utcToLocalTime(r.clock_in),
          clock_out: AE.utcToLocalTime(r.clock_out),
        })),
      },
    });
  } catch (error) {
    console.error('Edit payroll attendance day error:', error);
    res.status(500).json({ success: false, message: 'Could not change this day. Please try again.' });
  }
});

const STALE_TAKE_MESSAGE = 'Shopping money changed since you calculated — tap Calculate again.';
const PAY_ACCOUNT_MESSAGE = (name) => `${name} is on the new pay account. Pay from Pay account → ${name}.`;
const BAD_TAKE_MESSAGE = "The shopping money amount didn't come through right — tap Calculate again.";
const TAKE_NET_MESSAGE = "The pay amount doesn't take off the shopping money — tap Calculate again.";
const KM_RIDER_ONLY_MESSAGE = 'The km balance is only for riders. Untick it and pay again.';
const KM_MORE_THAN_PAY_MESSAGE = 'The km balance owed is more than this pay. Untick Apply to this pay, or Settle km first.';
const kmError = (status, message, code) => Object.assign(new Error(message), { statusCode: status, code_name: code });

// Take from pay (spec 5.6, 5.9). Inside disburse's transaction, with the
// lines already locked and their total checked. The remainder becomes one
// approved advance (source shopping_money) that the deduction loop then
// takes from this same payment. No drawer move: the cash left the drawer at
// hand-out. payment_method shopping_money (no drawer query counts it) and no
// expense link (removing an expense can never cancel it).
// date: the advance date (default today). The pay account dates it inside
// the cycle being paid so the take counts in that cycle.
async function takeShoppingFromPay(db, { userId, lines, totalPaise, paymentId, ownerId, date }) {
  const amount = totalPaise / 100;
  const adv = await db.prepare(`
    INSERT INTO salary_advances (user_id, amount, reason, status, approved_by, given_by, source,
      payment_method, location_id, expense_id, date)
    VALUES (?, ?, ?, 'approved', ?, ?, 'shopping_money', 'shopping_money', ?, NULL, CAST(? AS date))
  `).run(userId, amount, 'Shopping money taken from pay', ownerId, ownerId, lines[0].location_id, date || todayStr());
  const advanceId = Number(adv.lastInsertRowid);
  const reason = `Taken from pay (salary payment #${paymentId})`;
  for (const line of lines) {
    const leftPaise = remainingPaise(line);
    await db.prepare(`
      UPDATE staff_money_out SET status = 'to_salary', closed_at = CURRENT_TIMESTAMP, close_reason = ? WHERE id = ?
    `).run(reason, line.id);
    await db.prepare(`
      INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
      VALUES ('staff_money_out', ?, ?, 'shopping_money_taken_from_pay', ?, ?, CURRENT_TIMESTAMP)
    `).run(line.id, ownerId,
      JSON.stringify({ status: line.status, amount: Number(line.amount), settled_amount: Number(line.settled_amount) || 0, returned_amount: Number(line.returned_amount) || 0 }),
      JSON.stringify({ status: 'to_salary', taken: leftPaise / 100, advance_id: advanceId, salary_payment_id: paymentId }));
  }
  await db.prepare(`
    INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
    VALUES ('salary_advance', ?, ?, 'shopping_money_taken_from_pay', NULL, ?, CURRENT_TIMESTAMP)
  `).run(advanceId, ownerId, JSON.stringify({
    user_id: userId, amount, source: 'shopping_money', salary_payment_id: paymentId,
    money_out_ids: lines.map((l) => Number(l.id)),
  }));
  return advanceId;
}

// Disburse salary (create payment record)
router.post('/payroll/disburse', authorize('owner'), async (req, res) => {
  try {
    const db = getDb();
    const {
      user_id, period_start, period_end,
      base_salary, days_worked, days_in_period, hours_worked,
      late_days, absent_days, leaves_taken,
      deductions, bonus, net_amount,
      payment_method, payment_reference, notes,
    } = req.body;
    // advances_deducted is read separately below, after being capped —
    // never trust the client-computed value directly for a write that
    // marks real money as repaid.
    let advancesDeducted = Number(req.body.advances_deducted) || 0;

    if (!user_id || !period_start || !period_end || net_amount === undefined) {
      return res.status(400).json({ success: false, message: 'Missing required fields.' });
    }

    // Someone on the new pay account is paid from Pay account only (PR 4).
    // Checked before any write.
    const onAccount = await (await getAsyncDb()).prepare(`
      SELECT u.name FROM employee_salaries s JOIN users u ON u.id = s.user_id
      WHERE s.user_id = ? AND s.pay_account_from IS NOT NULL LIMIT 1
    `).get(Number(user_id) || 0);
    if (onAccount) {
      return res.status(409).json({ success: false, message: PAY_ACCOUNT_MESSAGE(onAccount.name) });
    }

    // Take from pay (spec 5.6): the request carries the open shopping money
    // total the screen showed. The server re-adds it up under lock at Pay
    // time and refuses on any difference. net_amount must already have it
    // taken off (as it has pending advances); advances_deducted must not
    // include it (the server adds it below).
    let takePaise = 0;
    const take = req.body.take_shopping_money;
    if (take !== undefined && take !== null) {
      const raw = take && typeof take === 'object' ? take.expected_total : undefined;
      const str = raw === undefined || raw === null || typeof raw === 'boolean' ? '' : String(raw).trim();
      if (!/^\d{1,8}(\.\d{1,2})?$/.test(str)) {
        return res.status(400).json({ success: false, message: BAD_TAKE_MESSAGE });
      }
      takePaise = Math.round(Number(str) * 100);
    }

    // Km balance (rider km account, spec 9 At payroll): apply_km_carry with
    // the carried balance the screen showed (expected_km_carry_paise, + shop
    // owes, - rider owes). net_amount is the pay before the carry; the server
    // adds the carry under the rider lock and refuses if it moved.
    const applyKm = req.body.apply_km_carry === true;
    let expectedKmPaise = null;
    if (applyKm) {
      const payee = await (await getAsyncDb()).prepare('SELECT role FROM users WHERE id = ?').get(user_id);
      if (!payee || payee.role !== 'delivery_partner') {
        return res.status(400).json({ success: false, message: KM_RIDER_ONLY_MESSAGE });
      }
      const raw = req.body.expected_km_carry_paise;
      if (raw === undefined || raw === null || typeof raw === 'boolean' || raw === '' || !Number.isInteger(Number(raw))) {
        return res.status(409).json({ success: false, code: 'CHANGED', message: KM_MSG.changed });
      }
      expectedKmPaise = Number(raw);
    }

    // Overlap detection, not exact match: period_start/period_end are
    // free-text inputs on the frontend (SalaryManagementScreen — no
    // pre-fill, no persistence between modal opens), so a caller can
    // re-disburse the same employee's pay by entering a slightly
    // different (or genuinely overlapping-but-not-identical) period.
    // Standard range-overlap test: [A_start, A_end] and [B_start, B_end]
    // overlap iff A_start <= B_end AND A_end >= B_start.
    const existing = db.prepare(
      'SELECT id, period_start, period_end FROM salary_payments WHERE user_id = ? AND status != ? AND period_start <= ? AND period_end >= ?'
    ).get(user_id, 'cancelled', period_end, period_start);
    if (existing) {
      return res.status(400).json({
        success: false,
        message: `This period overlaps an already-recorded payment (#${existing.id}, ${existing.period_start} to ${existing.period_end}) — check Payroll History, or adjust the dates to avoid double-paying the same days.`,
      });
    }

    // Cap the advance deduction at what this payment can actually absorb.
    //
    // The basis is deliberately NOT net_amount: the client sends net_amount
    // with the advance ALREADY subtracted (SalaryManagementScreen:
    // `finalNet = calculation.net_amount + bonus - advDeduct`), so capping
    // against it caps against the residual cash left AFTER the deduction.
    // Payable 10,000 with a 6,000 advance arrives as net_amount=4000 /
    // advances_deducted=6000, and min(6000, 4000) would record only 4,000
    // as repaid while 6,000 of real cash was withheld — the missing 2,000
    // stays 'approved' and gets deducted a second time next period.
    //
    // The right basis is the gross this payment is worth before the advance
    // comes off. Mirrors the client's own arithmetic exactly: the
    // deductions clamp sits INSIDE (matching POST /payroll/calculate's
    // `net_amount = max(0, base_pay - deductions)`), then bonus is added on
    // top. base_salary/deductions/bonus are client-supplied — as they
    // already were for the row this route writes — so a caller that omits
    // base_salary gets payable 0 and records nothing as repaid, which is
    // the safe direction (never credit a repayment that didn't happen).
    const payable = Math.max(
      0,
      Math.max(0, (Number(base_salary) || 0) - (Number(deductions) || 0)) + (Number(bonus) || 0)
    );
    // Shopping money taken from pay becomes an advance deducted in this
    // same payment, so it counts toward the same cap.
    advancesDeducted = Math.min(Math.round((advancesDeducted + takePaise / 100) * 100) / 100, payable);

    const method = payment_method || 'cash';

    // The disbursement also writes a linked expenses row (below) so it
    // shows up in financial reports and register reconciliation. That
    // write needs a real location only when cash is physically involved —
    // payroll itself has no location dimension (employee_salaries is
    // user-scoped), and requiring one for a bank/UPI transfer where no
    // physical drawer is touched would block a disbursement for no reason
    // tied to what's actually happening.
    let locationId = null;
    if (method === 'cash') {
      const employeeLocation = db.prepare(
        'SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1'
      ).get(user_id);
      locationId = employeeLocation ? employeeLocation.location_id : null;
      if (!locationId) {
        return res.status(400).json({ success: false, message: "This employee isn't assigned to a location yet — assign one before disbursing salary in cash." });
      }
      // Cash disbursements move real money out of the drawer, same as any
      // other cash expense — hard-blocked with no open register instead of
      // silently recording a payment no session's expected_cash accounts
      // for. Worded for what's actually happening here (paying OUT), not
      // the generic "taking a payment" wording other cash routes reuse.
      if (!hasOpenRegister(db, locationId)) {
        return res.status(400).json({ success: false, message: `The cash drawer isn't open at this employee's location — open the register first, or choose UPI/Bank if you're paying this by transfer.` });
      }
    } else {
      // Still attribute the expense to SOME location for reporting, even
      // without a register concern — best-effort, non-blocking.
      const employeeLocation = db.prepare(
        'SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1'
      ).get(user_id);
      locationId = employeeLocation ? employeeLocation.location_id : null;
    }

    // One transaction. Lock order (money rows first, register last): the
    // payee row, their open shopping lines, their unpaid approved advances,
    // then the register. Expense PUT/DELETE lock an advance, then the
    // expense, then the register, so the two can no longer wait on each
    // other in a circle. A repeat of the same payout within 2 minutes (a
    // second tap) is refused.
    const disburseTx = () => withMoneyTx(async (db) => {
      // The rider lock comes before every row lock (rider km lock order).
      let kmCarryPaise = 0;
      if (applyKm) kmCarryPaise = await lockCarryForPayroll(db, Number(user_id), expectedKmPaise);
      // What is handed over: the pay plus (or minus) the km balance.
      const paidNet = Math.round(Math.round(Number(net_amount) * 100) + kmCarryPaise) / 100;
      if (paidNet < 0) throw kmError(400, KM_MORE_THAN_PAY_MESSAGE);
      await db.prepare('SELECT id FROM users WHERE id = ? FOR UPDATE').get(user_id);
      const repeat = await db.prepare(`
        SELECT 1 AS x FROM salary_payments
        WHERE user_id = ? AND period_start = ? AND period_end = ? AND net_amount = ? AND paid_at > NOW() - INTERVAL '2 minutes'
        LIMIT 1
      `).get(user_id, period_start, period_end, paidNet);
      if (repeat) throw Object.assign(new Error('This salary was just paid. Refresh to see it.'), { statusCode: 409 });
      let takeLines = [];
      if (take !== undefined && take !== null) {
        const current = await payrollShopping(db, { userId: Number(user_id), forUpdate: true });
        if (current.totalPaise !== takePaise) {
          throw Object.assign(new Error(STALE_TAKE_MESSAGE), { statusCode: 409 });
        }
        takeLines = current.rows;
        // The pay must already have the advances (old ones and this
        // shopping money) taken off; otherwise the person would be paid in
        // full while the shopping money is marked repaid.
        const maxNetPaise = Math.round(payable * 100) - Math.round(advancesDeducted * 100);
        if (!(Math.round(Number(net_amount) * 100) <= maxNetPaise)) {
          throw Object.assign(new Error(TAKE_NET_MESSAGE), { statusCode: 409 });
        }
      }
      await db.prepare(
        "SELECT id FROM salary_advances WHERE user_id = ? AND status = 'approved' AND repaid_amount < amount ORDER BY id FOR UPDATE"
      ).all(user_id);
      const openRegister = (method === 'cash' && locationId) ? await lockOpenRegister(db, locationId) : null;
      if (method === 'cash' && !openRegister) {
        throw Object.assign(new Error("The cash drawer isn't open at this employee's location — open the register first, or choose UPI/Bank if you're paying this by transfer."), { statusCode: 400 });
      }
      let expenseId = null;
      // Write the expense FIRST (see this task's header note on why —
      // db.transaction() here does not provide real atomicity). Only when
      // a location is actually known — a disbursement can still proceed
      // with no expense-report linkage rather than blocking entirely on an
      // employee with no location assignment at all when paying by
      // transfer.
      if (locationId) {
        const payeeUser = await db.prepare('SELECT name FROM users WHERE id = ?').get(user_id);
        const expenseResult = await db.prepare(`
          INSERT INTO expenses (location_id, category, amount, description, payment_method, expense_date, created_by, employee_id, register_id)
          VALUES (?, 'salary', ?, ?, ?, ?, ?, ?, ?)
        `).run(
          locationId, net_amount,
          `Salary payment — ${payeeUser ? payeeUser.name : 'employee'} (${period_start} to ${period_end})`,
          method, todayStr(), req.user.id, user_id,
          openRegister ? openRegister.id : null
        );
        expenseId = expenseResult.lastInsertRowid;

        // The drawer moves by all the cash handed over. Register close
        // counts the salary from this expense and the km part from the
        // salary settlement row (it carries the register).
        if (method === 'cash' && openRegister && paidNet > 0) {
          await db.prepare('UPDATE cash_registers SET expected_cash = expected_cash - ? WHERE id = ?').run(paidNet, openRegister.id);
        }
      }

      const paymentResult = await db.prepare(`
        INSERT INTO salary_payments (
          user_id, period_start, period_end, base_salary, days_worked, days_in_period,
          hours_worked, late_days, absent_days, leaves_taken, deductions,
          advances_deducted, bonus, net_amount, payment_method, payment_reference,
          status, paid_at, paid_by, notes, expense_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', CURRENT_TIMESTAMP, ?, ?, ?)
      `).run(
        user_id, period_start, period_end,
        base_salary || 0, days_worked || 0, days_in_period || 0,
        hours_worked || 0, late_days || 0, absent_days || 0, leaves_taken || 0,
        deductions || 0, advancesDeducted, bonus || 0, paidNet,
        method, payment_reference || '',
        req.user.id, notes || '', expenseId
      );
      const paymentId = paymentResult.lastInsertRowid;

      if (kmCarryPaise !== 0) {
        await applyCarryAtPayroll(db, {
          userId: Number(user_id), locationId, actor: { id: req.user.id }, carryPaise: kmCarryPaise,
          salaryPaymentId: Number(paymentId), registerId: openRegister ? Number(openRegister.id) : null,
        });
      }

      if (takePaise > 0) {
        await takeShoppingFromPay(db, {
          userId: Number(user_id), lines: takeLines, totalPaise: takePaise, paymentId: Number(paymentId), ownerId: req.user.id,
        });
      }

      if (advancesDeducted > 0) {
        let remaining = advancesDeducted;
        const advances = await db.prepare(
          'SELECT * FROM salary_advances WHERE user_id = ? AND status = ? AND repaid_amount < amount ORDER BY date, id'
        ).all(user_id, 'approved');
        for (const adv of advances) {
          if (remaining <= 0) break;
          const owed = adv.amount - adv.repaid_amount;
          const toDeduct = Math.min(owed, remaining);
          await db.prepare('UPDATE salary_advances SET repaid_amount = repaid_amount + ?, status = CASE WHEN repaid_amount + ? >= amount THEN ? ELSE status END WHERE id = ?')
            .run(toDeduct, toDeduct, 'repaid', adv.id);
          remaining -= toDeduct;
        }
      }

      return paymentId;
    });

    const paymentId = await disburseTx();
    const payment = db.prepare(`
      SELECT sp.*, u.name as user_name, u.role as user_role, p.name as paid_by_name
      FROM salary_payments sp
      JOIN users u ON sp.user_id = u.id
      LEFT JOIN users p ON sp.paid_by = p.id
      WHERE sp.id = ?
    `).get(paymentId);

    res.status(201).json({ success: true, data: payment });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message, ...(error.code_name ? { code: error.code_name } : {}) });
    }
    console.error('Disburse salary error:', error);
    res.status(500).json({ success: false, message: 'Failed to disburse salary.' });
  }
});

// Get payment history
router.get('/payroll/history', authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'), async (req, res) => {
  try {
    const db = await getAsyncDb();
    const { user_id, page = 1, limit = 20 } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    let where = [];
    const params = [];

    if (req.user.role === 'manager' && user_id && Number(user_id) !== Number(req.user.id)) {
      if (!(await canSeePay(db, req.user, user_id))) {
        return res.status(403).json({ success: false, message: "You can't see this person's pay. Ask the owner." });
      }
      where.push('sp.user_id = ?');
      params.push(Number(user_id));
    } else if (req.user.role !== 'owner') {
      where.push('sp.user_id = ?');
      params.push(req.user.id);
    } else if (user_id) {
      where.push('sp.user_id = ?');
      params.push(Number(user_id));
    }

    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const total = (await db.prepare(`SELECT COUNT(*) as count FROM salary_payments sp ${whereClause}`).get(...params)).count;

    const payments = await db.prepare(`
      SELECT sp.*, u.name as user_name, u.role as user_role, p.name as paid_by_name
      FROM salary_payments sp
      JOIN users u ON sp.user_id = u.id
      LEFT JOIN users p ON sp.paid_by = p.id
      ${whereClause}
      ORDER BY sp.paid_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, Number(limit), offset);

    res.json({ success: true, data: { payments, total, page: Number(page), pages: Math.ceil(total / Number(limit)) } });
  } catch (error) {
    console.error('Get payroll history error:', error);
    res.status(500).json({ success: false, message: 'Failed to get payroll history.' });
  }
});

module.exports = router;
// Reused by the pay account (routes/pay.js).
module.exports.takeShoppingFromPay = takeShoppingFromPay;
module.exports.PAYROLL_MESSAGES = {
  STALE_TAKE_MESSAGE, BAD_TAKE_MESSAGE, KM_RIDER_ONLY_MESSAGE, PAY_ACCOUNT_MESSAGE,
};
