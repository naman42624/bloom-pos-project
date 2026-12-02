const express = require('express');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb, withTransaction } = require('../config/database-async');
const { authenticate } = require('../middleware/auth');
const { nowLocal } = require('../utils/time');
const { emitToUsers } = require('../utils/live');
const { parseData, URGENT_ROLES } = require('../utils/alerts');

const router = express.Router();

// ─── Expo Push Notification Sender ───────────────────────────
async function sendExpoPush(tokens, title, body, data = {}) {
  if (!tokens || tokens.length === 0) return;

  const messages = tokens
    .filter((t) => t && t.startsWith('ExponentPushToken'))
    .map((token) => ({
      to: token,
      sound: 'default',
      title,
      body,
      data,
    }));

  if (messages.length === 0) return;

  try {
    const resp = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(messages),
    });
    const result = await resp.json();
    return result;
  } catch (err) {
    console.error('Push notification error:', err.message);
  }
}

// ─── Notification rows and pushes (shared) ───────────────────
// Both take the db handle to use: the sync layer, the async pool, or a
// money transaction (so rows can be written with other work, all or none).

function cleanIds(userIds) {
  return [...new Set([userIds].flat().map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
}

/** Writes one in-app notification row per user and returns [{ id, userId }].
 * Throws on a failed write. Sends nothing: a caller that commits must call
 * emitRefresh (or emit itself) afterwards. */
async function insertNotifications(db, userIds, { title, body, type = 'general', data = {}, priority = 'normal', alertKey = null, createdAt = nowLocal() }) {
  const ids = Array.isArray(userIds) ? userIds : [userIds];
  const dataStr = JSON.stringify(data);
  const insert = db.prepare(
    'INSERT INTO notifications (user_id, title, body, type, data, priority, alert_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const rows = [];
  for (const uid of ids) {
    const r = await insert.run(uid, title, body, type, dataStr, priority === 'urgent' ? 'urgent' : 'normal', alertKey, createdAt);
    rows.push({ id: Number(r.lastInsertRowid), userId: Number(uid) });
  }
  return rows;
}

// A socket message that cannot be sent is logged, never thrown.
function safeEmit(userIds, payload) {
  try {
    emitToUsers(userIds, payload);
  } catch (err) {
    console.error('notification message error:', err.message);
  }
}

/** Tells these people to reload their notifications. Never throws. */
function emitRefresh(userIds) {
  safeEmit(cleanIds(userIds), { refresh: true });
}

/** Sends a push to every device of these users, fire and forget. Staff are
 * pushed only for urgent alerts; customers always. Does nothing when
 * DISABLE_PUSH=1. Never throws. */
async function pushToUsers(db, userIds, { title, body, data = {}, priority = 'normal' }) {
  if (process.env.DISABLE_PUSH === '1') return;
  try {
    const ids = cleanIds(userIds);
    if (ids.length === 0) return;
    const who = priority === 'urgent' ? "(u.role = 'customer' OR u.is_active = 1)" : "u.role = 'customer'";
    const tokens = await db.prepare(
      `SELECT t.token FROM push_tokens t JOIN users u ON u.id = t.user_id WHERE u.id IN (${ids.map(() => '?').join(',')}) AND ${who}`
    ).all(...ids);
    if (tokens.length > 0) {
      // Fire and forget — don't await in hot path (sendExpoPush catches its own errors)
      sendExpoPush(tokens.map((t) => t.token), title, body, data);
    }
  } catch (err) {
    console.error('push notification error:', err.message);
  }
}

// ─── Notification Helper (used by other routes) ─────────────
/**
 * Create in-app notification and optionally send push. Never throws.
 * All rows are written together, so nobody can clear an alert while other
 * people are still being given it. Messages go out after the commit.
 * @param {Object} opts
 * @param {number|number[]} opts.userIds - target users
 * @param {string} opts.title
 * @param {string} opts.body
 * @param {string} opts.type - e.g. 'order_status', 'low_stock', 'production', 'attendance', 'delivery'
 * @param {Object} opts.data - extra data (e.g. { saleId, screen })
 * @param {boolean} opts.sendPush - whether to also send push (default: true; staff only get urgent ones)
 * @param {string} opts.priority - 'urgent' or 'normal'
 * @param {string|null} opts.alertKey - rows with the same key are one alert
 * @param {boolean} opts.chime - whether devices may sound this alert (urgent only)
 */
async function createNotification({ userIds, title, body, type = 'general', data = {}, sendPush = true, priority = 'normal', alertKey = null, chime = true }) {
  try {
    const ids = cleanIds(userIds);
    if (ids.length === 0) return;
    const createdAt = nowLocal();
    const rows = await withTransaction((tx) => insertNotifications(tx, ids, { title, body, type, data, priority, alertKey, createdAt }));
    if (priority === 'urgent') {
      for (const row of rows) {
        safeEmit([row.userId], { id: row.id, title, body, type, data, priority, alert_key: alertKey, created_at: createdAt, chime: chime !== false });
      }
    } else {
      emitRefresh(ids);
    }
    if (sendPush) await pushToUsers(await getAsyncDb(), ids, { title, body, data, priority });
  } catch (err) {
    console.error('createNotification error:', err.message);
  }
}

// ─── Notify role-based users ─────────────────────────────────
/**
 * Send notification to all users with given role(s) at a specific location.
 * @param {Object} opts
 * @param {string|string[]} opts.roles - role(s) to notify
 * @param {number} [opts.locationId] - optional location filter
 * @param {string} opts.title
 * @param {string} opts.body
 * @param {string} opts.type
 * @param {Object} opts.data
 * @param {string} [opts.priority], [opts.alertKey], [opts.chime] - see createNotification
 * @param {number[]} [opts.excludeUserIds] - people not to tell (e.g. who did it)
 * @param {boolean} [opts.push] - false sends no push
 */
async function notifyByRole({ roles, locationId, title, body, type = 'general', data = {}, priority = 'normal', alertKey = null, excludeUserIds = [], push = true, chime = true }) {
  try {
    const roleList = Array.isArray(roles) ? roles : [roles];
    if (roleList.length === 0) return;
    const db = await getAsyncDb();
    const marks = roleList.map(() => '?').join(',');

    let users;
    if (locationId) {
      users = await db.prepare(
        `SELECT DISTINCT u.id FROM users u
         LEFT JOIN user_locations ul ON u.id = ul.user_id
         WHERE u.role IN (${marks})
         AND u.is_active = 1
         AND (u.role = 'owner' OR ul.location_id = ?)
         ORDER BY u.id`
      ).all(...roleList, locationId);
    } else {
      users = await db.prepare(
        `SELECT id FROM users WHERE role IN (${marks}) AND is_active = 1 ORDER BY id`
      ).all(...roleList);
    }

    const skip = new Set(cleanIds(excludeUserIds));
    const ids = users.map((u) => Number(u.id)).filter((id) => !skip.has(id));
    await createNotification({ userIds: ids, title, body, type, data, priority, alertKey, sendPush: push, chime });
  } catch (err) {
    console.error('notifyByRole error:', err.message);
  }
}

// ═══════════════════════════════════════════════════════════════
// API ROUTES
// ═══════════════════════════════════════════════════════════════

// ─── POST /api/notifications/register-token ──────────────────
router.post('/register-token', authenticate, (req, res) => {
  try {
    const db = getDb();
    const { token, platform } = req.body;
    if (!token) return res.status(400).json({ success: false, message: 'Token required' });

    db.prepare(
      'INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, ?) ON CONFLICT (user_id, token) DO NOTHING'
    ).run(req.user.id, token, platform || 'expo');

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── DELETE /api/notifications/unregister-token ──────────────
router.delete('/unregister-token', authenticate, (req, res) => {
  try {
    const db = getDb();
    const { token } = req.body;
    if (token) {
      db.prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(req.user.id, token);
    } else {
      db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(req.user.id);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// The app expects data as a JSON object string. A text column already holds
// one and is sent unchanged; a JSONB column arrives as an object.
function dataString(value) {
  return JSON.stringify(parseData(value));
}

// ─── GET /api/notifications ─────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = await getAsyncDb();
    const { limit = 50, offset = 0, unread_only } = req.query;

    let sql = 'SELECT * FROM notifications WHERE user_id = ?';
    const params = [req.user.id];

    if (unread_only === '1' || unread_only === 'true') {
      sql += ' AND is_read = 0';
    }

    // Unread urgent first, then newest. Same order on every page.
    sql += " ORDER BY CASE WHEN is_read = 0 AND priority = 'urgent' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ? OFFSET ?";
    params.push(parseInt(limit), parseInt(offset));

    const notifications = await db.prepare(sql).all(...params);
    const { count } = await db.prepare(
      'SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0'
    ).get(req.user.id);

    for (const n of notifications) n.data = dataString(n.data);
    res.json({ success: true, data: { notifications, unread_count: count } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// People who get urgent alerts: their bell counts only those.
const URGENT_COUNT_ROLES = [...URGENT_ROLES, 'delivery_partner'];

// ─── GET /api/notifications/unread-count ─────────────────────
// One indexed query (idx_notifications_unread_urgent / _unread_user).
router.get('/unread-count', authenticate, async (req, res) => {
  try {
    const db = await getAsyncDb();
    const urgentOnly = URGENT_COUNT_ROLES.includes(req.user.role) ? " AND priority = 'urgent'" : '';
    const result = await db.prepare(
      `SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0${urgentOnly}`
    ).get(req.user.id);
    res.json({ success: true, data: { count: Number(result?.count) || 0 } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── PUT /api/notifications/:id/read ─────────────────────────
// An urgent row with an alert_key is cleared for everyone who has that alert.
// Any other row is cleared for the caller only. The caller must own the row.
// One statement: rows are locked in id order, so two people answering at once
// cannot block each other.
const READ_SQL = `
  WITH mine AS (
    SELECT id, alert_key, priority FROM notifications WHERE id = ? AND user_id = ?
  ), wanted AS (
    SELECT id FROM mine
    UNION
    SELECT n.id FROM notifications n JOIN mine ON n.alert_key = mine.alert_key
    WHERE mine.priority = 'urgent' AND n.priority = 'urgent'
  ), locked AS (
    SELECT id FROM notifications WHERE id IN (SELECT id FROM wanted) AND is_read IS DISTINCT FROM 1 ORDER BY id FOR UPDATE
  ), done AS (
    UPDATE notifications SET is_read = 1 WHERE id IN (SELECT id FROM locked) RETURNING user_id
  )
  SELECT mine.alert_key, mine.priority, ARRAY(SELECT DISTINCT user_id FROM done) AS user_ids FROM mine`;

router.put('/:id/read', authenticate, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const db = await getAsyncDb();
    const row = Number.isInteger(id) && id > 0 && id <= 2147483647 ? await db.prepare(READ_SQL).get(id, req.user.id) : null;
    if (!row) return res.status(404).json({ success: false, message: 'This notification is no longer here. Refresh the list.' });
    if (row.priority === 'urgent' && row.alert_key) {
      // The caller is always told, so their other devices stop even if their
      // row was read already.
      safeEmit([...new Set([...row.user_ids, req.user.id])], { cleared: row.alert_key });
    } else {
      emitRefresh(req.user.id);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── PUT /api/notifications/read-all[?priority=normal] ───────
// The caller's own rows only. priority=normal leaves urgent ones unread.
router.put('/read-all', authenticate, async (req, res) => {
  try {
    const { priority } = req.query;
    if (priority !== undefined && priority !== 'normal') {
      return res.status(400).json({ success: false, message: 'Only routine notifications can be marked this way.' });
    }
    const db = await getAsyncDb();
    const rows = await db.prepare(
      `UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0${priority ? " AND priority = 'normal'" : ''}
       RETURNING alert_key, priority`
    ).all(req.user.id);
    // Stop the banner on this person's other devices.
    const keys = new Set(rows.filter((r) => r.priority === 'urgent' && r.alert_key).map((r) => r.alert_key));
    for (const key of keys) safeEmit([req.user.id], { cleared: key });
    emitRefresh(req.user.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
module.exports.createNotification = createNotification;
module.exports.notifyByRole = notifyByRole;
module.exports.sendExpoPush = sendExpoPush;
module.exports.insertNotifications = insertNotifications;
module.exports.pushToUsers = pushToUsers;
module.exports.emitRefresh = emitRefresh;
