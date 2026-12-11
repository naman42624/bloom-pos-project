#!/usr/bin/env node
/**
 * Live verification of the "Paste WhatsApp order" server pieces
 * (spec docs/superpowers/specs/2026-12-10-paste-whatsapp-order-design.md).
 * Local dev / bench only. Makes its own throwaway users and cleans up.
 */
require('./lib/alert-cleanup');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const h = require('./lib/verify-harness');

const { check, api, loginOwner, openRegister, ensureClosed, assert, getDb, TEST_LOCATION_ID } = h;

const tag = `PO${Date.now() % 1000000}`;
const S = { owner: null, userIds: [], saleIds: [], vendorIds: [], wordIds: [] };

async function makeUser(role, { location = true } = {}) {
  const db = await getDb();
  const hash = await bcrypt.hash(crypto.randomBytes(18).toString('hex'), 8);
  const phone = `97${String(Date.now()).slice(-6)}${String(S.userIds.length).padStart(2, '0')}`;
  const r = await db.prepare('INSERT INTO users (name, phone, password, role, is_active) VALUES (?, ?, ?, ?, 1)')
    .run(`${tag} ${role}`, phone, hash, role);
  const id = r.lastInsertRowid;
  S.userIds.push(id);
  if (location) await db.prepare('INSERT INTO user_locations (user_id, location_id) VALUES (?, ?)').run(id, TEST_LOCATION_ID);
  return { id, token: jwt.sign({ id }, process.env.JWT_SECRET) };
}

async function setup() {
  if (S.owner) return;
  S.owner = await loginOwner();
  S.manager = await makeUser('manager');
  S.staff = await makeUser('counter_staff');
  S.customer = await makeUser('customer', { location: false });
  S.register = await openRegister(S.owner.token, TEST_LOCATION_ID, 0);
}

function deliveryOrder(extra = {}) {
  return {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'whatsapp', skip_assignment: true,
    items: [{ product_name: `${tag} bouquet`, quantity: 1, unit_price: 1000, tax_rate: 0 }],
    customer_id: S.customer.id, sender_customer_id: S.customer.id,
    receiver_name: 'Paste Receiver', receiver_phone: '9000000001',
    delivery_address: '12 Paste Lane', scheduled_date: '2030-01-15',
    ...extra,
  };
}

async function createSale(token, body) {
  const r = await api('POST', '/sales', token, body);
  if (r.body && r.body.data && r.body.data.id) S.saleIds.push(r.body.data.id);
  return r;
}

async function regRow() {
  const db = await getDb();
  return db.prepare('SELECT expected_cash, total_upi_sales, total_cash_sales, total_card_sales FROM cash_registers WHERE id = ?').get(S.register.id);
}
async function dues(id) {
  const db = await getDb();
  return Number((await db.prepare('SELECT credit_balance FROM users WHERE id = ?').get(id)).credit_balance);
}

check('schema: new sales columns and tables exist', async () => {
  const db = await getDb();
  const want = [['sales', 'balance_open'], ['sales', 'vendor_id'], ['sales', 'vendor_order_ref'], ['sales', 'owner_paid_claim_at'],
    ['sales', 'owner_paid_claim_by'], ['vendors', 'name'], ['paste_order_words', 'phrase']];
  for (const [t, c] of want) {
    const row = await db.prepare('SELECT 1 AS ok FROM information_schema.columns WHERE table_name = ? AND column_name = ?').get(t, c);
    assert(row, `missing ${t}.${c}`);
  }
});

check('owner open-balance delivery with a UPI owner advance: no COD, no dues, no register', async () => {
  await setup();
  const before = await regRow();
  const duesBefore = await dues(S.customer.id);
  const r = await createSale(S.owner.token, deliveryOrder({ balance_open: true, owner_advance: { amount: 300, method: 'upi' } }));
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  const sale = r.body.data;
  assert(Number(sale.grand_total) === 1000, `total ${sale.grand_total}`);
  assert(sale.payment_status === 'partial', `payment_status ${sale.payment_status}`);
  assert(Number(sale.balance_open) === 1, `balance_open ${sale.balance_open}`);
  const db = await getDb();
  const del = await db.prepare('SELECT cod_amount, cod_status FROM deliveries WHERE sale_id = ?').get(sale.id);
  assert(del && Number(del.cod_amount) === 0, `cod ${JSON.stringify(del)}`);
  assert(del.cod_status === 'collected', `cod_status ${del.cod_status}`);
  const pays = await db.prepare('SELECT method, amount, outside_register, received_by, reference_number FROM payments WHERE sale_id = ?').all(sale.id);
  assert(pays.length === 1, `payments ${JSON.stringify(pays)}`);
  assert(Number(pays[0].outside_register) === 1 && Number(pays[0].received_by) === Number(S.owner.id), `payment ${JSON.stringify(pays[0])}`);
  assert(pays[0].method === 'upi' && Number(pays[0].amount) === 300 && pays[0].reference_number === 'OWNER-ADVANCE', `payment ${JSON.stringify(pays[0])}`);
  assert(await dues(S.customer.id) === duesBefore, 'customer dues changed');
  const after = await regRow();
  for (const k of ['expected_cash', 'total_upi_sales', 'total_cash_sales', 'total_card_sales']) {
    assert(Number(after[k]) === Number(before[k]), `register ${k} ${before[k]} -> ${after[k]}`);
  }
});

