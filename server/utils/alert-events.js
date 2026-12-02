// Which events raise an urgent alert, what it says, and when it is over.
// Every function here returns at once: the work runs after the response, in
// order (alerts.inBackground), and never throws. Call them after the commit.
const { getDb } = require('../config/database-async');
const { notifyUrgent, clearAlerts, inBackground } = require('./alerts');

const ORDER_WORDS = { delivery: 'Delivery', pickup: 'Pickup', pre_order: 'Pre-order' };
const rupees = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** A new order with something left to do. Walk-ins and quick sales never alert.
 * @param {Object} sale - id, sale_number, order_type, entry_mode, grand_total, customer_name, location_id
 * @param {number} [madeBy] - who made it; they are not told */
function alertNewOrder(sale, madeBy) {
  const word = ORDER_WORDS[sale.order_type];
  if (!word || sale.entry_mode) return;
  inBackground(() => notifyUrgent({
    event: 'new_order',
    id: sale.id,
    locationId: sale.location_id,
    title: 'New order',
    body: `${sale.sale_number} — ${word} · ${rupees(sale.grand_total)}${sale.customer_name ? ` · ${sale.customer_name}` : ''}`,
    data: { saleId: sale.id, screen: 'SaleDetail' },
    excludeUserIds: madeBy ? [madeBy] : [],
  }));
}

// A request belongs to no shop, so this one window covers every shop: at most
// one chime and push in 2 minutes. Requests in between still save their rows.
const REQUEST_CHIME_MS = 2 * 60 * 1000;
let lastRequestChime = null;
function requestChimeAllowed(now = Date.now()) {
  if (lastRequestChime !== null && now >= lastRequestChime && now - lastRequestChime < REQUEST_CHIME_MS) return false;
  lastRequestChime = now;
  return true;
}
function resetRequestChime() { lastRequestChime = null; }

function alertOrderRequest(id, name) {
  const loud = requestChimeAllowed();
  inBackground(() => notifyUrgent({
    event: 'order_request',
    id,
    title: 'New order request',
    body: `${name} sent an order request`,
    data: { requestId: id, screen: 'OrderRequests' },
    push: loud,
    chime: loud,
  }));
}

/** Tells a rider about deliveries newly given to them: one alert each, but one
 * chime and one push in all.
 * @param {Object[]} deliveries - { id, sale_id, delivery_address } */
function alertAssigned(riderId, deliveries) {
  if (!riderId || deliveries.length === 0) return;
  const one = deliveries.length === 1;
  const title = 'New delivery for you';
  inBackground(async () => {
    for (let i = 0; i < deliveries.length; i += 1) {
      const d = deliveries[i];
      await notifyUrgent({
        event: 'assigned',
        id: d.id,
        userIds: [riderId],
        title,
        body: `To ${d.delivery_address || 'the customer'}`,
        data: { deliveryId: d.id, saleId: d.sale_id, screen: 'DeliveryDetail' },
        push: one,
        chime: i === 0,
      });
    }
    if (!one) {
      const { pushToUsers } = require('../routes/notifications');
      await pushToUsers(await getDb(), [riderId], {
        title, body: `${deliveries.length} deliveries`, priority: 'urgent',
        // So the phone knows which alerts it has sounded. Cut short: a push may
        // hold 4 KB in all.
        data: { screen: 'Deliveries', alert_keys: deliveries.slice(0, 60).map((d) => `assigned:${d.id}:${riderId}`) },
      });
    }
  });
}

function alertFailed(delivery, reason, markedBy) {
  inBackground(async () => {
    const sale = await (await getDb()).prepare('SELECT sale_number FROM sales WHERE id = ?').get(delivery.sale_id);
    await notifyUrgent({
      event: 'failed',
      id: delivery.id,
      locationId: delivery.location_id,
      title: 'Delivery failed',
      body: `${sale ? sale.sale_number : 'An order'}: ${reason}`,
      data: { deliveryId: delivery.id, saleId: delivery.sale_id, screen: 'DeliveryDetail' },
      excludeUserIds: [markedBy],
    });
  });
}

const DONE_SALE = ['cancelled', 'completed'];
// Statuses the at-risk rule (late-deliveries.js) leaves out.
const NOT_LATE_SALE = ['ready', ...DONE_SALE];

async function settleSale(db, saleId, goneDeliveryIds) {
  const keys = [];
  const sale = await db.prepare('SELECT status FROM sales WHERE id = ?').get(saleId);
  const rows = await db.prepare('SELECT id, status, delivery_partner_id FROM deliveries WHERE sale_id = ?').all(saleId);
  const gone = goneDeliveryIds.filter((id) => !rows.some((r) => r.id === Number(id))).map((id) => ({ id: Number(id), status: 'gone' }));
  const over = !sale || DONE_SALE.includes(sale.status);
  if (over) keys.push(`new_order:${saleId}`);
  for (const d of [...rows, ...gone]) {
    if (over || NOT_LATE_SALE.includes(sale.status) || !['pending', 'assigned'].includes(d.status)) keys.push(`late:${d.id}`);
    if (over || d.status !== 'failed') keys.push(`failed:${d.id}`);
    const rider = !over && d.status === 'assigned' ? `assigned:${d.id}:${d.delivery_partner_id}` : '';
    const personal = await db.prepare(
      "SELECT DISTINCT alert_key FROM notifications WHERE is_read = 0 AND priority = 'urgent' AND alert_key LIKE ?"
    ).all(`assigned:${d.id}:%`);
    for (const p of personal) if (p.alert_key !== rider) keys.push(p.alert_key);
  }
  return keys;
}

/** Clears every alert about these orders or requests that is over, by looking
 * at how they stand now. Safe to call after any change to a sale, its delivery
 * or a request; it clears nothing that still needs someone.
 * @param {number|number[]} [opts.saleId]
 * @param {number[]} [opts.goneDeliveryIds] - deliveries deleted with their sale
 * @param {number} [opts.requestId] */
function settleAlerts({ saleId, goneDeliveryIds = [], requestId }) {
  const saleIds = [...new Set([saleId].flat().filter(Boolean).map(Number))];
  inBackground(async () => {
    const db = await getDb();
    const keys = [];
    for (const id of saleIds) keys.push(...await settleSale(db, id, goneDeliveryIds));
    if (requestId) {
      const r = await db.prepare('SELECT status FROM order_requests WHERE id = ?').get(requestId);
      if (!r || r.status !== 'pending') keys.push(`order_request:${requestId}`);
    }
    await clearAlerts(keys);
  });
}

module.exports = { alertNewOrder, alertOrderRequest, alertAssigned, alertFailed, settleAlerts, requestChimeAllowed, resetRequestChime };
