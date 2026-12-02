/* Hand bills: paper bills written at the counter and typed in later onto a
 * spare bill number (bills PR 2, 2026-11-30). Owner only.
 *
 * A hand bill is its own completed walk-in sale (entry_mode 'spare') on the
 * spare's day D, with one payment of the full total. It never changes what
 * any register shows and never touches cash_registers:
 *   - "With the owner" / "Already in that day's register": the payment is
 *     kept outside the register (payments.outside_register = 1).
 *   - "Part of the amount booked at close": the money already sits in a
 *     closed session as a close top-up sale. The amount moves from that
 *     top-up (its total and its cash payment go down) to this sale, whose
 *     cash payment is counted, at the top-up payment's own time. The session
 *     cash total stays the same to the paisa.
 * No customer account, no stock, no production task, never rounded off.
 *
 * Everything runs in the caller's withMoneyTx. Lock order (same as the bill
 * route, so there is no lock cycle): every sale row first, in ascending id
 * order (the hand-bill sale, the old and the new top-up), then a new sale's
 * number (per-shop lock 41001), then the spare row.
 * The payment's reference_number keeps where the money is:
 * 'paper:owner', 'paper:register' or 'paper:topup:<top-up sale id>'.
 */
const { computeBill } = require('./gst');
const { readGstSettings, cleanHsn, GSTIN_RE } = require('./gst-settings');
const { planBill, writeBill } = require('./sale-bill');
const { generateSaleNumber } = require('./sale-number');
const { reverseSaleEffects } = require('./sale-reversal');
const { nowLocal, shopDayRangeUtc, localMidnightUtc, getTimezone } = require('./time');
const { SPARE_COLS, SPARE_TAKEN_MESSAGE } = require('./bill-spares');

const MSG = {
  noLines: 'Add at least one item.',
  zero: 'The bill total must be more than ₹0.',
  noSplit: "This booked-at-close amount can't be split. Pick With the owner instead.",
  refundBack: "This bill has a refund, so it can't be taken back.",
  refundEdit: "This bill has a refund, so it can't be changed.",
  gstin: "That GSTIN doesn't look right. Check it with the customer, or leave it blank.",
  name: "Type the customer's name.",
  method: 'Pick Cash or UPI.',
  place: 'Pick where the money is.',
  topupCash: 'Money booked at close is cash. Pick Cash, or pick With the owner.',
  pickTopup: 'Pick the amount booked at close.',
  topupBilled: 'This booked-at-close amount now has its own bill. Pick With the owner instead.',
  topupGone: 'This booked-at-close amount was changed. Refresh the list.',
  time: 'Type the time like 14:30, or leave it blank.',
  line: 'Each item needs a name, a quantity above 0 and a price.',
  changed: 'This spare bill changed. Refresh the list.',
  oldTopupChanged: "The amount booked at close for this paper bill was changed, so it can't be changed here.",
  shopGstin: 'Add the shop GSTIN in Settings → Bill first',
};

const PLACES = ['owner', 'register', 'topup'];
const paise = (n) => Math.round((Number(n) || 0) * 100);
const rupeeText = (p) => (p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2));
const clean = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
const toSqlUtc = (d) => d.toISOString().replace('T', ' ').slice(0, 19);

function refuse(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  e.handBill = true;
  return e;
}

const tooMuch = (leftP) => `That's more than the ₹${rupeeText(leftP)} left from the amount booked at close.`;

