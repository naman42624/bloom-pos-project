const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { body, param, query, validationResult } = require('express-validator');
const { localToday, HELPER_NO_PASSWORD_COPY } = require('../utils/helper-access');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { hashPin } = require('../utils/pin');
const { publicUser } = require('../utils/public-user');
const { recheckSockets } = require('../utils/live');
const QRCode = require('qrcode');
const { createJoinToken, joinUrl } = require('../utils/join-token');
const { publicUrlMissingInProduction } = require('../utils/public-url');

const router = express.Router();
router.use(authenticate);

const USER_SELECT_FIELDS =
  'id, phone, email, name, role, avatar, bio, employee_code, job_title, is_active, access_until, created_by, created_at, updated_at';

const VALID_ROLES = ['manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'customer', 'helper'];

// ─── GET /api/users ──────────────────────────────────────────
// List users (Owner: all, Manager: employees & delivery partners at their locations)
router.get(
  '/',
  authorize('owner', 'manager'),
  [
    query('role').optional().isIn([...VALID_ROLES, 'owner']),
    query('location_id').optional().isInt(),
    query('is_active').optional().isIn(['0', '1']),
    query('search').optional().trim(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const db = await getAsyncDb();
      const { role, location_id, is_active, search } = req.query;
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 20;
      const offset = (page - 1) * limit;

      let whereClause = 'WHERE 1=1';
      const params = [];

      // Managers can see operational staff including managers for shift setup
      if (req.user.role === 'manager') {
        whereClause += " AND u.role IN ('manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'helper')";
      }

      // Always exclude customers from staff listing (separate page)
      if (!role || role !== 'customer') {
        whereClause += " AND u.role != 'customer'";
      }

      if (role) {
        whereClause += ' AND u.role = ?';
        params.push(role);
      }

      if (is_active !== undefined) {
        whereClause += ' AND u.is_active = ?';
        params.push(parseInt(is_active));
      }

      if (search) {
        whereClause += ' AND (u.name LIKE ? OR u.phone LIKE ? OR u.email LIKE ?)';
        const term = `%${search}%`;
        params.push(term, term, term);
      }

      let joinClause = '';
      if (location_id) {
        joinClause = 'JOIN user_locations ul ON ul.user_id = u.id';
        whereClause += ' AND ul.location_id = ?';
        params.push(parseInt(location_id));
      }

      const countResult = await db
        .prepare(`SELECT COUNT(DISTINCT u.id) as total FROM users u ${joinClause} ${whereClause}`)
        .get(...params);

      const users = await db
        .prepare(
          `SELECT DISTINCT u.${USER_SELECT_FIELDS.split(', ').join(', u.')},
             (SELECT l.name FROM user_locations ul2
              JOIN locations l ON l.id = ul2.location_id
              WHERE ul2.user_id = u.id AND l.is_active = 1
              ORDER BY ul2.is_primary DESC, ul2.id ASC LIMIT 1) as primary_location_name
           FROM users u ${joinClause} ${whereClause}
           ORDER BY u.created_at DESC LIMIT ? OFFSET ?`
        )
        .all(...params, limit, offset);

      res.json({
        success: true,
        data: {
          users: users.map(publicUser),
          pagination: {
            page,
            limit,
            total: countResult.total,
            totalPages: Math.ceil(countResult.total / limit),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── GET /api/users/:id ─────────────────────────────────────
router.get(
  '/:id',
  authorize('owner', 'manager'),
  param('id').isInt(),
  async (req, res, next) => {
    try {
      const db = await getAsyncDb();
      const user = await db
        .prepare(`SELECT ${USER_SELECT_FIELDS} FROM users WHERE id = ?`)
        .get(req.params.id);

      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Managers cannot view owners or other managers
      if (req.user.role === 'manager' && (user.role === 'owner' || user.role === 'manager')) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }

      const locations = await db
        .prepare(
          `SELECT l.id, l.name, l.type, ul.is_primary
           FROM locations l
           JOIN user_locations ul ON ul.location_id = l.id
           WHERE ul.user_id = ? AND l.is_active = 1`
        )
        .all(user.id);

      res.json({ success: true, data: { user: publicUser(user), locations } });
    } catch (error) {
      next(error);
    }
  }
);

// ─── POST /api/users ─────────────────────────────────────────
// Create staff accounts (Owner: any role, Manager: employee & delivery_partner)
router.post(
  '/',
  authorize('owner', 'manager'),
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('phone')
      .trim()
      .notEmpty()
      .withMessage('Phone number is required')
      .matches(/^[6-9]\d{9}$/)
      .withMessage('Enter a valid 10-digit mobile number'),
    body('email')
      .optional({ nullable: true, checkFalsy: true })
      .isEmail()
      .normalizeEmail(),
    // Helpers sign in with a PIN only (set on their own phone via the join
    // link): any password sent for a helper is ignored and the server stores
    // an unusable random one below.
    body('password')
      .if((value, { req }) => req.body.role !== 'helper')
      .isLength({ min: 6 })
      .withMessage('Password must be at least 6 characters'),
    body('role')
      .isIn([...VALID_ROLES, 'owner'])
      .withMessage('Role must be owner, manager, employee, counter_staff, florist_staff, delivery_partner, customer, or helper'),
    body('location_ids')
      .optional()
      .isArray()
      .withMessage('location_ids must be an array'),
    body('access_until')
      .optional({ nullable: true, checkFalsy: true })
      .isISO8601({ strict: true, strictSeparator: true })
      .withMessage('Pick a real date for Works until.')
      .matches(/^\d{4}-\d{2}-\d{2}$/)
      .withMessage('Pick a real date for Works until.'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: 'Validation failed',
          errors: errors.array(),
        });
      }

      const { name, phone, email, password, role, location_ids, access_until } = req.body;

      if (role === 'helper' && access_until && access_until < localToday()) {
        return res.status(400).json({ success: false, message: "Works until can't be in the past." });
      }
      if (role === 'helper' && !access_until) {
        return res.status(400).json({
          success: false,
          message: 'Pick the last day this helper can work.',
        });
      }

      // Only Owner can create managers and owners
      if ((role === 'manager' || role === 'owner') && req.user.role !== 'owner') {
        return res.status(403).json({
          success: false,
          message: 'Only the owner can create manager or owner accounts',
        });
      }

      // Managers can only create employees and delivery partners
      if (req.user.role === 'manager' && !['employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'customer', 'helper'].includes(role)) {
        return res.status(403).json({
          success: false,
          message: 'You can only create employee, delivery partner, helper, or customer accounts',
        });
      }

      const db = getDb();

      // Check phone uniqueness
      const existing = db.prepare('SELECT id, name, role FROM users WHERE phone = ?').get(phone);
      if (existing) {
        let message = 'An account with this phone number already exists';
        if (role === 'helper') {
          // Say what to do next. Never say whether another account is a
          // customer or staff.
          // Only the owner can switch a helper back on in the app.
          const reactivate = req.user.role === 'owner'
            ? `${existing.name} is already a helper. Open them in Staff, change Works until, switch them on, then tap Show join code.`
            : `${existing.name} is already a helper. Ask the owner to switch them on again, then open them in Staff and tap Show join code.`;
          message = existing.role === 'helper'
            ? reactivate
            : 'This number already belongs to another account. Use a different number for the helper.';
        }
        return res.status(409).json({ success: false, message });
      }

      if (email) {
        const existingEmail = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
        if (existingEmail) {
          return res.status(409).json({
            success: false,
            message: 'An account with this email already exists',
          });
        }
      }

      const salt = await bcrypt.genSalt(12);
      const hashedPassword = await bcrypt.hash(
        role === 'helper' ? crypto.randomBytes(32).toString('base64url') : password,
        salt
      );

      const createUser = db.transaction(() => {
        let employeeCode = null;
        if (role === 'counter_staff' || role === 'florist_staff' || role === 'helper') {
          const maxRow = db.prepare(
            "SELECT COALESCE(MAX(CAST(employee_code AS INTEGER)), 1000) as max_code FROM users WHERE employee_code ~ '^[0-9]+$'"
          ).get();
          employeeCode = String(maxRow.max_code + 1);
        }

        const result = db
          .prepare(
            'INSERT INTO users (name, phone, email, password, role, created_by, employee_code, access_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .run(name, phone, email || null, hashedPassword, role, req.user.id, employeeCode, role === 'helper' ? access_until : null);

        const userId = result.lastInsertRowid;

        // Assign to locations if provided
        if (location_ids && location_ids.length > 0) {
          const assignLocation = db.prepare(
            'INSERT INTO user_locations (user_id, location_id, is_primary) VALUES (?, ?, ?) ON CONFLICT (user_id, location_id) DO NOTHING'
          );
          for (let i = 0; i < location_ids.length; i++) {
            assignLocation.run(userId, location_ids[i], i === 0 ? 1 : 0);
          }
        }

        return userId;
      });

      const userId = createUser();

      const user = db
        .prepare(`SELECT ${USER_SELECT_FIELDS} FROM users WHERE id = ?`)
        .get(userId);

      const locations = db
        .prepare(
          `SELECT l.id, l.name, l.type, ul.is_primary
           FROM locations l
           JOIN user_locations ul ON ul.location_id = l.id
           WHERE ul.user_id = ?`
        )
        .all(userId);

      res.status(201).json({
        success: true,
        message: `${role.replace('_', ' ')} account created successfully`,
        data: { user: publicUser(user), locations },
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── PUT /api/users/:id ─────────────────────────────────────
// Update user (Owner: any, Manager: employees & delivery partners)
router.put(
  '/:id',
  authorize('owner', 'manager'),
  [
    param('id').isInt(),
    body('name').optional().trim().notEmpty(),
    body('email').optional({ nullable: true, checkFalsy: true }).isEmail().normalizeEmail(),
    body('is_active').optional().isIn([0, 1, true, false]),
    body('location_ids').optional().isArray(),
    body('access_until').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true, strictSeparator: true }).withMessage('Pick a real date for Works until.').matches(/^\d{4}-\d{2}-\d{2}$/).withMessage('Pick a real date for Works until.'),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const db = getDb();
      const targetUser = db
        .prepare('SELECT id, role FROM users WHERE id = ?')
        .get(req.params.id);

      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Managers cannot edit owners or other managers
      if (req.user.role === 'manager' && (targetUser.role === 'owner' || targetUser.role === 'manager')) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }

      const { name, email, is_active, location_ids, access_until } = req.body;

      // A helper with no shop link gets "You can't sell for this shop" on
      // every sale (DELETE /users/:id removes the links), so a helper who is
      // on must keep, or be given, a shop.
      if (targetUser.role === 'helper') {
        if (Array.isArray(location_ids) && location_ids.length === 0) {
          return res.status(400).json({ success: false, message: 'Pick the shop this helper works at, then tap Update Staff.' });
        }
        if (location_ids === undefined && Number(is_active) === 1) {
          const link = db.prepare('SELECT 1 AS ok FROM user_locations WHERE user_id = ? LIMIT 1').get(targetUser.id);
          if (!link) {
            return res.status(400).json({ success: false, message: 'Pick the shop this helper works at, then tap Reactivate Staff again.' });
          }
        }
      }

      const updateUser = db.transaction(() => {
        const updates = [];
        const values = [];

        if (name !== undefined) {
          updates.push('name = ?');
          values.push(name);
        }
        if (email !== undefined) {
          // Check uniqueness
          if (email) {
            const existing = db
              .prepare('SELECT id FROM users WHERE email = ? AND id != ?')
              .get(email, req.params.id);
            if (existing) {
              throw { status: 409, message: 'This email is already in use' };
            }
          }
          updates.push('email = ?');
          values.push(email || null);
        }
        if (access_until !== undefined && targetUser.role === 'helper') {
          if (!access_until) throw { status: 400, message: 'Pick the last day this helper can work.' };
          updates.push('access_until = ?');
          values.push(access_until);
        }
        if (is_active !== undefined) {
          updates.push('is_active = ?');
          values.push(is_active ? 1 : 0);
        }

        if (updates.length > 0) {
          updates.push("updated_at = CURRENT_TIMESTAMP");
          values.push(parseInt(req.params.id));
          db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...values);
        }

        // Update location assignments if provided
        if (location_ids !== undefined) {
          db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(parseInt(req.params.id));
          // ON CONFLICT DO NOTHING matches the other 3 user_locations INSERT call sites
          // (server/routes/users.js:251, locations.js:193/324) — without it, a request
          // body containing a duplicate location id would throw a unique-violation on
          // the second insert of the same pair (the DELETE above only guards against
          // stale rows from a PRIOR request, not duplicates within this one).
          const assignLocation = db.prepare(
            'INSERT INTO user_locations (user_id, location_id, is_primary) VALUES (?, ?, ?) ON CONFLICT (user_id, location_id) DO NOTHING'
          );
          for (let i = 0; i < location_ids.length; i++) {
            assignLocation.run(parseInt(req.params.id), location_ids[i], i === 0 ? 1 : 0);
          }
        }
      });

      try {
        updateUser();
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ success: false, message: err.message });
        }
        throw err;
      }

      // The write is committed: close or re-room this person's open sockets.
      // Never delays or fails the answer.
      recheckSockets(parseInt(req.params.id)).catch(() => {});

      const user = db
        .prepare(`SELECT ${USER_SELECT_FIELDS} FROM users WHERE id = ?`)
        .get(req.params.id);

      const locations = db
        .prepare(
          `SELECT l.id, l.name, l.type, ul.is_primary
           FROM locations l
           JOIN user_locations ul ON ul.location_id = l.id
           WHERE ul.user_id = ?`
        )
        .all(req.params.id);

      res.json({
        success: true,
        message: 'User updated successfully',
        data: { user: publicUser(user), locations },
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── PUT /api/users/:id/reset-password ──────────────────────
// Owner/Manager can reset a user's password
router.put(
  '/:id/reset-password',
  authorize('owner', 'manager'),
  [
    param('id').isInt(),
    body('newPassword')
      .isLength({ min: 6 })
      .withMessage('Password must be at least 6 characters'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const db = getDb();
      const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);

      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      if (req.user.role === 'manager' && (targetUser.role === 'owner' || targetUser.role === 'manager')) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }

      if (targetUser.role === 'helper') {
        return res.status(400).json({ success: false, message: HELPER_NO_PASSWORD_COPY });
      }

      const salt = await bcrypt.genSalt(12);
      const hashedPassword = await bcrypt.hash(req.body.newPassword, salt);

      db.prepare("UPDATE users SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
        hashedPassword,
        parseInt(req.params.id)
      );

      res.json({ success: true, message: 'Password reset successfully' });
    } catch (error) {
      next(error);
    }
  }
);

// ─── PUT /api/users/:id/pin ──────────────────────────────────
// Owner/Manager sets or resets a staff member's PIN. Clears any lockout.
// The owner can also give a manager or an owner (themself included) an
// approval PIN: it approves helper discounts only and never signs anyone in
// (staff-login leaves owner/manager out). Such an account gets an
// employee_code the first time, from the same counter used for counter staff.
const STAFF_PIN_ROLES = ['employee', 'counter_staff', 'florist_staff'];
const APPROVAL_PIN_ROLES = ['manager', 'owner'];

router.put(
  '/:id/pin',
  authorize('owner', 'manager'),
  [
    param('id').isInt(),
    body('pin').trim().isLength({ min: 4, max: 4 }).withMessage('PIN must be exactly 4 digits').isNumeric().withMessage('PIN must be numeric'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const db = await getAsyncDb();
      const targetUser = await db.prepare('SELECT id, role, employee_code FROM users WHERE id = ?').get(req.params.id);

      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const isApprovalPin = APPROVAL_PIN_ROLES.includes(targetUser.role);
      if (isApprovalPin && req.user.role !== 'owner') {
        return res.status(403).json({ success: false, message: 'Only the owner can set a PIN for a manager or the owner.' });
      }
      if (!isApprovalPin && !STAFF_PIN_ROLES.includes(targetUser.role)) {
        return res.status(400).json({ success: false, message: 'PIN login is only available for staff accounts' });
      }
      if (!isApprovalPin && !targetUser.employee_code) {
        return res.status(400).json({ success: false, message: 'This account has no employee code yet — recreate it as Counter Staff or Florist/Prep Staff, or contact support to backfill one' });
      }

      const hashedPin = await hashPin(req.body.pin);

      if (isApprovalPin) {
        // One statement: keeps an existing code, otherwise takes the next
        // number. The employee_code UNIQUE constraint still catches a race.
        const row = await db.prepare(`
          UPDATE users
          SET pin_hash = ?,
              pin_failed_attempts = 0,
              pin_locked_until = NULL,
              employee_code = COALESCE(employee_code, (
                SELECT COALESCE(MAX(CAST(employee_code AS INTEGER)), 1000) + 1
                FROM users WHERE employee_code ~ '^[0-9]+$'
              )::text),
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
          RETURNING employee_code
        `).get(hashedPin, targetUser.id);
        return res.json({
          success: true,
          message: 'Approval PIN set',
          data: { employee_code: row.employee_code },
        });
      }

      await db.prepare(
        'UPDATE users SET pin_hash = ?, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
      ).run(hashedPin, targetUser.id);

      res.json({ success: true, message: 'PIN set successfully' });
    } catch (error) {
      next(error);
    }
  }
);

// ─── PUT /api/users/:id/change-role ─────────────────────────
// Owner-only: change the role of any staff member
router.put(
  '/:id/change-role',
  authorize('owner'),
  [
    param('id').isInt(),
    body('role')
      .isIn([...VALID_ROLES, 'owner'])
      .withMessage('Role must be owner, manager, employee, counter_staff, florist_staff, delivery_partner, customer, or helper'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const db = getDb();
      const targetId = parseInt(req.params.id);
      const { role } = req.body;

      if (role === 'helper') {
        return res.status(400).json({ success: false, message: 'Use Add helper to give someone helper access.' });
      }

      // Cannot change your own role
      if (targetId === req.user.id) {
        return res.status(400).json({ success: false, message: 'You cannot change your own role' });
      }

      const targetUser = db.prepare('SELECT id, role, name FROM users WHERE id = ?').get(targetId);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Cannot reassign another owner's role (removed to allow multiple owners managing each other)

      // A PIN never carries across the line between owner/manager (approval
      // PIN only) and any other role (counter login PIN), either way round.
      // They set a new one.
      const isApprover = (r) => r === 'owner' || r === 'manager';
      const clearApprovalPin = targetUser.role !== role && (isApprover(targetUser.role) || isApprover(role)) ? 1 : 0;

      // Promoting into counter_staff/florist_staff auto-assigns an employee_code if the
      // account doesn't already have one (e.g. a live `employee` account being promoted,
      // per the rollout plan). Done as a single UPDATE statement (not a SELECT-then-write)
      // so the MAX(...)+1 computation and the write happen in one DB round trip — the
      // employee_code UNIQUE constraint still catches a genuine concurrent-promotion race.
      db.prepare(`
        UPDATE users
        SET role = ?,
            employee_code = CASE
              WHEN employee_code IS NOT NULL THEN employee_code
              WHEN ? IN ('counter_staff', 'florist_staff') THEN (
                SELECT COALESCE(MAX(CAST(employee_code AS INTEGER)), 1000) + 1
                FROM users WHERE employee_code ~ '^[0-9]+$'
              )::text
              ELSE NULL
            END,
            pin_hash = CASE WHEN ? = 1 THEN NULL ELSE pin_hash END,
            pin_failed_attempts = CASE WHEN ? = 1 THEN 0 ELSE pin_failed_attempts END,
            pin_locked_until = CASE WHEN ? = 1 THEN NULL ELSE pin_locked_until END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(role, role, clearApprovalPin, clearApprovalPin, clearApprovalPin, targetId);

      // No longer a manager: whose pay they could see goes with the role.
      if (targetUser.role === 'manager' && role !== 'manager') {
        await withTransaction(async (tx) => {
          const before = (await tx.prepare('SELECT employee_id FROM pay_viewers WHERE manager_id = ? ORDER BY employee_id').all(targetId)).map((r) => Number(r.employee_id));
          if (!before.length) return;
          await tx.prepare('DELETE FROM pay_viewers WHERE manager_id = ?').run(targetId);
          await tx.prepare(`
            INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
            VALUES ('pay_viewers', ?, ?, 'pay_viewers_cleared_role_change', ?, ?, CURRENT_TIMESTAMP)
          `).run(targetId, req.user.id, JSON.stringify({ employee_ids: before, role: targetUser.role }), JSON.stringify({ employee_ids: [], role }));
        });
      }

      recheckSockets(targetId).catch(() => {});

      const updatedUser = db.prepare(`SELECT ${USER_SELECT_FIELDS} FROM users WHERE id = ?`).get(targetId);

      res.json({
        success: true,
        message: `${targetUser.name}'s role changed to ${role.replace('_', ' ')}`,
        data: { user: publicUser(updatedUser) },
      });
    } catch (error) {
      next(error);
    }
  }
);


// ─── POST /api/users/:id/join-link ───────────────────────────
// One-time join link + QR for a helper to set their PIN on their own phone.
// A new link cancels any older unused one for the same helper.
router.post(
  '/:id/join-link',
  authorize('owner', 'manager'),
  [param('id').isInt()],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }
      if (publicUrlMissingInProduction()) {
        return res.status(409).json({ success: false, message: "Join links can't be made yet — the shop's web address isn't set up. Ask the owner." });
      }
      const db = await getAsyncDb();
      const target = await db.prepare('SELECT id, role, is_active FROM users WHERE id = ?').get(req.params.id);
      if (!target || target.role !== 'helper' || !target.is_active) {
        return res.status(400).json({ success: false, message: 'Join links are only for helpers.' });
      }
      const { token, expires_at } = await withTransaction((tx) => createJoinToken(tx, target.id, req.user.id));
      const url = joinUrl(token);
      res.json({
        success: true,
        data: { url, expires_at, qr_data_url: await QRCode.toDataURL(url, { width: 300, margin: 1 }) },
      });
    } catch (error) {
      next(error);
    }
  }
);

router.delete('/:id', authorize('owner'), (req, res, next) => {
  try {
    const db = getDb();
    const userId = parseInt(req.params.id);
    if (userId === req.user.id) {
      return res.status(400).json({ success: false, message: 'Cannot delete your own account' });
    }
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });

    // Soft delete (preserve FK integrity)
    db.prepare("UPDATE users SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(userId);
    db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(userId);

    recheckSockets(userId).catch(() => {});

    res.json({ success: true, message: 'User deactivated' });
  } catch (error) { next(error); }
});

module.exports = router;