check('Quick Checkout pasted body saves sender, card message, rush, open balance and owner advance', async () => {
  await setup();
  const before = await regRow();
  const r = await createSale(S.owner.token, deliveryOrder({
    sender_name: 'Paste Sender', sender_message: 'Happy birthday', priority: 'rush', balance_open: true,
    owner_advance: { amount: 200, method: 'upi' }, payments: [],
  }));
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  const db = await getDb();
  const row = await db.prepare('SELECT sender_message, priority, balance_open FROM sales WHERE id = ?').get(id);
  assert(row.sender_message === 'Happy birthday', `sender_message ${row.sender_message}`);
  assert(row.priority === 'rush', `priority ${row.priority}`);
  assert(Number(row.balance_open) === 1, `balance_open ${row.balance_open}`);
  const pays = await db.prepare('SELECT outside_register, reference_number FROM payments WHERE sale_id = ?').all(id);
  assert(pays.length === 1 && Number(pays[0].outside_register) === 1 && pays[0].reference_number === 'OWNER-ADVANCE', `payments ${JSON.stringify(pays)}`);
  const after = await regRow();
  assert(Number(after.expected_cash) === Number(before.expected_cash), `expected_cash ${before.expected_cash} -> ${after.expected_cash}`);
});

check('owner cash advance with the register shut is still saved (never needs the register)', async () => {
  await setup();
  await ensureClosed(S.owner.token, TEST_LOCATION_ID);
  try {
    const r = await createSale(S.owner.token, deliveryOrder({ balance_open: true, owner_advance: { amount: 200, method: 'cash' } }));
    assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
    const db = await getDb();
    const pays = await db.prepare('SELECT method, amount, outside_register FROM payments WHERE sale_id = ?').all(r.body.data.id);
    assert(pays.length === 1 && pays[0].method === 'cash' && Number(pays[0].amount) === 200 && Number(pays[0].outside_register) === 1, JSON.stringify(pays));
  } finally {
    S.register = await openRegister(S.owner.token, TEST_LOCATION_ID, 0);
  }
});

