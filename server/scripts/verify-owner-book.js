#!/usr/bin/env node
/**
 * Live verification of the owner order book (paste-order spec §7, §8):
 * GET /api/owner-book, mark-paid, undo, claims and statements.
 * Local dev / bench only. Makes its own throwaway users and cleans up.
 */
require('./lib/alert-cleanup');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const h = require('./lib/verify-harness');

const { check, api, loginOwner, openRegister, ensureClosed, assert, getDb, TEST_LOCATION_ID } = h;

const tag = `OB${Date.now() % 1000000}`;
const S = { owner: null, userIds: [], saleIds: [], vendorIds: [] };
const FY_FROM = '2026-04-01';
const FY_TO = '2027-03-31';

async function makeUser(role, { location = true } = {}) {
  const db = await getDb();
  const hash = await bcrypt.hash(crypto.randomBytes(18).toString('hex'), 8);
  const phone = `96${String(Date.now()).slice(-6)}${String(S.userIds.length).padStart(2, '0')}`;
  const r = await db.prepare('INSERT INTO users (name, phone, password, role, is_active) VALUES (?, ?, ?, ?, 1)')
    .run(`${tag} ${role} ${S.userIds.length}`, phone, hash, role);
  const id = r.lastInsertRowid;
  S.userIds.push(id);
  if (location) await db.prepare('INSERT INTO user_locations (user_id, location_id) VALUES (?, ?)').run(id, TEST_LOCATION_ID);
  return { id, token: jwt.sign({ id }, process.env.JWT_SECRET) };
}

function deliveryOrder(customerId, extra = {}) {
  return {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'whatsapp', skip_assignment: true,
    items: [{ product_name: `${tag} bouquet`, quantity: 1, unit_price: 1000, tax_rate: 0 }],
    customer_id: customerId, sender_customer_id: customerId,
    receiver_name: 'Book Receiver', receiver_phone: '9000000002',
    delivery_address: '5 Book Lane', scheduled_date: '2030-01-15',
    ...extra,
  };
}

async function createSale(body) {
  const r = await api('POST', '/sales', S.owner.token, body);
  assert(r.status === 201, `create ${r.status} ${JSON.stringify(r.body)}`);
  S.saleIds.push(r.body.data.id);
  return r.body.data;
}

async function pickupOrder(customerId, price, extra = {}) {
  return createSale({
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'whatsapp', skip_assignment: true,
    items: [{ product_name: `${tag} pick`, quantity: 1, unit_price: price, tax_rate: 0 }], customer_id: customerId, ...extra,
  });
}

async function setCreatedAt(saleId, utc) {
  const db = await getDb();
  await db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(utc, saleId);
}

async function regRow() {
  const db = await getDb();
  return db.prepare('SELECT expected_cash, total_upi_sales, total_cash_sales, total_card_sales FROM cash_registers WHERE id = ?').get(S.register.id);
}
async function dues(id) {
  const db = await getDb();
  return Number((await db.prepare('SELECT credit_balance FROM users WHERE id = ?').get(id)).credit_balance);
}
async function saleRow(id) {
  const db = await getDb();
  return db.prepare('SELECT * FROM sales WHERE id = ?').get(id);
}
async function codRow(id) {
  const db = await getDb();
  return db.prepare('SELECT cod_amount, cod_status, status FROM deliveries WHERE sale_id = ?').get(id);
}

