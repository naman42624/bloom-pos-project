require('dotenv').config();
const assert = require('assert');
const { phoneKey, splitPhones, PHONE_KEY_SQL } = require('../utils/phone-key');
const { sameName } = require('../utils/customer-names');
const { guessOccasion, festivalDate, isYearly } = require('../utils/occasions');
const { parseSlipDate } = require('../utils/slip-dates');
const { guessMapping } = require('../utils/slip-columns');
const { DEFAULT_TEMPLATES, fillTemplate } = require('../utils/reminder-messages');
const { nextOccurrence, buildReminders, reminderKey } = require('../utils/reminders');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const eq = assert.deepStrictEqual;

test('phoneKey strips +91', () => eq(phoneKey('+91 98765-43210'), '9876543210'));
test('phoneKey strips leading 0', () => eq(phoneKey('09876543210'), '9876543210'));
test('phoneKey landline with 0', () => eq(phoneKey('0172 2345678'), '1722345678'));
test('phoneKey short number kept', () => eq(phoneKey('12345'), '12345'));
test('phoneKey no digits', () => eq(phoneKey('abc'), ''));
test('splitPhones two numbers', () => eq(splitPhones('9876543210 / 9123456789'), { key: '9876543210', extra: ['9123456789'] }));
test('splitPhones two numbers with only a space', () => eq(splitPhones('9876543210 9123456789'), { key: '9876543210', extra: ['9123456789'] }));
test('splitPhones one number with a space stays one', () => eq(splitPhones('98765 43210'), { key: '9876543210', extra: [] }));
test('splitPhones +91 with spaces stays one', () => eq(splitPhones('+91 98765 43210'), { key: '9876543210', extra: [] }));

test('PHONE_KEY_SQL matches phoneKey in the database', async () => {
  if (!process.env.DATABASE_URL) { console.log('  (skipped: DATABASE_URL unset)'); return; }
  const { getDb } = require('../config/database-async');
  const db = await getDb();
  for (const raw of ['+91 98765-43210', '09876543210', '0172 2345678', '12345', 'abc', '9876543210']) {
    const row = await db.prepare(`SELECT ${PHONE_KEY_SQL('p')} AS k FROM (SELECT ?::text AS p) t`).get(raw);
    eq(row.k, phoneKey(raw), `for ${raw}`);
  }
});

test('sameName honorific and ji', () => assert.strictEqual(sameName('Mrs. Neha Sharma', 'neha sharma ji'), true));
test('sameName word prefix', () => assert.strictEqual(sameName('Rahul', 'Rahul Sharma'), true));
test('sameName different', () => assert.strictEqual(sameName('Priya', 'Neha'), false));
test('sameName empty side', () => assert.strictEqual(sameName('', 'Neha'), true));
test('sameName not a partial word', () => assert.strictEqual(sameName('Rah', 'Rahul'), false));

test('guessOccasion bday', () => eq(guessOccasion('Happy Bday maa'), 'birthday'));
test('guessOccasion rip', () => eq(guessOccasion('RIP uncle'), 'sympathy'));
test('guessOccasion none', () => eq(guessOccasion('love you'), null));
test('isYearly other follows flag', () => { assert.strictEqual(isYearly('other', 1), true); assert.strictEqual(isYearly('other', 0), false); assert.strictEqual(isYearly('birthday', 0), true); });

test('mothers_day 2027', () => eq(festivalDate('mothers_day', 2027, {}), '2027-05-09'));
test('valentines 2027', () => eq(festivalDate('valentines', 2027, {}), '2027-02-14'));
test('diwali unset', () => eq(festivalDate('diwali', 2027, {}), null));
test('diwali set', () => eq(festivalDate('diwali', 2027, { '2027': { diwali: '2027-10-29' } }), '2027-10-29'));