check('same order without balance_open: COD 700 and dues +700 (unchanged)', async () => {
  await setup();
  const duesBefore = await dues(S.customer.id);
  const r = await createSale(S.owner.token, deliveryOrder({ owner_advance: { amount: 300, method: 'upi' } }));
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  const del = await db.prepare('SELECT cod_amount, cod_status FROM deliveries WHERE sale_id = ?').get(r.body.data.id);
  assert(Number(del.cod_amount) === 700 && del.cod_status === 'pending', `cod ${JSON.stringify(del)}`);
  assert(await dues(S.customer.id) === duesBefore + 700, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
});

check('manager: owner_advance is 403', async () => {
  await setup();
  const r = await createSale(S.manager.token, deliveryOrder({ owner_advance: { amount: 100, method: 'upi' } }));
  assert(r.status === 403, `status ${r.status}`);
  assert(r.body && r.body.message === 'Only the owner can record money they received.', `message ${r.body && r.body.message}`);
});

check('vendors: owner can create, list and update; duplicate name in another case is 409', async () => {
  await setup();
  const c = await api('POST', '/vendors', S.owner.token, { name: `${tag} Ferns`, phone: '9111111111', note: 'test' });
  assert(c.status === 201, `create ${c.status} ${JSON.stringify(c.body)}`);
  S.vendorIds.push(c.body.data.id);
  S.vendorId = c.body.data.id;
  const l = await api('GET', '/vendors', S.owner.token);
  assert(l.status === 200 && l.body.data.some((v) => v.id === S.vendorId && v.name === `${tag} Ferns`), `list ${l.status}`);
  const u = await api('PUT', `/vendors/${S.vendorId}`, S.owner.token, { note: 'changed' });
  assert(u.status === 200 && u.body.data.note === 'changed', `update ${u.status} ${JSON.stringify(u.body)}`);
  const d = await api('POST', '/vendors', S.owner.token, { name: `  ${tag} FERNS ` });
  if (d.body && d.body.data && d.body.data.id) S.vendorIds.push(d.body.data.id);
  assert(d.status === 409 && d.body.message === 'A vendor with that name already exists.', `dup ${d.status} ${JSON.stringify(d.body)}`);
});

check('vendors: manager gets 403 on list, create and update', async () => {
  await setup();
  const l = await api('GET', '/vendors', S.manager.token);
  const c = await api('POST', '/vendors', S.manager.token, { name: `${tag} Mgr` });
  if (c.body && c.body.data && c.body.data.id) S.vendorIds.push(c.body.data.id);
  const u = await api('PUT', `/vendors/${S.vendorId || 0}`, S.manager.token, { note: 'x' });
  assert(l.status === 403 && c.status === 403 && u.status === 403, `got ${l.status}/${c.status}/${u.status}`);
});

check('owner order saves vendor_id, vendor_order_ref and vendor_name', async () => {
  await setup();
  const r = await createSale(S.owner.token, deliveryOrder({ vendor_id: S.vendorId, vendor_order_ref: 'V-77', vendor_name: `${tag} Ferns` }));
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  const row = await db.prepare('SELECT vendor_id, vendor_order_ref, vendor_name FROM sales WHERE id = ?').get(r.body.data.id);
  assert(Number(row.vendor_id) === Number(S.vendorId) && row.vendor_order_ref === 'V-77' && row.vendor_name === `${tag} Ferns`, JSON.stringify(row));
  S.vendorSaleId = r.body.data.id;
});

check('manager reading an owner vendor order sees no vendor fields (detail and list)', async () => {
  await setup();
  const leaks = (o) => ['vendor_name', 'vendor_id', 'vendor_order_ref', 'owner_paid_claim_at', 'owner_paid_claim_by'].filter((k) => o && k in o);
  const d = await api('GET', `/sales/${S.vendorSaleId}`, S.manager.token);
  assert(d.status === 200, `detail ${d.status}`);
  assert(leaks(d.body.data).length === 0, `detail leaks ${leaks(d.body.data)}`);
  const l = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&limit=50`, S.manager.token);
  const rows = (l.body && (l.body.data || [])) || [];
  const row = (Array.isArray(rows) ? rows : rows.sales || []).find((x) => x.id === S.vendorSaleId);
  assert(row, 'vendor sale not in manager list');
  assert(leaks(row).length === 0, `list leaks ${leaks(row)}`);
  const o = await api('GET', `/sales/${S.vendorSaleId}`, S.owner.token);
  assert(Number(o.body.data.vendor_id) === Number(S.vendorId) && o.body.data.vendor_order_ref === 'V-77', 'owner does not see vendor fields');
});

check('manager: vendor_name / vendor_id / vendor_order_ref are saved as NULL and not returned', async () => {
  await setup();
  const r = await createSale(S.manager.token, deliveryOrder({ vendor_name: 'Mgr Vendor', vendor_id: S.vendorId, vendor_order_ref: 'X1' }));
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  const row = await db.prepare('SELECT vendor_id, vendor_order_ref, vendor_name FROM sales WHERE id = ?').get(r.body.data.id);
  assert(row.vendor_id === null && row.vendor_name === null && row.vendor_order_ref === null, JSON.stringify(row));
  const d = r.body.data;
  assert(!('vendor_name' in d) && !('vendor_id' in d) && !('vendor_order_ref' in d), 'vendor fields in manager response');
});

check('advance bigger than the order total is 400', async () => {
  await setup();
  const r = await createSale(S.owner.token, deliveryOrder({ balance_open: true, owner_advance: { amount: 1200, method: 'upi' } }));
  assert(r.status === 400 && r.body.message === "Advance can't be more than the order total.", `got ${r.status} ${r.body && r.body.message}`);
});

check('zero advance is 400', async () => {
  await setup();
  const r = await createSale(S.owner.token, deliveryOrder({ owner_advance: { amount: 0, method: 'upi' } }));
  assert(r.status === 400, `got ${r.status}`);
});

check('balance_open together with is_credit_sale is 400', async () => {
  await setup();
  const r = await createSale(S.owner.token, deliveryOrder({ balance_open: true, is_credit_sale: true }));
  assert(r.status === 400 && r.body.message === "Pick one: Counter or owner, or Add to customer's dues.", `got ${r.status} ${r.body && r.body.message}`);
});

check('words: counter_staff can read but not add; manager adds; vendor meaning and duplicates refused', async () => {
  await setup();
  const g = await api('GET', '/paste-words', S.staff.token);
  assert(g.status === 200 && Array.isArray(g.body.data), `staff GET ${g.status}`);
  const sp = await api('POST', '/paste-words', S.staff.token, { phrase: `${tag} loc`, meaning: 'address' });
  if (sp.body && sp.body.data && sp.body.data.id) S.wordIds.push(sp.body.data.id);
  assert(sp.status === 403, `staff POST ${sp.status}`);
  const mp = await api('POST', '/paste-words', S.manager.token, { phrase: `  ${tag} Loc  `, meaning: 'address' });
  if (mp.body && mp.body.data && mp.body.data.id) S.wordIds.push(mp.body.data.id);
  assert(mp.status === 201 && mp.body.data.phrase === `${tag} loc`.toLowerCase(), `manager POST ${mp.status} ${JSON.stringify(mp.body)}`);
  const v = await api('POST', '/paste-words', S.manager.token, { phrase: `${tag} by`, meaning: 'vendor' });
  if (v.body && v.body.data && v.body.data.id) S.wordIds.push(v.body.data.id);
  assert(v.status === 400, `vendor meaning ${v.status}`);
  const dup = await api('POST', '/paste-words', S.owner.token, { phrase: `${tag} LOC`, meaning: 'landmark' });
  if (dup.body && dup.body.data && dup.body.data.id) S.wordIds.push(dup.body.data.id);
  assert(dup.status === 409, `dup ${dup.status}`);
  const up = await api('PUT', `/paste-words/${mp.body.data.id}`, S.owner.token, { phrase: `${tag} location`, meaning: 'landmark' });
  assert(up.status === 200 && up.body.data.meaning === 'landmark', `PUT ${up.status} ${JSON.stringify(up.body)}`);
  const sd = await api('DELETE', `/paste-words/${mp.body.data.id}`, S.staff.token);
  assert(sd.status === 403, `staff DELETE ${sd.status}`);
  const md = await api('DELETE', `/paste-words/${mp.body.data.id}`, S.manager.token);
  assert(md.status === 200, `manager DELETE ${md.status}`);
});

// ── Task 4: no other route may change dues or COD on an open-balance order ──

async function openOrder(extra = {}) {
  const r = await createSale(S.owner.token, deliveryOrder({ balance_open: true, ...extra }));
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}
async function codRow(saleId) {
  const db = await getDb();
  return db.prepare('SELECT id, cod_amount, cod_status, status FROM deliveries WHERE sale_id = ?').get(saleId);
}
async function saleRow(saleId) {
  const db = await getDb();
  return db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
}

check('open balance: pickup with a 200 cash payment leaves dues alone, register cash +200', async () => {
  await setup();
  const r = await createSale(S.owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'whatsapp', skip_assignment: true, balance_open: true,
    items: [{ product_name: `${tag} pickup`, quantity: 1, unit_price: 200, tax_rate: 0 }], customer_id: S.customer.id,
  });
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  await db.prepare("UPDATE sales SET status = 'ready', pickup_status = 'ready_for_pickup', stock_deducted = 1 WHERE id = ?").run(r.body.data.id);
  const duesBefore = await dues(S.customer.id);
  const regBefore = await regRow();
  const p = await api('PUT', `/deliveries/pickup/${r.body.data.id}/picked-up`, S.owner.token, { payment_method: 'cash', payment_amount: 200 });
  assert(p.status === 200, `pickup ${p.status} ${JSON.stringify(p.body)}`);
  assert(Number((await regRow()).expected_cash) === Number(regBefore.expected_cash) + 200, 'register cash did not rise by 200');
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
});

check('open balance: a 100 UPI payment leaves dues alone and adds no COD', async () => {
  await setup();
  const sale = await openOrder();
  const duesBefore = await dues(S.customer.id);
  const p = await api('POST', `/sales/${sale.id}/payments`, S.owner.token, { method: 'upi', amount: 100, reference_number: 'T4' });
  assert(p.status === 201, `payment ${p.status} ${JSON.stringify(p.body)}`);
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
  const del = await codRow(sale.id);
  assert(Number(del.cod_amount) === 0 && del.cod_status === 'collected', `cod ${JSON.stringify(del)}`);
});

check('open balance: a write-off leaves dues alone', async () => {
  await setup();
  const sale = await openOrder();
  const duesBefore = await dues(S.customer.id);
  const r = await api('POST', `/sales/${sale.id}/resolve-balance`, S.owner.token, { action: 'write_off' });
  assert(r.status === 200, `write-off ${r.status} ${JSON.stringify(r.body)}`);
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
});

check('open balance: Edit Sale changing the total leaves dues alone and adds no COD', async () => {
  await setup();
  const sale = await openOrder();
  const db = await getDb();
  const item = await db.prepare('SELECT id FROM sale_items WHERE sale_id = ?').get(sale.id);
  const duesBefore = await dues(S.customer.id);
  const e = await api('PUT', `/sales/${sale.id}`, S.owner.token, { items: [{ id: item.id, unit_price: 1500 }] });
  assert(e.status === 200, `edit ${e.status} ${JSON.stringify(e.body)}`);
  assert(Number((await saleRow(sale.id)).grand_total) === 1500, 'total did not change');
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
  const del = await codRow(sale.id);
  assert(Number(del.cod_amount) === 0 && del.cod_status === 'collected', `cod ${JSON.stringify(del)}`);
});

check('open balance: Edit Sale changing the payment leaves dues alone and adds no COD', async () => {
  await setup();
  const sale = await openOrder();
  const duesBefore = await dues(S.customer.id);
  const e = await api('PUT', `/sales/${sale.id}`, S.owner.token, { payments: [{ method: 'upi', amount: 400 }] });
  assert(e.status === 200, `edit ${e.status} ${JSON.stringify(e.body)}`);
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
  const del = await codRow(sale.id);
  assert(Number(del.cod_amount) === 0 && del.cod_status === 'collected', `cod ${JSON.stringify(del)}`);
});

check('open balance: refund then cancel leaves dues alone at each step', async () => {
  await setup();
  const sale = await openOrder();
  const duesBefore = await dues(S.customer.id);
  const p = await api('POST', `/sales/${sale.id}/payments`, S.owner.token, { method: 'upi', amount: 100, reference_number: 'T4R' });
  assert(p.status === 201, `payment ${p.status} ${JSON.stringify(p.body)}`);
  assert(await dues(S.customer.id) === duesBefore, 'dues moved on payment');
  const rf = await api('POST', `/sales/${sale.id}/refund`, S.owner.token, { amount: 100, reason: 'test', refund_method: 'upi' });
  assert(rf.status === 200 || rf.status === 201, `refund ${rf.status} ${JSON.stringify(rf.body)}`);
  assert(await dues(S.customer.id) === duesBefore, 'dues moved on refund');
  const c = await api('PUT', `/sales/${sale.id}/cancel`, S.owner.token, { reason: 'test' });
  assert(c.status === 200, `cancel ${c.status} ${JSON.stringify(c.body)}`);
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)} on cancel`);
});

