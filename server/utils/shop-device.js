// Approved shop devices and the shop's internet address, which the server
// learns from the requests those devices make.
const crypto = require('crypto');
const { networkKey, isPrivateAddress } = require('./shift-rules');
const { notifyByRole } = require('../routes/notifications');
const { recheckLive } = require('./shift-gate');

const DEVICE_CACHE_MS = 60 * 1000;
const ADDRESS_CACHE_MS = 60 * 1000;
const LEARN_EVERY_MS = 60 * 1000;

const deviceCache = new Map(); // key hash -> { device, at }
const addressCache = new Map(); // location id -> { addresses: Set, at }
const learnedAt = new Map(); // "device:address[:user]" -> ms of the last write
const userOnDevice = new Map(); // device id -> who it was last written for
let warnedPrivate = false;
let cacheGeneration = 0; // stops a lookup in flight from re-caching a removed device

const hashKey = (rawKey) => crypto.createHash('sha256').update(rawKey).digest('hex');

// Call after removing a device.
function clearShopCaches() {
  cacheGeneration += 1;
  deviceCache.clear();
  addressCache.clear();
}

async function identifyShopDevice(db, rawKey) {
  if (typeof rawKey !== 'string' || !rawKey || rawKey.length > 100) return null;
  const hash = hashKey(rawKey);
  const hit = deviceCache.get(hash);
  if (hit && Date.now() - hit.at < DEVICE_CACHE_MS) return hit.device;
  const generation = cacheGeneration;
  const device = await db.prepare(
    'SELECT id, location_id, name FROM shop_devices WHERE key_hash = ? AND removed_at IS NULL'
  ).get(hash);
  // Only real devices are cached, so made-up keys cannot grow the cache.
  if (device && generation === cacheGeneration) deviceCache.set(hash, { device, at: Date.now() });
  return device || null;
}

async function learnAddress(db, device, ip, userId = null) {
  const net = networkKey(ip);
  if (!net) return;
  // In production a private address means the proxy did not pass the real
  // client address; learning it would make every request "shop Wi-Fi".
  if (process.env.NODE_ENV === 'production' && isPrivateAddress(ip)) {
    if (!warnedPrivate) {
      warnedPrivate = true;
      console.warn('Shift pass: a shop device request came from a private address; not learned. Check that the proxy sends X-Forwarded-For.');
    }
    return;
  }
  // A request with the key only (the Start shift code tile, signed in or
  // not) says nothing about who is on the device: it keeps the address and
  // the device fresh and leaves the person alone. Logging out clears the
  // person (leaveShopDevice).
  const anonymous = userId == null;
  // A change of person is written at once: alerts follow who is on the device.
  const throttleKey = anonymous ? `${device.id}:${net.address}` : `${device.id}:${net.address}:${userId}`;
  const previous = userOnDevice.get(device.id);
  const samePerson = anonymous || previous === userId;
  if (samePerson && Date.now() - (learnedAt.get(throttleKey) || 0) < LEARN_EVERY_MS) return;
  if (!anonymous) userOnDevice.set(device.id, userId);
  learnedAt.set(throttleKey, Date.now());
  try {
    const where = [device.location_id, net.address];
    // Each statement answers "was this address new?" atomically, so two
    // requests arriving together cannot both alert the owner.
    const added = await db.prepare(`
      INSERT INTO shop_network_addresses (location_id, address, family, seen_from_device_id)
      VALUES (?, ?, ?, ?) ON CONFLICT (location_id, address) DO NOTHING
    `).run(...where, net.family, device.id);
    let changed = false;
    if (added.changes) {
      // The very first address of a shop is not a change.
      changed = !!(await db.prepare(
        'SELECT 1 AS other FROM shop_network_addresses WHERE location_id = ? AND address <> ? LIMIT 1'
      ).get(...where));
    } else {
      const back = await db.prepare(`
        UPDATE shop_network_addresses SET last_seen_at = CURRENT_TIMESTAMP, seen_from_device_id = ?
        WHERE location_id = ? AND address = ? AND last_seen_at < CURRENT_TIMESTAMP - INTERVAL '7 days'
      `).run(device.id, ...where);
      changed = back.changes > 0;
      await db.prepare(`
        UPDATE shop_network_addresses SET last_seen_at = CURRENT_TIMESTAMP, seen_from_device_id = ?
        WHERE location_id = ? AND address = ?
      `).run(device.id, ...where);
    }
    if (anonymous) {
      await db.prepare(
        'UPDATE shop_devices SET last_seen_at = CURRENT_TIMESTAMP, last_ip = ? WHERE id = ?'
      ).run(String(ip).slice(0, 64), device.id);
    } else {
      await db.prepare(
        'UPDATE shop_devices SET last_seen_at = CURRENT_TIMESTAMP, last_ip = ?, last_user_id = ? WHERE id = ?'
      ).run(String(ip).slice(0, 64), userId, device.id);
      if (previous !== userId) {
        for (const id of [previous, userId]) if (id) recheckLive(id);
      }
    }
    addressCache.delete(Number(device.location_id));
    // Not awaited: the request must not wait for it. It never throws.
    if (changed) {
      notifyByRole({
        roles: ['owner'],
        title: 'Shop internet address changed',
        body: `Seen from ${device.name}. If this device is not at the shop, remove it in Settings → Shift pass.`,
      });
    }
  } catch (err) {
    learnedAt.delete(throttleKey); // try again on the next request
    if (!anonymous) userOnDevice.set(device.id, previous);
    throw err;
  }
}

// This person logged out on this shop device: they stop being the person on
// it, so alerts stop following them there at once.
async function leaveShopDevice(db, device, userId) {
  if (!device || !userId) return false;
  const left = await db.prepare(
    'UPDATE shop_devices SET last_user_id = NULL WHERE id = ? AND last_user_id = ?'
  ).run(device.id, userId);
  if (userOnDevice.get(device.id) === userId) userOnDevice.delete(device.id);
  if (left.changes) recheckLive(userId);
  return left.changes > 0;
}

// Addresses seen from a shop device of this location in the last 24 hours.
// Addresses last seen from a removed device (one taken home) do not count.
async function freshAddresses(db, locationId) {
  const id = Number(locationId);
  let hit = addressCache.get(id);
  if (!hit || Date.now() - hit.at >= ADDRESS_CACHE_MS) {
    const generation = cacheGeneration;
    const rows = await db.prepare(`
      SELECT a.address FROM shop_network_addresses a
      LEFT JOIN shop_devices d ON d.id = a.seen_from_device_id
      WHERE a.location_id = ? AND d.id IS NOT NULL AND d.removed_at IS NULL
        AND a.last_seen_at > CURRENT_TIMESTAMP - INTERVAL '24 hours'
    `).all(id);
    hit = { addresses: new Set(rows.map((r) => r.address)), at: Date.now() };
    if (generation === cacheGeneration) addressCache.set(id, hit);
  }
  return hit.addresses;
}

async function isShopAddress(db, locationId, ip) {
  const net = networkKey(ip);
  if (!net) return false;
  return (await freshAddresses(db, locationId)).has(net.address);
}

// Has any shop device of this location been on in the last 24 hours?
async function hasShopAddress(db, locationId) {
  return (await freshAddresses(db, locationId)).size > 0;
}

module.exports = {
  hashKey, identifyShopDevice, learnAddress, leaveShopDevice, isShopAddress, hasShopAddress, clearShopCaches,
};
