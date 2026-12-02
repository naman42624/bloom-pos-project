// Urgent alerts: something is waiting and somebody at the shop must look.
// Every row of one alert shares an alert_key, so one tap clears it for all.
const { getDb } = require('../config/database-async');
const { emitToUsers } = require('./live');

// The people at the shop who get urgent alerts. Helpers, florists and
// customers never do; a rider only gets one addressed to them.
const URGENT_ROLES = ['owner', 'manager', 'employee', 'counter_staff'];
// Everyone who can get an urgent alert: the shop's people and riders.
const ALERT_ROLES = [...URGENT_ROLES, 'delivery_partner'];

// Event name -> the notification type stored on its rows.
const URGENT_EVENTS = {
  new_order: 'new_order',
  order_request: 'order_request',
  late: 'delivery',
  failed: 'delivery',
  assigned: 'delivery',
};

// notifications.data is text on some databases and JSONB on others. Returns a
// plain object for both, and {} for anything that is not one.
function parseData(value) {
  let v = value;
  for (let i = 0; i < 2 && typeof v === 'string'; i++) {
    try { v = JSON.parse(v); } catch { return {}; }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

// Real user ids only, each once.
function cleanIds(userIds) {
  return [...new Set([userIds].flat().map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
}

// A socket message that cannot be sent is logged, never thrown.
function safeEmit(userIds, payload) {
  try {
    emitToUsers(userIds, payload);
  } catch (err) {
    console.error('notification message error:', err.message);
  }
}

// The one way rows are marked read, used by a tap, read-all and the automatic
// clears. wantedSql selects notification ids. Rows are locked in id order, so
// two of these at once cannot block each other. Goes after a WITH.
const markReadCtes = (wantedSql) => `wanted AS (
    ${wantedSql}
  ), locked AS (
    SELECT id FROM notifications WHERE id IN (SELECT id FROM wanted) AND is_read IS DISTINCT FROM 1 ORDER BY id FOR UPDATE
  ), done AS (
    UPDATE notifications SET is_read = 1 WHERE id IN (SELECT id FROM locked) RETURNING user_id, alert_key, priority
  )`;

/** Marks every unread row of these alerts read and tells the people who had one. */
async function clearAlerts(keys) {
  const list = [...new Set(keys || [])];
  if (list.length === 0) return;
  const db = await getDb();
  const marks = list.map(() => '?').join(',');
  const done = await db.prepare(`
    WITH ${markReadCtes(`SELECT id FROM notifications WHERE alert_key IN (${marks}) AND priority = 'urgent'`)}
    SELECT alert_key, ARRAY_AGG(DISTINCT user_id) AS user_ids FROM done GROUP BY alert_key
  `).all(...list);
  for (const row of done) safeEmit(row.user_ids, { cleared: row.alert_key });
}

// Alert work runs after the response, one job at a time in the order it was
// asked for, so a clear can never overtake the alert it is clearing. A failed
// job is logged; the next one still runs. A job stuck for 30 s is given up on
// (and logged), so it cannot hold back every later alert.
const JOB_LIMIT_MS = 30 * 1000;
let queue = Promise.resolve();
function inBackground(job, limitMs = JOB_LIMIT_MS) {
  const run = queue.then(() => {
    let timer;
    const stuck = new Promise((resolve) => {
      timer = setTimeout(() => { console.error(`alert work stuck for ${limitMs / 1000}s, moving on`); resolve(undefined); }, limitMs);
      timer.unref();
    });
    return Promise.race([Promise.resolve().then(job), stuck]).finally(() => clearTimeout(timer));
  }).catch((err) => { console.error('alert work failed:', err.message); });
  queue = run;
  return run;
}

/**
 * Writes one urgent alert and sends it. Never throws; resolves to true when
 * the alert was saved (or there was nobody to tell), false when it was not.
 * @param {string} opts.event - one of URGENT_EVENTS; with opts.id it makes the alert_key
 * @param {number|string} opts.id - sale, request or delivery id
 * @param {number[]} [opts.userIds] - named people only (the rider); otherwise the
 *   shop's roles. Required for assigned, whose key is always
 *   assigned:<deliveryId>:<riderId>.
 */
async function notifyUrgent({ event, id, locationId, title, body, data = {}, excludeUserIds = [], userIds, push = true, chime = true } = {}) {
  try {
    const type = URGENT_EVENTS[event];
    const personal = event === 'assigned';
    if (!type || id === undefined || id === null || id === '' || (personal && (!userIds || !/^\d+$/.test(String(id))))) {
      console.error(`notifyUrgent: not sent, event ${event} id ${id}`);
      return false;
    }
    // Loaded here because routes/notifications.js uses this file too.
    const { createNotification, notifyByRole } = require('../routes/notifications');
    const alert = { title, body, type, data, priority: 'urgent', alertKey: `${event}:${id}`, chime };
    if (userIds) {
      const wanted = cleanIds(userIds);
      if (wanted.length === 0) return true;
      const db = await getDb();
      const people = await db.prepare(
        `SELECT id FROM users WHERE is_active = 1 AND id IN (${wanted.map(() => '?').join(',')}) AND role IN (${ALERT_ROLES.map(() => '?').join(',')})`
      ).all(...wanted, ...ALERT_ROLES);
      const skip = new Set(cleanIds(excludeUserIds));
      const ids = people.map((p) => Number(p.id)).filter((n) => !skip.has(n));
      if (personal) {
        let saved = true;
        for (const uid of ids) saved = (await createNotification({ ...alert, alertKey: `${event}:${id}:${uid}`, userIds: uid, sendPush: push })) && saved;
        return saved;
      }
      return await createNotification({ ...alert, userIds: ids, sendPush: push });
    }
    // An order request belongs to no shop, so every reviewer is told. Any
    // other alert without a shop goes to the owners only.
    const roles = locationId || event === 'order_request' ? URGENT_ROLES : ['owner'];
    return await notifyByRole({ ...alert, roles, locationId, excludeUserIds, push });
  } catch (err) {
    console.error('notifyUrgent error:', err.message);
    return false;
  }
}

module.exports = {
  notifyUrgent, clearAlerts, inBackground, JOB_LIMIT_MS, markReadCtes, safeEmit, cleanIds, parseData, URGENT_ROLES, ALERT_ROLES, URGENT_EVENTS,
};
