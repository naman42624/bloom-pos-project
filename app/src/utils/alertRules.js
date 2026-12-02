// Pure rules for urgent alerts (the banner and the chime). No React in here.
import { parseServerDate } from './datetime';

// Same list as the server's ALERT_ROLES. Nobody else sees a banner.
export const ALERT_ROLES = ['owner', 'manager', 'employee', 'counter_staff', 'delivery_partner'];

export const MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const CHIME_EVERY_MS = 30 * 1000;
export const CHIME_TIMES = 4; // on arrival, then 3 more
const ARRIVAL_GAP_MS = 2 * 1000; // several arriving together make one sound
const REPEAT_GAP_MS = 15 * 1000; // a repeat this soon after another sound is skipped
// Found at sign-in: older than this, it is shown without a sound.
export const FRESH_MS = 2 * 60 * 1000;

// A notification's data is an object on the socket and a JSON string in API
// rows. Always returns a plain object.
export function parseData(value) {
  let v = value;
  for (let i = 0; i < 2 && typeof v === 'string'; i += 1) {
    try { v = JSON.parse(v); } catch { return {}; }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

export function alertKeyOf(n) {
  return n.alert_key || `id:${n.id}`;
}

function same(a, b) {
  return Number(a.id) === Number(b.id) || alertKeyOf(a) === alertKeyOf(b);
}

function clean(n) {
  return {
    id: Number(n.id), title: n.title || '', body: n.body || '', data: parseData(n.data),
    alert_key: n.alert_key || null, created_at: n.created_at,
  };
}

// Newest first. The same alert again (same id or same key) changes nothing.
export function addAlert(list, n) {
  if (!n || !n.id || n.priority !== 'urgent') return list;
  const item = clean(n);
  if (list.some((a) => same(a, item))) return list;
  return [item, ...list];
}

export function clearKey(list, key) {
  const next = list.filter((a) => alertKeyOf(a) !== key);
  return next.length === list.length ? list : next;
}

function ageMs(n, now) {
  const d = parseServerDate(n.created_at);
  return d ? now - d.getTime() : Infinity;
}

// The server's answer is the truth: unread urgent rows from the last 2 hours.
export function fromServer(rows, now) {
  const out = [];
  for (const n of Array.isArray(rows) ? rows : []) {
    if (n.priority !== 'urgent' || Number(n.is_read) === 1 || ageMs(n, now) > MAX_AGE_MS) continue;
    const item = clean(n);
    if (!out.some((a) => same(a, item))) out.push(item);
  }
  return out;
}

export function isFresh(n, now) {
  return ageMs(n, now) <= FRESH_MS;
}

function countTitle(list) {
  const orders = list.every((a) => String(a.alert_key || '').startsWith('new_order:'));
  return `${list.length} ${orders ? 'new orders' : 'alerts'}`;
}

export function bannerText(list) {
  if (list.length === 0) return null;
  if (list.length === 1) return { many: false, title: list[0].title, body: list[0].body, open: 'Open', seen: 'Seen' };
  return { many: true, title: countTitle(list), body: '', open: 'Open list', seen: 'Seen all' };
}

// Lock screen: no order or customer details.
export function lockedText(list) {
  if (list.length === 0) return '';
  if (list.length === 1) return `${list[0].title} — enter your PIN to see it`;
  return `${countTitle(list)} — enter your PIN to see them`;
}

// ─── Chime ─────────────────────────────────────────────────
// state: { rings: { [alert key]: { start, count } }, lastPlay }

export const NO_CHIME = { rings: {}, lastPlay: null };

// Starts the count for alerts not counted yet. quiet: known, never sounds.
export function startRings(state, keys, now, quiet = false) {
  const rings = { ...state.rings };
  for (const k of keys) if (!rings[k]) rings[k] = { start: now, count: quiet ? CHIME_TIMES : 0 };
  return { ...state, rings };
}

// heard: { [alert key]: when the phone's own push sound played }. That was the
// alert's first ring, once it is on the list. Used once, forgotten in 2 minutes.
export function ringHeard(state, keys, heard, now) {
  const left = {};
  const rings = { ...state.rings };
  let { lastPlay } = state;
  let used = false;
  for (const [key, at] of Object.entries(heard)) {
    if (now - at > FRESH_MS) continue;
    if (!keys.includes(key)) { left[key] = at; continue; }
    if (rings[key]) continue;
    rings[key] = { start: at, count: 1 };
    lastPlay = Math.max(lastPlay ?? at, at);
    used = true;
  }
  return { state: used ? { rings, lastPlay } : state, heard: left };
}

// Forgets alerts that are no longer on the list.
export function keepRings(state, keys) {
  const rings = {};
  for (const k of keys) if (state.rings[k]) rings[k] = state.rings[k];
  return { ...state, rings };
}

// Should it sound now, and when to ask again (null = never).
export function chimePlan(state, now) {
  const rings = {};
  let arrived = false;
  let repeat = false;
  let nextAt = null;
  for (const [k, r] of Object.entries(state.rings)) {
    // Every slot that has passed is used up, so a sleeping tab plays once.
    const passed = Math.min(CHIME_TIMES, Math.floor((now - r.start) / CHIME_EVERY_MS) + 1);
    if (passed > r.count) {
      if (r.count === 0) arrived = true; else repeat = true;
    }
    const count = Math.max(r.count, passed);
    rings[k] = { start: r.start, count };
    if (count < CHIME_TIMES) {
      const at = r.start + count * CHIME_EVERY_MS;
      nextAt = nextAt === null ? at : Math.min(nextAt, at);
    }
  }
  const quietFor = state.lastPlay === null ? Infinity : now - state.lastPlay;
  const play = (arrived && quietFor >= ARRIVAL_GAP_MS) || (repeat && quietFor >= REPEAT_GAP_MS);
  return { play, nextAt, state: { rings, lastPlay: play ? now : state.lastPlay } };
}