async function book(tab, { from = FY_FROM, to = FY_TO, q = tag } = {}) {
  const qs = [`tab=${tab}`, from ? `from=${from}` : '', to ? `to=${to}` : '', q ? `q=${encodeURIComponent(q)}` : ''].filter(Boolean).join('&');
  const r = await api('GET', `/owner-book?${qs}`, S.owner.token);
  assert(r.status === 200, `book ${tab} ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}
const findOrder = (data, id) => {
  for (const g of data.groups) {
    const o = g.orders.find((x) => Number(x.id) === Number(id));
    if (o) return { group: g, order: o };
  }
  return null;
};

async function setup() {
  if (S.owner) return;
  S.owner = await loginOwner();
  S.manager = await makeUser('manager');
  S.custA = await makeUser('customer', { location: false });
  S.custB = await makeUser('customer', { location: false });
  S.register = await openRegister(S.owner.token, TEST_LOCATION_ID, 0);
  const v = await api('POST', '/vendors', S.owner.token, { name: `${tag} Lilies` });
  assert(v.status === 201, `vendor ${v.status}`);
  S.vendor = v.body.data;
  S.vendorIds.push(S.vendor.id);
  // A: a vendor order on normal terms (COD 1000, dues +1000)
  S.A = await createSale(deliveryOrder(S.custA.id, { vendor_id: S.vendor.id, vendor_order_ref: `${tag}-V1`, vendor_name: S.vendor.name }));
  // B: an open-balance customer order with a 300 owner advance
  S.B = await createSale(deliveryOrder(S.custB.id, { balance_open: true, owner_advance: { amount: 300, method: 'upi' } }));
  // C and D: open-balance pickups with a pickup claim
  S.C = await pickupOrder(S.custB.id, 400, { balance_open: true });
  S.D = await pickupOrder(S.custB.id, 450, { balance_open: true });
  const db = await getDb();
  for (const id of [S.C.id, S.D.id]) {
    await db.prepare('UPDATE sales SET owner_paid_claim_at = CURRENT_TIMESTAMP, owner_paid_claim_by = ? WHERE id = ?').run(S.manager.id, id);
  }
  // E (31 Mar 2026) and F (1 Apr 2026, shop time), name-only vendor
  S.E = await pickupOrder(S.custB.id, 111, { vendor_name: `${tag} OldName` });
  S.F = await pickupOrder(S.custB.id, 222, { vendor_name: `${tag} OldName` });
  await setCreatedAt(S.E.id, '2026-03-31 12:00:00'); // 17:30 IST on 31 Mar
  await setCreatedAt(S.F.id, '2026-03-31 19:00:00'); // 00:30 IST on 1 Apr
  // G: a vendor order well outside the statement range
  S.G = await createSale(deliveryOrder(S.custA.id, { vendor_id: S.vendor.id, balance_open: true }));
  await setCreatedAt(S.G.id, '2025-06-10 06:30:00');
}

check('manager gets 403 on every owner-book route', async () => {
  await setup();
  const t = S.manager.token;
  const calls = [
    ['GET', '/owner-book?tab=unpaid'],
    ['POST', '/owner-book/mark-paid', { sale_ids: [S.A.id] }],
    ['DELETE', '/owner-book/payments/1'],
    ['POST', `/owner-book/${S.C.id}/claim`, { action: 'confirm' }],
    ['GET', `/owner-book/statement?vendor_id=${S.vendor.id}`],
  ];
  for (const [m, p, b] of calls) {
    const r = await api(m, p, t, b);
    assert(r.status === 403, `${m} ${p} -> ${r.status}`);
  }
  assert(!(await saleRow(S.A.id)).payment_status.startsWith('paid'), 'manager call changed A');
});

check('book: vendor order in its vendor group, open-balance order in the customer group, claims in Check', async () => {
  await setup();
  const d = await book('unpaid');
  const a = findOrder(d, S.A.id);
  assert(a, 'A missing from unpaid');
  assert(a.group.kind === 'vendor' && Number(a.group.vendor_id) === Number(S.vendor.id) && a.group.name === S.vendor.name, `A group ${JSON.stringify(a.group.name)}`);
  assert(a.order.vendor_order_ref === `${tag}-V1`, `ref ${a.order.vendor_order_ref}`);
  assert(Number(a.order.left) === 1000 && Number(a.order.grand_total) === 1000, `A left ${a.order.left}`);
  assert(a.order.items_short.includes(`${tag} bouquet`), `items_short ${a.order.items_short}`);
  const b = findOrder(d, S.B.id);
  assert(b, 'B missing from unpaid');
  assert(b.group.kind === 'customer' && b.group.vendor_id === null, `B group ${b.group.kind}`);
  assert(Number(b.order.owner_received) === 300 && Number(b.order.shop_received) === 0 && Number(b.order.left) === 700, `B ${JSON.stringify(b.order)}`);
  assert(!findOrder(d, S.C.id) && !findOrder(d, S.D.id), 'claimed orders listed as unpaid');
  // vendor groups first
  const firstCustomer = d.groups.findIndex((g) => g.kind === 'customer');
  const lastVendor = d.groups.map((g) => g.kind).lastIndexOf('vendor');
  assert(firstCustomer === -1 || lastVendor < firstCustomer, 'vendor groups are not first');
  // group due = sum of its orders left
  for (const g of d.groups) {
    const sum = g.orders.reduce((t, o) => t + Number(o.left), 0);
    assert(Math.abs(sum - Number(g.due)) < 0.01, `group ${g.name} due ${g.due} vs ${sum}`);
  }
  const total = d.groups.reduce((t, g) => t + Number(g.due), 0);
  assert(Math.abs(total - Number(d.totals.due)) < 0.01, `totals.due ${d.totals.due} vs ${total}`);
  const chk = await book('check');
  assert(findOrder(chk, S.C.id) && findOrder(chk, S.D.id), 'claims missing from Check');
  assert(findOrder(chk, S.C.id).order.claim_at, 'claim_at missing');
});

check('financial year: 31 Mar 2026 order is out, 1 Apr 2026 order is in; default range is the current year', async () => {
  await setup();
  const d = await book('unpaid');
  assert(!findOrder(d, S.E.id), 'E (31 Mar) is in FY 2026-27');
  const f = findOrder(d, S.F.id);
  assert(f, 'F (1 Apr) missing from FY 2026-27');
  assert(f.group.kind === 'vendor' && f.group.vendor_id === null && f.group.name === `${tag} OldName`, `F group ${JSON.stringify(f.group)}`);
  const prev = await book('unpaid', { from: '2025-04-01', to: '2026-03-31' });
  assert(findOrder(prev, S.E.id) && !findOrder(prev, S.F.id), 'FY 2025-26 split wrong');
  const r = await api('GET', '/owner-book?tab=unpaid', S.owner.token);
  assert(r.status === 200, `default ${r.status}`);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const y = Number(today.slice(0, 4)); const m = Number(today.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  const want = [`${start}-04-01`, `${start + 1}-03-31`];
  if (today.startsWith('2026-12')) assert(want[0] === '2026-04-01' && want[1] === '2027-03-31', 'expected range');
  assert(r.body.data.from === want[0] && r.body.data.to === want[1], `default range ${r.body.data.from}..${r.body.data.to}`);
});

check('mark-paid: validation (no ids, more than 500, bad date)', async () => {
  await setup();
  const a = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: [] });
  assert(a.status === 400, `empty ${a.status}`);
  const big = Array.from({ length: 501 }, (_, i) => i + 1);
  const b = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: big });
  assert(b.status === 400, `501 ids ${b.status}`);
  const c = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: [S.A.id], paid_on: '12/01/2026' });
  assert(c.status === 400, `bad date ${c.status}`);
  assert((await saleRow(S.A.id)).payment_status === 'pending', 'A changed by a refused call');
});

check('mark-paid two orders: outside-register UPI payments, register unchanged, dues only for the normal order, COD cleared', async () => {
  await setup();
  const before = await regRow();
  const duesA = await dues(S.custA.id);
  const duesB = await dues(S.custB.id);
  const r = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: [S.A.id, S.B.id, 999999999], paid_on: '2026-12-01' });
  assert(r.status === 200, `mark ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.body.data.marked === 2 && Number(r.body.data.amount) === 1700 && r.body.data.skipped === 1, `result ${JSON.stringify(r.body.data)}`);
  const db = await getDb();
  for (const [id, amt] of [[S.A.id, 1000], [S.B.id, 700]]) {
    const pays = await db.prepare("SELECT method, amount, outside_register, received_by, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS at FROM payments WHERE sale_id = ? AND reference_number = 'OWNER-BOOK'").all(id);
    assert(pays.length === 1, `pays ${id} ${JSON.stringify(pays)}`);
    const p = pays[0];
    assert(p.method === 'upi' && Number(p.amount) === amt && Number(p.outside_register) === 1 && Number(p.received_by) === Number(S.owner.id), `payment ${JSON.stringify(p)}`);
    assert(p.at === '2026-12-01 06:30:00', `paid_on time ${p.at}`);
    assert((await saleRow(id)).payment_status === 'paid', `sale ${id} not paid`);
  }
  const after = await regRow();
  for (const k of ['expected_cash', 'total_upi_sales', 'total_cash_sales', 'total_card_sales']) {
    assert(Number(after[k]) === Number(before[k]), `register ${k} ${before[k]} -> ${after[k]}`);
  }
  assert(await dues(S.custA.id) === Math.max(0, duesA - 1000), `custA dues ${duesA} -> ${await dues(S.custA.id)}`);
  assert(await dues(S.custB.id) === duesB, `custB dues ${duesB} -> ${await dues(S.custB.id)}`);
  const cod = await codRow(S.A.id);
  assert(Number(cod.cod_amount) === 0, `A cod ${JSON.stringify(cod)}`);
  const paid = await book('paid');
  assert(findOrder(paid, S.A.id) && findOrder(paid, S.B.id), 'A/B not in Paid');
  const unpaid = await book('unpaid');
  assert(!findOrder(unpaid, S.A.id) && !findOrder(unpaid, S.B.id), 'A/B still in Not paid');
  assert(Number(findOrder(paid, S.A.id).order.owner_received) === 1000 && Number(findOrder(paid, S.A.id).order.left) === 0, 'A paid row');
  // A second mark of the same order adds nothing
  const again = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: [S.A.id] });
  assert(again.status === 200 && again.body.data.marked === 0 && Number(again.body.data.amount) === 0, `again ${JSON.stringify(again.body)}`);
});

