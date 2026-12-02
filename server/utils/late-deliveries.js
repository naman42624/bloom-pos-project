// Late deliveries: the at-risk rule, and the sweep that alerts the shop once
// when a delivery becomes late.
const { getDb } = require('../config/database-async');
const { todayStr, nowTimeStr } = require('./time');
const { notifyUrgent, clearAlerts, inBackground } = require('./alerts');
const { emitChange } = require('./live');

const WINDOW_HOURS = 2;
const SWEEP_MS = 60 * 1000;

// Shop-local now as { date: YYYY-MM-DD, time: HH:mm:ss }, read again if
// midnight passed in between.
function shopNow() {
  let date;
  let time;
  do { date = todayStr(); time = nowTimeStr(); } while (date !== todayStr());
  return { date, time };
}

// The delivery half of GET /deliveries/at-risk. The route joins it to the
// pickup half; extraColumns are only for other readers.
function lateDeliveriesSql({ locationId, now, extraColumns = '' }) {
  let sql = `
      SELECT d.id as delivery_id, d.sale_id, d.scheduled_date, d.scheduled_time,
             d.status as delivery_status, d.delivery_address, d.customer_name, d.customer_phone,
             s.sale_number, s.status as order_status, s.order_type, s.grand_total,
             'delivery' as type${extraColumns}
      FROM deliveries d
      LEFT JOIN sales s ON d.sale_id = s.id
      WHERE d.status IN ('pending', 'assigned')
        AND s.status NOT IN ('ready', 'completed', 'cancelled')
        AND d.scheduled_date IS NOT NULL
        AND (
          d.scheduled_date < ? OR
          (d.scheduled_date = ? AND d.scheduled_time IS NOT NULL AND d.scheduled_time <= ?)
        )
    `;
  const params = [now.date, now.date, now.time];
  if (locationId !== undefined && locationId !== null) {
    sql += ' AND d.location_id = ?';
    params.push(locationId);
  }
  return { sql, params };
}

// Wall-clock milliseconds for a date and an HH:MM[:SS] time, or null when the
// time is not one. Only ever compared with another wall-clock value.
function wallMs(date, time) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?$/.exec(String(time || '').trim());
  if (!m || !/^\d{4}-\d{2}-\d{2}/.test(String(date))) return null;
  const ms = Date.parse(`${String(date).slice(0, 10)}T${m[1]}:${m[2]}:${m[3] || '00'}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** Late deliveries. With sinceHours, only those whose time passed in the last
 * that many hours (a missing or unreadable time never counts). */
async function lateDeliveries(db, { locationId, sinceHours, now = shopNow() } = {}) {
  const { sql, params } = lateDeliveriesSql({ locationId, now, extraColumns: ', d.location_id, d.late_alerted_at' });
  if (!sinceHours) return db.prepare(`${sql} ORDER BY d.scheduled_date ASC, d.scheduled_time ASC`).all(...params);
  const nowMs = wallMs(now.date, now.time.replace(/^24/, '00'));
  if (nowMs === null) return [];
  const oldest = nowMs - sinceHours * 3600 * 1000;
  const rows = await db.prepare(`${sql} AND d.scheduled_date >= ? ORDER BY d.scheduled_date ASC, d.scheduled_time ASC`)
    .all(...params, new Date(oldest).toISOString().slice(0, 10));
  return rows.filter((r) => {
    const due = wallMs(r.scheduled_date, r.scheduled_time);
    return due !== null && due <= nowMs && due >= oldest;
  });
}

function clock(time) {
  const [h, m] = String(time).trim().split(':');
  return `${Number(h) % 12 || 12}:${m} ${Number(h) < 12 ? 'AM' : 'PM'}`;
}

// One pass. The UPDATE is the claim: of two processes only one gets the row.
async function sweepOnce({ locationId, now = shopNow() } = {}) {
  const db = await getDb();
  const rows = await lateDeliveries(db, { locationId, sinceHours: WINDOW_HOURS, now });
  let sent = 0;
  const places = new Set();
  for (const r of rows) {
    if (r.late_alerted_at) continue;
    const claimed = await db.prepare(`
      UPDATE deliveries d SET late_alerted_at = NOW()
      FROM sales s
      WHERE d.id = ? AND d.late_alerted_at IS NULL AND s.id = d.sale_id
        AND d.status IN ('pending', 'assigned') AND s.status NOT IN ('ready', 'completed', 'cancelled')
      RETURNING d.id
    `).all(r.delivery_id);
    if (claimed.length === 0) continue;
    // Alerted before (then given to another rider): keep one unread row each.
    await clearAlerts([`late:${r.delivery_id}`]);
    const saved = await notifyUrgent({
      event: 'late',
      id: r.delivery_id,
      locationId: r.location_id,
      title: 'Delivery is late',
      body: `${r.sale_number} was due at ${clock(r.scheduled_time)}`,
      data: { deliveryId: r.delivery_id, saleId: r.sale_id, screen: 'DeliveryDetail' },
    });
    if (!saved) {
      // Not saved: let the next pass try again.
      await db.prepare('UPDATE deliveries SET late_alerted_at = NULL WHERE id = ?').run(r.delivery_id).catch((err) => console.error('late sweep: could not release a delivery:', err.message));
      continue;
    }
    sent += 1;
    places.add(r.location_id ?? null);
  }
  for (const locationId of places) {
    try { emitChange({ kinds: ['delivery', 'order'], locationId: locationId ?? undefined }); } catch (err) { console.error('late sweep: live refresh failed:', err.message); }
  }
  return sent;
}

/** One pass, in order with other alert work. Returns how many were alerted. Never throws. */
async function runLateSweep(opts = {}) {
  return (await inBackground(() => sweepOnce(opts))) || 0;
}

// Every minute; a pass still running is not started again.
function scheduleLateSweep() {
  if (process.env.DISABLE_LATE_ALERTS === '1') return null;
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await runLateSweep(); } finally { busy = false; }
  }, SWEEP_MS).unref();
}

module.exports = { lateDeliveries, lateDeliveriesSql, sweepOnce, runLateSweep, scheduleLateSweep, shopNow };
