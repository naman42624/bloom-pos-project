#!/usr/bin/env node
/**
 * Live verification of old customer slips, slip imports and reminders.
 * Local dev only. Organised by task section; later tasks append below.
 *
 * Usage: source the test env, then
 *   API_BASE_URL=http://localhost:3031/api node server/scripts/verify-customer-history.js
 */
const h = require('./lib/verify-harness');

const { check, assert, getDb } = h;

// ---- Task 1: schema ----
const EXPECTED_COLUMNS = {
  customer_slips: ['id', 'sender_customer_id', 'receiver_customer_id', 'sender_name', 'sender_phone_raw', 'receiver_name', 'receiver_phone_raw',
    'relation', 'address', 'occasion', 'occasion_label', 'occasion_guessed', 'occasion_yearly', 'slip_date', 'year_unknown', 'card_message',
    'items_text', 'amount', 'note', 'dup_key', 'sender_clash', 'receiver_clash', 'review_status', 'import_batch_id', 'created_address_id',
    'created_by', 'created_at'],
  customer_slip_imports: ['id', 'file_name', 'status', 'rows_json', 'mapping_json', 'date_order', 'counts_json', 'created_customer_ids',
    'renamed_json', 'shared_set_ids', 'created_by', 'created_at', 'committed_at', 'undone_at'],
  customer_slip_mappings: ['header_key', 'mapping_json', 'updated_at'],
  customer_reminder_actions: ['id', 'reminder_key', 'year', 'action', 'user_id', 'created_at'],
  users: ['is_shared_phone'],
  sales: ['occasion', 'occasion_label', 'occasion_yearly'],
};

check('schema: new tables and columns exist', async () => {
  const db = await getDb();
  const missing = [];
  for (const [table, cols] of Object.entries(EXPECTED_COLUMNS)) {
    const rows = await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?").all(table);
    const have = new Set(rows.map((r) => r.column_name));
    for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
  }
  assert(missing.length === 0, `missing: ${missing.join(', ')}`);
});

check('schema: indexes and default settings exist', async () => {
  const db = await getDb();
  const idx = new Set((await db.prepare("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'").all()).map((r) => r.indexname));
  const wantIdx = ['idx_users_phone_key', 'idx_customer_slips_sender', 'idx_customer_slips_receiver', 'idx_customer_slips_date',
    'idx_customer_slips_batch', 'idx_customer_slips_dup_key', 'idx_customer_slips_review', 'idx_customer_reminder_actions_key_year'];
  const missingIdx = wantIdx.filter((n) => !idx.has(n));
  assert(missingIdx.length === 0, `missing indexes: ${missingIdx.join(', ')}`);
  const keys = ['reminder_lead_days', 'gone_quiet_months', 'reminder_template_sender', 'reminder_template_receiver', 'reminder_template_quiet', 'festival_dates'];
  const rows = await db.prepare('SELECT key, value FROM settings WHERE key IN (' + keys.map(() => '?').join(',') + ')').all(...keys);
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const missingKeys = keys.filter((k) => byKey[k] === undefined);
  assert(missingKeys.length === 0, `missing settings: ${missingKeys.join(', ')}`);
  assert(byKey.reminder_lead_days === '5' && byKey.gone_quiet_months === '6' && byKey.festival_dates === '{}', 'wrong numeric/json defaults');
  const { DEFAULT_TEMPLATES } = require('../utils/reminder-messages');
  assert(byKey.reminder_template_quiet === DEFAULT_TEMPLATES.quiet, 'quiet template differs (apostrophe quoting?)');
  assert(byKey.reminder_template_sender === DEFAULT_TEMPLATES.sender, 'sender template differs');
  assert(byKey.reminder_template_receiver === DEFAULT_TEMPLATES.receiver, 'receiver template differs');
});

// ---- Task 3: typed slips ----
const jwt = require('jsonwebtoken');
const T3 = { owner: null, slipA: null, staffId: null };
const slipsUrl = '/customer-history/slips';
async function salesTotals(db, ids) {
  if (!ids.length) return { n: 0, sum: 0 };
  const r = await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(grand_total),0) AS sum FROM sales WHERE customer_id IN (${ids.map(() => '?').join(',')})`).get(...ids);
  return { n: Number(r.n), sum: Number(r.sum) };
}
async function t3Owner() { if (!T3.owner) T3.owner = await h.loginOwner(); return T3.owner.token; }
async function userByPhone(db, phone) { return db.prepare("SELECT * FROM users WHERE phone = ? AND role = 'customer'").all(phone); }

check('slips: typed slip creates and links two customers, saves address, ok', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Neha', sender_phone: '+91 98999 00001', receiver_name: 'Kamla', receiver_phone: '9899900002', address: '12 Test Lane, Delhi', occasion: 'birthday', date: '2024-12-11' });
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  T3.slipA = r.body.data.id;
  assert(r.body.data.review_status === 'ok', `review ${r.body.data.review_status}`);
  const a = await userByPhone(db, '9899900001'); const b = await userByPhone(db, '9899900002');
  assert(a.length === 1 && b.length === 1, 'two customers expected');
  const addrs = await db.prepare('SELECT * FROM customer_addresses WHERE customer_id = ?').all(b[0].id);
  assert(addrs.length === 1, `receiver addresses ${addrs.length}`);
  const sl = await db.prepare('SELECT * FROM customer_slips WHERE id = ?').get(T3.slipA);
  assert(sl.sender_customer_id === a[0].id && sl.receiver_customer_id === b[0].id, 'links wrong');
  assert(Number(sl.occasion_yearly) === 1 && String(sl.slip_date).includes('2024'), 'occasion/date');
});
check('slips: posting it again warns with duplicate_of but still saves', async () => {
  const t = await t3Owner();
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Neha', sender_phone: '+91 98999 00001', receiver_name: 'Kamla', receiver_phone: '9899900002', address: '12 Test Lane, Delhi', occasion: 'birthday', date: '2024-12-11' });
  assert(r.status === 201 && r.body.data.duplicate_of === T3.slipA, `dup ${JSON.stringify(r.body)}`);
  assert(r.body.data.id !== T3.slipA, 'not saved');
  const c = await h.api('GET', `${slipsUrl}/check-duplicate?sender_name=Neha&sender_phone=9899900001&receiver_name=Kamla&date=2024-12-11`, t);
  assert(c.body.data.duplicate_of !== null, 'check-duplicate found nothing');
});
check('slips: existing customer with other name links to them and flags name_clash', async () => {
  const t = await t3Owner(); const db = await getDb();
  const p = await h.api('POST', '/customers', t, { name: 'Priya', phone: '9899900003' });
  assert(p.status === 201 || p.status === 200, `customer create ${p.status} ${JSON.stringify(p.body)}`);
  // The API only takes 10 digits; older rows hold other formats, so store it the odd way.
  await db.prepare("UPDATE users SET phone = '+91 98999 00003' WHERE phone = '9899900003' AND role = 'customer'").run();
  const before = (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '%98999%'").get()).n;
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Neha', sender_phone: '098999 00003', receiver_name: 'Zoya' });
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.body.data.review_status === 'name_clash', `review ${r.body.data.review_status}`);
  const priya = (await db.prepare("SELECT id, name FROM users WHERE role='customer' AND regexp_replace(phone,'\\D','','g') LIKE '%9899900003'").all());
  assert(priya.length === 1, `users with that number: ${priya.length}`);
  const sl = await db.prepare('SELECT * FROM customer_slips WHERE id = ?').get(r.body.data.id);
  assert(sl.sender_customer_id === priya[0].id && Number(sl.sender_clash) === 1, 'not linked to Priya');
  assert(priya[0].name === 'Priya', 'name must not change without a choice');
  const after = (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '%98999%'").get()).n;
  assert(Number(after) === Number(before), 'no new user expected for the sender');
});
check('slips: resolve rename renames the customer and clears the clash', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Neha', sender_phone: '098999 00003', resolve: { sender: 'rename' } });
  assert(r.status === 201 && r.body.data.review_status === 'ok', `resp ${JSON.stringify(r.body)}`);
  const u = await db.prepare("SELECT name FROM users WHERE role='customer' AND regexp_replace(phone,'\\D','','g') LIKE '%9899900003'").get();
  assert(u.name === 'Neha', `name ${u.name}`);
  const r2 = await h.api('POST', slipsUrl, t, { sender_name: 'Aunty Family', sender_phone: '9899900003', resolve: { sender: 'shared' } });
  assert(r2.body.data.review_status === 'ok', 'shared should clear');
  const u2 = await db.prepare("SELECT is_shared_phone FROM users WHERE role='customer' AND regexp_replace(phone,'\\D','','g') LIKE '%9899900003'").get();
  assert(Number(u2.is_shared_phone) === 1, 'shared flag not set');
  const r3 = await h.api('POST', slipsUrl, t, { sender_name: 'Totally Else', sender_phone: '9899900003' });
  assert(r3.body.data.review_status === 'ok', 'shared phone must not clash');
});
check('slips: staff phone stays unlinked with a note', async () => {
  const t = await t3Owner(); const db = await getDb();
  const st = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('T3 Staff', '9899900004', 'x', 'counter_staff')").run();
  T3.staffId = st.lastInsertRowid;
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Someone', sender_phone: '9899900004', receiver_name: 'Pinky' });
  assert(r.status === 201 && r.body.data.review_status === 'unlinked', `resp ${JSON.stringify(r.body)}`);
  const sl = await db.prepare('SELECT * FROM customer_slips WHERE id = ?').get(r.body.data.id);
  assert(sl.sender_customer_id === null && /staff account/.test(sl.note), `link/note ${sl.sender_customer_id} ${sl.note}`);
});
check('slips: no phones is unlinked and creates no user', async () => {
  const t = await t3Owner(); const db = await getDb();
  const before = (await db.prepare('SELECT COUNT(*) AS n FROM users').get()).n;
  const r = await h.api('POST', slipsUrl, t, { receiver_name: 'Pinky', address: '5 Rose Road', note: 'x' });
  assert(r.status === 201 && r.body.data.review_status === 'unlinked', JSON.stringify(r.body));
  assert((await db.prepare('SELECT COUNT(*) AS n FROM users').get()).n === before, 'user created');
});
check('slips: validation copy', async () => {
  const t = await t3Owner();
  let r = await h.api('POST', slipsUrl, t, { address: 'only address' });
  assert(r.status === 400 && r.body.message === 'Type at least a name or phone number for the sender or the receiver.', JSON.stringify(r.body));
  r = await h.api('POST', slipsUrl, t, { sender_name: 'A', amount: 'abc' });
  assert(r.status === 400 && r.body.message === 'Amount must be a number, like 1800.', JSON.stringify(r.body));
  r = await h.api('POST', slipsUrl, t, { sender_name: 'A', date: 'not a date' });
  assert(r.status === 400 && /Date not understood/.test(r.body.message), JSON.stringify(r.body));
  r = await h.api('POST', slipsUrl, t, { sender_name: 'A', occasion: 'nope' });
  assert(r.status === 400 && r.body.message === 'Pick an occasion from the list.', JSON.stringify(r.body));
});
check('slips: year unknown, GET, PUT re-links without deleting customers, DELETE', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Yy', sender_phone: '9899900005', date: '14/2', year_unknown: true, occasion: 'other', occasion_label: 'Pet day', occasion_yearly: true });
  assert(r.status === 201, JSON.stringify(r.body));
  const g = await h.api('GET', `${slipsUrl}/${r.body.data.id}`, t);
  assert(g.body.data.year_unknown === 1 && String(g.body.data.slip_date).startsWith('2000'), `get ${JSON.stringify(g.body.data)}`);
  assert(g.body.data.occasion_yearly === 1 && g.body.data.occasion_label === 'Pet day', 'other occasion fields');
  const p = await h.api('PUT', `${slipsUrl}/${r.body.data.id}`, t, { sender_name: 'Yy', sender_phone: '9899900006', occasion: 'sympathy', date: '2024-03-02' });
  assert(p.status === 200, JSON.stringify(p.body));
  assert((await userByPhone(db, '9899900005')).length === 1, 'old customer must survive PUT');
  const sl = await db.prepare('SELECT * FROM customer_slips WHERE id = ?').get(r.body.data.id);
  const u6 = (await userByPhone(db, '9899900006'))[0];
  assert(sl.sender_customer_id === u6.id && Number(sl.occasion_yearly) === 0 && sl.occasion_label === null, 'PUT did not relink');
  const d = await h.api('DELETE', `${slipsUrl}/${r.body.data.id}`, t);
  assert(d.status === 200, 'delete');
  assert((await userByPhone(db, '9899900006')).length === 1, 'delete must keep customers');
  assert((await h.api('GET', `${slipsUrl}/${r.body.data.id}`, t)).status === 404, 'still there');
});
check('slips: counter_staff gets 403; no sales created', async () => {
  const db = await getDb();
  const tok = jwt.sign({ id: 7778 }, process.env.JWT_SECRET);
  const r = await h.api('POST', slipsUrl, tok, { sender_name: 'X' });
  assert(r.status === 403, `status ${r.status}`);
  const ids = (await db.prepare("SELECT id FROM users WHERE role='customer' AND regexp_replace(phone, '\\D', '', 'g') LIKE '%98999%'").all()).map((x) => x.id);
  const t = await salesTotals(db, ids);
  assert(t.n === 0 && t.sum === 0, `sales ${JSON.stringify(t)}`);
});

check('slips: sender phone only + named receiver without phone does not save the address to the sender', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await h.api('POST', slipsUrl, t, { sender_phone: '9899900007', receiver_name: 'Kamla', address: '77 Elsewhere Road' });
  assert(r.status === 201, JSON.stringify(r.body));
  const u = (await userByPhone(db, '9899900007'))[0];
  const n = (await db.prepare('SELECT COUNT(*) AS n FROM customer_addresses WHERE customer_id = ?').get(u.id)).n;
  assert(Number(n) === 0, `sender got ${n} address row(s)`);
});

async function t3Cleanup() {
  const db = await getDb();
  const ids = (await db.prepare("SELECT id FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '%98999%'").all()).map((x) => x.id);
  await db.prepare("DELETE FROM customer_slips WHERE sender_phone_raw LIKE '%98999%' OR receiver_phone_raw LIKE '%98999%' OR sender_name IN ('Neha','Aunty Family','Totally Else','Yy','Someone') OR receiver_name IN ('Pinky','Zoya','Kamla')").run();
  for (const id of ids) {
    await db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(id);
    await db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }
}

// ---- Task 4: Excel / CSV import ----
const ExcelJS = require('exceljs');
const importsUrl = '/customer-history/imports';
const IMP_HEADERS = ['Cust Name', 'Mob', 'To', 'Deliver at', 'Dt', 'Remarks'];
const T4 = { importId: null, importId2: null, aId: null, saleId: null, managerId: null, fileBuf: null, imp2Result: null };

async function buildXlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Slips');
  ws.addRow(IMP_HEADERS);
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
async function upload(token, buf, name, type) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: type || 'application/octet-stream' }), name);
  const res = await fetch(`${process.env.API_BASE_URL}${importsUrl}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const T4_ROWS = () => [
  ['Imp Asha', '98999 10001', 'Imp Kiran', '4 Test Colony', '11/12/2023', 'Happy birthday dear'],
  ['Other Name', '9899910002', 'Imp Mira', '9 Test Colony', '05/03/2023', 'Congratulations'],
  ['Imp Nophone', '', 'Imp Nora', '2 Test Colony', '01/01/2023', 'Hello'],
  ['Imp Asha', '98999 10001', 'Imp Kiran', '4 Test Colony', '11/12/2023', 'Happy birthday dear'],
  ['Imp Bad', '9899910003', 'Imp Bela', '1 Test Colony', '31/31/23', 'Hi'],
  ['Imp Fiona', '9899910004', 'Imp Farah', '3 Test Colony', new Date(Date.UTC(2023, 5, 15)), 'Anniversary wishes'],
  ['Imp Gita', '9899910005', 'Imp Gopi', '5 Test Colony', 45000, 'Thanks'],
];
async function t4Cust(db, phone) { return db.prepare("SELECT * FROM users WHERE role='customer' AND phone = ?").get(phone); }

