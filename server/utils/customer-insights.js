// Numbers for the Customers Insights tab (owner and manager).
const { getTimezone, todayStr } = require('./time');
const { subtractMonths, dateStr, loadSettings, ORDER_RULE } = require('./reminders');

const DAY = 86400000;
const dayNum = (s) => Math.round(Date.parse(`${s}T00:00:00Z`) / DAY);
const LOCAL_DATE = "COALESCE(scheduled_date, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date)";

async function loadInsights(db) {
  const tz = getTimezone();
  const today = todayStr();
  const st = await loadSettings(db);
  const cutoff = subtractMonths(today, st.quietMonths);

  // One row per customer: every order as sender (slips plus qualifying sales).
  const per = await db.prepare(`SELECT cid, COUNT(*) AS orders, MAX(d) AS last_order, COALESCE(SUM(amt) FILTER (WHERE is_sale), 0) AS spent_sales FROM (
      SELECT sender_customer_id AS cid, CASE WHEN COALESCE(year_unknown, 0) = 0 THEN slip_date END AS d, 0 AS amt, false AS is_sale FROM customer_slips WHERE sender_customer_id IS NOT NULL
      UNION ALL
      SELECT COALESCE(sender_customer_id, customer_id) AS cid, ${LOCAL_DATE} AS d, grand_total AS amt, true AS is_sale
        FROM sales WHERE ${ORDER_RULE} AND COALESCE(sender_customer_id, customer_id) IS NOT NULL
    ) x GROUP BY cid`).all(tz);
  const ids = new Set((await db.prepare("SELECT id FROM users WHERE role = 'customer'").all()).map((r) => r.id));
  const rows = per.filter((r) => ids.has(r.cid));
  const totals = {
    people: rows.length,
    came_back: rows.filter((r) => Number(r.orders) >= 2).length,
    quiet: rows.filter((r) => Number(r.orders) >= 2 && r.last_order && dateStr(r.last_order) < cutoff).length,
  };

  // Occasion events by month and by kind.
  const events = await db.prepare(`SELECT occasion, EXTRACT(MONTH FROM d)::int AS m FROM (
      SELECT occasion, slip_date AS d FROM customer_slips WHERE occasion IS NOT NULL AND slip_date IS NOT NULL
      UNION ALL
      SELECT occasion, ${LOCAL_DATE} AS d FROM sales WHERE occasion IS NOT NULL AND ${ORDER_RULE}
    ) e`).all(tz);
  const by_month = Array(12).fill(0);
  const mix = new Map();
  for (const e of events) {
    if (e.m >= 1 && e.m <= 12) by_month[e.m - 1] += 1;
    mix.set(e.occasion, (mix.get(e.occasion) || 0) + 1);
  }
  const occasion_mix = [...mix.entries()].map(([occasion, count]) => ({ occasion, count })).sort((a, b) => b.count - a.count);

  const top = rows.slice().sort((a, b) => Number(b.orders) - Number(a.orders) || Number(b.spent_sales) - Number(a.spent_sales)).slice(0, 10);
  const names = top.length ? await db.prepare(`SELECT id, name FROM users WHERE id IN (${top.map(() => '?').join(',')})`).all(...top.map((r) => r.cid)) : [];
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  const best = top.map((r) => ({ customer_id: r.cid, name: nameOf.get(r.cid) || '', orders: Number(r.orders), spent_sales: Number(r.spent_sales) }));

  // Reminder results: messaged in the last 90 days, then ordered within 14 days of that message.
  const acts = await db.prepare(`SELECT reminder_key, ((created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date AS d FROM customer_reminder_actions
    WHERE action IN ('messaged_sender', 'quiet_messaged') AND created_at >= NOW() - INTERVAL '90 days'`).all(tz);
  const actCust = acts.map((a) => {
    const m = /^(?:quiet\|)?c:(\d+)(?:\||$)/.exec(a.reminder_key);
    return { cid: m ? Number(m[1]) : null, d: dateStr(a.d) };
  });
  let ordered = 0;
  const cids = [...new Set(actCust.map((a) => a.cid).filter(Boolean))];
  if (cids.length) {
    const ph = cids.map(() => '?').join(',');
    const ord = await db.prepare(`SELECT cid, d FROM (
        SELECT sender_customer_id AS cid, slip_date AS d FROM customer_slips WHERE sender_customer_id IN (${ph}) AND slip_date IS NOT NULL
        UNION ALL
        SELECT COALESCE(sender_customer_id, customer_id) AS cid, ${LOCAL_DATE} AS d FROM sales
          WHERE ${ORDER_RULE} AND COALESCE(sender_customer_id, customer_id) IN (${ph})
      ) o`).all(...cids, tz, ...cids);
    const by = new Map();
    for (const o of ord) { const k = o.cid; if (!by.has(k)) by.set(k, []); by.get(k).push(dateStr(o.d)); }
    for (const a of actCust) {
      if (!a.cid) continue;
      const lo = dayNum(a.d);
      if ((by.get(a.cid) || []).some((d) => { const n = dayNum(d); return n >= lo && n <= lo + 14; })) ordered += 1;
    }
  }
  return { totals, by_month, occasion_mix, best, reminder_results: { messaged: acts.length, ordered_within_14_days: ordered } };
}

module.exports = { loadInsights };