check('manager sees the marked-paid order as Paid with no OWNER- wording', async () => {
  await setup();
  const r = await api('GET', `/sales/${S.A.id}`, S.manager.token);
  assert(r.status === 200, `manager detail ${r.status}`);
  const text = JSON.stringify(r.body);
  assert(!text.includes('OWNER-'), 'OWNER- reference leaked to manager');
  assert(r.body.data.payment_status === 'paid', `manager sees ${r.body.data.payment_status}`);
});

check('undo: deletes only the OWNER-BOOK payment and restores left, status, dues and COD', async () => {
  await setup();
  const db = await getDb();
  const adv = await db.prepare("SELECT id FROM payments WHERE sale_id = ? AND reference_number = 'OWNER-ADVANCE'").get(S.B.id);
  const no = await api('DELETE', `/owner-book/payments/${adv.id}`, S.owner.token);
  assert(no.status === 404, `undo advance ${no.status}`);
  const pay = await db.prepare("SELECT id FROM payments WHERE sale_id = ? AND reference_number = 'OWNER-BOOK'").get(S.A.id);
  const duesA = await dues(S.custA.id);
  const r = await api('DELETE', `/owner-book/payments/${pay.id}`, S.owner.token);
  assert(r.status === 200, `undo ${r.status} ${JSON.stringify(r.body)}`);
  assert((await saleRow(S.A.id)).payment_status === 'pending', `status ${(await saleRow(S.A.id)).payment_status}`);
  assert(await dues(S.custA.id) === duesA + 1000, `dues ${duesA} -> ${await dues(S.custA.id)}`);
  const cod = await codRow(S.A.id);
  assert(Number(cod.cod_amount) === 1000 && cod.cod_status === 'pending', `cod ${JSON.stringify(cod)}`);
  const unpaid = await book('unpaid');
  const a = findOrder(unpaid, S.A.id);
  assert(a && Number(a.order.left) === 1000, 'A not back in Not paid with 1000 left');
  const gone = await api('DELETE', `/owner-book/payments/${pay.id}`, S.owner.token);
  assert(gone.status === 404, `undo twice ${gone.status}`);
  // B: open balance, undo leaves dues alone
  const payB = await db.prepare("SELECT id FROM payments WHERE sale_id = ? AND reference_number = 'OWNER-BOOK'").get(S.B.id);
  const duesB = await dues(S.custB.id);
  const rb = await api('DELETE', `/owner-book/payments/${payB.id}`, S.owner.token);
  assert(rb.status === 200, `undo B ${rb.status}`);
  assert((await saleRow(S.B.id)).payment_status === 'partial', 'B status');
  assert(await dues(S.custB.id) === duesB, 'B undo changed dues');
  assert(Number((await codRow(S.B.id)).cod_amount) === 0, 'B undo set a COD on an open order');
});