test('dmy short year', () => eq(parseSlipDate('11/12/23', 'dmy').date, '2023-12-11'));
test('mdy short year', () => eq(parseSlipDate('11/12/23', 'mdy').date, '2023-11-12'));
test('excel serial', () => eq(parseSlipDate(45000, 'dmy').date, '2023-03-15'));
test('JS Date utc', () => eq(parseSlipDate(new Date(Date.UTC(2024, 1, 29)), 'dmy').date, '2024-02-29'));
test('no year', () => eq(parseSlipDate('11 Dec', 'dmy'), { date: '2000-12-11', yearUnknown: true, error: null }));
test('impossible date', () => assert.match(parseSlipDate('31/31/23', 'dmy').error, /Date not understood/));
test('text and ISO forms', () => {
  eq(parseSlipDate('11 Dec 2023', 'dmy').date, '2023-12-11');
  eq(parseSlipDate('Dec 11, 2023', 'dmy').date, '2023-12-11');
  eq(parseSlipDate('2023-12-11', 'dmy').date, '2023-12-11');
  eq(parseSlipDate('11/12', 'dmy'), { date: '2000-12-11', yearUnknown: true, error: null });
});
test('empty and year pivot', () => {
  eq(parseSlipDate('', 'dmy'), { date: null, yearUnknown: false, error: null });
  eq(parseSlipDate(null, 'dmy'), { date: null, yearUnknown: false, error: null });
  eq(parseSlipDate('1/1/99', 'dmy', 2026).date, '1999-01-01');
  eq(parseSlipDate('1/1/27', 'dmy', 2026).date, '2027-01-01');
});

test('guessMapping', () => eq(guessMapping(['Cust Name', 'Mob', 'To', 'Deliver at', 'Dt', 'Remarks', 'Rate']),
  { 0: 'sender_name', 1: 'sender_phone', 2: 'receiver_name', 3: 'address', 4: 'date', 5: 'card_message', 6: 'amount' }));

test('guessMapping address beats receiver name', () => {
  const m = guessMapping(['Receiver Address', 'Sender Name', 'Receiver Name', 'To Address']);
  eq(m[0], 'address'); eq(m[1], 'sender_name'); eq(m[2], 'receiver_name'); eq(m[3], 'skip');
});
test('sameName dotted initials', () => {
  assert.strictEqual(sameName('R.K. Sharma', 'RK Sharma'), true);
  assert.strictEqual(sameName('R.K. Sharma', 'R K Sharma'), true);
  assert.strictEqual(sameName('R.K. Sharma', 'Neha Sharma'), false);
});
test('sameName honorific glued with dot', () => {
  assert.strictEqual(sameName('Mrs.Neha', 'Neha'), true);
  assert.strictEqual(sameName('Dr.Priya Shah', 'priya shah'), true);
});

const vars = { sender: 'Neha', receiver: 'Kamla', relation: 'mother', occasion: 'birthday', date: '11 Dec', shop: 'Petal' };
test('fillTemplate with relation', () => eq(fillTemplate(DEFAULT_TEMPLATES.sender, vars),
  "Hi Neha, mother's birthday is coming up on 11 Dec. Would you like us to prepare flowers again? – Petal"));
test('fillTemplate without receiver', () => eq(fillTemplate(DEFAULT_TEMPLATES.sender, { ...vars, receiver: '', relation: '' }),
  'Hi Neha, birthday is coming up on 11 Dec. Would you like us to prepare flowers again? – Petal'));
test('fillTemplate unknown placeholder', () => eq(fillTemplate('a {nope} b', {}), 'a b'));

// ---- Task 6: reminders ----
const ev = (o) => ({ sender_customer_id: 1, sender_name: 'Neha', sender_phone: '9899900001', receiver_customer_id: null, receiver_name: 'Kamla',
  receiver_phone: '', relation: 'mother', occasion: 'birthday', occasion_label: null, occasion_yearly: 1, date: '2024-12-11', year_unknown: 0, amount: null, ...o });
