require('dotenv').config();
const assert = require('assert');
const { phoneKey, splitPhones, PHONE_KEY_SQL } = require('../utils/phone-key');
const { sameName } = require('../utils/customer-names');
const { guessOccasion, festivalDate, isYearly } = require('../utils/occasions');
const { parseSlipDate } = require('../utils/slip-dates');
const { guessMapping } = require('../utils/slip-columns');
const { DEFAULT_TEMPLATES, fillTemplate } = require('../utils/reminder-messages');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const eq = assert.deepStrictEqual;

test('phoneKey strips +91', () => eq(phoneKey('+91 98765-43210'), '9876543210'));
test('phoneKey strips leading 0', () => eq(phoneKey('09876543210'), '9876543210'));
test('phoneKey landline with 0', () => eq(phoneKey('0172 2345678'), '1722345678'));
test('phoneKey short number kept', () => eq(phoneKey('12345'), '12345'));
test('phoneKey no digits', () => eq(phoneKey('abc'), ''));
test('splitPhones two numbers', () => eq(splitPhones('9876543210 / 9123456789'), { key: '9876543210', extra: ['9123456789'] }));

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

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`PASS ${name}`); } catch (e) { fail++; console.log(`FAIL ${name}\n  ${e.message}`); }
  }
  console.log(`\n${tests.length - fail}/${tests.length} passed`);
  process.exit(fail ? 1 : 0);
})();