check('open balance: pickup turned into delivery gets no COD', async () => {
  await setup();
  const r = await createSale(S.owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'whatsapp', skip_assignment: true, balance_open: true,
    items: [{ product_name: `${tag} conv`, quantity: 1, unit_price: 500, tax_rate: 0 }], customer_id: S.customer.id,
  });
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const duesBefore = await dues(S.customer.id);
  const c = await api('PUT', `/sales/${r.body.data.id}/convert-type`, S.owner.token, { new_order_type: 'delivery', delivery_address: '3 Conv Road', delivery_charges: 50 });
  assert(c.status === 200, `convert ${c.status} ${JSON.stringify(c.body)}`);
  const del = await codRow(r.body.data.id);
  assert(del && Number(del.cod_amount) === 0 && del.cod_status === 'collected', `cod ${JSON.stringify(del)}`);
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
});

check('open balance: delivered with no COD after a part payment; COD not left pending', async () => {
  await setup();
  if (!S.rider) S.rider = await makeUser('delivery_partner');
  const sale = await openOrder();
  const duesBefore = await dues(S.customer.id);
  const p = await api('POST', `/sales/${sale.id}/payments`, S.owner.token, { method: 'upi', amount: 100, reference_number: 'T4D' });
  assert(p.status === 201, `payment ${p.status} ${JSON.stringify(p.body)}`);
  const db = await getDb();
  await db.prepare("UPDATE sales SET status = 'ready', stock_deducted = 1 WHERE id = ?").run(sale.id);
  const del = await codRow(sale.id);
  const a = await api('PUT', `/deliveries/${del.id}/assign`, S.owner.token, { delivery_partner_id: S.rider.id });
  assert(a.status === 200, `assign ${a.status} ${JSON.stringify(a.body)}`);
  const pk = await api('PUT', `/deliveries/${del.id}/pickup`, S.owner.token, {});
  assert(pk.status === 200, `pickup ${pk.status} ${JSON.stringify(pk.body)}`);
  const d = await api('PUT', `/deliveries/${del.id}/deliver`, S.owner.token, {});
  assert(d.status === 200, `deliver ${d.status} ${JSON.stringify(d.body)}`);
  const after = await codRow(sale.id);
  assert(after.status === 'delivered', `status ${after.status}`);
  assert(after.cod_status !== 'pending' && Number(after.cod_amount) === 0, `cod ${JSON.stringify(after)}`);
  assert(await dues(S.customer.id) === duesBefore, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
});

check('open balance: turning it into a dues order moves the balance into dues once', async () => {
  await setup();
  const sale = await openOrder({ owner_advance: { amount: 300, method: 'upi' } });
  const duesBefore = await dues(S.customer.id);
  const r = await api('POST', `/sales/${sale.id}/resolve-balance`, S.owner.token, { action: 'credit' });
  assert(r.status === 200, `credit ${r.status} ${JSON.stringify(r.body)}`);
  assert(await dues(S.customer.id) === duesBefore + 700, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
  const row = await saleRow(sale.id);
  assert(Number(row.balance_open) === 0 && Number(row.is_credit_sale) === 1, `flags ${row.balance_open}/${row.is_credit_sale}`);
  const p = await api('POST', `/sales/${sale.id}/payments`, S.owner.token, { method: 'upi', amount: 200, reference_number: 'T4C' });
  assert(p.status === 201, `payment ${p.status}`);
  assert(await dues(S.customer.id) === duesBefore + 500, `dues after payment ${await dues(S.customer.id)}`);
});

check('open balance: delivery convert-payment to_credit moves the balance into dues once', async () => {
  await setup();
  const sale = await openOrder();
  const duesBefore = await dues(S.customer.id);
  const del = await codRow(sale.id);
  const r = await api('POST', `/deliveries/${del.id}/convert-payment`, S.owner.token, { action: 'to_credit' });
  assert(r.status === 200, `to_credit ${r.status} ${JSON.stringify(r.body)}`);
  assert(await dues(S.customer.id) === duesBefore + 1000, `dues ${duesBefore} -> ${await dues(S.customer.id)}`);
  const row = await saleRow(sale.id);
  assert(Number(row.balance_open) === 0 && Number(row.is_credit_sale) === 1, `flags ${row.balance_open}/${row.is_credit_sale}`);
});

check('convert pickup to delivery: a credit (not open) sale keeps the COD it got before; an open one gets 0', async () => {
  await setup();
  const pickup = (extra) => createSale(S.owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'walk_in', skip_assignment: true,
    items: [{ product_name: `${tag} credconv`, quantity: 1, unit_price: 400, tax_rate: 0 }], customer_id: S.customer.id, ...extra,
  });
  const credit = await pickup({ is_credit_sale: true });
  const open = await pickup({ balance_open: true });
  assert(credit.status === 201 && open.status === 201, `create ${credit.status}/${open.status}`);
  for (const r of [credit, open]) {
    const c = await api('PUT', `/sales/${r.body.data.id}/convert-type`, S.owner.token, { new_order_type: 'delivery', delivery_address: '4 Credit Road', delivery_charges: 50 });
    assert(c.status === 200, `convert ${c.status} ${JSON.stringify(c.body)}`);
  }
  // 79796fa: the new delivery row took the full unpaid amount, credit or not
  const dc = await codRow(credit.body.data.id);
  assert(Number(dc.cod_amount) === 450 && dc.cod_status === 'pending', `credit cod ${JSON.stringify(dc)}`);
  const dop = await codRow(open.body.data.id);
  assert(Number(dop.cod_amount) === 0 && dop.cod_status === 'collected', `open cod ${JSON.stringify(dop)}`);
});

check('owner-only fields never appear in any non-owner response (lists, detail, audit, deliveries, payments)', async () => {
  await setup();
  const db = await getDb();
  const vname = `${tag}VendorShop`;
  const vref = `${tag}REF77`;
  const v = await db.prepare('INSERT INTO vendors (name) VALUES (?) RETURNING id').get(`${tag}VendorRow`);
  S.vendorIds.push(v.id);
  const r = await createSale(S.owner.token, deliveryOrder({
    balance_open: true, owner_advance: { amount: 200, method: 'upi' },
    vendor_name: vname, vendor_id: v.id, vendor_order_ref: vref,
  }));
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.data.id;
  await db.prepare('UPDATE sales SET owner_paid_claim_at = CURRENT_TIMESTAMP, owner_paid_claim_by = ? WHERE id = ?').run(S.staff.id, id);
  // an audit row that carries the owner fields, like an Edit Sale snapshot
  await db.prepare("INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at) VALUES ('sale', ?, ?, 'update', ?, ?, CURRENT_TIMESTAMP)")
    .run(id, S.staff.id, JSON.stringify({ vendor_name: vname, vendor_order_ref: vref, vendor_id: v.id, payments: [{ outside_register: 1, received_by: 1 }] }), JSON.stringify({ vendor_name: vname, owner_paid_claim_at: 'x' }));
  const delivery = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(id);
  const sale = await db.prepare('SELECT sale_number FROM sales WHERE id = ?').get(id);
  // Non-vacuous: the owner advance row really exists before anything is checked for leaks
  const advRow = await db.prepare("SELECT id, received_by FROM payments WHERE sale_id = ? AND outside_register = 1 AND reference_number = 'OWNER-ADVANCE'").get(id);
  assert(advRow && advRow.received_by != null, `no owner advance payment row to check (${JSON.stringify(advRow)})`);
  const bad = [vname, vref, 'vendor_id', 'owner_paid_claim', 'vendor_order_ref', 'vendor_name', `${tag}VendorRow`, 'OWNER-'];
  const paths = [
    '/sales', '/sales?search=9000000001', `/sales?search=${encodeURIComponent(sale.sale_number)}`, '/sales?order_type=pickup',
    `/sales/${id}`, `/sales/${id}/audit-logs`, '/deliveries', delivery ? `/deliveries/${delivery.id}` : null,
    `/deliveries/${delivery && delivery.id}/checklist`, '/deliveries/at-risk', '/deliveries/settlements/unsettled',
    `/customers/${S.customer.id}`, `/customers/${S.customer.id}/orders`, `/customers/${S.customer.id}/credits?includeAllOrders=true`, `/customers/${S.customer.id}/credits`, `/track/${''}`,
  ].filter(Boolean);
  const seen = [];
  let detailChecked = 0;
  for (const who of ['manager', 'staff']) {
    for (const path of paths) {
      if (path === '/track/') continue;
      const res = await api('GET', path, S[who].token);
      const text = JSON.stringify(res.body);
      seen.push(`${who} ${path} ${res.status}`);
      for (const b of bad) assert(!text.includes(b), `${who} GET ${path} leaked "${b}"`);
      if (path === `/sales/${id}`) {
        assert(res.status === 200, `${who} detail ${res.status}`);
        const outside = (res.body.data.payments || []).filter((pay) => Number(pay.outside_register) === 1);
        assert(outside.length >= 1, `${who} detail has no outside-register payment to check`);
        detailChecked += 1;
        for (const pay of outside) {
          assert(!('received_by' in pay) && !('received_by_name' in pay), `${who} sees who took the advance`);
        }
      }
    }
  }
  assert(detailChecked === 2, `payment leak check ran ${detailChecked} times, not 2`);
  // the credits ledger must carry the advance row for staff too, minus the owner wording
  for (const who of ['manager', 'staff']) {
    const led = await api('GET', `/customers/${S.customer.id}/credits?includeAllOrders=true`, S[who].token);
    const rows = (led.body && led.body.data && (led.body.data.transactions || led.body.data.rows || led.body.data)) || [];
    const arr = Array.isArray(rows) ? rows : [];
    const adv = arr.filter((x) => x.source_table === 'payments' && Number(x.sale_id) === id);
    assert(adv.length >= 1, `${who} credits ledger has no payment row to check (${led.status} ${JSON.stringify(led.body).slice(0, 200)})`);
    for (const x of adv) assert(x.recorded_by == null && x.received_by_name == null && x.reference_number == null, `${who} credits row names the owner: ${JSON.stringify(x)}`);
  }
  const ledOwner = await api('GET', `/customers/${S.customer.id}/credits?includeAllOrders=true`, S.owner.token);
  assert(JSON.stringify(ledOwner.body).includes('OWNER-ADVANCE'), 'owner lost the OWNER-ADVANCE reference in the credits ledger');
  // the owner still sees everything on the detail
  const own = await api('GET', `/sales/${id}`, S.owner.token);
  const ot = JSON.stringify(own.body);
  assert(ot.includes(vname) && ot.includes(vref) && ot.includes('vendor_id') && ot.includes('owner_paid_claim_at'), 'owner lost the vendor fields on detail');
  const oa = await api('GET', `/sales/${id}/audit-logs`, S.owner.token);
  assert(JSON.stringify(oa.body).includes(vname), 'owner lost vendor in audit log');
  // staff add-payment style responses (PUT edit) also clean
  const upd = await api('PUT', `/sales/${id}`, S.manager.token, { special_instructions: 'x' });
  const ut = JSON.stringify(upd.body);
  for (const b of bad) assert(!ut.includes(b), `manager PUT /sales/:id leaked "${b}" (${upd.status})`);
});

// ── Task 6: "customer says they paid the owner" at pickup ──

async function readyPickup(extra = {}, price = 350) {
  const r = await createSale(S.owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'whatsapp', skip_assignment: true,
    items: [{ product_name: `${tag} claim`, quantity: 1, unit_price: price, tax_rate: 0 }], customer_id: S.customer.id, ...extra,
  });
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  await db.prepare("UPDATE sales SET status = 'ready', pickup_status = 'ready_for_pickup', stock_deducted = 1 WHERE id = ?").run(r.body.data.id);
  return r.body.data.id;
}

