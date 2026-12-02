const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');
const { refuseIfExpired } = require('./helper-access');
const { ACTIVE_USER_SQL, refuseInactive } = require('./active-user');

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
  const hasLoc = locationId !== undefined && locationId !== null && locationId !== '' && Number.isInteger(Number(locationId)) && Number(locationId) > 0;
  const payload = { kinds: clean, locationId: hasLoc ? Number(locationId) : null };
  if (hasLoc) {
    ioRef.to(`loc:${payload.locationId}`).to('owners').emit(EVENT, payload);
  } else {
    ioRef.to('staff').emit(EVENT, payload);
  }
}

// A refusal the person may read. Any other error stays on the server.
function refuse(message) {
  const err = new Error(message);
  err.refusal = true;
  return err;
}

function socketErrorMessage(err) {
  return err && err.refusal && err.message ? err.message : 'Try again';
}

// Checks the token the same way the HTTP middleware does and works out the rooms.
async function socketUserFor(token) {
  if (!token) throw refuse('Authentication required');
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    throw refuse('Invalid token');
  }
  const db = await getDb();
  const user = await db.prepare(ACTIVE_USER_SQL).get(decoded.id);
  const refusal = refuseInactive(user);
  if (refusal) throw refuse(refusal.message);
  const expiredMsg = refuseIfExpired(user);
  if (expiredMsg) throw refuse(expiredMsg);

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

module.exports = { setIo, emitChange, socketUserFor, socketErrorMessage, STAFF_ROLES, LIVE_KINDS, EVENT };
