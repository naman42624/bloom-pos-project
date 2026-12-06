// Yearly reminders from old slips, occasion sales and customer birthdays.
// The top half is pure (no DB, no clock: today is passed in). The bottom half loads data.
const { OCCASIONS, occasionByKey, isYearly, festivalDate } = require('./occasions');
const { cleanName } = require('./customer-names');
const { phoneKey, splitPhones } = require('./phone-key');
const { getTimezone } = require('./time');
const { DEFAULT_TEMPLATES } = require('./reminder-messages');

const pad = (n) => String(n).padStart(2, '0');
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const dayNum = (s) => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); };
const addDays = (s, n) => new Date((dayNum(s) + n) * 86400000).toISOString().slice(0, 10);

function nextOccurrence(mmdd, today) {
  const [m, d] = mmdd.split('-').map(Number);
  const on = (y) => (m === 2 && d === 29 && !isLeap(y) ? `${y}-02-28` : `${y}-${pad(m)}-${pad(d)}`);
  const y = Number(today.slice(0, 4));
  const c = on(y);
  return c >= today ? c : on(y + 1);
}

function reminderKey(e) {
  let sender = e.sender_customer_id ? `c:${e.sender_customer_id}` : `n:${cleanName(e.sender_name)}`;
  // An anonymous sale (no customer, no name) is its own card, never merged.
  if (!e.sender_customer_id && !cleanName(e.sender_name) && e.sale_id) sender = `sale:${e.sale_id}`;
  let receiver = '-';
  if (e.receiver_customer_id && e.receiver_customer_id !== e.sender_customer_id) receiver = `c:${e.receiver_customer_id}`;
  else if (!e.receiver_customer_id && cleanName(e.receiver_name)) receiver = `n:${cleanName(e.receiver_name)}`;
  const o = occasionByKey(e.occasion);
  let when = o && o.kind === 'festival' ? 'fest' : String(e.date || '').slice(5, 10);
  if (when === '02-29') when = '02-28';
  return `${sender}|${receiver}|${e.occasion}|${when}`;
}

function buildReminders(events, { today, windowDays, leadDays, festivalDates, actions, ordersBySender }) {
  const thisYear = Number(today.slice(0, 4));
  const missing = new Set();
  const missingYears = {};
  const groups = new Map();
  for (const e of events || []) {
    const o = occasionByKey(e.occasion);
    if (!o || !e.date) continue;
    const yearly = isYearly(e.occasion, e.occasion_yearly);
    if (!yearly && o.kind !== 'festival') continue;
    const sameCust = e.sender_customer_id && e.sender_customer_id === e.receiver_customer_id;
    const receiverPhone = sameCust ? '' : (e.receiver_phone || '');
    if (!e.sender_phone && !receiverPhone) continue;
    let date;
    if (o.kind === 'festival') {
      date = festivalDate(e.occasion, thisYear, festivalDates);
      if (!date) { missing.add(e.occasion); missingYears[e.occasion] = thisYear; continue; }
      if (date < today) {
        date = festivalDate(e.occasion, thisYear + 1, festivalDates);
        if (!date) {
          // Next year can only matter when 1 Jan is inside the window.
          if (dayNum(`${thisYear + 1}-01-01`) - dayNum(today) <= Math.max(windowDays, leadDays)) { missing.add(e.occasion); missingYears[e.occasion] = thisYear + 1; }
          continue;
        }
      }
    } else {
      date = nextOccurrence(e.date.slice(5, 10), today);
    }
    const key = reminderKey(e);
    let g = groups.get(key);
    if (!g) { g = { key, date, events: [] }; groups.set(key, g); }
    g.events.push({ ...e, receiver_phone: receiverPhone });
  }

  const acts = actions || [];
  const maxDays = Math.max(windowDays, leadDays);
  const items = [];
  for (const g of groups.values()) {
    const days_away = dayNum(g.date) - dayNum(today);
    if (days_away < 0 || days_away > maxDays) continue;
    const year = Number(g.date.slice(0, 4));
    const mine = acts.filter((a) => a.reminder_key === g.key);
    if (mine.some((a) => a.action === 'never')) continue;
    const thisYr = mine.filter((a) => Number(a.year) === year).map((a) => a.action);
    if (thisYr.includes('ordered') || thisYr.includes('skip')) continue;
    const evs = g.events.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // newest first
    const latest = evs[0];
    const firstOf = (f) => { const x = evs.find((v) => v[f]); return x ? x[f] : ''; };
    const senderPhone = firstOf('sender_phone');
    const receiverPhone = firstOf('receiver_phone');
    const done = { messaged_sender: thisYr.includes('messaged_sender'), wished_receiver: thisYr.includes('wished_receiver') };
    if ((done.messaged_sender || !senderPhone) && (done.wished_receiver || !receiverPhone)) continue;
    const sid = latest.sender_customer_id;
    if (sid && ordersBySender && ordersBySender[sid]) {
      const from = addDays(g.date, -leadDays);
      if (ordersBySender[sid].some((d) => d >= from && d <= g.date)) continue;
    }
    const times = [];
    for (const v of evs) if (!v.year_unknown && !v.from_profile && !times.includes(v.date)) times.push(v.date);
    const withAmount = evs.find((v) => v.amount != null && !v.from_profile);
    items.push({
      key: g.key, year, date: g.date, days_away, occasion: latest.occasion, occasion_label: latest.occasion_label || null,
      sender: { customer_id: sid || null, name: latest.sender_name || '', phone: senderPhone },
      receiver: { customer_id: latest.receiver_customer_id && latest.receiver_customer_id !== sid ? latest.receiver_customer_id : null,
        name: latest.receiver_name || '', phone: receiverPhone, relation: firstOf('relation') || null },
      times, last_amount: withAmount ? Number(withAmount.amount) : null, done,
    });
  }
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.sender.name.localeCompare(b.sender.name)));
  return { items, missing_festivals: [...missing], missing_years: missingYears };
}