// Checks the body before any lock. Returns the cleaned body; throws refuse().
function parseHandBill(raw) {
  const body = raw || {};
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw refuse(400, MSG.noLines);
  const lines = items.map((it) => {
    const productId = it && it.product_id != null && it.product_id !== '' ? Number(it.product_id) : null;
    const qty = Number(it && it.quantity);
    const price = Number(it && it.price);
    const hasRate = it && it.tax_rate !== undefined && it.tax_rate !== null && it.tax_rate !== '';
    const rate = hasRate ? Number(it.tax_rate) : null;
    if ((productId != null && !(Number.isInteger(productId) && productId > 0))
      || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0
      || (hasRate && (!Number.isFinite(rate) || rate < 0 || rate > 100))) throw refuse(400, MSG.line);
    const name = clean(it.product_name, 200);
    if (!name && productId == null) throw refuse(400, MSG.line);
    return { product_id: productId, product_name: name, quantity: qty, price: Math.round(price * 100) / 100, tax_rate: rate, hsn_code: cleanHsn(it.hsn_code) };
  });
  const name = clean(body.customer_name, 150);
  if (!name) throw refuse(400, MSG.name);
  const gstin = clean(body.buyer_gstin, 15).toUpperCase();
  if (gstin && !GSTIN_RE.test(gstin)) throw refuse(400, MSG.gstin);
  const method = body.method;
  if (!['cash', 'upi'].includes(method)) throw refuse(400, MSG.method);
  const place = body.money_place;
  if (!PLACES.includes(place)) throw refuse(400, MSG.place);
  let topupId = null;
  if (place === 'topup') {
    if (method !== 'cash') throw refuse(400, MSG.topupCash);
    topupId = Number(body.topup_sale_id);
    if (!Number.isInteger(topupId) || topupId <= 0) throw refuse(400, MSG.pickTopup);
  }
  let time = '12:00';
  if (body.time != null && String(body.time).trim() !== '') {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(body.time).trim());
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw refuse(400, MSG.time);
    time = `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  return {
    customer_name: name, customer_phone: clean(body.customer_phone, 20) || null,
    buyer_legal_name: clean(body.buyer_legal_name, 150) || null, buyer_gstin: gstin || null,
    buyer_address: clean(body.buyer_address, 500) || null, note: clean(body.note, 500) || null,
    lines, method, money_place: place, topup_sale_id: topupId, time,
  };
}

// The money place a hand-bill sale's payment records. Anything else (a
// payment with no marker, or an unknown 'paper:' one) is refused rather than
// guessed, so a hand bill is never moved by a wrong reading.
function placeOf(payment) {
  const ref = String((payment && payment.reference_number) || '');
  const m = /^paper:topup:([1-9]\d*)$/.exec(ref);
  if (m) return { money_place: 'topup', topup_sale_id: Number(m[1]) };
  if (ref === 'paper:register') return { money_place: 'register', topup_sale_id: null };
  if (ref === 'paper:owner') return { money_place: 'owner', topup_sale_id: null };
  throw refuse(409, MSG.changed);
}

// The top-up a hand-bill sale's money came from, or null. A sale that is not
// a hand bill (a spare linked to a normal sale) has none.
async function oldTopupId(db, saleId) {
  const sale = await db.prepare('SELECT entry_mode FROM sales WHERE id = ?').get(saleId);
  if (!sale || sale.entry_mode !== 'spare') return null;
  const p = await db.prepare('SELECT reference_number FROM payments WHERE sale_id = ? ORDER BY id LIMIT 1').get(saleId);
  return placeOf(p).topup_sale_id;
}

// The top-up an existing hand bill took its amount from, checked. When that
// top-up was billed, undone or changed since, the hand bill can no longer
// give the amount back, so Edit and Not used stop with one plain answer.
async function oldTopupParts(db, top, spare) {
  try {
    return await topupParts(db, top, spare);
  } catch (err) {
    if (err && err.handBill && err.statusCode === 409) throw refuse(409, MSG.oldTopupChanged);
    throw err;
  }
}

// Locks sale rows (ascending id), then the spare row. Returns { sales, spare,
// saleNumber }. With saleNumberFor (a shop id: a new hand-bill sale), the
// sale number is taken between the two (its per-shop lock, 41001), so the
// spare is never held while waiting on 41001: a checkout bill holds 41001
// and then waits on the series lock, which an earlier-day bill holds while
// it waits on the spare.
async function lockSalesThenSpare(db, saleIds, spareId, { saleNumberFor = null } = {}) {
  const ids = [...new Set(saleIds.filter((x) => Number.isInteger(x) && x > 0))].sort((a, b) => a - b);
  const sales = new Map();
  for (const id of ids) {
    const row = await db.prepare('SELECT * FROM sales WHERE id = ? FOR UPDATE').get(id);
    if (row) sales.set(id, row);
  }
  const saleNumber = saleNumberFor ? await generateSaleNumber(db, saleNumberFor) : null;
  const spare = await db.prepare(`SELECT ${SPARE_COLS} FROM bill_spares WHERE id = ? FOR UPDATE`).get(spareId);
  return { sales, spare, saleNumber };
}

// A close top-up of the spare's shop and day that an amount can move to or
// from, checked. Returns { sale, item, payment, leftP }.
async function topupParts(db, sale, spare) {
  const { start, end } = shopDayRangeUtc(spare.for_date);
  // A pool read gives a Date (UTC); a money-transaction read gives text
  const created = sale.created_at instanceof Date ? toSqlUtc(sale.created_at) : String(sale.created_at || '').replace('T', ' ').slice(0, 19);
  if (sale.entry_mode !== 'close_topup' || sale.status === 'cancelled' || Number(sale.location_id) !== Number(spare.location_id)
    || !(created >= start && created < end)) {
    throw refuse(409, MSG.topupGone);
  }
  if (sale.billed_at || sale.invoice_number) throw refuse(409, MSG.topupBilled);
  const items = await db.prepare('SELECT id FROM sale_items WHERE sale_id = ? ORDER BY id').all(sale.id);
  const pays = await db.prepare('SELECT id, method, amount, held_by, outside_register, created_at FROM payments WHERE sale_id = ? ORDER BY id').all(sale.id);
  const totalP = paise(sale.grand_total);
  if (items.length !== 1 || Number(sale.bill_version) !== 2 || pays.length !== 1 || pays[0].method !== 'cash'
    || pays[0].held_by != null || Number(pays[0].outside_register) === 1 || paise(pays[0].amount) !== totalP) {
    throw refuse(409, MSG.noSplit);
  }
  return { sale, item: items[0], payment: pays[0], leftP: totalP };
}

// Moves `deltaP` paise onto (+) or off (-) a top-up: its single line, total
// and cash payment.
async function moveTopup(db, parts, deltaP) {
  const newP = parts.leftP + deltaP;
  if (newP < 0) throw refuse(409, tooMuch(parts.leftP));
  const plan = await planBill(db, parts.sale.id, { overrides: new Map([[Number(parts.item.id), { shelf_price: newP / 100, quantity: 1 }]]) });
  if (!plan || paise(plan.grandTotal) !== newP) throw refuse(409, MSG.noSplit);
  await writeBill(db, plan);
  await db.prepare('UPDATE payments SET amount = ? WHERE id = ?').run(newP / 100, parts.payment.id);
  return newP;
}

async function snapshot(db, saleId) {
  const s = await db.prepare('SELECT customer_name, customer_phone, buyer_legal_name, buyer_gstin, buyer_address, grand_total, created_at, special_instructions FROM sales WHERE id = ?').get(saleId);
  const items = await db.prepare('SELECT product_id, product_name, quantity, gross_amount, tax_rate FROM sale_items WHERE sale_id = ? ORDER BY id').all(saleId);
  const pays = await db.prepare('SELECT method, amount, outside_register, reference_number, created_at FROM payments WHERE sale_id = ? ORDER BY id').all(saleId);
  return { ...s, items, payments: pays, ...placeOf(pays[0]) };
}

async function buildLines(db, lines) {
  const cfg = await readGstSettings(db);
  const out = [];
  for (const l of lines) {
    let name = l.product_name;
    let rate = l.tax_rate;
    let hsn = l.hsn_code;
    let productId = null;
    if (l.product_id != null) {
      const p = await db.prepare('SELECT id, name, tax_rate_id, hsn_code FROM products WHERE id = ?').get(l.product_id);
      if (!p) throw refuse(400, MSG.line);
      productId = Number(p.id);
      name = name || p.name;
      hsn = hsn || p.hsn_code || null;
      if (rate == null) {
        rate = 0;
        if (p.tax_rate_id) {
          const tr = await db.prepare('SELECT percentage FROM tax_rates WHERE id = ?').get(p.tax_rate_id);
          if (tr) rate = Number(tr.percentage) || 0;
        }
      }
    }
    if (rate == null) rate = cfg.defaultRate;
    out.push({ product_id: productId, product_name: name, quantity: l.quantity, shelf_price: l.price, tax_rate: Number(rate) || 0, hsn_code: hsn || cfg.defaultHsn || null });
  }
  const bill = computeBill(
    out.map((it) => ({ unitPrice: it.shelf_price, qty: it.quantity, taxRate: it.tax_rate })),
    null, { amount: 0, taxRate: cfg.deliveryRate }, { roundOff: false }
  );
  if (bill.error) throw refuse(400, bill.error);
  if (bill.payableP <= 0) throw refuse(400, MSG.zero);
  return { items: out, bill };
}

// Day D at HH:MM shop time, as stored (UTC).
function atOnDay(day, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return toSqlUtc(new Date(localMidnightUtc(day, getTimezone()).getTime() + (h * 60 + m) * 60000));
}

/* Creates (existingSale null) or rewrites a hand-bill sale on `spare`. The
 * caller has locked every sale row (existing sale, old and new top-up) and
 * then the spare, and checked the spare's status. Returns the sale id. */
async function writeHandBill(db, { spare, existingSale = null, body, user, lockedSales = new Map(), saleNumber = null }) {
  if (!db.isMoneyTx) throw new Error('writeHandBill must run inside withMoneyTx');
  const shop = await db.prepare('SELECT gst_number FROM locations WHERE id = ?').get(spare.location_id);
  if (!shop || !String(shop.gst_number || '').trim()) throw refuse(409, MSG.shopGstin);

  // 1. Give an old top-up its amount back
  if (existingSale) {
    if (await db.prepare('SELECT 1 AS ok FROM refunds WHERE sale_id = ? LIMIT 1').get(existingSale.id)) throw refuse(409, MSG.refundEdit);
    const oldPay = await db.prepare('SELECT amount, reference_number FROM payments WHERE sale_id = ? ORDER BY id').all(existingSale.id);
    const old = placeOf(oldPay[0]);
    if (old.money_place === 'topup') {
      const top = lockedSales.get(old.topup_sale_id);
      if (!top) throw refuse(409, MSG.changed);
      const parts = await oldTopupParts(db, top, spare);
      await moveTopup(db, parts, oldPay.reduce((t, p) => t + paise(p.amount), 0));
    }
  }

  // 2. The bill
  const { items, bill } = await buildLines(db, body.lines);
  const totalP = bill.payableP;

  // 4 (before the sale is written; any refusal rolls the whole transaction
  // back). Take the amount off the new top-up.
  let payAt = atOnDay(spare.for_date, body.time);
  let outside = 1;
  let ref = body.money_place === 'register' ? 'paper:register' : 'paper:owner';
  if (body.money_place === 'topup') {
    const top = lockedSales.get(body.topup_sale_id);
    if (!top) throw refuse(409, MSG.topupGone);
    // Re-read: step 1 may just have changed this same top-up
    const fresh = await db.prepare('SELECT * FROM sales WHERE id = ?').get(top.id);
    const parts = await topupParts(db, fresh, spare);
    if (totalP > parts.leftP) throw refuse(409, tooMuch(parts.leftP));
    await moveTopup(db, parts, -totalP);
    payAt = parts.payment.created_at;
    outside = 0;
    ref = `paper:topup:${fresh.id}`;
  }

  // 3. The sale
  const saleAt = atOnDay(spare.for_date, body.time);
  const itemsTaxableP = bill.lines.reduce((t, l) => t + l.taxableP, 0);
  const itemsTaxP = bill.lines.reduce((t, l) => t + l.taxP, 0);
  const fields = [
    body.customer_name, body.customer_phone, itemsTaxableP / 100, itemsTaxP / 100, saleAt, spare.for_date, body.time,
    totalP / 100, bill.taxableP / 100, bill.cgstP / 100, bill.sgstP / 100,
    body.buyer_gstin, body.buyer_legal_name, body.buyer_address, body.note || '',
  ];
  let saleId;
  if (existingSale) {
    saleId = Number(existingSale.id);
    await db.prepare(`
      UPDATE sales SET customer_name = ?, customer_phone = ?, subtotal = ?, tax_total = ?, created_at = ?, scheduled_date = ?, scheduled_time = ?,
        grand_total = ?, taxable_total = ?, cgst_total = ?, sgst_total = ?, buyer_gstin = ?, buyer_legal_name = ?, buyer_address = ?,
        special_instructions = ?, discount_amount = 0, delivery_charges = 0, delivery_tax = 0, round_off = 0, payment_status = 'paid',
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(...fields, saleId);
    await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(saleId);
    await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(saleId);
  } else {
    // Taken by lockSalesThenSpare before the spare was locked
    const number = saleNumber || await generateSaleNumber(db, spare.location_id);
    const r = await db.prepare(`
      INSERT INTO sales (sale_number, location_id, customer_id, customer_name, customer_phone, subtotal, tax_total, discount_amount,
        delivery_charges, created_at, scheduled_date, scheduled_time, grand_total, payment_status, order_type, channel, priority, status,
        stock_deducted, created_by, sold_by, entry_mode, bill_version, round_off, delivery_tax, taxable_total, cgst_total, sgst_total,
        buyer_gstin, buyer_legal_name, buyer_address, special_instructions, customer_notes, is_credit_sale,
        invoice_number, invoice_fy, bill_date, billed_at, billed_by)
      VALUES (?, ?, NULL, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 'paid', 'walk_in', 'walk_in', 'normal', 'completed',
        0, ?, ?, 'spare', 2, 0, 0, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, ?)
    `).run(number, spare.location_id, body.customer_name, body.customer_phone, itemsTaxableP / 100, itemsTaxP / 100,
      saleAt, spare.for_date, body.time, totalP / 100, user.id, user.id,
      bill.taxableP / 100, bill.cgstP / 100, bill.sgstP / 100, body.buyer_gstin, body.buyer_legal_name, body.buyer_address, body.note || '',
      spare.invoice_number, spare.fy, spare.for_date, nowLocal(), user.id);
    saleId = Number(r.lastInsertRowid);
    await db.prepare('UPDATE bill_spares SET status = ?, sale_id = ?, filled_by = ?, filled_at = ? WHERE id = ?')
      .run('used', saleId, user.id, nowLocal(), spare.id);
  }

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const l = bill.lines[i];
    await db.prepare(`
      INSERT INTO sale_items (sale_id, product_id, material_id, product_name, quantity, unit_price, tax_rate, tax_amount, materials_deducted,
        from_product_stock, hsn_code, gross_amount, discount_amount, taxable_value, cgst_amount, sgst_amount)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)
    `).run(saleId, it.product_id, it.product_name, it.quantity, Math.round(l.unitTaxable * 100) / 100, it.tax_rate, l.taxP / 100,
      it.hsn_code, l.grossP / 100, l.discountP / 100, l.taxableP / 100, l.cgstP / 100, l.sgstP / 100);
  }
  await db.prepare(`
    INSERT INTO payments (sale_id, method, amount, reference_number, received_by, created_at, outside_register)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(saleId, body.method, totalP / 100, ref, user.id, payAt, outside);
  return saleId;
}

/* Takes a hand bill back: the top-up gets its amount back, the sale is
 * cancelled, the spare is Not used. Caller holds the sale rows then the spare. */
async function undoHandBill(db, { spare, sale, user, lockedSales = new Map(), note = null }) {
  if (!db.isMoneyTx) throw new Error('undoHandBill must run inside withMoneyTx');
  if (await db.prepare('SELECT 1 AS ok FROM refunds WHERE sale_id = ? LIMIT 1').get(sale.id)) throw refuse(409, MSG.refundBack);
  const pays = await db.prepare('SELECT amount, reference_number FROM payments WHERE sale_id = ? ORDER BY id').all(sale.id);
  const place = placeOf(pays[0]);
  const paidP = pays.reduce((t, p) => t + paise(p.amount), 0);
  if (place.money_place === 'topup') {
    const top = lockedSales.get(place.topup_sale_id);
    if (!top) throw refuse(409, MSG.changed);
    await moveTopup(db, await oldTopupParts(db, top, spare), paidP);
  }
  await db.prepare("UPDATE sales SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(sale.id);
  await reverseSaleEffects(db, sale, { paymentTotal: paidP / 100, userId: user.id });
  await db.prepare("UPDATE bill_spares SET status = 'not_used', note = COALESCE(?, note) WHERE id = ?").run(note, spare.id);
  return place;
}

// Close top-ups of the spare's shop and day that a hand bill can come from:
// the same test topupParts makes, so nothing listed is then refused.
async function listTopups(db, spare) {
  const { start, end } = shopDayRangeUtc(spare.for_date);
  const rows = await db.prepare(`
    SELECT s.* FROM sales s
    WHERE s.location_id = ? AND s.entry_mode = 'close_topup' AND s.status <> 'cancelled' AND s.billed_at IS NULL
      AND s.invoice_number IS NULL AND s.grand_total > 0 AND s.created_at >= ? AND s.created_at < ?
    ORDER BY s.created_at, s.id
  `).all(spare.location_id, start, end);
  const out = [];
  for (const sale of rows) {
    try {
      const parts = await topupParts(db, sale, spare);
      out.push({ sale_id: Number(sale.id), amount_left: parts.leftP / 100 });
    } catch (err) {
      if (!(err && err.handBill)) throw err;
    }
  }
  return out;
}

module.exports = {
  parseHandBill, writeHandBill, undoHandBill, listTopups, lockSalesThenSpare, oldTopupId, placeOf, snapshot,
  HAND_BILL_MESSAGES: MSG, SPARE_TAKEN_MESSAGE,
};