const opts = (o) => ({ today: '2026-12-08', windowDays: 7, leadDays: 5, festivalDates: {}, actions: [], ordersBySender: {}, ...o });
test('nextOccurrence leap day', () => eq(nextOccurrence('02-29', '2027-02-01'), '2027-02-28'));
test('nextOccurrence today counts', () => eq(nextOccurrence('12-08', '2026-12-08'), '2026-12-08'));
test('birthday across new year', () => {
  const r = buildReminders([ev({ date: '2025-01-02' })], opts({ today: '2026-12-30' }));
  eq(r.items.length, 1); eq(r.items[0].days_away, 3); eq(r.items[0].date, '2027-01-02');
});
test('two years collapse to one item with two times', () => {
  const r = buildReminders([ev({ date: '2023-12-11', amount: 500 }), ev({ date: '2024-12-11', amount: 700 })], opts());
  eq(r.items.length, 1); eq(r.items[0].times, ['2024-12-11', '2023-12-11']); eq(r.items[0].last_amount, 700); eq(r.items[0].days_away, 3);
});
test('sympathy gives no item', () => eq(buildReminders([ev({ occasion: 'sympathy', occasion_yearly: 0 })], opts()).items.length, 0));
test('diwali without date is missing', () => {
  const r = buildReminders([ev({ occasion: 'diwali', occasion_yearly: 0 })], opts());
  eq(r.items.length, 0); eq(r.missing_festivals, ['diwali']);
});
test('festival with a date shows', () => {
  const r = buildReminders([ev({ occasion: 'diwali', occasion_yearly: 0 })], opts({ festivalDates: { 2026: { diwali: '2026-12-10' } } }));
  eq(r.items.length, 1); eq(r.items[0].date, '2026-12-10'); eq(r.items[0].days_away, 2);
});
test('messaged_sender alone hides only when receiver has no phone', () => {
  const key = reminderKey(ev({}));
  const act = [{ reminder_key: key, year: 2026, action: 'messaged_sender' }];
  eq(buildReminders([ev({})], opts({ actions: act })).items.length, 0);
  const withPhone = buildReminders([ev({ receiver_phone: '9899900002' })], opts({ actions: act }));
  eq(withPhone.items.length, 1); eq(withPhone.items[0].done.messaged_sender, true);
  const both = act.concat([{ reminder_key: key, year: 2026, action: 'wished_receiver' }]);
  eq(buildReminders([ev({ receiver_phone: '9899900002' })], opts({ actions: both })).items.length, 0);
});
test('never from an earlier year hides it', () => {
  const key = reminderKey(ev({}));
  eq(buildReminders([ev({})], opts({ actions: [{ reminder_key: key, year: 2024, action: 'never' }] })).items.length, 0);
  eq(buildReminders([ev({})], opts({ actions: [{ reminder_key: key, year: 2025, action: 'skip' }] })).items.length, 1);
  eq(buildReminders([ev({})], opts({ actions: [{ reminder_key: key, year: 2026, action: 'ordered' }] })).items.length, 0);
});
test('order by the sender 3 days before hides it', () => {
  eq(buildReminders([ev({})], opts({ ordersBySender: { 1: ['2026-12-08'] } })).items.length, 0);
  eq(buildReminders([ev({})], opts({ ordersBySender: { 1: ['2026-12-01'] } })).items.length, 1);
  eq(buildReminders([ev({})], opts({ ordersBySender: { 2: ['2026-12-08'] } })).items.length, 1);
});
test('lead and window', () => {
  const e = ev({ date: '2024-12-14' }); // 6 days from 12-08
  eq(buildReminders([e], opts({ leadDays: 5, windowDays: 7 })).items.length, 1);
  eq(buildReminders([e], opts({ leadDays: 5, windowDays: 0 })).items.length, 0);
});
test('no phone at all is skipped; receiver-only phone shows', () => {
  eq(buildReminders([ev({ sender_phone: '' })], opts()).items.length, 0);
  eq(buildReminders([ev({ sender_phone: '', receiver_phone: '9899900002' })], opts()).items.length, 1);
});
test('keys: names normalised, ids used', () => {
  eq(reminderKey(ev({ sender_customer_id: null, sender_name: 'Mrs. Neha', receiver_name: 'Kamla Ji' })), 'n:neha|n:kamla|birthday|12-11');
  eq(reminderKey(ev({ occasion: 'diwali' })), 'c:1|n:kamla|diwali|fest');
  eq(reminderKey(ev({ receiver_name: '' })), 'c:1|-|birthday|12-11');
});
test('sorted by date then sender name', () => {
  const r = buildReminders([ev({ sender_customer_id: 2, sender_name: 'Zed', date: '2024-12-09' }), ev({ date: '2024-12-09' }), ev({ sender_customer_id: 3, sender_name: 'Abe', date: '2024-12-08' })], opts());
  eq(r.items.map((i) => i.sender.name), ['Abe', 'Neha', 'Zed']);
});