check('import: upload, check, commit, saved mapping, duplicates', async () => {
  const t = await t3Owner(); const db = await getDb();
  await db.prepare("DELETE FROM customer_slip_mappings WHERE header_key = ?").run('cust name|mob|to|deliver at|dt|remarks');
  await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Priya Imp', '9899910002', 'x', 'customer')").run();
  T4.fileBuf = await buildXlsx(T4_ROWS());
  const up = await upload(t, T4.fileBuf, 'verify-imp.xlsx');
  assert(up.status === 201, `upload ${up.status} ${JSON.stringify(up.body)}`);
  T4.importId = up.body.data.import_id;
  const { guessMapping } = require('../utils/slip-columns');
  assert(JSON.stringify(up.body.data.mapping) === JSON.stringify(guessMapping(IMP_HEADERS)), `mapping ${JSON.stringify(up.body.data.mapping)}`);
  assert(up.body.data.headers.length === 6 && up.body.data.sample_rows.length === 5, 'headers/sample');

  const chk = await h.api('POST', `${importsUrl}/${T4.importId}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  assert(chk.status === 200, `check ${chk.status} ${JSON.stringify(chk.body)}`);
  const c = chk.body.data.counts;
  assert(c.ready === 3 && c.clash === 1 && c.no_phone === 1 && c.duplicate === 1 && c.bad === 1 && c.existing === 0, `counts ${JSON.stringify(c)}`);
  const bad = chk.body.data.bad_rows;
  assert(bad.length === 1 && bad[0].row_number === 6 && /Date not understood/.test(bad[0].reason), `bad ${JSON.stringify(bad)}`);
  assert(chk.body.data.occasion_guessed_count >= 3, `guessed ${chk.body.data.occasion_guessed_count}`);
  assert(!(await t4Cust(db, '9899910001')), 'check must not leave a customer behind');
  assert(Number((await db.prepare("SELECT COUNT(*) AS n FROM customer_slips WHERE import_batch_id = ?").get(T4.importId)).n) === 0, 'check must not save slips');

  const com = await h.api('POST', `${importsUrl}/${T4.importId}/commit`, t, {});
  assert(com.status === 200, `commit ${com.status} ${JSON.stringify(com.body)}`);
  const n = (await db.prepare('SELECT COUNT(*) AS n FROM customer_slips WHERE import_batch_id = ?').get(T4.importId)).n;
  assert(Number(n) === 5, `slips ${n}`);
  const clashRow = await db.prepare("SELECT review_status FROM customer_slips WHERE import_batch_id = ? AND sender_name = 'Other Name'").get(T4.importId);
  assert(clashRow.review_status === 'name_clash', 'clash stays in review');
  const batch = await db.prepare('SELECT * FROM customer_slip_imports WHERE id = ?').get(T4.importId);
  assert(batch.status === 'done' && batch.rows_json === null && batch.committed_at, 'batch not finished');
  assert(batch.created_customer_ids.length === 3, `created ids ${JSON.stringify(batch.created_customer_ids)}`);
  const guessed = await db.prepare("SELECT COUNT(*) AS n FROM customer_slips WHERE import_batch_id = ? AND occasion_guessed = 1").get(T4.importId);
  assert(Number(guessed.n) >= 3, `guessed flag ${guessed.n}`);
  const again = await h.api('POST', `${importsUrl}/${T4.importId}/commit`, t, {});
  assert(again.status === 409 && again.body.message === 'This import was already saved. Open Past imports to see it.', `again ${again.status} ${JSON.stringify(again.body)}`);

  const up2 = await upload(t, T4.fileBuf, 'verify-imp2.xlsx');
  T4.importId2 = up2.body.data.import_id;
  assert(JSON.stringify(up2.body.data.mapping) === JSON.stringify(up.body.data.mapping), 'saved mapping not used');
  const chk2 = await h.api('POST', `${importsUrl}/${T4.importId2}/check`, t, { mapping: up2.body.data.mapping, date_order: 'dmy' });
  const c2 = chk2.body.data.counts;
  assert(c2.duplicate === 6 && c2.bad === 1 && c2.ready === 0 && c2.clash === 0, `re-upload counts ${JSON.stringify(c2)}`);
});

check('import: within-file effects match what commit does (second row reuses a created customer)', async () => {
  const t = await t3Owner(); const db = await getDb();
  const buf = await buildXlsx([
    ['Imp Zed', '9899910010', 'Imp R1', 'x', '01/02/2022', 'a'],
    ['Imp Zed', '9899910010', 'Imp R2', 'x', '02/02/2022', 'b'],
    ['Imp Different', '9899910010', 'Imp R3', 'x', '03/02/2022', 'c'],
  ]);
  const up = await upload(t, buf, 'verify-imp3.xlsx');
  const id = up.body.data.import_id;
  const chk = await h.api('POST', `${importsUrl}/${id}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  const c = chk.body.data.counts;
  assert(c.ready === 1 && c.existing === 1 && c.clash === 1, `counts ${JSON.stringify(c)}`);
  const com = await h.api('POST', `${importsUrl}/${id}/commit`, t, {});
  assert(com.status === 200 && com.body.data.counts.ready === 1 && com.body.data.counts.existing === 1 && com.body.data.counts.clash === 1, `commit ${JSON.stringify(com.body)}`);
  const users = await db.prepare("SELECT id FROM users WHERE role='customer' AND phone = '9899910010'").all();
  assert(users.length === 1, `customers for number: ${users.length}`);
  T4.importId3 = id;
});

check('import: undo is owner only, keeps a customer with an order, removes the rest', async () => {
  const t = await t3Owner(); const db = await getDb();
  const a = await t4Cust(db, '9899910001');
  T4.aId = a.id;
  const sale = await h.api('POST', '/sales', t, {
    location_id: h.TEST_LOCATION_ID, order_type: 'pickup', customer_id: a.id, skip_assignment: true,
    items: [{ product_name: 'Import test roses', quantity: 1, unit_price: 100, tax_rate: 0 }],
  });
  assert(sale.status === 201, `sale ${sale.status} ${JSON.stringify(sale.body)}`);
  T4.saleId = sale.body.data.id;

  const m = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Imp Manager', '9899910099', 'x', 'manager')").run();
  T4.managerId = m.lastInsertRowid;
  const mt = jwt.sign({ id: T4.managerId }, process.env.JWT_SECRET);
  const list = await h.api('GET', importsUrl, mt);
  assert(list.status === 200 && list.body.data.find((x) => x.id === T4.importId && x.can_undo === true), `list ${JSON.stringify(list.body).slice(0, 200)}`);
  const denied = await h.api('POST', `${importsUrl}/${T4.importId}/undo`, mt, {});
  assert(denied.status === 403, `manager undo ${denied.status}`);

  const undo = await h.api('POST', `${importsUrl}/${T4.importId}/undo`, t, {});
  assert(undo.status === 200, `undo ${undo.status} ${JSON.stringify(undo.body)}`);
  const d = undo.body.data;
  assert(d.slips_removed === 5, `slips_removed ${d.slips_removed}`);
  assert(d.customers_removed === 2, `customers_removed ${d.customers_removed}`);
  assert(d.customers_kept.length === 1 && d.customers_kept[0].id === a.id && d.customers_kept[0].reason === 'has an order', `kept ${JSON.stringify(d.customers_kept)}`);
  assert(!(await t4Cust(db, '9899910004')) && !(await t4Cust(db, '9899910005')), 'created customers should be gone');
  assert(await t4Cust(db, '9899910002'), 'pre-existing customer must stay');
  const left = (await db.prepare('SELECT COUNT(*) AS n FROM customer_slips WHERE import_batch_id = ?').get(T4.importId)).n;
  assert(Number(left) === 0, 'slips left');
  const again = await h.api('POST', `${importsUrl}/${T4.importId}/undo`, t, {});
  assert(again.status === 409, `second undo ${again.status}`);
  const old = await h.api('POST', `${importsUrl}/${T4.importId3}/undo`, t, {});
  assert(old.status === 200, `undo batch 3 ${old.status}`);
  await db.prepare("UPDATE customer_slip_imports SET status='done', undone_at=NULL, committed_at = CURRENT_TIMESTAMP - INTERVAL '31 days' WHERE id = ?").run(T4.importId3);
  const late = await h.api('POST', `${importsUrl}/${T4.importId3}/undo`, t, {});
  assert(late.status === 409, `31 day undo ${late.status}`);
});

check('import: undo restores a rename and shared flag made while resolving the batch', async () => {
  const t = await t3Owner(); const db = await getDb();
  await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Old Imp Name', '9899910020', 'x', 'customer')").run();
  const buf = await buildXlsx([['New Imp Name', '9899910020', 'Imp R9', 'x', '01/02/2022', 'a']]);
  const up = await upload(t, buf, 'verify-imp4.xlsx');
  const id = up.body.data.import_id;
  await h.api('POST', `${importsUrl}/${id}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  assert((await h.api('POST', `${importsUrl}/${id}/commit`, t, {})).status === 200, 'commit');
  const slip = await db.prepare('SELECT id FROM customer_slips WHERE import_batch_id = ?').get(id);
  const linker = require('../utils/slip-linker');
  await linker.resolveClash(db, slip.id, 'sender', 'rename', 1);
  assert((await t4Cust(db, '9899910020')).name === 'New Imp Name', 'rename');
  const undo = await h.api('POST', `${importsUrl}/${id}/undo`, t, {});
  assert(undo.status === 200 && undo.body.data.names_restored === 1, `undo ${JSON.stringify(undo.body)}`);
  assert((await t4Cust(db, '9899910020')).name === 'Old Imp Name', 'name not restored');
});

check('import: wrong file type, big files and 10,001 rows are refused in plain words', async () => {
  const t = await t3Owner();
  let r = await upload(t, Buffer.from('hello'), 'notes.txt');
  assert(r.status === 400 && r.body.message === 'Please choose an Excel file (.xlsx) or a CSV file.', JSON.stringify(r.body));
  const lines = ['Name,Mob'];
  for (let i = 0; i < 10001; i++) lines.push(`P${i},98999${String(i).padStart(5, '0')}`);
  r = await upload(t, Buffer.from(lines.join('\n')), 'big.csv', 'text/csv');
  assert(r.status === 400 && r.body.message === 'This file is too big. Split it into smaller files of up to 10,000 rows and import each one.', `${r.status} ${JSON.stringify(r.body)}`);
  r = await upload(t, Buffer.from('Name,Mob\nCsv Person,9899910030\n'), 'ok.csv', 'text/csv');
  assert(r.status === 201 && r.body.data.sample_rows.length === 1, `csv ${JSON.stringify(r.body)}`);
  const tooBig = await upload(t, Buffer.alloc(5 * 1024 * 1024 + 10, 65), 'huge.csv', 'text/csv');
  assert(tooBig.status === 400 && tooBig.body.message === 'This file is too big. Split it into smaller files of up to 10,000 rows and import each one.', `huge ${tooBig.status}`);
});

check('import: undo keeps a created customer that has a recurring order, a request, a saved date, with plain copy', async () => {
  const t = await t3Owner(); const db = await getDb();
  const buf = await buildXlsx([
    ['Imp Keep1', '9899910041', 'Imp RK1', 'x', '01/02/2022', 'a'],
    ['Imp Keep2', '9899910042', 'Imp RK2', 'x', '02/02/2022', 'b'],
    ['Imp Keep3', '9899910043', 'Imp RK3', 'x', '03/02/2022', 'c'],
    ['Imp Gone', '9899910044', 'Imp RK4', 'x', '04/02/2022', 'd'],
  ]);
  const up = await upload(t, buf, 'verify-imp5.xlsx');
  const id = up.body.data.import_id;
  await h.api('POST', `${importsUrl}/${id}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  assert((await h.api('POST', `${importsUrl}/${id}/commit`, t, {})).status === 200, 'commit');
  const k1 = await t4Cust(db, '9899910041'), k2 = await t4Cust(db, '9899910042'), k3 = await t4Cust(db, '9899910043');
  await db.prepare("INSERT INTO order_requests (customer_id, order_type, items_json, status) VALUES (?, 'pickup', '[]', 'pending')").run(k1.id);
  await db.prepare("INSERT INTO special_dates (customer_id, label, date) VALUES (?, 'Test', '2000-01-02')").run(k2.id);
  await db.prepare("INSERT INTO recurring_orders (customer_id, location_id, next_run_date, created_by) VALUES (?, ?, CURRENT_DATE, 1)").run(k3.id, h.TEST_LOCATION_ID);
  const undo = await h.api('POST', `${importsUrl}/${id}/undo`, t, {});
  assert(undo.status === 200, JSON.stringify(undo.body));
  const kept = Object.fromEntries(undo.body.data.customers_kept.map((x) => [x.id, x.reason]));
  assert(kept[k1.id] === 'has an order', `request: ${JSON.stringify(kept)}`);
  assert(kept[k2.id] === 'has saved dates', `dates: ${JSON.stringify(kept)}`);
  assert(kept[k3.id] === 'has an order' && undo.body.data.customers_removed === 1, `removed ${undo.body.data.customers_removed} ${JSON.stringify(kept)}`);
  await db.prepare('DELETE FROM order_requests WHERE customer_id = ?').run(k1.id);
  await db.prepare('DELETE FROM special_dates WHERE customer_id = ?').run(k2.id);
  const old = await h.api('POST', `${importsUrl}/${id}/undo`, t, {});
  assert(old.status === 409 && old.body.message === 'This import was never saved or was already undone. Open Past imports to check it.', JSON.stringify(old.body));
});

check('import: a 10,000-row file with distinct phones can be checked (bounded locks)', async () => {
  const t = await t3Owner();
  const lines = ['Name,Mob,To,Receiver Phone'];
  for (let i = 0; i < 10000; i++) lines.push(`P${i},98999${String(i).padStart(5, '0')},R${i},97999${String(i).padStart(5, '0')}`);
  const t0 = Date.now();
  const up = await upload(t, Buffer.from(lines.join('\n')), 'verify-imp-big.csv', 'text/csv');
  assert(up.status === 201, `upload ${up.status} ${JSON.stringify(up.body)}`);
  const chk = await h.api('POST', `${importsUrl}/${up.body.data.import_id}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  console.log(`   (10,000-row check took ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  assert(chk.status === 200 && Object.values(chk.body.data.counts).reduce((a, b) => a + b, 0) === 10000 && chk.body.data.counts.bad === 0 && chk.body.data.counts.ready > 9900, `check ${chk.status} ${JSON.stringify(chk.body).slice(0, 300)}`);
});

check('import: CSV dates follow the day-first / month-first choice, phones keep leading zeros', async () => {
  const t = await t3Owner(); const db = await getDb();
  for (const [order, want] of [['dmy', '2023-12-11'], ['mdy', '2023-11-12']]) {
    const up = await upload(t, Buffer.from('Name,Mob,Dt\nImp Csvdate,09899910050,11-12-2023\n'), `verify-imp-${order}.csv`, 'text/csv');
    const id = up.body.data.import_id;
    const chk = await h.api('POST', `${importsUrl}/${id}/check`, t, { mapping: up.body.data.mapping, date_order: order });
    assert(chk.status === 200 && chk.body.data.counts.bad === 0, `check ${JSON.stringify(chk.body)}`);
    assert((await h.api('POST', `${importsUrl}/${id}/commit`, t, {})).status === 200, 'commit');
    const sl = await db.prepare("SELECT to_char(slip_date, 'YYYY-MM-DD') AS d, sender_phone_raw FROM customer_slips WHERE import_batch_id = ?").get(id);
    assert(sl.d === want, `${order}: got ${sl.d}, want ${want}`);
    assert(sl.sender_phone_raw === '09899910050', `phone ${sl.sender_phone_raw}`);
    assert((await h.api('POST', `${importsUrl}/${id}/undo`, t, {})).status === 200, 'undo');
  }
  const up = await upload(t, Buffer.from('Name,Mob,Dt\nImp Csvdate2,9899910051,2023-01-02\n'), 'verify-imp-iso.csv', 'text/csv');
  const id = up.body.data.import_id;
  await h.api('POST', `${importsUrl}/${id}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  await h.api('POST', `${importsUrl}/${id}/commit`, t, {});
  const sl = await db.prepare("SELECT to_char(slip_date, 'YYYY-MM-DD') AS d FROM customer_slips WHERE import_batch_id = ?").get(id);
  assert(sl.d === '2023-01-02', `iso got ${sl.d}`);
});

// ---- Task 5: Needs review ----
const chUrl = '/customer-history';
const NOT_FOUND = 'That slip was not found. Go back to the list and open it again.';
async function t5Cust(db, name, phone, extra) {
  const r = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES (?, ?, 'x', 'customer')").run(name, phone);
  return r.lastInsertRowid;
}
async function t5Review(t) { const r = await h.api('GET', `${chUrl}/review`, t); assert(r.status === 200, `review ${r.status} ${JSON.stringify(r.body)}`); return r.body.data; }
const T5 = {};

check('review: a name clash is listed with the customer name, rename fixes it, import undo restores the old name', async () => {
  const t = await t3Owner(); const db = await getDb();
  T5.old = await t5Cust(db, 'Rv Old', '9899920001');
  const buf = await buildXlsx([['Rv New', '9899920001', 'Rv R1', 'x', '01/02/2022', 'a']]);
  const up = await upload(t, buf, 'verify-imp-t5.xlsx');
  const id = up.body.data.import_id;
  await h.api('POST', `${importsUrl}/${id}/check`, t, { mapping: up.body.data.mapping, date_order: 'dmy' });
  assert((await h.api('POST', `${importsUrl}/${id}/commit`, t, {})).status === 200, 'commit');
  const slip = await db.prepare('SELECT id FROM customer_slips WHERE import_batch_id = ?').get(id);
  const rv = await t5Review(t);
  const row = rv.clashes.find((c) => c.id === slip.id);
  assert(row && row.sender_customer_name === 'Rv Old', `clash row ${JSON.stringify(row)}`);
  const r = await h.api('POST', `${slipsUrl}/${slip.id}/resolve`, t, { party: 'sender', choice: 'rename' });
  assert(r.status === 200 && r.body.data.review_status === 'ok', `resolve ${r.status} ${JSON.stringify(r.body)}`);
  assert((await db.prepare('SELECT name FROM users WHERE id = ?').get(T5.old)).name === 'Rv New', 'not renamed');
  assert(!(await t5Review(t)).clashes.some((c) => c.id === slip.id), 'still in review');
  assert((await h.api('POST', `${importsUrl}/${id}/undo`, t, {})).status === 200, 'undo');
  assert((await db.prepare('SELECT name FROM users WHERE id = ?').get(T5.old)).name === 'Rv Old', 'name not restored');
});

check('review: Keep survives an unrelated edit of the slip, a changed name clashes again', async () => {
  const t = await t3Owner(); const db = await getDb();
  await t5Cust(db, 'Kp Owner', '9899920002');
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Kp Other', sender_phone: '9899920002', receiver_name: 'Kp R' });
  assert(r.body.data.review_status === 'name_clash', 'expected clash');
  const id = r.body.data.id;
  assert((await h.api('POST', `${slipsUrl}/${id}/resolve`, t, { party: 'sender', choice: 'keep' })).status === 200, 'keep');
  const p = await h.api('PUT', `${slipsUrl}/${id}`, t, { sender_name: 'Kp Other', sender_phone: '9899920002', receiver_name: 'Kp R', amount: 900 });
  assert(p.status === 200 && p.body.data.review_status === 'ok', `after edit ${JSON.stringify(p.body)}`);
  assert(!(await t5Review(t)).clashes.some((c) => c.id === id), 'reappeared in review');
  const p2 = await h.api('PUT', `${slipsUrl}/${id}`, t, { sender_name: 'Someone Different', sender_phone: '9899920002', receiver_name: 'Kp R' });
  assert(p2.body.data.review_status === 'name_clash', `changed name should clash, got ${p2.body.data.review_status}`);
});

check('review: a non-numeric id is a plain 404, not a 500', async () => {
  const t = await t3Owner();
  let r = await h.api('GET', `${slipsUrl}/abc`, t);
  assert(r.status === 404 && r.body.message === NOT_FOUND, `get ${r.status} ${JSON.stringify(r.body)}`);
  r = await h.api('PUT', `${slipsUrl}/abc`, t, { sender_name: 'x' });
  assert(r.status === 404 && r.body.message === NOT_FOUND, `put ${r.status} ${JSON.stringify(r.body)}`);
  r = await h.api('DELETE', `${slipsUrl}/abc`, t);
  assert(r.status === 404 && r.body.message === NOT_FOUND, `delete ${r.status}`);
  r = await h.api('POST', `${slipsUrl}/abc/resolve`, t, { party: 'sender', choice: 'keep' });
  assert(r.status === 404 && r.body.message === NOT_FOUND, `resolve ${r.status}`);
  r = await h.api('POST', `${slipsUrl}/abc/link`, t, { customer_id: 1 });
  assert(r.status === 404 && r.body.message === NOT_FOUND, `link ${r.status}`);
  r = await h.api('POST', `${slipsUrl}/99999999/resolve`, t, { party: 'sender', choice: 'keep' });
  assert(r.status === 404 && r.body.message === NOT_FOUND, `missing ${r.status} ${JSON.stringify(r.body)}`);
});

check('review: rename is refused on a shared number', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Sh Family', '9899920003');
  await db.prepare('UPDATE users SET is_shared_phone = 1 WHERE id = ?').run(cid);
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Sh Member', sender_phone: '9899920003' });
  assert(r.body.data.review_status === 'ok', 'shared never clashes');
  // force a clash flag so the choice can be tried
  await db.prepare("UPDATE customer_slips SET sender_clash = 1, review_status = 'name_clash' WHERE id = ?").run(r.body.data.id);
  const x = await h.api('POST', `${slipsUrl}/${r.body.data.id}/resolve`, t, { party: 'sender', choice: 'rename' });
  assert(x.status === 400 && x.body.message === 'This number is marked as shared, so its name is not changed. Pick Keep instead.', `${x.status} ${JSON.stringify(x.body)}`);
  assert((await db.prepare('SELECT name FROM users WHERE id = ?').get(cid)).name === 'Sh Family', 'renamed anyway');
});

check('review: slip without a phone shows suggestions by address, link sets the sender; staff cannot be linked', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Ul Customer', '9899920004');
  await db.prepare("INSERT INTO customer_addresses (customer_id, label, address_line_1, address, is_default) VALUES (?, 'Home', '88 Suggest Street', '88 Suggest Street', 1)").run(cid);
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Ul Unknown', receiver_name: 'Ul Rcv', address: ' 88 suggest STREET ' });
  assert(r.body.data.review_status === 'unlinked', 'expected unlinked');
  const id = r.body.data.id;
  const row = (await t5Review(t)).unlinked.find((u) => u.id === id);
  assert(row && row.suggestions.some((s) => s.customer_id === cid && s.phone), `suggestions ${JSON.stringify(row)}`);
  assert(row.suggestions.length <= 3, 'max 3');
  const staff = await h.api('POST', `${slipsUrl}/${id}/link`, t, { customer_id: T3.staffId });
  assert(staff.status === 400, `staff link ${staff.status}`);
  const l = await h.api('POST', `${slipsUrl}/${id}/link`, t, { customer_id: cid });
  assert(l.status === 200, `link ${l.status} ${JSON.stringify(l.body)}`);
  const sl = await db.prepare('SELECT sender_customer_id, review_status FROM customer_slips WHERE id = ?').get(id);
  assert(sl.sender_customer_id === cid, 'not linked');
  assert(sl.review_status === 'name_clash', `different name should flag clash, got ${sl.review_status}`);
  assert(!(await t5Review(t)).unlinked.some((u) => u.id === id), 'still unlinked');
});

check('review: two stored forms of one number appear together in possible_same', async () => {
  const t = await t3Owner(); const db = await getDb();
  const a = await t5Cust(db, 'Ps One', '9899920009');
  const b = await t5Cust(db, 'Ps Two', '+91 9899920009');
  const g = (await t5Review(t)).possible_same.find((x) => x.customers.some((c) => c.id === a));
  assert(g && g.key === '9899920009' && g.customers.some((c) => c.id === b) && g.customers.length === 2, `group ${JSON.stringify(g)}`);
});

check('review: main-name only takes the current name or a name from also-called', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Mn Main', '9899920010');
  await h.api('POST', slipsUrl, t, { sender_name: 'Mn Alt', sender_phone: '9899920010', resolve: { sender: 'keep' } });
  await h.api('POST', slipsUrl, t, { sender_name: 'Mn Alt', sender_phone: '9899920010', receiver_name: 'Mn R2', resolve: { sender: 'keep' } });
  const bad = await h.api('PUT', `${chUrl}/customer/${cid}/main-name`, t, { name: 'Not Listed' });
  assert(bad.status === 400 && bad.body.message === 'Pick one of the names shown.', `${bad.status} ${JSON.stringify(bad.body)}`);
  const linker = require('../utils/slip-linker');
  const also = await linker.alsoCalled(db, cid);
  assert(also.length === 1 && also[0].name === 'Mn Alt' && also[0].count === 2, `also ${JSON.stringify(also)}`);
  const ok = await h.api('PUT', `${chUrl}/customer/${cid}/main-name`, t, { name: 'Mn Alt' });
  assert(ok.status === 200, `ok ${ok.status} ${JSON.stringify(ok.body)}`);
  assert((await db.prepare('SELECT name FROM users WHERE id = ?').get(cid)).name === 'Mn Alt', 'not renamed');
  assert((await h.api('PUT', `${chUrl}/customer/${cid}/main-name`, t, { name: 'Mn Alt' })).status === 200, 'current name allowed');
  assert((await h.api('PUT', `${chUrl}/customer/abc/main-name`, t, { name: 'x' })).status === 404, 'bad id');
});

check('review: shared-phone on means a different name on that number is ok, off again clashes', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Sp Home', '9899920011');
  const on = await h.api('PUT', `${chUrl}/customer/${cid}/shared-phone`, t, { shared: true });
  assert(on.status === 200, `on ${on.status} ${JSON.stringify(on.body)}`);
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Sp Other', sender_phone: '9899920011' });
  assert(r.body.data.review_status === 'ok', `got ${r.body.data.review_status}`);
  assert((await h.api('PUT', `${chUrl}/customer/${cid}/shared-phone`, t, { shared: false })).status === 200, 'off');
  const r2 = await h.api('POST', slipsUrl, t, { sender_name: 'Sp Other2', sender_phone: '9899920011' });
  assert(r2.body.data.review_status === 'name_clash', `got ${r2.body.data.review_status}`);
  assert((await h.api('PUT', `${chUrl}/customer/${cid}/shared-phone`, t, { shared: 'yes' })).status === 400, 'non-boolean');
});

check('review: counter_staff gets 403 on the review routes', async () => {
  const tok = jwt.sign({ id: 7778 }, process.env.JWT_SECRET);
  assert((await h.api('GET', `${chUrl}/review`, tok)).status === 403, 'review');
});

check('phone-match: +91 stored number matches a typed 10-digit one, staff number does not, counter_staff gets 403', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Pm Cust', '+91 98999 30001');
  const staff = (await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Pm Staff', '9899930002', 'x', 'counter_staff')").run()).lastInsertRowid;
  try {
    const a = await h.api('GET', `${chUrl}/phone-match?phone=9899930001`, t);
    assert(a.status === 200 && a.body.data && a.body.data.id === cid && a.body.data.name === 'Pm Cust' && a.body.data.order_count === 0, JSON.stringify(a.body));
    const b = await h.api('GET', `${chUrl}/phone-match?phone=${encodeURIComponent('098999 30001')}`, t);
    assert(b.body.data && b.body.data.id === cid, 'zero-prefixed');
    const c = await h.api('GET', `${chUrl}/phone-match?phone=9899930002`, t);
    assert(c.status === 200 && c.body.data === null, `staff ${JSON.stringify(c.body)}`);
    assert((await h.api('GET', `${chUrl}/phone-match?phone=98999`, t)).body.data === null, 'short');
    const tok = jwt.sign({ id: 7778 }, process.env.JWT_SECRET);
    assert((await h.api('GET', `${chUrl}/phone-match?phone=9899930001`, tok)).status === 403, 'counter_staff');
  } finally {
    await db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(cid, staff);
  }
});

check('review: /review/count matches the three lists, and counter_staff gets 403', async () => {
  const t = await t3Owner();
  const c = await h.api('GET', `${chUrl}/review/count`, t);
  assert(c.status === 200, `count ${c.status} ${JSON.stringify(c.body)}`);
  const d = c.body.data; const list = await t5Review(t);
  assert(d.clashes === list.clashes.length || list.clashes.length === 200, `clashes ${d.clashes} vs ${list.clashes.length}`);
  assert(d.unlinked === list.unlinked.length || list.unlinked.length === 200, `unlinked ${d.unlinked} vs ${list.unlinked.length}`);
  assert(d.possible_same === list.possible_same.length || list.possible_same.length >= 200, `same ${d.possible_same} vs ${list.possible_same.length}`);
  assert(d.total === d.clashes + d.unlinked + d.possible_same, 'total');
  const tok = jwt.sign({ id: 7778 }, process.env.JWT_SECRET);
  assert((await h.api('GET', `${chUrl}/review/count`, tok)).status === 403, 'counter_staff');
});

check('review: alsoCalled counts one sale once, even as customer, sender and receiver', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Ac Main', '9899920020');
  const sale = await h.api('POST', '/sales', t, {
    location_id: h.TEST_LOCATION_ID, order_type: 'pickup', customer_id: cid, skip_assignment: true,
    sender_name: 'Ac Alt', receiver_name: 'Ac Alt', sender_customer_id: cid, receiver_customer_id: cid,
    items: [{ product_name: 'Also called roses', quantity: 1, unit_price: 50, tax_rate: 0 }],
  });
  assert(sale.status === 201, `sale ${sale.status} ${JSON.stringify(sale.body)}`);
  T5.acSale = sale.body.data.id;
  await db.prepare("UPDATE sales SET customer_name = 'Ac Alt', sender_customer_id = ?, receiver_customer_id = ? WHERE id = ?").run(cid, cid, T5.acSale);
  const also = await require('../utils/slip-linker').alsoCalled(db, cid);
  assert(also.length === 1 && also[0].name === 'Ac Alt' && also[0].count === 1, `also ${JSON.stringify(also)}`);
});

check('review: marking a number shared clears every clash on it, by route and by resolve', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Sc Home', '9899920021');
  const a = await h.api('POST', slipsUrl, t, { sender_name: 'Sc One', sender_phone: '9899920021' });
  const b = await h.api('POST', slipsUrl, t, { sender_name: 'Sc Two', sender_phone: '9899920021' });
  assert(a.body.data.review_status === 'name_clash' && b.body.data.review_status === 'name_clash', 'expected two clashes');
  assert((await h.api('PUT', `${chUrl}/customer/${cid}/shared-phone`, t, { shared: true })).status === 200, 'shared');
  const rv = await t5Review(t);
  assert(!rv.clashes.some((c) => c.id === a.body.data.id || c.id === b.body.data.id), 'still in review');
  const row = await db.prepare('SELECT sender_clash, review_status FROM customer_slips WHERE id = ?').get(a.body.data.id);
  assert(Number(row.sender_clash) === 0 && row.review_status === 'ok', JSON.stringify(row));
  const cid2 = await t5Cust(db, 'Sc Home2', '9899920022');
  const c = await h.api('POST', slipsUrl, t, { sender_name: 'Sc Three', sender_phone: '9899920022' });
  const d = await h.api('POST', slipsUrl, t, { sender_name: 'Sc Four', sender_phone: '9899920022' });
  assert((await h.api('POST', `${slipsUrl}/${c.body.data.id}/resolve`, t, { party: 'sender', choice: 'shared' })).status === 200, 'resolve');
  const dRow = await db.prepare('SELECT sender_clash, review_status FROM customer_slips WHERE id = ?').get(d.body.data.id);
  assert(Number(dRow.sender_clash) === 0 && dRow.review_status === 'ok', `other slip ${JSON.stringify(dRow)}`);
});

check('review: sales(customer_id) index exists', async () => {
  const db = await getDb();
  const r = await db.prepare("SELECT 1 AS x FROM pg_indexes WHERE indexname = 'idx_sales_customer_id'").get();
  assert(r, 'missing idx_sales_customer_id');
});

async function t4Cleanup() {
  const db = await getDb();
  if (T5.acSale) {
    await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(T5.acSale);
    await db.prepare('DELETE FROM sales WHERE id = ?').run(T5.acSale);
  }
  if (T4.saleId) {
    await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(T4.saleId);
    await db.prepare('DELETE FROM sales WHERE id = ?').run(T4.saleId);
  }
  await db.prepare("DELETE FROM customer_slips WHERE import_batch_id IN (SELECT id FROM customer_slip_imports WHERE file_name LIKE 'verify-imp%' OR file_name IN ('ok.csv','big.csv'))").run();
  await db.prepare("DELETE FROM customer_slips WHERE sender_name LIKE 'Rv %' OR sender_name LIKE 'Kp %' OR sender_name LIKE 'Sh %' OR sender_name LIKE 'Ul %' OR sender_name LIKE 'Mn %' OR sender_name LIKE 'Sp %' OR sender_name LIKE 'Sc %' OR sender_name LIKE 'Ac %' OR sender_name = 'Someone Different'").run();
  await db.prepare("DELETE FROM customer_addresses WHERE customer_id IN (SELECT id FROM users WHERE phone LIKE '989992%')").run();
  await db.prepare("DELETE FROM users WHERE phone LIKE '%989992%' AND role = 'customer'").run();
  await db.prepare("DELETE FROM customer_slip_imports WHERE file_name LIKE 'verify-imp%' OR file_name IN ('ok.csv','big.csv')").run();
  await db.prepare("DELETE FROM recurring_orders WHERE customer_id IN (SELECT id FROM users WHERE phone LIKE '989991%')").run();
  await db.prepare("DELETE FROM customer_slip_mappings WHERE header_key IN ('cust name|mob|to|deliver at|dt|remarks', 'name|mob')").run();
  if (T4.managerId) await db.prepare('DELETE FROM users WHERE id = ?').run(T4.managerId);
}

// ---- Task 6: reminders, gone quiet, settings ----
check('reminders: slip dated today last year shows, skip removes it', async () => {
  const t = await t3Owner();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const lastYear = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Rm Tester', sender_phone: '9899200001', receiver_name: 'Rm Kamla', occasion: 'birthday', date: lastYear });
  assert(r.status === 201, `slip create ${r.status} ${JSON.stringify(r.body)}`);
  const g = await h.api('GET', '/customer-history/reminders?days=7', t);
  assert(g.status === 200 && g.body.data.shop_name, 'reminders 200 with shop_name');
  const it = g.body.data.items.find((i) => i.sender.name === 'Rm Tester');
  assert(it && it.days_away === 0, `item with days_away 0: ${JSON.stringify(it)}`);
  const bad = await h.api('POST', '/customer-history/reminders/action', t, { reminder_key: it.key, year: it.year, action: 'bogus' });
  assert(bad.status === 400, 'bad action is 400');
  const a = await h.api('POST', '/customer-history/reminders/action', t, { reminder_key: it.key, year: it.year, action: 'skip' });
  assert(a.status === 200, `skip ${a.status}`);
  const g2 = await h.api('GET', '/customer-history/reminders?days=7', t);
  assert(!g2.body.data.items.find((i) => i.sender.name === 'Rm Tester'), 'skipped item is gone');
});
check('quiet: customer with 2 old slips appears, hidden after quiet_messaged', async () => {
  const t = await t3Owner();
  const old = (d) => h.api('POST', slipsUrl, t, { sender_name: 'Rq Quiet', sender_phone: '9899200002', receiver_name: 'Rq Who', date: d });
  assert((await old('2024-01-10')).status === 201 && (await old('2024-03-10')).status === 201, 'two slips');
  const g = await h.api('GET', '/customer-history/quiet', t);
  const c = g.body.data.items.find((i) => i.name === 'Rq Quiet');
  assert(c && c.orders === 2, `in quiet list: ${JSON.stringify(c)}`);
  const a = await h.api('POST', `/customer-history/quiet/${c.customer_id}/action`, t, { action: 'quiet_messaged' });
  assert(a.status === 200, `action ${a.status}`);
  const g2 = await h.api('GET', '/customer-history/quiet', t);
  assert(!g2.body.data.items.find((i) => i.name === 'Rq Quiet'), 'hidden after messaged');
  const nf = await h.api('POST', '/customer-history/quiet/999999999/action', t, { action: 'quiet_never' });
  assert(nf.status === 404, 'unknown customer 404');
});
check('settings: reminder values are validated with exact copy', async () => {
  const t = await t3Owner();
  let r = await h.api('PUT', '/settings', t, { settings: { reminder_lead_days: '0' } });
  assert(r.status === 400 && r.body.message === 'Remind how many days before: type a whole number from 1 to 30.', `lead: ${r.status} ${r.body && r.body.message}`);
  r = await h.api('PUT', '/settings', t, { settings: { gone_quiet_months: '37' } });
  assert(r.status === 400 && r.body.message === 'Gone quiet after (months): type a whole number from 1 to 36.', 'months copy');
  r = await h.api('PUT', '/settings', t, { settings: { reminder_template_quiet: '' } });
  assert(r.status === 400 && r.body.message === 'Type the message, up to 500 letters.', 'template copy');
  r = await h.api('PUT', '/settings', t, { settings: { festival_dates: '{"2026":{"nope":"2026-10-29"}}' } });
  assert(r.status === 400 && r.body.message === 'Pick a date for each festival.', 'festival copy');
  r = await h.api('PUT', '/settings', t, { settings: { festival_dates: 'not json' } });
  assert(r.status === 400, 'festival bad json');
});
check('reminders loader: sale date is shop-local, receiver phone falls back to the sale', async () => {
  const db = await getDb();
  const reminders = require('../utils/reminders');
  const { todayStr } = require('../utils/time');
  const owner = (await db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id DESC LIMIT 1").get()).id;
  const today = todayStr();
  const yest = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const ins = await db.prepare(`INSERT INTO sales (location_id, created_by, status, occasion, receiver_name, receiver_phone, grand_total, created_at)
    VALUES (4, ?, 'completed', 'birthday', 'Rz Receiver', '+91 98992 00077', 100, ?) RETURNING id`).get(owner, `${yest} 20:00:00`);
  try {
    const ev = (await reminders.loadReminderEvents(db)).find((e) => e.sale_id === ins.id);
    assert(ev, 'sale event loaded');
    assert(ev.receiver_phone === '9899200077', `receiver phone fallback: ${ev.receiver_phone}`);
    assert(ev.date === today, `shop-local date ${ev.date} expected ${today}`);
  } finally { await db.prepare('DELETE FROM sales WHERE id = ?').run(ins.id); }
});
async function t6Cleanup() {
  const db = await getDb();
  await db.prepare("DELETE FROM customer_slips WHERE sender_name IN ('Rm Tester','Rq Quiet')").run();
  await db.prepare("DELETE FROM customer_reminder_actions WHERE reminder_key LIKE 'n:rm tester|%' OR reminder_key LIKE 'c:%|n:rm kamla|%'").run();
  const ids = (await db.prepare("SELECT id FROM users WHERE role = 'customer' AND phone LIKE '%98992000%'").all()).map((x) => x.id);
  for (const id of ids) {
    await db.prepare('DELETE FROM customer_reminder_actions WHERE reminder_key = ? OR reminder_key LIKE ?').run(`quiet|c:${id}`, `c:${id}|%`);
    await db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(id);
    await db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }
}
// ---- Task 7: profile history, deeper search, insights ----
const T7 = { sender: null, many: null, saleIds: [], staffId: null, helperId: null, riderId: null };
async function t7Setup() {
  if (T7.sender) return;
  const t = await t3Owner(); const db = await getDb();
  const post = (b) => h.api('POST', slipsUrl, t, b);
  const r = await post({ sender_name: 'Pf Sender', sender_phone: '9899300001', receiver_name: 'Pf Kamla', receiver_phone: '9899300002', address: '7 Profile Road', occasion: 'birthday', date: '2024-12-11', card_message: 'zebrafinch wishes' });
  assert(r.status === 201, `setup slip ${r.status} ${JSON.stringify(r.body)}`);
  for (const d of ['2024-02-01', '2024-03-01', '2024-04-01']) {
    const m = await post({ sender_name: 'Pf Many', sender_phone: '9899300003', receiver_name: 'Pf Someone', date: d });
    assert(m.status === 201, `many ${m.status}`);
  }
  T7.sender = (await userByPhone(db, '9899300001'))[0].id;
  T7.many = (await userByPhone(db, '9899300003'))[0].id;
  const owner = (await db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id DESC LIMIT 1").get()).id;
  for (const [status, total] of [['completed', 250], ['cancelled', 999]]) {
    const x = await db.prepare(`INSERT INTO sales (location_id, created_by, status, grand_total, sender_customer_id, customer_id)
      VALUES (4, ?, ?, ?, ?, ?) RETURNING id`).get(owner, status, total, T7.sender, T7.sender);
    T7.saleIds.push(x.id);
  }
  const st = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Pf Counter', '9899310001', 'x', 'counter_staff')").run();
  T7.staffId = st.lastInsertRowid;
  const hp = await db.prepare("INSERT INTO users (name, phone, password, role, access_until) VALUES ('Pf Helper', '9899310002', 'x', 'helper', CURRENT_DATE + 30)").run();
  T7.helperId = hp.lastInsertRowid;
  T7.riderId = (await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Pf Rider', '9899310003', 'x', 'delivery_partner')").run()).lastInsertRowid;
}
const t7Token = (id) => jwt.sign({ id }, process.env.JWT_SECRET);

check('profile: stats, sent_to, occasions and slips for a sender', async () => {
  const t = await t3Owner(); await t7Setup();
  const r = await h.api('GET', `/customer-history/customer/${T7.sender}`, t);
  assert(r.status === 200, `status ${r.status} ${JSON.stringify(r.body)}`);
  const d = r.body.data;
  assert(d.stats.slips === 1 && d.stats.sales === 1 && d.stats.orders === 2, `stats ${JSON.stringify(d.stats)}`);
  assert(d.stats.spent_sales === 250, `spent_sales ${d.stats.spent_sales}`);
  assert(d.stats.slip_amounts === 0, `slip_amounts ${d.stats.slip_amounts}`);
  assert(d.stats.last_order, 'last_order missing');
  const s = d.sent_to.find((x) => x.name === 'Pf Kamla');
  assert(s && s.address === '7 Profile Road' && s.count === 1 && s.customer_id, `sent_to ${JSON.stringify(d.sent_to)}`);
  const o = d.occasions.find((x) => x.occasion === 'birthday');
  assert(o && o.mmdd === '12-11' && o.yearly === true && o.receiver_name === 'Pf Kamla', `occasions ${JSON.stringify(d.occasions)}`);
  assert(Array.isArray(d.also_called) && d.slips.length === 1 && d.slips[0].card_message === 'zebrafinch wishes', 'slips');
  assert(d.is_shared_phone === false || d.is_shared_phone === 0, 'is_shared_phone');
  const rc = await h.api('GET', `/customer-history/customer/${(await userByPhone(await getDb(), '9899300002'))[0].id}`, t);
  assert(rc.body.data.received_from.find((x) => x.name === 'Pf Sender' && x.count === 1), `received_from ${JSON.stringify(rc.body.data.received_from)}`);
});
check('profile: unknown id is a plain 404', async () => {
  const t = await t3Owner();
  const r = await h.api('GET', '/customer-history/customer/999999999', t);
  assert(r.status === 404, `status ${r.status}`);
});
check('customers: deep search finds a card-message word, plain search does not', async () => {
  const t = await t3Owner(); await t7Setup();
  const a = await h.api('GET', '/customers?search=zebrafinch&deep=1', t);
  assert(a.status === 200 && a.body.data.some((c) => c.id === T7.sender), `deep ${JSON.stringify(a.body)}`);
  const b = await h.api('GET', '/customers?search=zebrafinch', t);
  assert(!b.body.data.some((c) => c.id === T7.sender), 'plain search found it');
});
check('customers: no new params keeps the same total as the route SQL', async () => {
  const t = await t3Owner(); const db = await getDb();
  const row = await db.prepare(`WITH registered AS (SELECT id, phone FROM users WHERE role = 'customer'),
    unregistered AS (SELECT NULL::integer AS id, customer_phone AS phone FROM sales
      WHERE customer_id IS NULL AND customer_phone IS NOT NULL AND status != 'cancelled'
        AND customer_phone NOT IN (SELECT phone FROM registered WHERE phone IS NOT NULL) GROUP BY customer_phone)
    SELECT COUNT(*) AS total FROM (SELECT * FROM registered UNION ALL SELECT * FROM unregistered) c`).get();
  const r = await h.api('GET', '/customers?limit=1', t);
  assert(r.body.total === Number(row.total), `total ${r.body.total} vs ${row.total}`);
});
check('customers: filters occasion, month, last_order, needs_review and orders_desc', async () => {
  const t = await t3Owner(); await t7Setup();
  const get = async (q) => (await h.api('GET', `/customers?search=Pf%20&limit=100&${q}`, t)).body;
  let b = await get('occasion=birthday&month=12');
  assert(b.data.some((c) => c.id === T7.sender) && !b.data.some((c) => c.id === T7.many), 'occasion+month');
  assert(b.data.every((c) => c.is_registered), 'unregistered rows must be dropped');
  b = await get('month=3');
  assert(!b.data.some((c) => c.id === T7.sender), 'month=3 should not match');
  b = await get('last_order=quiet');
  assert(b.data.some((c) => c.id === T7.many), 'quiet should include Pf Many');
  b = await get('last_order=active');
  assert(!b.data.some((c) => c.id === T7.many), 'active should not include Pf Many');
  b = await get('last_order=app_never');
  assert(b.data.some((c) => c.id === T7.many) && !b.data.some((c) => c.id === T7.sender), 'app_never');
  const clash = await h.api('POST', slipsUrl, t, { sender_name: 'Zed Other', sender_phone: '9899300003', receiver_name: 'Pf Zed', date: '2024-05-05' });
  assert(clash.status === 201 && clash.body.data.review_status === 'name_clash', `clash ${JSON.stringify(clash.body)}`);
  b = await get('needs_review=1');
  assert(b.data.some((c) => c.id === T7.many), 'needs_review');
  b = await get('sort=orders_desc');
  const iMany = b.data.findIndex((c) => c.id === T7.many); const iSender = b.data.findIndex((c) => c.id === T7.sender);
  assert(iMany >= 0 && iSender >= 0 && iMany < iSender, `orders_desc order ${iMany} ${iSender}`);
  assert(b.data[iMany].order_count >= b.data[iSender].order_count, 'orders_desc row counts follow the sort');
  assert(b.data.every((c) => !('sort_orders' in c)), 'sort_orders must not leak');
  b = await get('sort=last_order_desc');
  const dated = b.data.filter((c) => c.last_order_date);
  assert(dated.length >= 1, 'last_order_desc has dates');
  for (let i = 1; i < dated.length; i += 1) assert(dated[i - 1].last_order_date >= dated[i].last_order_date, 'last_order_desc newest first');
  const firstNull = b.data.findIndex((c) => !c.last_order_date);
  assert(firstNull < 0 || b.data.slice(firstNull).every((c) => !c.last_order_date), 'last_order_desc nulls last');
  const bs = await h.api('GET', '/customers?search=Pf%20&limit=100&sort=last_order_desc', t);
  assert(bs.body.total === (await get('')).total, 'total unaffected by last_order_desc');
});
check('unlinked: search finds slips without a customer, max 50, owner/manager only', async () => {
  const t = await t3Owner(); await t7Setup();
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Pf Nophone', receiver_name: 'Pf Anyone', address: 'quokka lane', date: '2024-06-06' });
  assert(r.status === 201, `status ${r.status}`);
  const g = await h.api('GET', '/customer-history/unlinked?search=quokka', t);
  assert(g.status === 200 && g.body.data.length === 1 && g.body.data[0].sender_name === 'Pf Nophone', `unlinked ${JSON.stringify(g.body)}`);
  const none = await h.api('GET', '/customer-history/unlinked?search=zebrafinch', t);
  assert(none.body.data.length === 0, 'linked slip must not appear');
  const st = await h.api('GET', '/customer-history/unlinked?search=quokka', t7Token(T7.staffId));
  assert(st.status === 403, `counter staff ${st.status}`);
});
check('insights: totals, 12 months, mix, best, reminder results', async () => {
  const t = await t3Owner(); await t7Setup();
  const r = await h.api('GET', '/customer-history/insights', t);
  assert(r.status === 200, `status ${r.status} ${JSON.stringify(r.body)}`);
  const d = r.body.data;
  assert(d.totals.people >= 1 && d.totals.came_back >= 1 && typeof d.totals.quiet === 'number', JSON.stringify(d.totals));
  assert(Array.isArray(d.by_month) && d.by_month.length === 12 && d.by_month[11] >= 1, `by_month ${JSON.stringify(d.by_month)}`);
  assert(d.occasion_mix.find((x) => x.occasion === 'birthday'), 'mix');
  assert(d.best.length <= 10 && d.best[0] && d.best[0].customer_id && 'spent_sales' in d.best[0], 'best');
  assert(d.reminder_results && typeof d.reminder_results.messaged === 'number' && typeof d.reminder_results.ordered_within_14_days === 'number', 'reminder_results');
});
check('special dates: month-day saves and reads back as MM-DD; an impossible date is refused', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Sd Customer', '9899920077');
  const r = await h.api('POST', `/customers/${cid}/special-dates`, t, { label: 'Birthday', date: '07-22' });
  assert(r.status === 201 && r.body.data.date === '07-22', `${r.status} ${JSON.stringify(r.body)}`);
  const bad = await h.api('POST', `/customers/${cid}/special-dates`, t, { label: 'Birthday', date: '02-30' });
  assert(bad.status === 400 && /month-day/.test(bad.body.message), `${bad.status} ${JSON.stringify(bad.body)}`);
  const prof = await h.api('GET', `/customers/${cid}`, t);
  const sd = (prof.body.data.special_dates || []).find((d) => d.id === r.body.data.id);
  assert(sd && sd.date === '07-22', `profile ${JSON.stringify(prof.body.data.special_dates)}`);
  const del = await h.api('DELETE', `/customers/${cid}/special-dates/${r.body.data.id}`, t);
  assert(del.status === 200, `delete ${del.status}`);
});

check('roles: counter staff cannot use the hub but can read a profile; helper cannot', async () => {
  await t7Setup();
  const st = t7Token(T7.staffId);
  for (const p of ['/customer-history/review', '/customer-history/imports', '/customer-history/reminders', '/customer-history/insights', '/customer-history/quiet']) {
    const r = await h.api('GET', p, st);
    assert(r.status === 403, `${p} gave ${r.status}`);
  }
  const ok = await h.api('GET', `/customer-history/customer/${T7.sender}`, st);
  assert(ok.status === 200, `profile for counter staff ${ok.status}`);
  const no = await h.api('GET', `/customer-history/customer/${T7.sender}`, t7Token(T7.helperId));
  assert(no.status === 403, `helper profile ${no.status}`);
  const rider = await h.api('GET', `/customer-history/customer/${T7.sender}`, t7Token(T7.riderId));
  assert(rider.status === 403, `delivery partner profile ${rider.status}`);
  const w = await h.api('PUT', `/customer-history/customer/${T7.sender}/main-name`, st, { name: 'Pf Sender' });
  assert(w.status === 403, `main-name for counter staff ${w.status}`);
  const u = await h.api('POST', '/customer-history/imports/1/undo', st);
  assert(u.status === 403, `undo for counter staff ${u.status}`);
});
check('reports: sales summary is unchanged by inserting 3 slips', async () => {
  const t = await t3Owner(); await t7Setup();
  const { todayStr } = require('../utils/time');
  const q = `/reports/sales-summary?from=${todayStr()}&to=${todayStr()}`;
  // The first request on a socket left idle after login can be reset by the server; this one is not the test subject.
  try { await h.api('GET', '/health', t); } catch { /* ignore */ }
  const before = await h.api('GET', q, t);
  assert(before.status === 200, `status ${before.status}`);
  for (const n of ['A', 'B', 'C']) {
    const r = await h.api('POST', slipsUrl, t, { sender_name: `Pf Report ${n}`, sender_phone: `989930010${n === 'A' ? 1 : n === 'B' ? 2 : 3}`, receiver_name: 'Pf R', date: todayStr(), amount: 500 });
    assert(r.status === 201, `slip ${r.status}`);
  }
  const after = await h.api('GET', q, t);
  assert(JSON.stringify(before.body.data.totals) === JSON.stringify(after.body.data.totals), `totals changed ${JSON.stringify(before.body.data.totals)} -> ${JSON.stringify(after.body.data.totals)}`);
});
async function t7Cleanup() {
  const db = await getDb();
  await db.prepare("DELETE FROM customer_slips WHERE sender_name LIKE 'Pf %' OR sender_name = 'Zed Other' OR receiver_name LIKE 'Pf %'").run();
  for (const id of T7.saleIds) await db.prepare('DELETE FROM sales WHERE id = ?').run(id);
  const ids = (await db.prepare("SELECT id FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '98993%'").all()).map((x) => x.id);
  for (const id of ids) {
    await db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(id);
    await db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }
}

// ---- Task 8: occasion on new orders ----
const T8 = { saleIds: [] };
async function t8Sale(t, extra) {
  const { todayStr } = require('../utils/time');
  const d = new Date(`${todayStr()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 2);
  // An order dated in the window would hide its own reminder (the sender already ordered), so a year back is used for the reminder check.
  if (extra && extra.__lastYear) { d.setUTCFullYear(d.getUTCFullYear() - 1); delete extra.__lastYear; }
  const r = await h.api('POST', '/sales', t, {
    location_id: h.TEST_LOCATION_ID, order_type: 'pickup', skip_assignment: true,
    scheduled_date: d.toISOString().slice(0, 10), sender_name: 'Oc Sender', sender_phone: '9899400001', receiver_name: 'Oc Receiver',
    items: [{ product_name: 'Occasion roses', quantity: 1, unit_price: 80, tax_rate: 0 }], ...extra,
  });
  if (r.status === 201) T8.saleIds.push(r.body.data.id);
  return r;
}
check('occasion: a new order stores it and shows in reminders', async () => {
  const t = await t3Owner(); const db = await getDb();
  // Reminders need a customer with a phone on the order
  const cust = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES ('Oc Sender', '9899400001', 'x', 'customer')").run();
  const r = await t8Sale(t, { occasion: 'birthday', __lastYear: true, customer_id: cust.lastInsertRowid, sender_customer_id: cust.lastInsertRowid });
  assert(r.status === 201, `sale ${r.status} ${JSON.stringify(r.body)}`);
  const row = await db.prepare('SELECT occasion, occasion_label, occasion_yearly FROM sales WHERE id = ?').get(r.body.data.id);
  assert(row.occasion === 'birthday' && row.occasion_label == null && Number(row.occasion_yearly) === 1, JSON.stringify(row));
  const rem = await h.api('GET', `${chUrl}/reminders?days=7`, t);
  assert(rem.status === 200, `reminders ${rem.status}`);
  const hit = rem.body.data.items.find((i) => i.sender.customer_id === cust.lastInsertRowid && i.occasion === 'birthday');
  assert(hit && hit.days_away === 2, `order missing from reminders ${JSON.stringify(rem.body.data.items.map((i) => i.key))}`);
});
check('occasion: other keeps a trimmed label and the yearly flag only when set', async () => {
  const t = await t3Owner(); const db = await getDb();
  const a = await t8Sale(t, { occasion: 'other', occasion_label: `  Pet's day ${'x'.repeat(80)}`, occasion_yearly: 1 });
  const b = await t8Sale(t, { occasion: 'other', occasion_label: 'Retirement' });
  const c = await t8Sale(t, { occasion: 'sympathy', occasion_label: 'ignored', occasion_yearly: 1 });
  assert(a.status === 201 && b.status === 201 && c.status === 201, 'sales');
  const q = (id) => db.prepare('SELECT occasion_label, occasion_yearly FROM sales WHERE id = ?').get(id);
  const ra = await q(a.body.data.id), rb = await q(b.body.data.id), rc = await q(c.body.data.id);
  assert(ra.occasion_label.length === 60 && ra.occasion_label.startsWith("Pet's day") && Number(ra.occasion_yearly) === 1, JSON.stringify(ra));
  assert(rb.occasion_label === 'Retirement' && Number(rb.occasion_yearly) === 0, JSON.stringify(rb));
  assert(rc.occasion_label == null && Number(rc.occasion_yearly) === 0, JSON.stringify(rc));
});
check('occasion: an unknown key never blocks the order and is stored as NULL', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await t8Sale(t, { occasion: 'bogus', occasion_label: 'x', occasion_yearly: 1 });
  assert(r.status === 201, `bogus ${r.status} ${JSON.stringify(r.body)}`);
  const row = await db.prepare('SELECT occasion, occasion_label, occasion_yearly FROM sales WHERE id = ?').get(r.body.data.id);
  assert(row.occasion == null && row.occasion_label == null && Number(row.occasion_yearly || 0) === 0, JSON.stringify(row));
});
check('occasion: no occasion stores NULL', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await t8Sale(t, {});
  const row = await db.prepare('SELECT occasion, occasion_yearly FROM sales WHERE id = ?').get(r.body.data.id);
  assert(row.occasion == null && Number(row.occasion_yearly || 0) === 0, JSON.stringify(row));
});
check('occasion: a helper sale with an occasion stores NULL', async () => {
  const t = await t3Owner(); const db = await getDb();
  const ph = `79894${String(Date.now()).slice(-5)}`;
  const u = await h.api('POST', '/users', t, { name: 'Oc Helper', phone: ph, role: 'helper', access_until: new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10), location_ids: [h.TEST_LOCATION_ID] });
  assert(u.status === 201, `helper ${u.status} ${JSON.stringify(u.body)}`);
  T8.helperId = u.body.data.user.id;
  const { hashPin } = require('../utils/pin');
  await db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(await hashPin('5739'), T8.helperId);
  const login = await h.api('POST', '/auth/staff-login', null, { employee_code: u.body.data.user.employee_code, pin: '5739' });
  assert(login.status === 200 && login.body.data.token, `login ${login.status}`);
  T8.productId = (await db.prepare("INSERT INTO products (name, selling_price, is_active, price_mode, is_one_off) VALUES ('Oc Helper Rose', 100, 1, 'fixed', 0)").run()).lastInsertRowid;
  await db.prepare('INSERT INTO product_stock (product_id, location_id, quantity) VALUES (?, ?, 5)').run(T8.productId, h.TEST_LOCATION_ID);
  const reg = await h.openRegister(t, h.TEST_LOCATION_ID, 0);
  const r = await h.api('POST', '/sales', login.body.data.token, {
    location_id: h.TEST_LOCATION_ID, client_ref: `ochelper${Date.now()}`, order_type: 'walk_in', occasion: 'birthday',
    items: [{ product_id: T8.productId, quantity: 1, unit_price: 100 }], payments: [{ method: 'upi', amount: 100 }],
  });
  assert(r.status === 201, `helper sale ${r.status} ${JSON.stringify(r.body)}`);
  T8.saleIds.push(r.body.data.id);
  const row = await db.prepare('SELECT occasion, occasion_yearly FROM sales WHERE id = ?').get(r.body.data.id);
  assert(row.occasion == null && Number(row.occasion_yearly || 0) === 0, JSON.stringify(row));
  await h.ensureClosed(t, h.TEST_LOCATION_ID);
});
async function t8Cleanup() {
  const db = await getDb();
  for (const id of T8.saleIds) {
    for (const tb of ['payments', 'production_tasks', 'sale_items']) await db.prepare(`DELETE FROM ${tb} WHERE sale_id = ?`).run(id).catch(() => {});
    await db.prepare('DELETE FROM sales WHERE id = ?').run(id).catch(() => {});
  }
  if (T8.productId) { await db.prepare('DELETE FROM product_stock WHERE product_id = ?').run(T8.productId).catch(() => {}); await db.prepare('DELETE FROM products WHERE id = ?').run(T8.productId).catch(() => {}); }
  if (T8.helperId) { await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(T8.helperId).catch(() => {}); await db.prepare('DELETE FROM users WHERE id = ?').run(T8.helperId).catch(() => {}); }
  const ids = (await db.prepare("SELECT id FROM users WHERE regexp_replace(phone, '\\D', '', 'g') = '9899400001'").all()).map((x) => x.id);
  for (const id of ids) { await db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(id); await db.prepare('DELETE FROM users WHERE id = ?').run(id).catch(() => {}); }
}

// ---- Final review fixes ----
const FF = { ids: [] };
async function ffCleanup() {
  const db = await getDb();
  const ids = (await db.prepare("SELECT id FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '98995000%' OR name LIKE 'Ff %'").all()).map((x) => x.id);
  for (const id of ids) {
    await db.prepare('DELETE FROM customer_slips WHERE sender_customer_id = ? OR receiver_customer_id = ?').run(id, id).catch(() => {});
    await db.prepare('DELETE FROM audit_logs WHERE entity_type = ? AND entity_id = ?').run('customer', id).catch(() => {});
    await db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(id).catch(() => {});
    await db.prepare('DELETE FROM users WHERE id = ?').run(id).catch(() => {});
  }
  await db.prepare("DELETE FROM customer_slips WHERE sender_name LIKE 'Ff %'").run().catch(() => {});
  for (const id of FF.ids) {
    for (const tb of ['payments', 'production_tasks', 'sale_items']) await db.prepare(`DELETE FROM ${tb} WHERE sale_id = ?`).run(id).catch(() => {});
    await db.prepare('DELETE FROM sales WHERE id = ?').run(id).catch(() => {});
  }
}
check('final: year-unknown-only customer is not Gone quiet with a year-2000 date, and the filter agrees with the sort', async () => {
  const t = await t3Owner();
  const s = (d) => h.api('POST', slipsUrl, t, { sender_name: 'Ff Unknown', sender_phone: '9899500001', receiver_name: 'Ff Who', date: d, year_unknown: true });
  assert((await s('10/1')).status === 201 && (await s('12/3')).status === 201, 'two slips');
  const q = await h.api('GET', '/customer-history/quiet', t);
  assert(!q.body.data.items.find((i) => i.name === 'Ff Unknown'), `in quiet: ${JSON.stringify(q.body.data.items.filter((i) => i.name === 'Ff Unknown'))}`);
  assert(!q.body.data.items.some((i) => String(i.last_order).startsWith('2000')), 'a year-2000 last order is listed');
  const f = await h.api('GET', '/customers?search=Ff%20Unknown&last_order=quiet', t);
  assert(f.status === 200 && !f.body.data.some((c) => c.name === 'Ff Unknown'), 'quiet filter lists it');
  const srt = await h.api('GET', '/customers?search=Ff%20Unknown&sort=last_order_desc', t);
  const row = srt.body.data.find((c) => c.name === 'Ff Unknown');
  assert(row && row.last_order_date == null, `sort row ${JSON.stringify(row)}`);
  const ins = await h.api('GET', '/customer-history/insights', t);
  assert(ins.status === 200, `insights ${ins.status}`);
});
check('final: rider and counter staff cannot use the history params', async () => {
  const t = await t3Owner(); await t7Setup();
  const rt = t7Token(T7.riderId);
  const a = await h.api('GET', '/customers?search=zebrafinch&deep=1', rt);
  const b = await h.api('GET', '/customers?search=zebrafinch', rt);
  assert(a.status === 200 && JSON.stringify(a.body.data) === JSON.stringify(b.body.data), 'deep changed the rider result');
  assert(!a.body.data.some((c) => c.id === T7.sender), 'rider found a card-message hit');
  const c = await h.api('GET', '/customers?search=Pf%20&limit=100&last_order=quiet&sort=orders_desc', rt);
  const d = await h.api('GET', '/customers?search=Pf%20&limit=100', rt);
  assert(c.status === 200 && JSON.stringify(c.body.data) === JSON.stringify(d.body.data) && c.body.total === d.body.total, 'filters changed the rider result');
  const own = await h.api('GET', '/customers?search=zebrafinch&deep=1', t);
  assert(own.body.data.some((x) => x.id === T7.sender), 'owner deep search broke');
});
check('final: Other with Every year needs a label on slips; orders just do not repeat', async () => {
  const t = await t3Owner(); const db = await getDb();
  let r = await h.api('POST', slipsUrl, t, { sender_name: 'Ff Other', sender_phone: '9899500002', occasion: 'other', occasion_yearly: true });
  assert(r.status === 400 && r.body.message === 'Type what the occasion is, or switch off Every year.', JSON.stringify(r.body));
  r = await h.api('POST', slipsUrl, t, { sender_name: 'Ff Other', sender_phone: '9899500002', occasion: 'other', occasion_label: 'Pet day', occasion_yearly: true });
  assert(r.status === 201, `with label ${r.status}`);
  r = await h.api('POST', slipsUrl, t, { sender_name: 'Ff Other', sender_phone: '9899500002', occasion: 'other' });
  assert(r.status === 201, `without yearly ${r.status}`);
  const sale = await t8Sale(t, { occasion: 'other', occasion_label: '   ', occasion_yearly: 1 });
  assert(sale.status === 201, `sale ${sale.status} ${JSON.stringify(sale.body)}`);
  FF.ids.push(sale.body.data.id);
  const row = await db.prepare('SELECT occasion, occasion_yearly FROM sales WHERE id = ?').get(sale.body.data.id);
  assert(row.occasion === 'other' && Number(row.occasion_yearly) === 0, JSON.stringify(row));
});
check('final: renaming a customer writes an audit row', async () => {
  const t = await t3Owner(); const db = await getDb();
  const cid = await t5Cust(db, 'Ff Audit', '9899500003');
  const base = Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_type = 'customer' AND entity_id = ? AND action = 'customer_renamed'").get(cid)).n);
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Ff Zed Person', sender_phone: '9899500003', resolve: { sender: 'rename' } });
  assert(r.status === 201, `slip ${r.status}`);
  let row = await db.prepare("SELECT previous_state, new_state FROM audit_logs WHERE entity_type = 'customer' AND entity_id = ? AND action = 'customer_renamed' ORDER BY id DESC LIMIT 1").get(cid);
  assert(row && JSON.stringify(row.previous_state).includes('Ff Audit') && JSON.stringify(row.new_state).includes('Ff Zed Person'), `resolve audit ${JSON.stringify(row)}`);
  await h.api('POST', slipsUrl, t, { sender_name: 'Ff Alt', sender_phone: '9899500003', resolve: { sender: 'keep' } });
  await h.api('POST', slipsUrl, t, { sender_name: 'Ff Alt', sender_phone: '9899500003', receiver_name: 'Ff R', resolve: { sender: 'keep' } });
  const ok = await h.api('PUT', `${chUrl}/customer/${cid}/main-name`, t, { name: 'Ff Alt' });
  assert(ok.status === 200, `main-name ${ok.status}`);
  const n = Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_type = 'customer' AND entity_id = ? AND action = 'customer_renamed'").get(cid)).n);
  assert(n === base + 2, `audit rows ${n} vs ${base}`);
  row = await db.prepare("SELECT previous_state, new_state FROM audit_logs WHERE entity_type = 'customer' AND entity_id = ? ORDER BY id DESC LIMIT 1").get(cid);
  assert(JSON.stringify(row.new_state).includes('Ff Alt'), `main-name audit ${JSON.stringify(row)}`);
});
check('final: a typed 20-digit run is two numbers, no 20-digit customer is created', async () => {
  const t = await t3Owner(); const db = await getDb();
  const r = await h.api('POST', slipsUrl, t, { sender_name: 'Ff Two', sender_phone: '9899500004 9899500005', receiver_name: 'Ff Rcv' });
  assert(r.status === 201, `slip ${r.status}`);
  const bad = await db.prepare("SELECT id FROM users WHERE role = 'customer' AND length(regexp_replace(phone, '\\D', '', 'g')) >= 20").all();
  assert(bad.length === 0, 'a 20-digit customer exists');
  const u = await db.prepare("SELECT phone FROM users WHERE role = 'customer' AND name = 'Ff Two'").get();
  assert(u && /9899500004/.test(u.phone), `phone ${JSON.stringify(u)}`);
});

// ---- Faster slip typing (2026-12-26) ----
async function seCleanup() {
  const db = await getDb();
  const ids = (await db.prepare("SELECT id FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '98995100%' OR name LIKE 'Se %'").all()).map((x) => x.id);
  for (const id of ids) {
    await db.prepare('DELETE FROM customer_slips WHERE sender_customer_id = ? OR receiver_customer_id = ?').run(id, id).catch(() => {});
    await db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(id).catch(() => {});
    await db.prepare('DELETE FROM users WHERE id = ?').run(id).catch(() => {});
  }
  await db.prepare("DELETE FROM customer_slips WHERE address LIKE 'Se %' OR items_text LIKE 'Se %'").run().catch(() => {});
}
check('slip typing: phone-match returns saved addresses newest first and the last slip as sender', async () => {
  const t = await t3Owner(); const db = await getDb();
  await seCleanup();
  const r1 = await h.api('POST', slipsUrl, t, { sender_name: 'Se Sender', sender_phone: '9899510001', receiver_name: 'Se Old', receiver_phone: '9899510002', address: 'Se 1 Old Road', relation: 'Friend', date: '2024-01-05' });
  assert(r1.status === 201, `slip1 ${r1.status} ${JSON.stringify(r1.body)}`);
  const r2 = await h.api('POST', slipsUrl, t, { sender_name: 'Se Sender', sender_phone: '9899510001', receiver_name: 'Se Wife', receiver_phone: '9899510003', address: 'Se 2 New Road', relation: 'Wife', date: '2024-06-05' });
  assert(r2.status === 201, `slip2 ${r2.status}`);
  const rc = await h.api('GET', `${chUrl}/phone-match?phone=9899510003`, t);
  assert(rc.status === 200 && Array.isArray(rc.body.data.addresses) && rc.body.data.addresses[0] === 'Se 2 New Road', `receiver ${JSON.stringify(rc.body)}`);
  const s = await h.api('GET', `${chUrl}/phone-match?phone=9899510001`, t);
  const ls = s.body.data.last_slip;
  assert(ls && ls.receiver_name === 'Se Wife' && ls.receiver_phone === '9899510003' && ls.relation === 'Wife' && ls.address === 'Se 2 New Road', `last ${JSON.stringify(s.body)}`);
  assert(Array.isArray(s.body.data.addresses), 'sender addresses array');
});
check('slip typing: a matched customer with nothing gets empty addresses and no last slip', async () => {
  const t = await t3Owner(); const db = await getDb();
  await t5Cust(db, 'Se Bare', '9899510009');
  const r = await h.api('GET', `${chUrl}/phone-match?phone=9899510009`, t);
  assert(r.status === 200 && r.body.data && r.body.data.addresses.length === 0 && r.body.data.last_slip === null, JSON.stringify(r.body));
});
check('slip typing: address-suggest needs 3 letters, matches anywhere, treats % and _ literally', async () => {
  const t = await t3Owner();
  const a = await h.api('GET', `${chUrl}/address-suggest?q=Se`, t);
  assert(a.status === 200 && Array.isArray(a.body.data) && a.body.data.length === 0, `short ${JSON.stringify(a.body)}`);
  const b = await h.api('GET', `${chUrl}/address-suggest?q=${encodeURIComponent('new road')}`, t);
  assert(b.status === 200 && b.body.data.includes('Se 2 New Road') && b.body.data.length <= 5, `match ${JSON.stringify(b.body)}`);
  const c = await h.api('GET', `${chUrl}/address-suggest?q=${encodeURIComponent('%%%')}`, t);
  assert(c.status === 200 && c.body.data.length === 0, `wildcard ${JSON.stringify(c.body)}`);
  const d = await h.api('GET', `${chUrl}/address-suggest?q=${encodeURIComponent('Se_2')}`, t);
  assert(d.status === 200 && !d.body.data.includes('Se 2 New Road'), `underscore ${JSON.stringify(d.body)}`);
});
check('slip typing: slip-recents lists common items and card messages', async () => {
  const t = await t3Owner();
  for (let i = 0; i < 2; i++) {
    const r = await h.api('POST', slipsUrl, t, { sender_name: `Se Rec${i}`, items_text: 'Se Red roses', card_message: 'Se Happy day' });
    assert(r.status === 201, `slip ${r.status}`);
  }
  const r = await h.api('GET', `${chUrl}/slip-recents`, t);
  assert(r.status === 200 && Array.isArray(r.body.data.items) && Array.isArray(r.body.data.card_messages), JSON.stringify(r.body));
  assert(r.body.data.items.length <= 5 && r.body.data.card_messages.length <= 5, 'cap 5');
  assert(r.body.data.items.includes('Se Red roses') && r.body.data.card_messages.includes('Se Happy day'), JSON.stringify(r.body.data));
});
check('slip typing: counter_staff gets 403 on address-suggest and slip-recents', async () => {
  const tok = jwt.sign({ id: 7778 }, process.env.JWT_SECRET);
  assert((await h.api('GET', `${chUrl}/address-suggest?q=road`, tok)).status === 403, 'suggest');
  assert((await h.api('GET', `${chUrl}/slip-recents`, tok)).status === 403, 'recents');
});

async function allCleanup() { await seCleanup(); await ffCleanup(); await t8Cleanup(); await t7Cleanup(); await t6Cleanup(); await t4Cleanup(); await t3Cleanup(); }

h.run({ cleanup: allCleanup });
