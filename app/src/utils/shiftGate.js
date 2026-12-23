// Shift pass rules for the app (spec 2026-12-23 §4.3, §4.6). Pure: no React,
// no native modules, so plain node can test it (scripts/test-shift-gate.js).

// Exact copy (spec §4.6). Do not reword.
export const OFF_SHIFT_TITLE = "You're not on shift.";
export const OFF_SHIFT_BODY = 'Sales, orders and photos open at the shop. Tap Start shift and scan the code on the counter screen.';
export const OFF_WIFI_TITLE = 'Connect to the shop Wi-Fi to keep working.';
export const OFF_WIFI_VPN_HINT = 'Using a VPN or iCloud Private Relay? Turn it off.';
export const OFF_WIFI_MANAGER_HINT = 'Ask the manager to check Settings → Shift pass.';

export const WIFI_TRIES_BEFORE_MANAGER_HINT = 2;

// Which card a failed request asks for: the server gate answers
// 403 { code: 'OFF_SHIFT' | 'OFF_WIFI' }.
export function shiftCardFor(error) {
  if (!error || Number(error.status) !== 403) return null;
  if (error.code === 'OFF_SHIFT') return 'off_shift';
  if (error.code === 'OFF_WIFI') return 'off_wifi';
  return null;
}

// Which card GET /shift/status asks for.
export function cardForStatus(status) {
  const state = status && status.state;
  if (state === 'off') return 'off_shift';
  if (state === 'off_wifi') return 'off_wifi';
  return null;
}

// The counter screen's QR: "petal-shift:<location id>:<6 digits>".
const SHIFT_QR = /^petal-shift:([1-9]\d{0,8}):(\d{6})$/;

export function parseShiftQr(text) {
  if (typeof text !== 'string') return null;
  const m = SHIFT_QR.exec(text.trim());
  if (!m) return null;
  return { locationId: Number(m[1]), code: m[2] };
}

// The "Type the code" box: digits only, at most 6.
export function cleanTypedCode(text) {
  return String(text == null ? '' : text).replace(/\D/g, '').slice(0, 6);
}

// "Your shift ended at 10:00 PM." on the Off shift card, from GET
// /shift/status's ended_reason / ended_at. Not after a log out or a new scan.
const ENDED_REASONS_SHOWN = ['closing', 'clock_out', 'ended_by_manager'];

export function shiftEndedLine(status, formatTime) {
  if (!status || !status.ended_at || !ENDED_REASONS_SHOWN.includes(status.ended_reason)) return null;
  const time = formatTime(status.ended_at);
  return time ? `Your shift ended at ${time}.` : null;
}

export function showWifiManagerHint(failedTries) {
  return Number(failedTries) >= WIFI_TRIES_BEFORE_MANAGER_HINT;
}

// ─── Shop device, Start shift code, Shift pass settings (Task 9) ─────────

// Exact copy (plan Task 9). Do not reword.
export const NEED_SHOP_DEVICE = "Approve the counter computer as a shop device first, or staff can't start a shift.";
export const WIFI_CHECK_OFF_NOTE = 'If this is off, anyone with a started shift can work from anywhere until closing.';

export const CODE_REFRESH_MS = 5000;
export const SHOP_PING_MS = 5 * 60 * 1000;

// Signed in on a shop device: ping at once when the key first shows up (a
// device approved while the app was open), then every SHOP_PING_MS.
export function shouldShopPing({ hasKey, hadKey, lastPingAt, now }) {
  if (!hasKey) return false;
  return !hadKey || now - (lastPingAt || 0) >= SHOP_PING_MS;
}

// "Shift pass required" may be turned on only when the shop has a shop device.
export function hasShopDeviceFor(devices, locationId) {
  if (!locationId || !Array.isArray(devices)) return false;
  return devices.some((d) => d && Number(d.location_id) === Number(locationId));
}

// "123 456": easier to read from across the counter.
export function formatShiftCode(code) {
  const s = String(code == null ? '' : code);
  return /^\d{6}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
}

// Seconds the code on screen has left, counted down locally between fetches.
export function secondsLeftNow(secondsLeft, fetchedAtMs, nowMs) {
  const left = Number(secondsLeft);
  if (!Number.isFinite(left)) return 0;
  const gone = Math.floor(Math.max(0, Number(nowMs) - Number(fetchedAtMs)) / 1000);
  return Math.max(0, Math.min(30, left - gone));
}

export function secondsLeftLabel(seconds) {
  const n = Math.max(0, Math.floor(Number(seconds) || 0));
  return n === 1 ? 'New code in 1 second' : `New code in ${n} seconds`;
}

// What the code tile says when it can't get a code.
export function shiftCodeProblem(error) {
  const status = error && Number(error.status);
  if (status === 401) return 'This device is no longer a shop device. Ask the owner or manager to approve it again in Settings → Shift pass.';
  if (status === 0) return "Can't reach the shop server. Check the internet.";
  return (error && error.message) || "Couldn't get the code. It will try again by itself.";
}

// "2 Jan, 9:41 am" style; formatTime is passed in (time zone lives in the app).
export function lastSeenLabel(iso, formatTime) {
  if (!iso) return 'Not seen yet';
  const t = formatTime(iso);
  return t ? `Last seen ${t}` : 'Not seen yet';
}
