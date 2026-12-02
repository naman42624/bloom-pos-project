// Phone push through Expo, done properly: batches, tickets, receipts.
// Nothing here throws: a push that cannot be sent is logged and dropped.
const { getDb } = require('../config/database-async');

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const SEND_BATCH = 100;
const RECEIPT_BATCH = 1000;
const RECEIPT_DELAY_MS = 15 * 60 * 1000;
const EXPO_TOKEN = /^Expo(nent)?PushToken\[.+\]$/;

const isExpoToken = (t) => typeof t === 'string' && EXPO_TOKEN.test(t);

// Text from Expo that is safe to log: short, and never a push token.
const safeText = (v) => (typeof v === 'string' ? v : '').replace(/Expo(nent)?PushToken(\[[^\]\s]*\]?)?/g, '[token]').slice(0, 200);

// Asks Expo; returns { status, json } (json is null when the answer was not
// JSON, already logged), or null when the call itself failed (logged too).
async function post(url, payload) {
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('push: Expo call failed:', safeText(err.message));
    return null;
  }
  try {
    const json = await resp.json();
    if (json && typeof json === 'object') return { status: resp.status, json };
  } catch { /* logged below */ }
  console.error(`push: Expo's answer was not JSON (HTTP ${resp.status})`);
  return { status: resp.status, json: null };
}

const firstError = (json) => (Array.isArray(json.errors) && json.errors[0] && typeof json.errors[0] === 'object' ? json.errors[0] : {});

function logRefused(what, { status, json }) {
  const e = firstError(json);
  console.error(`push: Expo refused the ${what} (HTTP ${status}) ${safeText(e.code) || safeText(e.message) || 'no reason given'}`);
}

async function dropToken(token) {
  try {
    await (await getDb()).prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
  } catch (err) {
    console.error('push: could not remove a dead token:', err.message);
  }
}

// Receipts for tickets that were accepted. A phone that has gone away shows up
// here, not in the ticket. Other errors are logged once per kind, never retried.
async function checkReceipts(pending) {
  for (let i = 0; i < pending.length; i += RECEIPT_BATCH) {
    const batch = pending.slice(i, i + RECEIPT_BATCH);
    const answer = await post(RECEIPTS_URL, { ids: batch.map((p) => p.id) });
    if (!answer || !answer.json) continue;
    const receipts = answer.json.data && typeof answer.json.data === 'object' ? answer.json.data : null;
    if (!receipts) { logRefused('receipts request', answer); continue; }
    const seen = new Set();
    for (const p of batch) {
      const r = receipts[p.id];
      if (!r || r.status !== 'error') continue;
      const code = r.details && r.details.error;
      if (code === 'DeviceNotRegistered') await dropToken(p.token);
      else if (!seen.has(code || r.message)) { seen.add(code || r.message); console.error(`push: receipt error ${safeText(code)} ${safeText(r.message)}`.trim()); }
    }
  }
}

function toExpo(m) {
  const urgent = m.priority === 'urgent';
  const msg = {
    to: m.to,
    title: m.title,
    body: m.body,
    sound: 'default',
    data: { ...(m.data || {}), notificationId: m.notificationId ?? null, toUserId: m.toUserId ?? null, alert_key: m.alertKey ?? null, priority: urgent ? 'urgent' : 'normal' },
  };
  if (urgent) { msg.channelId = 'urgent'; msg.priority = 'high'; }
  return msg;
}

// Expo's { "@account/project": [tokens] } as a list of batches, one per
// project. Null when the details are not in that shape.
function byProject(batch, details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const lists = Object.values(details);
  if (lists.length === 0 || !lists.every((l) => Array.isArray(l) && l.every((t) => typeof t === 'string'))) return null;
  const groupOf = new Map();
  lists.forEach((l, i) => l.forEach((t) => { if (!groupOf.has(t)) groupOf.set(t, i); }));
  const groups = lists.map((_, i) => batch.filter((m) => groupOf.get(m.to) === i)).filter((g) => g.length > 0);
  return { groups, lost: batch.filter((m) => !groupOf.has(m.to)).length };
}

// One request. Returns the accepted tickets as [{ id, token }]. When phones of
// several Expo projects are mixed, each project is sent on its own, once.
async function sendBatch(batch, maySplit = true) {
  const answer = await post(SEND_URL, batch.map(toExpo));
  if (!answer || !answer.json) return [];
  const pending = [];
  const tickets = Array.isArray(answer.json.data) ? answer.json.data : null;
  if (!tickets) {
    logRefused('send request', answer);
    const e = firstError(answer.json);
    if (!maySplit || e.code !== 'PUSH_TOO_MANY_EXPERIENCE_IDS') return pending;
    const split = byProject(batch, e.details);
    if (!split) { console.error('push: Expo did not say which project each phone belongs to; nothing resent'); return pending; }
    if (split.lost > 0) console.error(`push: ${split.lost} message(s) not sent, no project given for the phone`);
    for (const group of split.groups) pending.push(...await sendBatch(group, false));
    return pending;
  }
  const seen = new Set();
  for (let j = 0; j < tickets.length && j < batch.length; j++) {
    const t = tickets[j];
    if (!t) continue;
    if (t.status === 'ok' && t.id) pending.push({ id: t.id, token: batch[j].to });
    else if (t.status === 'error') {
      const code = t.details && t.details.error;
      if (code === 'DeviceNotRegistered') await dropToken(batch[j].to);
      else if (!seen.has(code || t.message)) { seen.add(code || t.message); console.error(`push: ticket error ${safeText(code)} ${safeText(t.message)}`.trim()); }
    }
  }
  return pending;
}

/**
 * Sends messages to phones. Does nothing when DISABLE_PUSH=1.
 * @param {Object[]} messages - { to, title, body, data, priority: 'urgent'|'normal', notificationId, toUserId, alertKey }
 */
async function sendPush(messages) {
  if (process.env.DISABLE_PUSH === '1') return;
  try {
    const wanted = (messages || []).filter((m) => m && isExpoToken(m.to));
    const pending = [];
    for (let i = 0; i < wanted.length; i += SEND_BATCH) {
      pending.push(...await sendBatch(wanted.slice(i, i + SEND_BATCH)));
    }
    if (pending.length > 0) {
      const delay = Number(process.env.PUSH_RECEIPT_DELAY_MS) || RECEIPT_DELAY_MS;
      setTimeout(() => { checkReceipts(pending).catch((err) => console.error('push: receipts failed:', err.message)); }, delay).unref();
    }
  } catch (err) {
    console.error('push error:', err.message);
  }
}

module.exports = { sendPush, isExpoToken };
