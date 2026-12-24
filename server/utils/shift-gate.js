// The shift pass gate (spec 4.5). When the owner turns the shift pass on,
// counter staff, employees and florists can use the app only at the shop:
// on an approved shop device, or with a shift pass on the phone that scanned
// the Start shift code, while that phone is on the shop Wi-Fi (or within the
// 3-minute grace). Owner, manager, rider, helper and customer are never gated.
const { withinGrace } = require('./shift-rules');
const { OPEN_CLOCK_IN_HOURS } = require('./open-clock-in');

const GATED_ROLES = ['counter_staff', 'employee', 'florist_staff'];
const OFF_SHIFT_MESSAGE = "You're not on shift. Sales, orders and photos open at the shop. Tap Start shift and scan the code on the counter screen.";
const OFF_WIFI_MESSAGE = 'Connect to the shop Wi-Fi to keep working.';

const SETTINGS_CACHE_MS = 30 * 1000;
const ONSITE_WRITE_MS = 60 * 1000;

// Required when used: shop-device pulls in routes that require auth.js,
// and auth.js requires this file.
const shopDevice = () => require('./shop-device');

const isGated = (user) => !!user && GATED_ROLES.includes(user.role);

// The phone's own install id (X-Device-Id), or null when missing or malformed.
function deviceIdOf(req) {
  const value = req && req.headers ? req.headers['x-device-id'] : null;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : null;
}

let settingsCache = null; // { required, wifiCheck, at }

async function shiftSettings(db) {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_CACHE_MS) return settingsCache;
  const rows = await db.prepare(
    "SELECT key, value FROM settings WHERE key IN ('shift_pass_required', 'shift_wifi_check')"
  ).all();
  const byKey = Object.fromEntries(rows.map((r) => [r.key, String(r.value)]));
  settingsCache = {
    required: byKey.shift_pass_required === '1',
    wifiCheck: byKey.shift_wifi_check !== '0',
    at: Date.now(),
  };
  return settingsCache;
}

// The last settings read, however old, or null when none is known. For a
// fallback when the database cannot be reached.
function cachedShiftSettings() {
  return settingsCache;
}

// Call after the owner changes shift_pass_required or shift_wifi_check.
function clearShiftSettingsCache() {
  settingsCache = null;
}

// Runs the socket sign-in checks again for this person, so live messages start
// and stop with their shift. Never throws.
function recheckLive(userId) {
  try {
    const live = require('./live');
    if (typeof live.recheckSockets === 'function') live.recheckSockets(userId).catch(() => {});
  } catch (_) { /* live messages not set up */ }
}

// The open pass of this person on this phone, or null. A pass whose closing
// time has gone by, or whose clock-in has been clocked out by any path (or
// deleted, as undo of an automatic clock-in does), is ended here the first
// time it is looked at.
async function activePass(db, userId, deviceId) {
  if (!userId || !deviceId) return null;
  const pass = await db.prepare(`
    SELECT p.id, p.user_id, p.location_id, p.device_id, p.attendance_id, p.started_at, p.ends_at,
           p.last_onsite_at, (p.ends_at <= CURRENT_TIMESTAMP) AS past,
           (a.id IS NULL OR a.clock_out IS NOT NULL) AS clocked_out
    FROM shift_passes p LEFT JOIN attendance a ON a.id = p.attendance_id
    WHERE p.user_id = ? AND p.device_id = ? AND p.ended_at IS NULL
    ORDER BY p.id DESC LIMIT 1
  `).get(userId, deviceId);
  if (!pass) return null;
  const reason = pass.clocked_out ? 'clock_out' : (pass.past ? 'closing' : null);
  if (!reason) return pass;
  const ended = await db.prepare(`
    UPDATE shift_passes
    SET ended_at = CASE WHEN ? = 'closing' THEN ends_at ELSE CURRENT_TIMESTAMP END, ended_reason = ?
    WHERE id = ? AND ended_at IS NULL
  `).run(reason, reason, pass.id);
  if (ended.changes) recheckLive(userId);
  return null;
}

// Ends this person's open passes: only the one on deviceId, or only those
// made with attendanceId, when given. Returns how many were ended.
async function endPasses(db, { userId, deviceId = null, attendanceId = null, reason }) {
  if (!userId) return 0;
  const params = [reason, userId];
  let sql = 'UPDATE shift_passes SET ended_at = CURRENT_TIMESTAMP, ended_reason = ? WHERE user_id = ? AND ended_at IS NULL';
  if (deviceId) {
    sql += ' AND device_id = ?';
    params.push(deviceId);
  }
  if (attendanceId) {
    sql += ' AND attendance_id = ?';
    params.push(attendanceId);
  }
  const result = await db.prepare(sql).run(...params);
  if (result.changes) recheckLive(userId);
  return result.changes;
}

