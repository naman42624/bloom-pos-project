const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');
const { refuseIfExpired } = require('./helper-access');
const { ACTIVE_USER_SQL, refuseInactive } = require('./active-user');
const { isGated, liveUserIds, hasLiveSession } = require('./shift-gate');

// One hub for "something changed, refresh your screen" messages.
// The payload is only { kinds, locationId } - never any order or money data.
const LIVE_KINDS = ['order', 'delivery', 'order_request', 'production'];
const STAFF_ROLES = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'];
const EVENT = 'live:change';
const NOTIFICATION_EVENT = 'live:notification';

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

// The rooms a signed-in person belongs in: their own, the staff rooms, their
// shops, and the role-based tracking rooms.
function roomsFor(user, locationIds) {
  const rooms = [`user:${user.id}`];
  if (STAFF_ROLES.includes(user.role)) {
    rooms.push('staff');
    if (user.role === 'owner') {
      rooms.push('owners');
    } else {
      for (const id of locationIds) rooms.push(`loc:${id}`);
    }
  }
  if (user.role === 'delivery_partner') rooms.push(`partner:${user.id}`);
  if (user.role === 'owner' || user.role === 'manager') rooms.push('tracking:managers');
  return rooms;
}

// The same refusals for the first connect and every later re-check.
function refusalFor(user) {
  const refusal = refuseInactive(user);
  if (refusal) return refusal.message;
  return refuseIfExpired(user);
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
  const refusalMsg = refusalFor(user);
  if (refusalMsg) throw refuse(refusalMsg);

  let locs = [];
  if (STAFF_ROLES.includes(user.role) && user.role !== 'owner') {
    locs = (await db.prepare('SELECT location_id FROM user_locations WHERE user_id = ?').all(user.id)).map((l) => l.location_id);
  }
  // Off shift: signed in, but in no room until Start shift (recheckSockets).
  if (isGated(user) && !(await hasLiveSession(db, user.id))) return { user, rooms: [] };
  return { user, rooms: roomsFor(user, locs) };
}

// Rooms this module manages. Any other room (delivery:<id> for a customer
// tracking page) is left alone, except that a helper never keeps one.
function isManagedRoom(room) {
  return /^(user:|loc:|partner:)/.test(room) || room === 'staff' || room === 'owners' || room === 'tracking:managers';
}

// Runs the sign-in checks again for every open socket (or one person's).
// A refused person is disconnected; everyone else gets the rooms they have now
// (none for counter staff, employees and florists who are off shift).
// Returns how many sockets were closed. A database error closes nobody.
async function recheckSockets(userId) {
  if (!ioRef) return 0;
  const sockets = [...ioRef.sockets.sockets.values()].filter((s) => s.user && (userId === undefined || userId === null || Number(s.user.id) === Number(userId)));
  if (sockets.length === 0) return 0;
  const ids = [...new Set(sockets.map((s) => Number(s.user.id)))];
  const marks = ids.map(() => '?').join(',');
  let byId;
  let locsById;
  let onShift;
  try {
    const db = await getDb();
    const users = await db.prepare(`SELECT id, phone, email, name, role, is_active, access_until FROM users WHERE id IN (${marks})`).all(...ids);
    byId = new Map(users.map((u) => [Number(u.id), u]));
    const links = await db.prepare(`SELECT user_id, location_id FROM user_locations WHERE user_id IN (${marks})`).all(...ids);
    locsById = new Map();
    for (const l of links) {
      const k = Number(l.user_id);
      if (!locsById.has(k)) locsById.set(k, []);
      locsById.get(k).push(l.location_id);
    }
    const gated = users.filter(isGated).map((u) => Number(u.id));
    onShift = gated.length ? await liveUserIds(db, gated) : new Set();
  } catch (err) {
    console.error('Live re-check failed, nobody was closed:', err.message);
    return 0;
  }
  let closed = 0;
  for (const socket of sockets) {
    if (!socket.connected) continue; // went away while we read the database
    const user = byId.get(Number(socket.user.id));
    if (refusalFor(user)) {
      socket.disconnect(true);
      closed++;
      continue;
    }
    socket.user.role = user.role;
    const offShift = isGated(user) && !onShift.has(Number(user.id));
    const want = new Set(offShift ? [] : roomsFor(user, locsById.get(Number(user.id)) || []));
    for (const room of [...socket.rooms]) {
      if (room === socket.id) continue;
      if (want.has(room)) continue;
      if (isManagedRoom(room) || ((offShift || user.role === 'helper') && room.startsWith('delivery:'))) socket.leave(room);
    }
    for (const room of want) if (!socket.rooms.has(room)) socket.join(room);
    socket.liveRooms = [...want];
  }
  return closed;
}

// Sends a notification message to these people (event live:notification).
function emitToUsers(userIds, payload) {
  if (!ioRef || !Array.isArray(userIds) || userIds.length === 0) return;
  let target = ioRef;
  for (const id of new Set(userIds)) target = target.to(`user:${id}`);
  target.emit(NOTIFICATION_EVENT, payload);
}

module.exports = { setIo, emitChange, emitToUsers, recheckSockets, socketUserFor, socketErrorMessage, STAFF_ROLES, LIVE_KINDS, EVENT, NOTIFICATION_EVENT };