check('claims: confirm marks paid and clears the claim; reject clears the claim and the order is Not paid again', async () => {
  await setup();
  const c = await api('POST', `/owner-book/${S.C.id}/claim`, S.owner.token, { action: 'confirm' });
  assert(c.status === 200, `confirm ${c.status} ${JSON.stringify(c.body)}`);
  const cr = await saleRow(S.C.id);
  assert(cr.payment_status === 'paid' && !cr.owner_paid_claim_at, `C ${cr.payment_status} ${cr.owner_paid_claim_at}`);
  const d = await api('POST', `/owner-book/${S.D.id}/claim`, S.owner.token, { action: 'reject' });
  assert(d.status === 200, `reject ${d.status}`);
  const dr = await saleRow(S.D.id);
  assert(!dr.owner_paid_claim_at && dr.payment_status === 'pending', `D ${dr.payment_status} ${dr.owner_paid_claim_at}`);
  const chk = await book('check');
  assert(!findOrder(chk, S.C.id) && !findOrder(chk, S.D.id), 'still in Check');
  assert(findOrder(await book('paid'), S.C.id), 'C not in Paid');
  assert(findOrder(await book('unpaid'), S.D.id), 'D not in Not paid');
  const bad = await api('POST', `/owner-book/${S.D.id}/claim`, S.owner.token, { action: 'confirm' });
  assert(bad.status === 400, `confirm without a claim ${bad.status}`);
  const bad2 = await api('POST', `/owner-book/${S.D.id}/claim`, S.owner.token, { action: 'maybe' });
  assert(bad2.status === 400, `bad action ${bad2.status}`);
});

