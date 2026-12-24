const express = require('express');
const { getDb: getAsyncDb, withTransaction } = require('../config/database-async');
const { authenticate } = require('../middleware/auth');
const { nowLocal } = require('../utils/time');
const { sendPush: sendToPhones, isExpoToken } = require('../utils/push');
const { parseData, safeEmit, cleanIds, markReadCtes, ALERT_ROLES } = require('../utils/alerts');
const { liveUserIds, cachedShiftSettings, GATED_ROLES } = require('../utils/shift-gate');

const router = express.Router();

// ─── Notification rows and pushes (shared) ───────────────────
// Both take the db handle to use: the sync layer, the async pool, or a
// money transaction (so rows can be written with other work, all or none).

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

/** Tells these people to reload their notifications. Never throws. */
function emitRefresh(userIds) {
  safeEmit(cleanIds(userIds), { refresh: true });
}

/** The people who may be told about orders right now: everyone except counter
 * staff, employees and florists who are off shift. If that cannot be checked:
 * everyone when the last known settings say the shift pass is off, otherwise
 * only the people who are never gated (nobody, if even that fails). The rows
 * are saved either way. Never throws. Uses the pool, not the caller's handle,
 * so a failed check cannot break a transaction. deps is for tests. */
async function onShiftOnly(ids, deps = {}) {
  const live = deps.liveUserIds || liveUserIds;
  const pool = deps.getDb || getAsyncDb;
  const lastSettings = deps.cachedShiftSettings || cachedShiftSettings;
  try {
    const on = await live(await pool(), ids);
    return ids.filter((id) => on.has(id));
  } catch (err) {
    const known = lastSettings();
    if (known && !known.required) return ids;
    try {
      if (ids.length === 0) return [];
      const rows = await (await pool()).prepare(
        `SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND role NOT IN (${GATED_ROLES.map(() => '?').join(',')})`
      ).all(...ids, ...GATED_ROLES);
      const keep = new Set(rows.map((r) => Number(r.id)));
      console.error('shift check for alerts failed, sent to people who are never gated only:', err.message);
      return ids.filter((id) => keep.has(Number(id)));
    } catch (_e) {
      console.error('shift check for alerts failed, not sent:', err.message);
      return [];
    }
  }
}

/** Sends a push to every device of these users, fire and forget. Staff are
 * pushed only for urgent alerts; customers always; off-shift staff never. Does nothing when
 * DISABLE_PUSH=1. Never throws.
 * @param {Object} [opts.rows] - [{ id, userId }] from insertNotifications, so each phone is told its own row */
async function pushToUsers(db, userIds, { title, body, data = {}, priority = 'normal', alertKey = null, rows = [] }) {
  if (process.env.DISABLE_PUSH === '1') return;
  try {
    const ids = await onShiftOnly(cleanIds(userIds));
    if (ids.length === 0) return;
    const who = priority === 'urgent' ? "(u.role = 'customer' OR u.is_active = 1)" : "u.role = 'customer'";
    const tokens = await db.prepare(
      `SELECT t.token, t.user_id FROM push_tokens t JOIN users u ON u.id = t.user_id WHERE u.id IN (${ids.map(() => '?').join(',')}) AND ${who}`
    ).all(...ids);
    const rowOf = new Map(rows.map((r) => [Number(r.userId), r.id]));
    // Not awaited: the caller must not wait for Expo. It catches its own errors.
    sendToPhones(tokens.map((t) => ({
      to: t.token, title, body, data, priority, alertKey, toUserId: Number(t.user_id), notificationId: rowOf.get(Number(t.user_id)) ?? null,
    })));
  } catch (err) {
    console.error('push notification error:', err.message);
  }
}

