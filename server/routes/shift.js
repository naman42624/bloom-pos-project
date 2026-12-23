// Shift pass: approved shop devices, the Start shift code and shift passes.
const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { getDb: getAsyncDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const {
  hashKey, clearShopCaches, identifyShopDevice, learnAddress, leaveShopDevice, isShopAddress, hasShopAddress,
} = require('../utils/shop-device');
const {
  codeSecret, shiftCode, codeWindow, checkShiftCode, passEndsAt, networkKey,
} = require('../utils/shift-rules');
const {
  GATED_ROLES, isGated, deviceIdOf, shiftSettings, activePass, endPasses, gateCheck, recheckLive,
} = require('../utils/shift-gate');
const { getTimezone, shopDayRangeUtc } = require('../utils/time');
const { insertClockIn } = require('./attendance');
const { openClockIn } = require('../utils/open-clock-in');

const router = express.Router();

const CODE_SECONDS = 30;
const START_LOCK_KEY = 7301; // pg advisory lock space for Start shift, per person
const CODE_CHANGED = 'That code has changed. Scan the code on the counter screen again.';

const toId = (value) => (/^\d{1,9}$/.test(String(value)) && Number(value) > 0 ? Number(value) : null);
const refuse = (res, status, message, extra) => res.status(status).json({ success: false, ...extra, message });

const findLocation = async (db, id) => (id ? db.prepare('SELECT id FROM locations WHERE id = ?').get(id) : null);

async function audit(db, entityType, entityId, userId, action, state) {
  await db.prepare(`
    INSERT INTO audit_logs (entity_type, entity_id, user_id, action, new_state, created_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).run(entityType, entityId, userId, action, JSON.stringify(state));
}

async function sendCode(res, locationId) {
  const now = Date.now();
  const code = shiftCode(codeSecret(), locationId, codeWindow(now));
  const qrSvg = await QRCode.toString(`petal-shift:${locationId}:${code}`, { type: 'svg', margin: 1 });
  res.set('Cache-Control', 'no-store');
  res.json({
    code,
    qr_svg: qrSvg,
    seconds_left: CODE_SECONDS - Math.floor(now / 1000) % CODE_SECONDS,
    location_id: locationId,
  });
}

// A signed-out counter screen still shows the code: a valid shop device key
// is enough for this one route. With a login, the normal route below answers.
router.get('/code', async (req, res, next) => {
  if (req.headers.authorization) return next();
  try {
    const db = await getAsyncDb();
    const device = await identifyShopDevice(db, req.headers['x-shop-device']);
    if (!device) return refuse(res, 401, 'Access denied. No token provided.');
    try {
      await learnAddress(db, device, req.ip, null);
    } catch (err) {
      console.error('Shop device check failed:', err.message);
    }
    return await sendCode(res, Number(device.location_id));
  } catch (err) {
    return next(err);
  }
});

router.use(authenticate);

router.post('/shop-devices', authorize('owner', 'manager'), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 60) return refuse(res, 400, 'Give this device a short name, like Counter PC.');
  const db = await getAsyncDb();
  const location = await findLocation(db, toId(req.body?.location_id));
  if (!location) return refuse(res, 400, 'Pick the shop this device stays in.');
  // Only the hash is stored: the key is shown to this device once.
  const key = crypto.randomBytes(32).toString('base64url');
  const made = await db.prepare(
    'INSERT INTO shop_devices (location_id, name, key_hash, approved_by) VALUES (?, ?, ?, ?)'
  ).run(location.id, name, hashKey(key), req.user.id);
  await audit(db, 'shop_device', made.lastInsertRowid, req.user.id, 'shop_device_approved', { name, location_id: location.id });
  res.set('Cache-Control', 'no-store');
  res.status(201).json({ success: true, data: { id: made.lastInsertRowid, key } });
});

router.get('/shop-devices', authorize('owner', 'manager'), async (req, res) => {
  const db = await getAsyncDb();
  const data = await db.prepare(`
    SELECT d.id, d.location_id, l.name AS location_name, d.name, d.created_at, d.last_seen_at, d.last_ip
    FROM shop_devices d LEFT JOIN locations l ON l.id = d.location_id
    WHERE d.removed_at IS NULL ORDER BY d.location_id, d.id
  `).all();
  res.json({ success: true, data });
});

router.delete('/shop-devices/:id', authorize('owner', 'manager'), async (req, res) => {
  const id = toId(req.params.id);
  const removed = id && await withTransaction(async (tx) => {
    const device = await tx.prepare(
      'SELECT id, location_id, name, last_ip FROM shop_devices WHERE id = ? AND removed_at IS NULL FOR UPDATE'
    ).get(id);
    if (!device) return null;
    await tx.prepare('UPDATE shop_devices SET removed_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
    // The shop's addresses stay valid through another device of the same
    // shop, except the address this device was last seen from: if it was
    // taken home, that one is the home address.
    const other = await tx.prepare(`
      SELECT id FROM shop_devices WHERE location_id = ? AND removed_at IS NULL AND id <> ?
      ORDER BY last_seen_at DESC NULLS LAST, id DESC LIMIT 1
    `).get(device.location_id, id);
    if (other) {
      const last = networkKey(device.last_ip);
      await tx.prepare(`
        UPDATE shop_network_addresses SET seen_from_device_id = ?
        WHERE seen_from_device_id = ? AND address <> ?
      `).run(other.id, id, last ? last.address : '');
    }
    await audit(tx, 'shop_device', id, req.user.id, 'shop_device_removed', {
      name: device.name, location_id: device.location_id, addresses_moved_to: other ? other.id : null,
    });
    return device;
  });
  if (!removed) return refuse(res, 404, 'That shop device is already removed.');
  clearShopCaches();
  res.json({ success: true });
});

router.get('/addresses', authorize('owner'), async (req, res) => {
  const locationId = toId(req.query.location_id);
  if (!locationId) return refuse(res, 400, 'Pick a shop.');
  const db = await getAsyncDb();
  const data = await db.prepare(`
    SELECT a.address, a.family, a.first_seen_at, a.last_seen_at, a.seen_from_device_id,
           d.name AS device_name, d.removed_at AS device_removed_at
    FROM shop_network_addresses a LEFT JOIN shop_devices d ON d.id = a.seen_from_device_id
    WHERE a.location_id = ? ORDER BY a.last_seen_at DESC
  `).all(locationId);
  res.json({ success: true, data });
});

// The shop device calls this every few minutes to keep the address fresh;
// authenticate does the recording.
router.get('/ping', (req, res) => {
  res.json({ ok: true, shop_device: !!req.shopDevice });
});

router.get('/code', async (req, res) => {
  const manages = ['owner', 'manager'].includes(req.user.role);
  if (!manages && !req.shopDevice) {
    return refuse(res, 403, 'The Start shift code shows only on the shop device. Ask the owner or manager.');
  }
  // A manager may ask for any shop; a shop device otherwise gets its own.
  let locationId = req.shopDevice ? Number(req.shopDevice.location_id) : null;
  if (manages && req.query.location_id !== undefined) {
    const location = await findLocation(await getAsyncDb(), toId(req.query.location_id));
    locationId = location ? location.id : null;
  }
  if (!locationId) return refuse(res, 400, 'Pick a shop to show its code.');
  await sendCode(res, locationId);
});

// ─── Shift passes ───────────────────────────────────────────────

// Start shift: the phone scanned (or typed) the code on the counter screen.
router.post('/start', authorize('owner', 'manager', ...GATED_ROLES), async (req, res) => {
  if (!isGated(req.user)) return refuse(res, 400, "Managers and the owner don't need a shift pass.");
  const deviceId = deviceIdOf(req);
  if (!deviceId) return refuse(res, 400, 'Update the app, then try again.');
  const db = await getAsyncDb();
  const locationId = toId(req.body?.location_id);
  const location = locationId && await db.prepare(
    'SELECT id, operating_hours FROM locations WHERE id = ? AND is_active = 1'
  ).get(locationId);
  const code = String(req.body?.code ?? '').trim();
  if (!location || !checkShiftCode(codeSecret(), location.id, code, Date.now())) return refuse(res, 400, CODE_CHANGED);

  // Same rule as clock-in, including "no shops linked = any shop".
  const userId = req.user.id;
  const links = await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(userId);
  if (links.length > 0 && !links.some((l) => Number(l.location_id) === location.id)) {
    return refuse(res, 403, 'You are not assigned to this location.');
  }

  if ((await shiftSettings(db)).wifiCheck) {
    if (!(await hasShopAddress(db, location.id))) {
      return refuse(res, 409, "The counter screen hasn't been on today. Open the app on the counter computer first.");
    }
    if (!(await isShopAddress(db, location.id, req.ip))) {
      return refuse(res, 403, "Your phone isn't on the shop Wi-Fi. Join the shop Wi-Fi and scan again.", { code: 'OFF_WIFI' });
    }
  }

  const endsAt = passEndsAt(location.operating_hours, new Date(), getTimezone());
  const started = await withTransaction(async (tx) => {
    // Two scans at once must not clock in twice.
    await tx.prepare('SELECT pg_advisory_xact_lock(?, ?)').get(START_LOCK_KEY, userId);
    // An open clock-in from before midnight is the same shift.
    const open = await openClockIn(tx, userId);
    const attendanceId = open
      ? open.id
      : await insertClockIn(tx, { userId, location, method: 'shift_scan' });
    await tx.prepare(
      "UPDATE shift_passes SET ended_at = CURRENT_TIMESTAMP, ended_reason = 'replaced' WHERE user_id = ? AND ended_at IS NULL"
    ).run(userId);
    const made = await tx.prepare(`
      INSERT INTO shift_passes (user_id, location_id, device_id, attendance_id, ends_at, last_onsite_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(userId, location.id, deviceId, attendanceId, endsAt);
    return { id: made.lastInsertRowid, attendanceId, clockedIn: !open };
  });
  recheckLive(userId);
  res.json({
    success: true,
    data: {
      pass: { id: started.id, ends_at: endsAt.toISOString(), location_id: location.id },
      attendance_id: started.attendanceId,
      clocked_in: started.clockedIn,
    },
  });
});