check('undo refuses a payment that only looks like a book payment (shop payment or non-owner) and keeps it', async () => {
  await setup();
  const db = await getDb();
  const H = await createSale(deliveryOrder(S.custA.id, { vendor_id: S.vendor.id }));
  const shop = await db.prepare("INSERT INTO payments (sale_id, method, amount, outside_register, received_by, reference_number) VALUES (?, 'upi', 100, 0, ?, 'OWNER-BOOK')").run(H.id, S.owner.id);
  const mgr = await db.prepare("INSERT INTO payments (sale_id, method, amount, outside_register, received_by, reference_number) VALUES (?, 'upi', 50, 1, ?, 'OWNER-BOOK')").run(H.id, S.manager.id);
  for (const pid of [shop.lastInsertRowid, mgr.lastInsertRowid]) {
    const r = await api('DELETE', `/owner-book/payments/${pid}`, S.owner.token);
    assert(r.status === 404, `undo look-alike ${pid} -> ${r.status}`);
    assert(await db.prepare('SELECT id FROM payments WHERE id = ?').get(pid), `payment ${pid} was deleted`);
  }
});

check('failed delivery: mark-paid clears its COD so a reattempt cannot collect again; undo puts it back', async () => {
  await setup();
  const db = await getDb();
  const I = await createSale(deliveryOrder(S.custA.id, { vendor_id: S.vendor.id }));
  assert(Number((await codRow(I.id)).cod_amount) === 1000, 'COD not 1000 at start');
  await db.prepare("UPDATE deliveries SET status = 'failed' WHERE sale_id = ?").run(I.id);
  const m = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: [I.id] });
  assert(m.status === 200 && m.body.data.marked === 1, `mark ${m.status} ${JSON.stringify(m.body)}`);
  const cod = await codRow(I.id);
  assert(Number(cod.cod_amount) === 0 && cod.cod_status === 'collected', `failed delivery COD ${JSON.stringify(cod)}`);
  const pay = await db.prepare("SELECT id FROM payments WHERE sale_id = ? AND reference_number = 'OWNER-BOOK'").get(I.id);
  const u = await api('DELETE', `/owner-book/payments/${pay.id}`, S.owner.token);
  assert(u.status === 200, `undo ${u.status}`);
  const back = await codRow(I.id);
  assert(Number(back.cod_amount) === 1000 && back.cod_status === 'pending', `COD after undo ${JSON.stringify(back)}`);
});