check('claim: counter staff hands over an open order with 350 due; no money moves, claim stamped', async () => {
  await setup();
  const id = await readyPickup({ balance_open: true });
  const duesBefore = await dues(S.customer.id);
  const regBefore = await regRow();
  const p = await api('PUT', `/deliveries/pickup/${id}/picked-up`, S.staff.token, { owner_paid_claim: true });
  assert(p.status === 200, `claim ${p.status} ${JSON.stringify(p.body)}`);
  const row = await saleRow(id);
  assert(row.pickup_status === 'picked_up' && row.status === 'completed', 'not picked up');
  assert(row.owner_paid_claim_at && Number(row.owner_paid_claim_by) === S.staff.id, 'claim not stamped');
  // Stamped in UTC like every other server time stamp (nowLocal), not the DB session clock
  const skew = await (await getDb()).prepare("SELECT ABS(EXTRACT(EPOCH FROM (owner_paid_claim_at - (NOW() AT TIME ZONE 'UTC')))) AS s FROM sales WHERE id = ?").get(id);
  assert(Number(skew.s) < 120, `claim stamp is ${Math.round(Number(skew.s) / 60)} minutes off UTC now`);
  assert(await dues(S.customer.id) === duesBefore, 'dues changed');
  const regAfter = await regRow();
  assert(Number(regAfter.expected_cash) === Number(regBefore.expected_cash), 'register changed');
  const db = await getDb();
  const pay = await db.prepare('SELECT COUNT(*) AS c FROM payments WHERE sale_id = ?').get(id);
  assert(Number(pay.c) === 0, 'a payment was recorded');
  const d = await api('GET', `/sales/${id}`, S.staff.token);
  assert(!JSON.stringify(d.body).includes('owner_paid_claim'), 'claim leaked to staff');
});

