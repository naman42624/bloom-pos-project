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

h.run({ cleanup: t3Cleanup });
