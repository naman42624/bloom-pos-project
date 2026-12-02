// Urgent alerts: something is waiting and somebody at the shop must look.
// Every row of one alert shares an alert_key, so one tap clears it for all.
const { getDb } = require('../config/database-async');

// The people at the shop who get urgent alerts. Helpers, florists and
// customers never do; a rider only gets one addressed to them.
const URGENT_ROLES = ['owner', 'manager', 'employee', 'counter_staff'];
const NAMED_ROLES = [...URGENT_ROLES, 'delivery_partner'];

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

/**
 * Writes one urgent alert and sends it. Never throws.
 * @param {string} opts.event - one of URGENT_EVENTS; with opts.id it makes the alert_key
 * @param {number|string} opts.id - sale, request or delivery id (assigned: "<deliveryId>:<riderId>")
 * @param {number[]} [opts.userIds] - named people only (the rider); otherwise the shop's roles
 */
async function notifyUrgent({ event, id, locationId, title, body, data = {}, excludeUserIds = [], userIds, push = true, chime = true } = {}) {
  try {
    const type = URGENT_EVENTS[event];
    if (!type || id === undefined || id === null || id === '') {
      console.error(`notifyUrgent: not sent, event ${event} id ${id}`);
      return;
    }
    // Loaded here because routes/notifications.js uses this file too.
    const { createNotification, notifyByRole } = require('../routes/notifications');
    const alert = { title, body, type, data, priority: 'urgent', alertKey: `${event}:${id}`, chime };
    if (userIds) {
      const wanted = [userIds].flat().map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
      if (wanted.length === 0) return;
      const db = await getDb();
      const people = await db.prepare(
        `SELECT id FROM users WHERE is_active = 1 AND id IN (${wanted.map(() => '?').join(',')}) AND role IN (${NAMED_ROLES.map(() => '?').join(',')})`
      ).all(...wanted, ...NAMED_ROLES);
      const skip = new Set([excludeUserIds].flat().map(Number));
      await createNotification({ ...alert, userIds: people.map((p) => p.id).filter((n) => !skip.has(n)), sendPush: push });
      return;
    }
    // An order request belongs to no shop, so every reviewer is told. Any
    // other alert without a shop goes to the owners only.
    const roles = locationId || event === 'order_request' ? URGENT_ROLES : ['owner'];
    await notifyByRole({ ...alert, roles, locationId, excludeUserIds, push });
  } catch (err) {
    console.error('notifyUrgent error:', err.message);
  }
}

module.exports = { notifyUrgent, parseData, URGENT_ROLES, URGENT_EVENTS };