check('claim: refused on a normal order and nothing is picked up', async () => {
  await setup();
  const id = await readyPickup({});
  const p = await api('PUT', `/deliveries/pickup/${id}/picked-up`, S.staff.token, { owner_paid_claim: true });
  assert(p.status === 400 && /paid at the counter/.test(p.body.message), `got ${p.status} ${JSON.stringify(p.body)}`);
  const row = await saleRow(id);
  assert(row.pickup_status !== 'picked_up' && !row.owner_paid_claim_at, 'order changed');
});

check('claim: refused on an open order that is already paid in full', async () => {
  await setup();
  const id = await readyPickup({ balance_open: true }, 100);
  const p1 = await api('PUT', `/deliveries/pickup/${id}/picked-up`, S.staff.token, { payment_method: 'cash', payment_amount: 100 });
  assert(p1.status === 200, `paid pickup ${p1.status}`);
  const id2 = await readyPickup({ balance_open: true }, 100);
  const db = await getDb();
  await db.prepare("INSERT INTO payments (sale_id, method, amount, received_by) VALUES (?, 'upi', 100, ?)").run(id2, S.owner.id);
  const p2 = await api('PUT', `/deliveries/pickup/${id2}/picked-up`, S.staff.token, { owner_paid_claim: true });
  assert(p2.status === 400, `claim on paid ${p2.status}`);
  const p3 = await api('PUT', `/deliveries/pickup/${id2}/picked-up`, S.staff.token, {});
  assert(p3.status === 200, `plain pickup ${p3.status}`);
  assert(!(await saleRow(id2)).owner_paid_claim_at, 'claim stamped on paid order');
});

