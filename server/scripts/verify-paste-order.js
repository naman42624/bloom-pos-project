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

async function cleanup() {
  const db = await getDb();
  if (S.owner) { try { await ensureClosed(S.owner.token, TEST_LOCATION_ID); } catch (e) { console.error(`   (cleanup warning: register ${e.message})`); } }
  for (const id of S.saleIds) {
    try {
      await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM deliveries WHERE sale_id = ?').run(id);
      await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(id);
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
