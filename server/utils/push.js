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

// Asks Expo; returns the parsed answer, or null when the call failed or the
// answer was not JSON.
async function post(url, payload) {
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await resp.json();
    return json && typeof json === 'object' ? json : null;
  } catch (err) {
    console.error('push: Expo call failed:', err.message);
    return null;
  }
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
    const receipts = answer && answer.data && typeof answer.data === 'object' ? answer.data : null;
    if (!receipts) continue;
    const seen = new Set();
    for (const p of batch) {
      const r = receipts[p.id];
      if (!r || r.status !== 'error') continue;
      const code = r.details && r.details.error;
      if (code === 'DeviceNotRegistered') await dropToken(p.token);
      else if (!seen.has(code || r.message)) { seen.add(code || r.message); console.error(`push: receipt error ${code || ''} ${r.message || ''}`.trim()); }
    }
  }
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
      const batch = wanted.slice(i, i + SEND_BATCH);
      const body = batch.map((m) => {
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
      });
      const answer = await post(SEND_URL, body);
      const tickets = answer && Array.isArray(answer.data) ? answer.data : null;
      if (!tickets) continue;
      const seen = new Set();
      for (let j = 0; j < tickets.length && j < batch.length; j++) {
        const t = tickets[j];
        if (!t) continue;
        if (t.status === 'ok' && t.id) pending.push({ id: t.id, token: batch[j].to });
        else if (t.status === 'error') {
          const code = t.details && t.details.error;
          if (code === 'DeviceNotRegistered') await dropToken(batch[j].to);
          else if (!seen.has(code || t.message)) { seen.add(code || t.message); console.error(`push: ticket error ${code || ''} ${t.message || ''}`.trim()); }
        }
      }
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
