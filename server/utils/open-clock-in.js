// The person's open clock-in: not clocked out and started in the last 24
// hours, so a late night past midnight still counts as the same shift. One
// rule for the gallery (clocked in to see it) and Start shift (reuse it
// rather than clock in twice).
const OPEN_CLOCK_IN_HOURS = 24;

// Returns { id } of the newest open clock-in, or null.
async function openClockIn(db, userId) {
  if (!userId) return null;
  // clock_in is stored as UTC wall time (attendance.js insertClockIn, nowLocal()).
  const since = new Date(Date.now() - OPEN_CLOCK_IN_HOURS * 60 * 60 * 1000).toISOString();
  const row = await db.prepare(`
    SELECT id FROM attendance
    WHERE user_id = ? AND clock_out IS NULL AND clock_in > CAST(? AS timestamp)
    ORDER BY id DESC LIMIT 1
  `).get(userId, since);
  return row || null;
}

module.exports = { OPEN_CLOCK_IN_HOURS, openClockIn };
