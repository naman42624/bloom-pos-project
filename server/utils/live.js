const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');
const { refuseIfExpired } = require('./helper-access');

// One hub for "something changed, refresh your screen" messages.
// The payload is only { kinds, locationId } - never any order or money data.
const LIVE_KINDS = ['order', 'delivery', 'order_request', 'production'];
const STAFF_ROLES = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'];
const EVENT = 'live:change';

let ioRef = null;

function setIo(io) {
  ioRef = io;
}

// With a location: that location's staff and the owners. Without: all staff.
function emitChange({ kinds, locationId } = {}) {
  if (!ioRef) return;
  const clean = [...new Set((Array.isArray(kinds) ? kinds : []).filter((k) => LIVE_KINDS.includes(k)))];
  if (clean.length === 0) return;
  const hasLoc = locationId !== undefined && locationId !== null && locationId !== '' && Number.isFinite(Number(locationId));
  const payload = { kinds: clean, locationId: hasLoc ? Number(locationId) : null };
  if (hasLoc) {
    ioRef.to(`loc:${payload.locationId}`).to('owners').emit(EVENT, payload);
  } else {
    ioRef.to('staff').emit(EVENT, payload);
  }
}

// Checks the token the same way the HTTP middleware does and works out the rooms.
async function socketUserFor(token) {
  if (!token) throw new Error('Authentication required');
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET || 'bloomcart-secret-key-2026');
  } catch {
    throw new Error('Invalid token');
  }
  const db = await getDb();
  const user = await db
    .prepare('SELECT id, phone, email, name, role, is_active, access_until FROM users WHERE id = ?')
    .get(decoded.id);
  if (!user) throw new Error('User no longer exists.');
  if (!user.is_active) throw new Error('Account has been deactivated. Contact your manager.');
  const expiredMsg = refuseIfExpired(user);
  if (expiredMsg) throw new Error(expiredMsg);

  const rooms = [`user:${user.id}`];
  if (STAFF_ROLES.includes(user.role)) {
    rooms.push('staff');
    if (user.role === 'owner') {
      rooms.push('owners');
    } else {
      const locs = await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(user.id);
      for (const l of locs) rooms.push(`loc:${l.location_id}`);
    }
  }
  return { user, rooms };
}

module.exports = { setIo, emitChange, socketUserFor, STAFF_ROLES, LIVE_KINDS, EVENT };