test('profile birthday never enters times or last_amount', () => {
  const r = buildReminders([ev({ date: '1990-12-11', from_profile: 1 }), ev({ date: '2024-12-11', amount: 300 })], opts());
  eq(r.items.length, 1); eq(r.items[0].times, ['2024-12-11']); eq(r.items[0].last_amount, 300);
  const only = buildReminders([ev({ date: '1990-12-11', from_profile: 1 })], opts());
  eq(only.items.length, 1); eq(only.items[0].times, []);
});
test('missing festival only when its date could fall in the window', () => {
  const fd = { 2026: { diwali: '2026-11-08' } };
  const d = ev({ occasion: 'diwali', occasion_yearly: 0 });
  eq(buildReminders([d], opts({ today: '2026-12-01', windowDays: 30, festivalDates: fd })).missing_festivals, []);
  eq(buildReminders([d], opts({ today: '2026-12-20', windowDays: 30, festivalDates: fd })).missing_festivals, ['diwali']);
  eq(buildReminders([d], opts({ today: '2026-12-01', windowDays: 30, festivalDates: {} })).missing_festivals, ['diwali']);
});
test('02-29 and 02-28 slips make one card', () => {
  const r = buildReminders([ev({ date: '2024-02-29' }), ev({ date: '2023-02-28' })], opts({ today: '2027-02-25' }));
  eq(r.items.length, 1); eq(r.items[0].date, '2027-02-28');
  eq(reminderKey(ev({ date: '2024-02-29' })), reminderKey(ev({ date: '2023-02-28' })));
});
test('anonymous sale senders never merge', () => {
  const a = (id) => ev({ sender_customer_id: null, sender_name: '', sender_phone: '', receiver_phone: '9899900002', sale_id: id });
  eq(buildReminders([a(1), a(2)], opts()).items.length, 2);
});
test('prepareSlipInput: year_unknown true, 1, "true" and "1" all drop the year; "0"/"false" do not', () => {
  const { prepareSlipInput } = require('../utils/slip-linker');
  const run = (yu) => prepareSlipInput({ sender_name: 'A', date: '11 Dec 2025', year_unknown: yu }).values;
  for (const yu of [true, 1, 'true', '1']) { eq(run(yu).slip_date, '2000-12-11'); eq(run(yu).year_unknown, 1); }
  for (const yu of [false, 0, 'false', '0', undefined]) { eq(run(yu).slip_date, '2025-12-11'); eq(run(yu).year_unknown, 0); }
});

const { toStoredDate, toMonthDay } = require('../utils/special-date');
test('special date: month-day stored with year 2000', () => eq(toStoredDate('07-22'), '2000-07-22'));
test('special date: single digits and a full date accepted', () => { eq(toStoredDate('7-2'), '2000-07-02'); eq(toStoredDate('2026-12-31'), '2000-12-31'); });
test('special date: 02-29 allowed, 02-30 / 13-01 / words refused', () => { eq(toStoredDate('02-29'), '2000-02-29'); eq(toStoredDate('02-30'), null); eq(toStoredDate('13-01'), null); eq(toStoredDate('22 July'), null); eq(toStoredDate(''), null); });
test('special date: read back as MM-DD from date text, a Date and an old text row', () => { eq(toMonthDay('2000-07-22'), '07-22'); eq(toMonthDay(new Date(2000, 6, 22)), '07-22'); eq(toMonthDay('7-2'), '07-02'); });

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`PASS ${name}`); } catch (e) { fail++; console.log(`FAIL ${name}\n  ${e.message}`); }
  }
  console.log(`\n${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();
