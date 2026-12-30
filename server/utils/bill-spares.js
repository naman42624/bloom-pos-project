/* Spare bill numbers (bills PR 2, 2026-11-29).
 *
 * When a shop day ends, that day keeps the next N numbers of the shop's bill
 * series free for paper bills written by hand, right after its last bill and
 * before the next day's first one, so the series stays in date order. A day
 * counts if the shop had a sale (any status) or opened a register that day.
 * Only shops that can make bills get spares: type shop, open, with a GSTIN.
 * Other locations' days are marked done with 0, so no backfill later.
 *
 * Reserving runs inside the caller's money transaction (withMoneyTx): first
 * from nextNumber, before it gives out a new bill number, and from a
 * scheduler once a day after 00:30 shop time. The series advisory lock is
 * taken before anything is read, so two shops or two taps never interleave.
 * Days before bill_spares_from get none (no backfill); that setting is set to
 * the first day the server reserves on.
 */
const { todayStr, getTimezone, nowTimeStr, shopDayRangeUtc } = require('./time');

const SERIES_LOCK_NS = 41010;
const DEFAULT_PER_DAY = 3;

async function setting(db, key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row && row.value != null ? String(row.value) : '';
}

function asDay(when) {
  if (typeof when === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(when)) return when;
  return todayStr(when instanceof Date ? when : new Date());
}

// The bill series a shop's bills use (same rule as nextNumber, series 'bill').
async function seriesKeyFor(db, locationId) {
  return (await setting(db, 'invoice_series_mode')) === 'all' ? 'bill:all' : `bill:loc:${locationId}`;
}

function perDay(raw) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_PER_DAY;
  return Math.min(10, Math.max(0, n));
}

// The first shop day that gets spares. Blank means the server has never
// reserved: it becomes today, once.
async function sparesStart(db) {
  const today = todayStr();
  await db.prepare("UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = 'bill_spares_from' AND value = ''").run(today);
  return (await setting(db, 'bill_spares_from')) || today;
}

// A location (alias l) that gets spares and is counted in the summary and
// the reminder: a shop, open, with a GSTIN. An old spare at a shop closed
// since stops nagging.
const SPARE_SHOP_SQL = "COALESCE(l.type, 'shop') = 'shop' AND l.is_active = 1 AND TRIM(COALESCE(l.gst_number, '')) <> ''";

// Empty spares from days before `day` at such shops: { n, oldest, location_id }
// (the shop of the oldest one).
async function openOlderSpares(db, day) {
  const where = `b.status = 'open' AND b.for_date < ? AND ${SPARE_SHOP_SQL}`;
  const r = await db.prepare(`
    SELECT COUNT(*) AS n, to_char(MIN(b.for_date), 'YYYY-MM-DD') AS oldest
    FROM bill_spares b JOIN locations l ON l.id = b.location_id WHERE ${where}
  `).get(day);
  const n = Number(r && r.n) || 0;
  if (!n) return { n: 0, oldest: null, location_id: null };
  const o = await db.prepare(`
    SELECT b.location_id FROM bill_spares b JOIN locations l ON l.id = b.location_id WHERE ${where}
    ORDER BY b.for_date, b.id LIMIT 1
  `).get(day);
  return { n, oldest: r.oldest, location_id: o && o.location_id != null ? Number(o.location_id) : null };
}

// Shop days in [fromDay, beforeDay) with a sale or a register opened, that
// have no spares row yet, by day and then shop.
async function countingDays(db, locationIds, fromDay, beforeDay) {
  const ids = (locationIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length || !(fromDay < beforeDay)) return [];
  const tz = getTimezone();
  const { start } = shopDayRangeUtc(fromDay);
  const { start: end } = shopDayRangeUtc(beforeDay);
  const marks = ids.map(() => '?').join(', ');
  const rows = await db.prepare(`
    SELECT x.location_id, to_char(x.d, 'YYYY-MM-DD') AS for_date FROM (
      SELECT location_id, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date AS d
      FROM sales WHERE location_id IN (${marks}) AND created_at >= ? AND created_at < ?
      UNION
      SELECT location_id, ((opened_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date AS d
      FROM cash_registers WHERE location_id IN (${marks}) AND opened_at >= ? AND opened_at < ?
    ) x
    WHERE NOT EXISTS (SELECT 1 FROM bill_spare_days b WHERE b.location_id = x.location_id AND b.for_date = x.d)
    ORDER BY x.d, x.location_id
  `).all(tz, ...ids, start, end, tz, ...ids, start, end);
  return rows.map((r) => ({ location_id: Number(r.location_id), for_date: r.for_date }));
}