const refusal = (code) => ({
  ok: false,
  code,
  message: code === 'OFF_WIFI' ? OFF_WIFI_MESSAGE : OFF_SHIFT_MESSAGE,
});

// Decides one request. req.shopDevice must already be set by authenticate.
async function gateCheck(db, user, req) {
  if (!isGated(user)) return { ok: true, via: 'not_gated' };
  const settings = await shiftSettings(db);
  if (!settings.required) return { ok: true, via: 'off' };
  if (req.shopDevice) return { ok: true, via: 'shop_device' };

  const pass = await activePass(db, user.id, deviceIdOf(req));
  if (!pass) return refusal('OFF_SHIFT');
  if (!settings.wifiCheck) return { ok: true, via: 'pass', pass };

  if (await shopDevice().isShopAddress(db, pass.location_id, req.ip)) {
    const last = pass.last_onsite_at ? new Date(pass.last_onsite_at).getTime() : 0;
    if (Date.now() - last >= ONSITE_WRITE_MS) {
      await db.prepare('UPDATE shift_passes SET last_onsite_at = CURRENT_TIMESTAMP WHERE id = ?').run(pass.id);
    }
    return { ok: true, via: 'pass', pass };
  }
  if (withinGrace(pass.last_onsite_at, Date.now())) return { ok: true, via: 'pass', pass };
  return refusal('OFF_WIFI');
}

// A clock-out in the last 12 hours means the person went home: the counter
// left locked on them (its code tile keeps it fresh) no longer counts.
const CLOCKED_OUT_HOURS = 12;
const hoursAgo = (h) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();

// Which of these people are at work right now, as far as alerts are concerned:
// push and live messages go only to them. People who are never gated always
// are; a gated person needs an open pass, or to have been the person on a shop
// device in the last 15 minutes and either be clocked in or not have clocked
// out in the last 12 hours (someone working at the counter who never clocked
// in still hears orders, as before). One query for the whole list. Returns a Set.
async function liveUserIds(db, userIds) {
  const ids = [...new Set((userIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (ids.length === 0 || !(await shiftSettings(db)).required) return new Set(ids);
  const rows = await db.prepare(`
    SELECT u.id FROM users u
    WHERE u.id IN (${ids.map(() => '?').join(',')}) AND (
      u.role NOT IN (${GATED_ROLES.map(() => '?').join(',')})
      OR EXISTS (
        SELECT 1 FROM shift_passes p LEFT JOIN attendance a ON a.id = p.attendance_id
        WHERE p.user_id = u.id AND p.ended_at IS NULL AND p.ends_at > CURRENT_TIMESTAMP
          AND a.id IS NOT NULL AND a.clock_out IS NULL
      )
      OR (
        EXISTS (
          SELECT 1 FROM shop_devices d
          WHERE d.last_user_id = u.id AND d.removed_at IS NULL AND d.last_seen_at > CURRENT_TIMESTAMP - INTERVAL '15 minutes'
        )
        AND (
          EXISTS (
            SELECT 1 FROM attendance a2
            WHERE a2.user_id = u.id AND a2.clock_out IS NULL AND a2.clock_in > CAST(? AS timestamp)
          )
          OR NOT EXISTS (
            SELECT 1 FROM attendance a3
            WHERE a3.user_id = u.id AND a3.clock_out > CAST(? AS timestamp)
          )
        )
      )
    )
  `).all(...ids, ...GATED_ROLES, hoursAgo(OPEN_CLOCK_IN_HOURS), hoursAgo(CLOCKED_OUT_HOURS));
  return new Set(rows.map((r) => Number(r.id)));
}

async function hasLiveSession(db, userId) {
  return (await liveUserIds(db, [userId])).has(Number(userId));
}

module.exports = {
  GATED_ROLES,
  OFF_SHIFT_MESSAGE,
  OFF_WIFI_MESSAGE,
  isGated,
  deviceIdOf,
  shiftSettings,
  cachedShiftSettings,
  clearShiftSettingsCache,
  activePass,
  endPasses,
  gateCheck,
  liveUserIds,
  hasLiveSession,
  recheckLive,
};
