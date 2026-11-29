// Where a rider stands on bike meter readings for clocking in and out (plan
// 2026-11-28-rider-km-place). Async DB layer only.
// read_at is a shop-local wall clock; attendance clock_in/clock_out are UTC.
const { fmtLocal } = require('./rider-km-data');
const { parseServerDate, todayStr } = require('./time');

async function kmRequired(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'rider_km_required'").get();
  return !!row && String(row.value) === '1';
}

// required: the owner switched the block on.
// arrive: the latest Arriving reading after the later of today 00:00 and the
// last clock-out. hasLeave: a Going home reading after that arrive.
async function riderKmState(db, userId) {
  const today = todayStr();
  const required = await kmRequired(db);
  let bound = `${today} 00:00:00`;
  const out = await db.prepare(`
    SELECT to_char(MAX(clock_out), 'YYYY-MM-DD HH24:MI:SS') AS t
    FROM attendance WHERE user_id = ? AND clock_out IS NOT NULL
  `).get(userId);
  const outAt = out && out.t ? parseServerDate(out.t) : null;
  if (outAt) {
    const local = fmtLocal(outAt);
    if (local > bound) bound = local;
  }
  const arrive = await db.prepare(`
    SELECT id, kind, meter, to_char(read_at, 'YYYY-MM-DD HH24:MI:SS') AS read_at
    FROM rider_km_readings
    WHERE user_id = ? AND removed_at IS NULL AND kind = 'arrive' AND read_at > CAST(? AS timestamp)
    ORDER BY read_at DESC, id DESC LIMIT 1
  `).get(userId, bound);
  // Same-second readings are ordered by id, as the km chain orders them.
  const leave = arrive ? await db.prepare(`
    SELECT 1 AS ok FROM rider_km_readings
    WHERE user_id = ? AND removed_at IS NULL AND kind = 'leave'
      AND (read_at > CAST(? AS timestamp) OR (read_at = CAST(? AS timestamp) AND id > ?))
    LIMIT 1
  `).get(userId, arrive.read_at, arrive.read_at, arrive.id) : null;
  const open = await db.prepare('SELECT 1 AS ok FROM attendance WHERE user_id = ? AND date = ? AND clock_out IS NULL LIMIT 1').get(userId, today);
  return {
    required,
    clockedIn: !!open,
    hasArrive: !!arrive,
    hasLeave: !!leave,
    arrive: arrive ? { id: Number(arrive.id), kind: arrive.kind, meter: arrive.meter == null ? null : Number(arrive.meter), read_at: arrive.read_at } : null,
  };
}

const KM_COPY = {
  arriveIn: 'Add your bike meter reading first. Tap Clock In again to take the photo.',
  arriveOut: 'Your Arriving bike meter reading is missing. Tap Add km reading at the top, or ask the counter to add it.',
  leaveOut: 'Add your Going home bike meter reading first. Tap Clock Out again to take the photo.',
};

// What stops a rider clocking themself in or out: null, or { code, message }.
async function riderKmBlock(db, userId, action) {
  const s = await riderKmState(db, userId);
  if (!s.required) return null;
  if (action === 'clock_in') {
    return s.hasArrive ? null : { code: 'KM_ARRIVE_NEEDED', message: KM_COPY.arriveIn };
  }
  if (action === 'clock_out') {
    if (!s.hasArrive) return { code: 'KM_ARRIVE_NEEDED', message: KM_COPY.arriveOut };
    if (!s.hasLeave) return { code: 'KM_LEAVE_NEEDED', message: KM_COPY.leaveOut };
    return null;
  }
  return null;
}

module.exports = { riderKmState, kmRequired, riderKmBlock };