// Which card the app shows: on shift, off shift, or off the shop Wi-Fi.
router.get('/status', async (req, res) => {
  const db = await getAsyncDb();
  const settings = await shiftSettings(db);
  const deviceId = deviceIdOf(req);
  let state = 'not_gated';
  let pass = null;
  if (isGated(req.user)) {
    const gate = await gateCheck(db, req.user, req);
    if (!gate.ok) state = gate.code === 'OFF_WIFI' ? 'off_wifi' : 'off';
    else if (gate.via === 'shop_device') state = 'shop_device';
    else if (gate.via === 'pass') state = 'on';
    pass = gate.pass || await activePass(db, req.user.id, deviceId);
  }
  let ended = null;
  if (!pass && deviceId) {
    ended = await db.prepare(`
      SELECT ended_reason, ended_at FROM shift_passes
      WHERE user_id = ? AND device_id = ? AND ended_at IS NOT NULL AND ended_at >= ?
      ORDER BY id DESC LIMIT 1
    `).get(req.user.id, deviceId, shopDayRangeUtc().start);
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    required: settings.required,
    wifi_check: settings.wifiCheck,
    state,
    pass: pass ? { ends_at: pass.ends_at, location_id: pass.location_id } : null,
    ended_reason: ended ? ended.ended_reason : null,
    ended_at: ended ? ended.ended_at : null,
  });
});

