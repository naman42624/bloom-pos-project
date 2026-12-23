let cachedTimezone = null;
let cacheExpiry = 0;

/**
 * Get the shop timezone from settings (cached for 5 minutes).
 * Default: 'Asia/Kolkata'
 */
function getTimezone() {
  const now = Date.now();
  if (cachedTimezone && now < cacheExpiry) return cachedTimezone;
  // Required here so the pure helpers below load without a database. Outside
  // the try: a database module that fails to load must crash, not default.
  const { getDb } = require('../config/database');
  try {
    const db = getDb();
    const row = db.prepare("SELECT value FROM settings WHERE key = 'timezone'").get();
    cachedTimezone = (row && row.value) || 'Asia/Kolkata';
  } catch {
    cachedTimezone = 'Asia/Kolkata';
  }
  cacheExpiry = now + 5 * 60 * 1000;
  return cachedTimezone;
}

/**
 * Clear the timezone cache (for testing or manual reset).
 */
function clearTimezoneCache() {
  cachedTimezone = null;
  cacheExpiry = 0;
}

/**
 * Get current date string (YYYY-MM-DD) in shop timezone.
 */
function todayStr(dateObj) {
  const tz = getTimezone();
  const now = (dateObj instanceof Date && !Number.isNaN(dateObj.getTime())) ? dateObj : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return parts; // en-CA gives YYYY-MM-DD format
}

function nowUtc() {
  return new Date().toISOString();
}

function nowLocal() {
  return nowUtc();
}

/**
 * Get current time string (HH:mm:ss) in shop timezone.
 */
function nowTimeStr() {
  const tz = getTimezone();
  const now = new Date();
  const t = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now);
  return t;
}

/**
 * Parse a server datetime string.
 * Enforces UTC for strings without an offset.
 */
function parseServerDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const str = String(value).trim();
  if (!str) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T00:00:00Z`);
  }

  const normalized = str.includes(' ') ? str.replace(' ', 'T') : str;
  const finalStr = (normalized.includes('T') && !/[zZ]$|[+\-]\d{2}:?\d{2}$/.test(normalized)) 
    ? `${normalized}Z` 
    : normalized;

  const d = new Date(finalStr);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Offset (ms) of the shop timezone from UTC at a given instant.
function tzOffsetMs(tz, date) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date)) parts[p.type] = p.value;
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return wall - Math.floor(date.getTime() / 1000) * 1000;
}

// The UTC instant of local midnight at the start of `dateStr` (YYYY-MM-DD).
function localMidnightUtc(dateStr, tz) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - tzOffsetMs(tz, new Date(guess));
  t = guess - tzOffsetMs(tz, new Date(t)); // second pass settles a DST edge
  return new Date(t);
}

const toSqlUtc = (d) => d.toISOString().replace('T', ' ').slice(0, 19);

/**
 * One shop-local day as a UTC range for TIMESTAMP columns (stored as UTC):
 * { start, end } as 'YYYY-MM-DD HH:MM:SS', filter created_at >= start AND < end.
 */
function shopDayRangeUtc(dateStr) {
  const tz = getTimezone();
  const day = dateStr || todayStr();
  const [y, m, d] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return { start: toSqlUtc(localMidnightUtc(day, tz)), end: toSqlUtc(localMidnightUtc(next, tz)) };
}

module.exports = { localMidnightUtc, getTimezone, todayStr, nowUtc, nowLocal, nowTimeStr, clearTimezoneCache, parseServerDate, shopDayRangeUtc };
