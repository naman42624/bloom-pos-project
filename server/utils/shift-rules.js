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

// Loopback and private-range addresses (127/8, 10/8, 172.16/12, 192.168/16,
// ::1, fc00::/7, fe80::/10). Behind a proxy that does not pass the real
// client address, every request looks like one of these.
function isPrivateAddress(ip) {
  const key = networkKey(ip);
  if (!key) return false;
  if (key.family === 4) {
    const [a, b] = key.address.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const first = parseInt(key.address.split(':')[0], 16);
  const loopback = key.address === '0:0:0:0::/64';
  return loopback || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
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

const DAY_MS = 24 * 60 * 60 * 1000;
const minutesOf = (hm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const shiftDay = (dayStr, n) => {
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const weekdayOf = (dayStr) => {
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d))
    .toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' }).toLowerCase();
};

// Closing time + 1 hour on the shop day the pass started; the next midnight
// when that day has no closing time or it has already gone by. A closing
// time at or before the opening time is after midnight (open 10:00, close
// 01:00), so a pass started after midnight still belongs to last night.
function passEndsAt(operatingHoursJson, startedAt, tz) {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(startedAt);
  let hours = null;
  try { hours = JSON.parse(operatingHoursJson); } catch (_) { /* no usable hours */ }

  const endFor = (dayStr) => {
    const h = hours && typeof hours === 'object' ? hours[weekdayOf(dayStr)] : null;
    const close = h ? minutesOf(h.close) : null;
    if (close === null) return null;
    const open = minutesOf(h.open);
    const afterMidnight = open !== null && close <= open ? DAY_MS : 0;
    return new Date(localMidnightUtc(dayStr, tz).getTime() + close * 60000 + afterMidnight + PASS_AFTER_CLOSE_MS);
  };

  for (const end of [endFor(shiftDay(day, -1)), endFor(day)]) {
    if (end && end > startedAt) return end;
  }
  return localMidnightUtc(shiftDay(day, 1), tz);
}

function withinGrace(lastOnsiteAt, nowMs) {
  if (!lastOnsiteAt) return false;
  return nowMs - new Date(lastOnsiteAt).getTime() <= WIFI_GRACE_MS;
}

module.exports = {
  networkKey, sameNetwork, isPrivateAddress, codeSecret, shiftCode, codeWindow, checkShiftCode, passEndsAt, withinGrace,
};
