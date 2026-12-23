// Shift pass: approved shop devices and the Start shift code.
const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { getDb: getAsyncDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { hashKey, clearShopCaches } = require('../utils/shop-device');
const { codeSecret, shiftCode, codeWindow } = require('../utils/shift-rules');

const router = express.Router();
router.use(authenticate);

const CODE_SECONDS = 30;
const toId = (value) => (/^\d{1,9}$/.test(String(value)) && Number(value) > 0 ? Number(value) : null);
const refuse = (res, status, message) => res.status(status).json({ success: false, message });

const findLocation = async (db, id) => (id ? db.prepare('SELECT id FROM locations WHERE id = ?').get(id) : null);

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
  const db = await getAsyncDb();
  const removed = id && await db.prepare(
    'UPDATE shop_devices SET removed_at = CURRENT_TIMESTAMP WHERE id = ? AND removed_at IS NULL'
  ).run(id);
  if (!removed || !removed.changes) return refuse(res, 404, 'That shop device is already removed.');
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
});

module.exports = router;
