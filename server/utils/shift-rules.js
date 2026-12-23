// Shift pass rules: pure functions, no DB.
const crypto = require('crypto');
const net = require('net');
const { localMidnightUtc } = require('./time');

const CODE_WINDOW_MS = 30 * 1000;
const PASS_AFTER_CLOSE_MS = 60 * 60 * 1000;
const WIFI_GRACE_MS = 3 * 60 * 1000;

// The 8 hextets of an IPv6 address already accepted by net.isIPv6.
function expandIpv6(ip) {
  const toHextets = (part) => (part ? part.split(':') : []).flatMap((h) => {
    if (!h.includes('.')) return [parseInt(h, 16)];
    const [a, b, c, d] = h.split('.').map(Number);
    return [a * 256 + b, c * 256 + d];
  });
  const [head, tail] = ip.split('::');
  const left = toHextets(head);
  if (tail === undefined) return left;
  const right = toHextets(tail);
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

// What counts as "the same network": an IPv4 address exactly, an IPv6 /64
// (devices on one Wi-Fi get different addresses inside it).
function networkKey(ip) {
  const address = String(ip || '').trim().split('%')[0];
  if (net.isIPv4(address)) return { address, family: 4 };
  if (!net.isIPv6(address)) return null;
  const h = expandIpv6(address);
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
    return { address: [h[6] >> 8, h[6] & 255, h[7] >> 8, h[7] & 255].join('.'), family: 4 };
  }
  return { address: `${h.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`, family: 6 };
}

function sameNetwork(ipA, ipB) {
  const a = networkKey(ipA);
  const b = networkKey(ipB);
  return !!a && !!b && a.address === b.address;
}

// Must be the same in every server process, so it is never random.
function codeSecret() {
  if (process.env.SHIFT_CODE_SECRET) return process.env.SHIFT_CODE_SECRET;
  if (!process.env.JWT_SECRET) throw new Error('SHIFT_CODE_SECRET or JWT_SECRET is required');
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update('shift-code').digest('hex');
}

const codeWindow = (nowMs) => Math.floor(nowMs / CODE_WINDOW_MS);

function shiftCode(secret, locationId, windowIndex) {
  const mac = crypto.createHmac('sha256', secret).update(`${locationId}:${windowIndex}`).digest();
  return String(mac.readUInt32BE(0) % 1000000).padStart(6, '0');
}

// The previous window is accepted so a code scanned as it rotates still works.
function checkShiftCode(secret, locationId, code, nowMs) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return false;
  const given = Buffer.from(code);
  const now = codeWindow(nowMs);
  return [now, now - 1]
    .map((w) => crypto.timingSafeEqual(given, Buffer.from(shiftCode(secret, locationId, w))))
    .some(Boolean);
}

// Closing time + 1 hour on the shop day the pass started; the next midnight
// when that day has no closing time or it has already gone by.
function passEndsAt(operatingHoursJson, startedAt, tz) {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(startedAt);
  const [y, m, d] = day.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d))
    .toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' }).toLowerCase();

  let close = null;
  try {
    close = /^(\d{1,2}):(\d{2})/.exec(JSON.parse(operatingHoursJson)[weekday].close);
  } catch (_) { /* no usable hours for this day */ }
  if (close) {
    const closeMs = (Number(close[1]) * 60 + Number(close[2])) * 60 * 1000;
    const end = new Date(localMidnightUtc(day, tz).getTime() + closeMs + PASS_AFTER_CLOSE_MS);
    if (end > startedAt) return end;
  }
  const nextDay = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return localMidnightUtc(nextDay, tz);
}

function withinGrace(lastOnsiteAt, nowMs) {
  if (!lastOnsiteAt) return false;
  return nowMs - new Date(lastOnsiteAt).getTime() <= WIFI_GRACE_MS;
}

module.exports = {
  networkKey, sameNetwork, codeSecret, shiftCode, codeWindow, checkShiftCode, passEndsAt, withinGrace,
};
