/* Locked bill months (bills PR 2, 2026-11-30).
 *
 * Once the owner has filed a month's bills, the month can be locked for one
 * shop or for all shops (bill_locks.location_id NULL). While it is locked
 * no bill dated that month is made, moved or changed: links, take-backs,
 * Not used, paper bills, buyer edits, Generate bill, and a refund's credit
 * note (dated today). Each caller checks inside its own money transaction,
 * before any write, and lets the 409 roll that transaction back.
 */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function monthOf(day) {
  const m = String(day || '').slice(0, 7);
  if (!MONTH_RE.test(m)) throw new Error(`bill-locks: not a day: ${day}`);
  return m;
}

// "2026-11" -> "November 2026"
function monthName(month) {
  const [, y, m] = MONTH_RE.exec(month);
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

// The first day of the month and of the month after, for a for_date range
function monthRange(month) {
  const [, y, m] = MONTH_RE.exec(month);
  const yy = Number(y); const mm = Number(m);
  const next = mm === 12 ? `${yy + 1}-01` : `${yy}-${String(mm + 1).padStart(2, '0')}`;
  return { from: `${month}-01`, before: `${next}-01` };
}

const lockedMessage = (month) => `${monthName(month)} is locked. Unlock it in Spare bills to change it.`;
const openSparesMessage = (n, month) => (n === 1
  ? `1 spare bill in ${monthName(month)} is still empty. It will be marked Not used.`
  : `${n} spare bills in ${monthName(month)} are still empty. They will be marked Not used.`);

// True when the month holding `day` (YYYY-MM-DD) is locked for that shop,
// by a lock on the shop or on all shops.
async function monthLocked(db, locationId, day) {
  const row = await db.prepare(`
    SELECT 1 AS ok FROM bill_locks WHERE month = ? AND (location_id = ? OR location_id IS NULL) LIMIT 1
  `).get(monthOf(day), Number(locationId));
  return !!row;
}

// Throws a 409 with the exact copy when that month is locked.
async function assertMonthOpen(db, locationId, day) {
  if (!(await monthLocked(db, locationId, day))) return;
  const e = new Error(lockedMessage(monthOf(day)));
  e.statusCode = 409;
  e.code = 'MONTH_LOCKED';
  e.monthLocked = true;
  throw e;
}

module.exports = { monthLocked, assertMonthOpen, monthName, monthRange, monthOf, lockedMessage, openSparesMessage, MONTH_RE };