check('statement: totals equal the rows; the date range leaves out an older order', async () => {
  await setup();
  const r = await api('GET', `/owner-book/statement?vendor_id=${S.vendor.id}&from=${FY_FROM}&to=${FY_TO}`, S.owner.token);
  assert(r.status === 200, `statement ${r.status} ${JSON.stringify(r.body)}`);
  const s = r.body.data;
  assert(s.party.name === S.vendor.name && s.party.kind === 'vendor', `party ${JSON.stringify(s.party)}`);
  assert(s.from === FY_FROM && s.to === FY_TO, 'range');
  const ids = s.rows.map((x) => Number(x.sale_id));
  assert(ids.includes(S.A.id), 'A missing from statement');
  assert(!ids.includes(S.G.id), 'G (2025) in the statement');
  assert(s.rows.find((x) => Number(x.sale_id) === S.A.id).sale_number === S.A.sale_number, 'sale_number missing');
  for (const k of ['total', 'paid', 'left']) {
    const sum = s.rows.reduce((t, x) => t + Number(x[k]), 0);
    assert(Math.abs(sum - Number(s.totals[k])) < 0.01, `totals.${k} ${s.totals[k]} vs ${sum}`);
  }
  for (const x of s.rows) assert(Math.abs(Number(x.total) - Number(x.paid) - Number(x.left)) < 0.01, 'row left');
  const wide = await api('GET', `/owner-book/statement?vendor_id=${S.vendor.id}&from=2025-04-01&to=${FY_TO}`, S.owner.token);
  assert(wide.body.data.rows.some((x) => Number(x.sale_id) === S.G.id), 'G missing from the wider range');
  const cs = await api('GET', `/owner-book/statement?customer_id=${S.custB.id}&from=${FY_FROM}&to=${FY_TO}`, S.owner.token);
  assert(cs.status === 200 && cs.body.data.party.kind === 'customer', `customer statement ${cs.status}`);
  const bRow = cs.body.data.rows.find((x) => Number(x.sale_id) === S.B.id);
  assert(bRow && Number(bRow.paid) === 300 && Number(bRow.left) === 700, `B row ${JSON.stringify(bRow)}`);
  const vn = await api('GET', `/owner-book/statement?vendor_name=${encodeURIComponent(`${tag} oldname`)}&from=2025-04-01&to=${FY_TO}`, S.owner.token);
  assert(vn.status === 200 && vn.body.data.rows.length === 2, `vendor_name statement ${vn.status} ${vn.body && vn.body.data && vn.body.data.rows.length}`);
  const none = await api('GET', '/owner-book/statement', S.owner.token);
  assert(none.status === 400, `no party ${none.status}`);
});

const OWNER_PAID_EDIT = "Part of this order was paid to the owner, so its payments can't be changed here. Undo it in the owner's order book first, or use Add Payment.";