// ---------- DB part ----------
const ORDER_RULE = "status <> 'cancelled' AND undone_at IS NULL AND entry_mode IS DISTINCT FROM 'close_topup'";
const dateStr = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);

async function loadReminderEvents(db) {
  const events = [];
  const slips = await db.prepare(`SELECT s.*, su.phone AS su_phone, ru.phone AS ru_phone
    FROM customer_slips s
    LEFT JOIN users su ON su.id = s.sender_customer_id AND su.role = 'customer'
    LEFT JOIN users ru ON ru.id = s.receiver_customer_id AND ru.role = 'customer'
    WHERE s.slip_date IS NOT NULL AND s.occasion IS NOT NULL`).all();
  for (const s of slips) {
    events.push({
      sender_customer_id: s.sender_customer_id, sender_name: s.sender_name || '',
      sender_phone: s.sender_customer_id ? (s.su_phone || '') : splitPhones(s.sender_phone_raw).key,
      receiver_customer_id: s.receiver_customer_id, receiver_name: s.receiver_name || '',
      receiver_phone: s.receiver_customer_id ? (s.ru_phone || '') : splitPhones(s.receiver_phone_raw).key,
      relation: s.relation, occasion: s.occasion, occasion_label: s.occasion_label, occasion_yearly: s.occasion_yearly,
      date: dateStr(s.slip_date), year_unknown: s.year_unknown ? 1 : 0, amount: s.amount == null ? null : Number(s.amount),
    });
  }
  const sales = await db.prepare(`SELECT s.id AS sale_id, s.sender_customer_id, s.customer_id, s.receiver_customer_id, s.receiver_name, s.receiver_phone AS sale_receiver_phone, s.occasion, s.occasion_label,
      s.occasion_yearly, s.grand_total, COALESCE(s.scheduled_date, ((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date) AS d,
      COALESCE(su.name, '') AS sender_name, su.phone AS su_phone, ru.name AS ru_name, ru.phone AS ru_phone
    FROM sales s
    LEFT JOIN users su ON su.id = COALESCE(s.sender_customer_id, s.customer_id)
    LEFT JOIN users ru ON ru.id = s.receiver_customer_id
    WHERE s.occasion IS NOT NULL AND s.${ORDER_RULE.replace(/ AND /g, ' AND s.')}`).all(getTimezone());
  for (const s of sales) {
    events.push({
      sender_customer_id: s.sender_customer_id || s.customer_id || null, sender_name: s.sender_name,
      sender_phone: s.su_phone ? phoneKey(s.su_phone) : '',
      receiver_customer_id: s.receiver_customer_id, receiver_name: s.receiver_name || s.ru_name || '',
      receiver_phone: s.receiver_customer_id ? (s.ru_phone ? phoneKey(s.ru_phone) : '') : phoneKey(s.sale_receiver_phone),
      relation: null, occasion: s.occasion, occasion_label: s.occasion_label, occasion_yearly: s.occasion_yearly, sale_id: s.sale_id,
      date: dateStr(s.d), year_unknown: 0, amount: s.grand_total == null ? null : Number(s.grand_total),
    });
  }
  const users = await db.prepare(`SELECT id, name, phone, birthday, anniversary FROM users
    WHERE role = 'customer' AND (birthday IS NOT NULL OR anniversary IS NOT NULL)`).all();
  for (const u of users) {
    for (const [col, occ] of [['birthday', 'birthday'], ['anniversary', 'anniversary']]) {
      if (!u[col]) continue;
      events.push({
        sender_customer_id: u.id, sender_name: u.name || '', sender_phone: u.phone ? phoneKey(u.phone) : '',
        receiver_customer_id: u.id, receiver_name: u.name || '', receiver_phone: u.phone ? phoneKey(u.phone) : '',
        relation: null, occasion: occ, occasion_label: null, occasion_yearly: 1, date: dateStr(u[col]), year_unknown: 0, from_profile: 1, amount: null,
      });
    }
  }
  return events;
}