// Log out on this phone ends its pass. On a shop device it also stops this
// person being the one on the device (alerts stop following them there).
router.post('/leave', async (req, res) => {
  const db = await getAsyncDb();
  const deviceId = deviceIdOf(req);
  const ended = deviceId
    ? await endPasses(db, { userId: req.user.id, deviceId, reason: 'logout' })
    : 0;
  if (req.shopDevice) await leaveShopDevice(db, req.shopDevice, req.user.id);
  res.json({ success: true, ended });
});

// Who is on shift by pass at a shop (owner, manager).
router.get('/passes', authorize('owner', 'manager'), async (req, res) => {
  const locationId = toId(req.query.location_id);
  if (!locationId) return refuse(res, 400, 'Pick a shop.');
  const db = await getAsyncDb();
  const data = await db.prepare(`
    SELECT p.id, p.user_id, u.name AS user_name, u.role AS user_role, p.location_id,
           p.started_at, p.ends_at, p.last_onsite_at
    FROM shift_passes p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN attendance a ON a.id = p.attendance_id
    WHERE p.location_id = ? AND p.ended_at IS NULL AND p.ends_at > CURRENT_TIMESTAMP
      AND a.id IS NOT NULL AND a.clock_out IS NULL
    ORDER BY p.started_at
  `).all(locationId);
  res.json({ success: true, data });
});

router.post('/passes/:id/end', authorize('owner', 'manager'), async (req, res) => {
  const id = toId(req.params.id);
  const ended = id && await withTransaction(async (tx) => {
    const pass = await tx.prepare(
      'SELECT id, user_id, location_id FROM shift_passes WHERE id = ? AND ended_at IS NULL FOR UPDATE'
    ).get(id);
    if (!pass) return null;
    await tx.prepare(
      "UPDATE shift_passes SET ended_at = CURRENT_TIMESTAMP, ended_reason = 'ended_by_manager' WHERE id = ?"
    ).run(id);
    await audit(tx, 'shift_pass', id, req.user.id, 'shift_pass_ended', { user_id: pass.user_id, location_id: pass.location_id });
    return pass;
  });
  if (!ended) return refuse(res, 404, 'That shift pass has already ended.');
  recheckLive(ended.user_id);
  res.json({ success: true });
});

module.exports = router;
