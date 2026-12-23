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