// ─── Notification Helper (used by other routes) ─────────────
/**
 * Create in-app notification and optionally send push. Never throws; resolves
 * to true when the rows were saved, false when not.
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
    if (ids.length === 0) return true;
    const createdAt = nowLocal();
    const rows = await withTransaction((tx) => insertNotifications(tx, ids, { title, body, type, data, priority, alertKey, createdAt }));
    // Everyone has the row; only people on shift are told now.
    const present = new Set(await onShiftOnly(ids));
    if (priority === 'urgent') {
      for (const row of rows.filter((r) => present.has(r.userId))) {
        safeEmit([row.userId], { id: row.id, title, body, type, data, priority, alert_key: alertKey, created_at: createdAt, chime: chime !== false });
      }
    } else {
      emitRefresh([...present]);
    }
    if (sendPush) await pushToUsers(await getAsyncDb(), ids, { title, body, data, priority, alertKey, rows });
    return true;
  } catch (err) {
    console.error('createNotification error:', err.message);
    return false;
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
    if (roleList.length === 0) return true;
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
    return await createNotification({ userIds: ids, title, body, type, data, priority, alertKey, sendPush: push, chime });
  } catch (err) {
    console.error('notifyByRole error:', err.message);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// API ROUTES
// ═══════════════════════════════════════════════════════════════

// ─── POST /api/notifications/register-token ──────────────────
// One phone, one person: the token is taken from everyone else, then saved for
// the caller. One lock per token, so two devices registering the same token at
// once wait for each other, whether or not the table has a unique index.
router.post('/register-token', authenticate, async (req, res) => {
  try {
    const { token, platform } = req.body || {};
    if (!isExpoToken(token) || token.length > 300) return res.status(400).json({ success: false, message: 'Token required' });
    await withTransaction(async (tx) => {
      await tx.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`push_token:${token}`);
      await tx.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
      await tx.prepare('INSERT INTO push_tokens (user_id, token, platform) VALUES (?, ?, ?)').run(req.user.id, token, String(platform || 'expo').slice(0, 20));
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── POST /api/notifications/release-token ───────────────────
// Someone who gets no pushes (a helper) is now using this phone: it stops being
// anyone else's. Holding the token is the proof, as in register-token. Helpers
// may call this (HELPER_ROUTES).
router.post('/release-token', authenticate, async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!isExpoToken(token) || token.length > 300) return res.status(400).json({ success: false, message: 'Token required' });
    await withTransaction(async (tx) => {
      await tx.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`push_token:${token}`);
      await tx.prepare('DELETE FROM push_tokens WHERE token = ? AND user_id <> ?').run(token, req.user.id);
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── DELETE /api/notifications/unregister-token ──────────────
// With a token: that token only (and only the caller's). Without: all the caller's.
router.delete('/unregister-token', authenticate, async (req, res) => {
  try {
    const db = await getAsyncDb();
    const token = req.body && req.body.token;
    if (token) {
      await db.prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(req.user.id, String(token));
    } else {
      await db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(req.user.id);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// The app expects data as a JSON object string, whether the column is text or
// JSONB. It is parsed and written out again, so anything else becomes '{}'.
function dataString(value) {
  return JSON.stringify(parseData(value));
}

// ─── GET /api/notifications ─────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = await getAsyncDb();
    const { limit = 50, offset = 0, unread_only, priority } = req.query;

    let sql = 'SELECT * FROM notifications WHERE user_id = ?';
    const params = [req.user.id];

    if (unread_only === '1' || unread_only === 'true') {
      sql += ' AND is_read = 0';
    }
    // Only this exact word filters; any other value is ignored.
    if (priority === 'urgent') sql += " AND priority = 'urgent'";

    // Unread urgent first, then newest. Same order on every page.
    sql += " ORDER BY CASE WHEN is_read = 0 AND priority = 'urgent' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ? OFFSET ?";
    params.push(parseInt(limit), parseInt(offset));

    const notifications = await db.prepare(sql).all(...params);
    const { count } = await db.prepare(
      'SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0'
    ).get(req.user.id);

    for (const n of notifications) n.data = dataString(n.data);
    // Staff can't read the settings list, so the sound choice comes with this.
    const sound = await db.prepare("SELECT value FROM settings WHERE key = 'urgent_alert_sound'").get();
    res.json({ success: true, data: { notifications, unread_count: count, urgent_alert_sound: !sound || sound.value !== '0' } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── GET /api/notifications/unread-count ─────────────────────
// People who get urgent alerts have only those counted.
// One indexed query (idx_notifications_unread_urgent / _unread_user).
router.get('/unread-count', authenticate, async (req, res) => {
  try {
    const db = await getAsyncDb();
    const urgentOnly = ALERT_ROLES.includes(req.user.role) ? " AND priority = 'urgent'" : '';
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
// One statement; see markReadCtes for the row locking.
const READ_SQL = `
  WITH mine AS (
    SELECT id, alert_key, priority FROM notifications WHERE id = ? AND user_id = ?
  ), ${markReadCtes(`SELECT id FROM mine
    UNION
    SELECT n.id FROM notifications n JOIN mine ON n.alert_key = mine.alert_key
    WHERE mine.priority = 'urgent' AND n.priority = 'urgent'`)}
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
      `WITH ${markReadCtes(`SELECT id FROM notifications WHERE user_id = ? AND is_read = 0${priority ? " AND priority = 'normal'" : ''}`)}
       SELECT alert_key, priority FROM done`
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
module.exports.insertNotifications = insertNotifications;
module.exports.pushToUsers = pushToUsers;
module.exports.emitRefresh = emitRefresh;
module.exports.onShiftOnly = onShiftOnly;
