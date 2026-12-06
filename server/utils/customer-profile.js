// Profile history for one customer: stats, occasions, who they send to / receive from, old slips.
const { getTimezone } = require('./time');
const { cleanName } = require('./customer-names');
const { occasionByKey, isYearly } = require('./occasions');
const { phoneKey } = require('./phone-key');
const linker = require('./slip-linker');

const ORDER_RULE = "s.status <> 'cancelled' AND s.undone_at IS NULL AND s.entry_mode IS DISTINCT FROM 'close_topup'";
const dateStr = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
const num = (v) => (v == null ? 0 : Number(v));
const SLIP_CAP = 100;

function notFound() {
  const e = new Error('That customer was not found. Go back to the list and open it again.');
  e.status = 404;
  return e;
}

// who: a group key for a receiver or sender, by linked customer id or else the cleaned name.
const whoKey = (id, name) => (id ? `c:${id}` : cleanName(name) ? `n:${cleanName(name)}` : '');

async function loadProfile(db, customerId) {
  const cust = await db.prepare("SELECT id, name, phone, is_shared_phone FROM users WHERE id = ? AND role = 'customer'").get(customerId);
  if (!cust) throw notFound();
  const tz = getTimezone();

  const slipRows = await db.prepare(`SELECT s.*, su.name AS sender_customer_name, ru.name AS receiver_customer_name,
      ru.phone AS receiver_customer_phone, su.phone AS sender_customer_phone
    FROM customer_slips s
    LEFT JOIN users su ON su.id = s.sender_customer_id AND su.role = 'customer'
    LEFT JOIN users ru ON ru.id = s.receiver_customer_id AND ru.role = 'customer'
    WHERE s.sender_customer_id = ? OR s.receiver_customer_id = ?
    ORDER BY s.slip_date DESC NULLS LAST, s.id DESC`).all(customerId, customerId);

  const saleRows = await db.prepare(`SELECT s.id, s.grand_total, s.occasion, s.occasion_label, s.occasion_yearly, s.sender_customer_id, s.customer_id,
      s.receiver_customer_id, s.receiver_name, s.receiver_phone, s.delivery_address, s.sender_same_as_receiver, s.customer_name, s.sender_name,
      COALESCE(s.scheduled_date, ((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE ?)::date) AS d,
      su.name AS sender_user_name, ru.name AS receiver_user_name, ru.phone AS receiver_user_phone
    FROM sales s
    LEFT JOIN users su ON su.id = COALESCE(s.sender_customer_id, s.customer_id) AND su.role = 'customer'
    LEFT JOIN users ru ON ru.id = s.receiver_customer_id AND ru.role = 'customer'
    WHERE (s.sender_customer_id = ? OR (s.sender_customer_id IS NULL AND s.customer_id = ?) OR s.receiver_customer_id = ?) AND ${ORDER_RULE}
    ORDER BY d DESC, s.id DESC`).all(tz, customerId, customerId, customerId);

  const asSender = (id, fallback) => id === customerId || (id == null && fallback === customerId);
  const slipsOut = slipRows.filter((s) => s.sender_customer_id === customerId);
  const salesOut = saleRows.filter((s) => asSender(s.sender_customer_id, s.customer_id));

  // ---- stats ----
  const dates = [];
  for (const s of slipsOut) if (s.slip_date && !s.year_unknown) dates.push(dateStr(s.slip_date));
  for (const s of salesOut) if (s.d) dates.push(dateStr(s.d));
  dates.sort();
  const stats = {
    orders: slipsOut.length + salesOut.length,
    slips: slipsOut.length,
    sales: salesOut.length,
    spent_sales: salesOut.reduce((a, s) => a + num(s.grand_total), 0),
    slip_amounts: slipsOut.reduce((a, s) => a + num(s.amount), 0),
    last_order: dates.length ? dates[dates.length - 1] : null,
  };

  // ---- sent to ----
  const sent = new Map();
  const bump = (map, key, make, when) => {
    let g = map.get(key);
    if (!g) { g = { ...make, count: 0, _when: '' }; map.set(key, g); }
    g.count += 1;
    if (when >= g._when) {
      g._when = when;
      for (const f of ['phone', 'address', 'relation']) if (make[f]) g[f] = make[f];
    }
    return g;
  };
  for (const s of slipsOut) {
    if (s.receiver_customer_id === customerId) continue;
    const name = s.receiver_customer_name || s.receiver_name || '';
    const k = whoKey(s.receiver_customer_id, name);
    if (!k) continue;
    bump(sent, k, { customer_id: s.receiver_customer_id || null, name, relation: s.relation || null,
      phone: s.receiver_customer_phone || phoneKey(s.receiver_phone_raw) || '', address: s.address || '' }, dateStr(s.slip_date) || '');
  }
  for (const s of salesOut) {
    if (Number(s.sender_same_as_receiver) === 1 || s.receiver_customer_id === customerId) continue;
    const name = s.receiver_user_name || s.receiver_name || '';
    const k = whoKey(s.receiver_customer_id, name);
    if (!k) continue;
    bump(sent, k, { customer_id: s.receiver_customer_id || null, name, relation: null,
      phone: s.receiver_user_phone || phoneKey(s.receiver_phone) || '', address: s.delivery_address || '' }, dateStr(s.d) || '');
  }
  const sent_to = [...sent.values()].sort((a, b) => b.count - a.count || (a._when < b._when ? 1 : -1))
    .map(({ _when, ...rest }) => ({ customer_id: rest.customer_id, name: rest.name, relation: rest.relation || null, phone: rest.phone || '', address: rest.address || '', count: rest.count }));

  // ---- received from ----
  const got = new Map();
  for (const s of slipRows) {
    if (s.receiver_customer_id !== customerId || s.sender_customer_id === customerId) continue;
    const name = s.sender_customer_name || s.sender_name || '';
    const k = whoKey(s.sender_customer_id, name);
    if (!k) continue;
    bump(got, k, { customer_id: s.sender_customer_id || null, name }, dateStr(s.slip_date) || '');
  }
  for (const s of saleRows) {
    if (s.receiver_customer_id !== customerId || asSender(s.sender_customer_id, s.customer_id)) continue;
    const sid = s.sender_customer_id || s.customer_id || null;
    const name = s.sender_user_name || s.sender_name || s.customer_name || '';
    const k = whoKey(sid, name);
    if (!k) continue;
    bump(got, k, { customer_id: sid, name }, dateStr(s.d) || '');
  }
  const received_from = [...got.values()].sort((a, b) => b.count - a.count)
    .map((g) => ({ customer_id: g.customer_id, name: g.name, count: g.count }));

  // ---- occasions to remember (yearly ones and festivals, as sender) ----
  const occ = new Map();
  const addOcc = (e) => {
    const o = occasionByKey(e.occasion);
    if (!o || !e.date) return;
    const yearly = isYearly(e.occasion, e.occasion_yearly);
    if (!yearly && o.kind !== 'festival') return;
    let mmdd = e.date.slice(5, 10);
    if (mmdd === '02-29') mmdd = '02-28';
    const rk = e.receiver_customer_id === customerId ? 'self' : whoKey(e.receiver_customer_id, e.receiver_name) || '-';
    const key = `${e.occasion}|${rk}|${o.kind === 'festival' ? 'fest' : mmdd}`;
    let g = occ.get(key);
    if (!g) {
      g = { occasion: e.occasion, occasion_label: e.occasion_label || null, receiver_name: e.receiver_name || '', relation: e.relation || null,
        mmdd: o.kind === 'festival' ? null : mmdd, yearly: true, times: 0, _date: '' };
      occ.set(key, g);
    }
    g.times += 1;
    if (e.date >= g._date) { g._date = e.date; if (e.relation) g.relation = e.relation; if (e.occasion_label) g.occasion_label = e.occasion_label; }
  };
  for (const s of slipsOut) {
    addOcc({ occasion: s.occasion, occasion_label: s.occasion_label, occasion_yearly: s.occasion_yearly, date: dateStr(s.slip_date),
      receiver_customer_id: s.receiver_customer_id, receiver_name: s.receiver_customer_name || s.receiver_name, relation: s.relation });
  }
  for (const s of salesOut) {
    addOcc({ occasion: s.occasion, occasion_label: s.occasion_label, occasion_yearly: s.occasion_yearly, date: dateStr(s.d),
      receiver_customer_id: s.receiver_customer_id, receiver_name: s.receiver_user_name || s.receiver_name, relation: null });
  }
  const occasions = [...occ.values()].sort((a, b) => (a.mmdd || '99') < (b.mmdd || '99') ? -1 : 1)
    .map(({ _date, ...rest }) => (rest.receiver_name ? rest : { ...rest, receiver_name: cust.name }));

  const slips = slipRows.slice(0, SLIP_CAP).map((s) => ({ ...s, as: s.sender_customer_id === customerId ? 'sender' : 'receiver' }));
  const also_called = await linker.alsoCalled(db, customerId);

  return { also_called, is_shared_phone: Number(cust.is_shared_phone) === 1, stats, occasions, sent_to, received_from, slips };
}

module.exports = { loadProfile };