check('edit sale: a payment change on a sale with owner money is refused; an unchanged list still saves other edits', async () => {
  await setup();
  const db = await getDb();
  const H = await pickupOrder(S.custB.id, 900, { balance_open: true, owner_advance: { amount: 200, method: 'upi' } });
  const pays = async () => db.prepare('SELECT id, method, amount, outside_register, reference_number FROM payments WHERE sale_id = ? ORDER BY id').all(H.id);
  const before = await pays();
  assert(before.length === 1 && Number(before[0].outside_register) === 1 && before[0].reference_number === 'OWNER-ADVANCE', `advance ${JSON.stringify(before)}`);
  const reg0 = await regRow();
  // (a) changing the method (or adding a line) is refused, nothing changes
  for (const payments of [[{ method: 'cash', amount: 200 }], [{ method: 'upi', amount: 200 }, { method: 'cash', amount: 700 }]]) {
    const r = await api('PUT', `/sales/${H.id}`, S.owner.token, { payments });
    assert(r.status === 409 && r.body.message === OWNER_PAID_EDIT, `edit ${JSON.stringify(payments)} -> ${r.status} ${r.body && r.body.message}`);
  }
  const nameBefore = (await saleRow(H.id)).customer_name;
  const r2 = await api('PUT', `/sales/${H.id}`, S.owner.token, { customer_name: `${tag} Renamed`, payments: [{ method: 'cash', amount: 200 }] });
  assert(r2.status === 409, `rename + payment change -> ${r2.status}`);
  assert((await saleRow(H.id)).customer_name === nameBefore, 'name changed by a refused edit');
  assert(JSON.stringify(await pays()) === JSON.stringify(before), `payments changed ${JSON.stringify(await pays())}`);
  assert(JSON.stringify(await regRow()) === JSON.stringify(reg0), 'register changed by a refused edit');
  // (b) the identical list is not a change: the name saves, the owner row is kept as it was
  const ok = await api('PUT', `/sales/${H.id}`, S.owner.token, { customer_name: `${tag} Renamed`, payments: [{ method: 'upi', amount: 200 }] });
  assert(ok.status === 200, `identical list ${ok.status} ${JSON.stringify(ok.body)}`);
  assert((await saleRow(H.id)).customer_name === `${tag} Renamed`, 'name not saved');
  assert(JSON.stringify(await pays()) === JSON.stringify(before), `owner payment rewritten ${JSON.stringify(await pays())}`);
  assert(JSON.stringify(await regRow()) === JSON.stringify(reg0), 'register changed by an identical list');
  // (c) an order-book payment is guarded the same way and stays undoable
  const mp = await api('POST', '/owner-book/mark-paid', S.owner.token, { sale_ids: [H.id] });
  assert(mp.status === 200 && mp.body.data.marked === 1, `mark-paid ${mp.status}`);
  const afterBook = await pays();
  const bookPay = afterBook.find((p) => p.reference_number === 'OWNER-BOOK');
  const r3 = await api('PUT', `/sales/${H.id}`, S.owner.token, { payments: [{ method: 'cash', amount: 900 }] });
  assert(r3.status === 409 && r3.body.message === OWNER_PAID_EDIT, `book edit -> ${r3.status}`);
  assert(JSON.stringify(await pays()) === JSON.stringify(afterBook), 'book payment changed');
  const u = await api('DELETE', `/owner-book/payments/${bookPay.id}`, S.owner.token);
  assert(u.status === 200, `undo after refused edit ${u.status}`);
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
  for (const id of S.vendorIds) { try { await db.prepare('DELETE FROM vendors WHERE id = ?').run(id); } catch (_e) { /* ignore */ } }
  for (const id of S.userIds) {
    try { await db.prepare('DELETE FROM notifications WHERE user_id = ?').run(id); } catch (_e) { /* optional */ }
    try {
      await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    } catch (err) { console.error(`   (cleanup warning: user ${id}: ${err.message})`); }
  }
}

h.run({ cleanup });