check('claim: status route lets a claimed open order complete, not an unclaimed one', async () => {
  await setup();
  const id = await readyPickup({ balance_open: true });
  const no = await api('PUT', `/sales/${id}/status`, S.manager.token, { status: 'completed' });
  assert(no.status === 400, `unclaimed ${no.status}`);
  const db = await getDb();
  await db.prepare('UPDATE sales SET owner_paid_claim_at = CURRENT_TIMESTAMP, owner_paid_claim_by = ? WHERE id = ?').run(S.staff.id, id);
  const yes = await api('PUT', `/sales/${id}/status`, S.manager.token, { status: 'completed' });
  assert(yes.status === 200, `claimed ${yes.status} ${JSON.stringify(yes.body)}`);
});

async function cleanup() {
  const db = await getDb();
  if (S.owner) { try { await ensureClosed(S.owner.token, TEST_LOCATION_ID); } catch (e) { console.error(`   (cleanup warning: register ${e.message})`); } }
  for (const id of S.saleIds) {
    try {
      await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM delivery_load_checks WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(id);
      await db.prepare('DELETE FROM delivery_collections WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(id);
      await db.prepare('DELETE FROM delivery_proofs WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(id);
      await db.prepare('DELETE FROM deliveries WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM refunds WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(id);
      await db.prepare("DELETE FROM audit_logs WHERE entity_type = 'sale' AND entity_id = ?").run(id);
      await db.prepare('DELETE FROM sales WHERE id = ?').run(id);
    } catch (err) { console.error(`   (cleanup warning: sale ${id}: ${err.message})`); }
  }
  for (const id of S.wordIds) { try { await db.prepare('DELETE FROM paste_order_words WHERE id = ?').run(id); } catch (_e) { /* table may not exist yet */ } }
  for (const id of S.vendorIds) { try { await db.prepare('DELETE FROM vendors WHERE id = ?').run(id); } catch (_e) { /* table may not exist yet */ } }
  for (const id of S.userIds) {
    try {
      await db.prepare('DELETE FROM notifications WHERE user_id = ?').run(id);
    } catch (_e) { /* optional */ }
    try {
      await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    } catch (err) { console.error(`   (cleanup warning: user ${id}: ${err.message})`); }
  }
}

h.run({ cleanup });