// Reserves every due day before `today` for one shop's series (locationId),
// or for every series (null). Returns how many spares it made.
// Only shops that can make bills (SPARE_SHOP_SQL) get spares. A counting day
// at any other location gets a spares = 0 day row and no numbers, so a shop
// that gets its GSTIN (or is opened again) later starts spares from then,
// never for its past days.
async function reserveDueSpares(db, { locationId = null, today } = {}) {
  if (!db.isMoneyTx) throw new Error('reserveDueSpares must run inside withMoneyTx');
  const { nextNumber } = require('./invoice-number');
  const day = asDay(today);
  const allMode = (await setting(db, 'invoice_series_mode')) === 'all';
  const one = !allMode && locationId != null;
  const scope = await db.prepare(`
    SELECT l.id, CASE WHEN ${SPARE_SHOP_SQL} THEN 1 ELSE 0 END AS can_bill
    FROM locations l${one ? ' WHERE l.id = ?' : ''} ORDER BY l.id
  `).all(...(one ? [Number(locationId)] : []));
  if (!scope.length) return 0;
  const locIds = scope.map((r) => Number(r.id));
  // Billing turned off (utils/billing.js): every day is closed with 0 spares
  const { billingOn } = require('./billing');
  const on = await billingOn(db);
  const canBill = new Set(on ? scope.filter((r) => Number(r.can_bill) === 1).map((r) => Number(r.id)) : []);
  const keys = allMode ? ['bill:all'] : locIds.map((id) => `bill:loc:${id}`).sort();
  for (const key of keys) {
    await db.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(?, hashtext(?))) x').get(SERIES_LOCK_NS, key);
  }

  const from = await sparesStart(db);
  const days = await countingDays(db, locIds, from, day);
  if (!days.length) return 0;
  const n = perDay(await setting(db, 'bill_spares_per_day'));
  let made = 0;
  for (const d of days) {
    if (!canBill.has(d.location_id)) {
      // Marked done with no spares: this day can never get any later
      await db.prepare(`
        INSERT INTO bill_spare_days (location_id, for_date, spares) VALUES (?, ?, 0)
        ON CONFLICT DO NOTHING RETURNING 1 AS ok
      `).run(d.location_id, d.for_date);
      continue;
    }
    for (let i = 0; i < n; i++) {
      const num = await nextNumber(db, d.location_id, 'invoice', d.for_date, { series: 'bill', skipSpares: true });
      await db.prepare(`
        INSERT INTO bill_spares (location_id, series_key, fy, invoice_number, for_date, status)
        VALUES (?, ?, ?, ?, ?, 'open')
      `).run(d.location_id, num.seriesKey, num.fy, num.number, d.for_date);
      made++;
    }
    await db.prepare(`
      INSERT INTO bill_spare_days (location_id, for_date, spares) VALUES (?, ?, ?)
      RETURNING 1 AS ok
    `).run(d.location_id, d.for_date, n);
  }
  return made;
}

const REMINDER_LOCK_NS = 41011;

// The reminder's text for n empty spares, the oldest from day `oldest`
function spareReminderText(n, oldest) {
  return n === 1
    ? `1 spare bill is still empty, from ${dayMon(oldest)}. Fill it or mark it Not used.`
    : `${n} spare bills are still empty, the oldest from ${dayMon(oldest)}. Fill them or mark them Not used.`;
}

// Morning reminder to the active owners when spares of earlier days are still
// empty, at most once a shop day. The day's claim (audit_logs) and the
// notification rows are written in one transaction under an advisory lock:
// two runs at once send one, and a failed notify leaves the day unclaimed
// for the next tick. Pushes go out after the commit. Returns 1 when sent,
// else 0. opts (tests only): ownerIds limits who is told; notify replaces
// the in-transaction notification write.
async function runSpareReminders(db, today = todayStr(), opts = {}) {
  const day = asDay(today);
  if (!(await require('./billing').billingOn(db))) return 0;
  const stat = await openOlderSpares(db, day);
  const n = stat.n;
  if (!n) return 0;
  const only = Array.isArray(opts.ownerIds) ? new Set(opts.ownerIds.map(Number)) : null;
  const msg = { title: 'Spare bills still empty', body: spareReminderText(n, stat.oldest), type: 'bill_spares', data: { screen: 'SpareBills' } };
  const { withMoneyTx } = require('../config/database-async');
  const { insertNotifications, pushToUsers, emitRefresh } = require('../routes/notifications');
  let ids;
  try {
    ids = await withMoneyTx(async (tx) => {
      await tx.prepare('SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(?, 0)) x').get(REMINDER_LOCK_NS);
      const done = await tx.prepare("SELECT 1 AS x FROM audit_logs WHERE entity_type = 'bill_spare_reminder' AND entity_id = 0 AND action = ?").get(day);
      if (done) return null;
      const owners = await tx.prepare("SELECT id FROM users WHERE role = 'owner' AND is_active = 1 ORDER BY id").all();
      const to = owners.map((o) => Number(o.id)).filter((id) => !only || only.has(id));
      await tx.prepare(`
        INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
        VALUES ('bill_spare_reminder', 0, NULL, ?, NULL, ?, CURRENT_TIMESTAMP)
      `).run(day, JSON.stringify({ open_older: n, oldest: stat.oldest, to }));
      if (opts.notify) await opts.notify(tx, to, msg);
      else await insertNotifications(tx, to, msg);
      return to;
    });
  } catch (err) {
    console.error('bill spare reminder not sent:', err.message);
    return 0;
  }
  if (!ids) return 0;
  emitRefresh(ids);
  if (ids.length) await pushToUsers(db, ids, msg);
  return 1;
}