async function loadActions(db) {
  return db.prepare('SELECT reminder_key, year, action FROM customer_reminder_actions').all();
}

// Dates of qualifying orders by sender (slips and sales), recent ones only.
async function loadOrdersBySender(db, today) {
  const from = addDays(today, -45);
  const rows = await db.prepare(`SELECT cid, d FROM (
      SELECT sender_customer_id AS cid, slip_date AS d FROM customer_slips WHERE sender_customer_id IS NOT NULL AND slip_date IS NOT NULL
      UNION ALL
      SELECT COALESCE(sender_customer_id, customer_id) AS cid, COALESCE(scheduled_date, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date) AS d
        FROM sales WHERE ${ORDER_RULE} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL
    ) o WHERE d >= ?::date`).all(getTimezone(), from);
  const out = {};
  for (const r of rows) (out[r.cid] = out[r.cid] || []).push(dateStr(r.d));
  return out;
}

async function loadSettings(db) {
  const rows = await db.prepare(`SELECT key, value FROM settings WHERE key IN
    ('reminder_lead_days','gone_quiet_months','reminder_template_sender','reminder_template_receiver','reminder_template_quiet','festival_dates','shop_name')`).all();
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let festivalDates = {};
  try { festivalDates = JSON.parse(m.festival_dates || '{}') || {}; } catch { festivalDates = {}; }
  const lead = parseInt(m.reminder_lead_days, 10);
  const quiet = parseInt(m.gone_quiet_months, 10);
  return {
    leadDays: lead >= 1 && lead <= 30 ? lead : 5,
    quietMonths: quiet >= 1 && quiet <= 36 ? quiet : 6,
    templates: {
      sender: m.reminder_template_sender || DEFAULT_TEMPLATES.sender,
      receiver: m.reminder_template_receiver || DEFAULT_TEMPLATES.receiver,
      quiet: m.reminder_template_quiet || DEFAULT_TEMPLATES.quiet,
    },
    festivalDates, shopName: m.shop_name || 'Our shop',
  };
}

function subtractMonths(today, months) {
  let y = Number(today.slice(0, 4)); let m = Number(today.slice(5, 7)) - months; const d = Number(today.slice(8, 10));
  while (m < 1) { m += 12; y -= 1; }
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${pad(m)}-${pad(Math.min(d, last))}`;
}

async function goneQuiet(db, { today, months }) {
  const cutoff = subtractMonths(today, months);
  const rows = await db.prepare(`SELECT u.id AS customer_id, u.name, u.phone, o.orders, o.last_order FROM (
      SELECT cid, COUNT(*) AS orders, MAX(d) AS last_order FROM (
        SELECT sender_customer_id AS cid, CASE WHEN COALESCE(year_unknown, 0) = 0 THEN slip_date END AS d FROM customer_slips WHERE sender_customer_id IS NOT NULL
        UNION ALL
        SELECT COALESCE(sender_customer_id, customer_id) AS cid, COALESCE(scheduled_date, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date) AS d
          FROM sales WHERE ${ORDER_RULE} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL
      ) x GROUP BY cid HAVING COUNT(*) >= 2 AND MAX(d) < ?::date
    ) o JOIN users u ON u.id = o.cid AND u.role = 'customer'
    WHERE NOT EXISTS (SELECT 1 FROM customer_reminder_actions a WHERE a.reminder_key = 'quiet|c:' || u.id
        AND (a.action = 'quiet_never' OR (a.action = 'quiet_messaged' AND a.created_at >= NOW() - INTERVAL '30 days')))
    ORDER BY o.orders DESC, o.last_order ASC LIMIT 200`).all(getTimezone(), cutoff);
  return rows.map((r) => ({ customer_id: r.customer_id, name: r.name, phone: r.phone || '', orders: Number(r.orders), last_order: dateStr(r.last_order) }));
}

module.exports = {
  nextOccurrence, buildReminders, reminderKey, subtractMonths, dateStr, ORDER_RULE, loadReminderEvents, loadActions, loadOrdersBySender, loadSettings, goneQuiet, OCCASIONS,
};