const SPARE_TAKEN_MESSAGE = 'This spare bill was already used. Refresh the list.';

// A shop day as "27 Nov" (shop timezone)
function dayMon(day) {
  const { localMidnightUtc } = require('./time');
  const tz = getTimezone();
  const noon = new Date(localMidnightUtc(asDay(day), tz).getTime() + 12 * 3600 * 1000);
  return new Intl.DateTimeFormat('en-IN', { timeZone: tz, day: 'numeric', month: 'short' }).format(noon);
}

// Gives a sale an open spare's number, dated the spare's day, and marks the
// spare used. The caller holds the sale row lock, then the spare row lock,
// and has checked both. buyer = { name, legalName, gstin, address } (blank
// values leave the sale's own).
async function billFromSpare(db, { sale, spare, userId, buyer = {} }) {
  const { nowLocal } = require('./time');
  const at = nowLocal();
  await db.prepare(`
    UPDATE sales SET
      invoice_number = ?, invoice_fy = ?, bill_date = ?, billed_at = ?, billed_by = ?,
      buyer_gstin = COALESCE(?, buyer_gstin),
      buyer_legal_name = COALESCE(?, buyer_legal_name),
      buyer_address = COALESCE(?, buyer_address),
      customer_name = CASE WHEN COALESCE(customer_name, '') = '' AND ? <> '' THEN ? ELSE customer_name END
    WHERE id = ?
  `).run(spare.invoice_number, spare.fy, spare.for_date, at, userId,
    buyer.gstin || null, buyer.legalName || null, buyer.address || null, buyer.name || '', buyer.name || '', sale.id);
  await db.prepare(`
    UPDATE bill_spares SET status = 'used', sale_id = ?, filled_by = ?, filled_at = ? WHERE id = ?
  `).run(sale.id, userId, at, spare.id);
  return { invoice_number: spare.invoice_number, bill_date: spare.for_date };
}

const SPARE_COLS = "id, location_id, series_key, fy, invoice_number, to_char(for_date, 'YYYY-MM-DD') AS for_date, status, sale_id, note";

// Locks and returns the first open spare of a shop day (by number), or null.
// A spare another call takes meanwhile is skipped.
async function lockFirstOpenSpare(db, locationId, day) {
  const open = await db.prepare(`
    SELECT id FROM bill_spares WHERE location_id = ? AND for_date = ? AND status = 'open' ORDER BY invoice_number
  `).all(locationId, day);
  for (const { id } of open) {
    const row = await db.prepare(`SELECT ${SPARE_COLS} FROM bill_spares WHERE id = ? FOR UPDATE`).get(id);
    if (row && row.status === 'open') return row;
  }
  return null;
}

const RESERVE_AFTER = '00:30';
const REMIND_AFTER = '09:00';

// What a tick at shop time hh:mm does: reserve from 00:30, remind from
// 09:00. "24:xx" (an engine that writes midnight as 24) counts as 00:xx.
function tickPlan(hhmm) {
  const now = String(hhmm).slice(0, 5).replace(/^24/, '00');
  return { reserve: now >= RESERVE_AFTER, remind: now >= REMIND_AFTER };
}

// Once at boot and every 30 minutes (tickPlan). Both steps are safe to
// repeat. Off when DISABLE_BILL_SPARES_SCHEDULER=1 (test servers).
function scheduleBillSpares(getDb) {
  if (process.env.DISABLE_BILL_SPARES_SCHEDULER === '1') return null;
  const { withMoneyTx } = require('../config/database-async');
  const tick = async () => {
    const plan = tickPlan(nowTimeStr());
    if (!plan.reserve) return;
    try {
      await withMoneyTx((tx) => reserveDueSpares(tx));
    } catch (err) { console.error('bill spares failed:', err.message); }
    if (!plan.remind) return;
    try {
      await runSpareReminders(await getDb());
    } catch (err) { console.error('bill spare reminders failed:', err.message); }
  };
  tick();
  return setInterval(tick, 30 * 60 * 1000);
}

module.exports = {
  seriesKeyFor, sparesStart, countingDays, reserveDueSpares, runSpareReminders, scheduleBillSpares, openOlderSpares, SPARE_SHOP_SQL,
  dayMon, billFromSpare, lockFirstOpenSpare, spareReminderText, tickPlan, SPARE_COLS, SPARE_TAKEN_MESSAGE, SERIES_LOCK_NS,
};
