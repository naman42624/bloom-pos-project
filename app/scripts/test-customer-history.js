// Plain-node tests for the app mirrors of occasions and customer names. Run: node scripts/test-customer-history.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

function loadModule(file) {
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(code, file);
  return m.exports;
}

const app = loadModule(path.join(__dirname, '../src/utils/occasions.js'));
const names = loadModule(path.join(__dirname, '../src/utils/customerNames.js'));
const server = require('../../server/utils/occasions.js');
const serverNames = require('../../server/utils/customer-names.js');
const msgs = loadModule(path.join(__dirname, '../src/utils/reminderMessages.js'));
const load = loadModule(path.join(__dirname, '../src/utils/reminderLoad.js'));
const sf = loadModule(path.join(__dirname, '../src/utils/slipForm.js'));
const tl = loadModule(path.join(__dirname, '../src/utils/customerTimeline.js'));
const serverMsgs = require('../../server/utils/reminder-messages.js');

const tests = [];
const test = (n, f) => tests.push({ n, f });

test('app OCCASIONS keys, labels and kinds equal the server list', () => {
  const pick = (l) => l.map((o) => [o.key, o.label, o.kind]);
  assert.deepStrictEqual(pick(app.OCCASIONS), pick(server.OCCASIONS));
});
test('the chip row is the five usual occasions', () => {
  assert.deepStrictEqual(app.OCCASIONS.filter((o) => o.chip).map((o) => o.key), ['birthday', 'anniversary', 'valentines', 'mothers_day', 'sympathy']);
  assert.deepStrictEqual(server.OCCASIONS.filter((o) => o.chip).map((o) => o.key), ['birthday', 'anniversary', 'valentines', 'mothers_day', 'sympathy']);
});
test('chip text: Sympathy and Valentine\'s are short, the rest use the label', () => {
  const t = (k) => app.chipText(app.occasionByKey(k));
  assert.strictEqual(t('sympathy'), 'Sympathy');
  assert.strictEqual(t('valentines'), "Valentine's");
  assert.strictEqual(t('birthday'), 'Birthday');
});
test('sameName matches the server on the Task 2 cases and extras', () => {
  const cases = [['Mrs. Sharma', 'sharma'], ['R K Sharma', 'rk sharma'], ['Priya', 'Priya Kapoor'], ['Priya Kapoor', 'Neha'], ['', 'Neha'], ['Rahul Sharma', 'rahul']];
  for (const [a, b] of cases) assert.strictEqual(names.sameName(a, b), serverNames.sameName(a, b), `${a} / ${b}`);
  assert.strictEqual(names.sameName('Priya Kapoor', 'Neha'), false);
  assert.strictEqual(names.sameName('Priya', 'Priya Kapoor'), true);
});
test('cleanName matches the server', () => {
  for (const s of ['Dr. R. K. Sharma ji', 'smt  Anita', '', null]) assert.strictEqual(names.cleanName(s), serverNames.cleanName(s));
});
test('savedAsText', () => {
  assert.strictEqual(names.savedAsText('Priya Kapoor', 'Neha'), 'Saved as Priya Kapoor');
  assert.strictEqual(names.savedAsText('Rahul Sharma', 'rahul'), null);
  assert.strictEqual(names.savedAsText('', 'Neha'), null);
  assert.strictEqual(names.savedAsText(null, 'Neha'), null);
  assert.strictEqual(names.savedAsText('Priya Kapoor', ''), null);
});

test('app DEFAULT_TEMPLATES deep-equal the server defaults', () => {
  assert.deepStrictEqual(msgs.DEFAULT_TEMPLATES, serverMsgs.DEFAULT_TEMPLATES);
});
test('app fillTemplate gives the same strings as the server', () => {
  const vars = [
    { sender: 'Priya', receiver: 'Neha', relation: 'wife', occasion: 'Birthday', date: '11 Dec', shop: 'Petal' },
    { sender: 'Priya', receiver: '', relation: '', occasion: 'Anniversary', date: '3 Jan', shop: 'Petal' },
    { sender: 'Priya', receiver: 'Neha', occasion: 'Birthday', date: '', shop: 'Petal' },
    {}, null,
  ];
  for (const t of [...Object.values(serverMsgs.DEFAULT_TEMPLATES), 'Hi {sender} {unknown} , ok  {date}']) {
    for (const v of vars) assert.strictEqual(msgs.fillTemplate(t, v), serverMsgs.fillTemplate(t, v), `${t} / ${JSON.stringify(v)}`);
  }
  assert.strictEqual(msgs.fillTemplate(msgs.DEFAULT_TEMPLATES.sender, vars[0]),
    "Hi Priya, wife's Birthday is coming up on 11 Dec. Would you like us to prepare flowers again? – Petal");
});
test('makeLatest ignores a stale response', () => {
  const l = load.makeLatest();
  const a = l.next(); const b = l.next();
  assert.strictEqual(l.isCurrent(a), false);
  assert.strictEqual(l.isCurrent(b), true);
});
test('safeParty survives a missing party', () => {
  assert.deepStrictEqual(load.safeParty(undefined), { customer_id: null, name: '', phone: '', relation: null });
  assert.strictEqual(load.safeParty({ name: 'A', phone: '1' }).name, 'A');
});
test('missingYear', () => {
  assert.strictEqual(load.missingYear({ diwali: 2027 }, 'diwali', 2026), 2027);
  assert.strictEqual(load.missingYear(undefined, 'diwali', 2026), 2026);
});

test('slipFormProblem: Other with Every year needs a label', () => {
  const base = { sender_name: 'A', occasion: 'other', occasion_yearly: true, occasion_label: ' ' };
  assert.strictEqual(sf.slipFormProblem(base), 'Type what the occasion is, or switch off Every year.');
  assert.strictEqual(sf.slipFormProblem({ ...base, occasion_label: 'Pet day' }), null);
  assert.strictEqual(sf.slipFormProblem({ ...base, occasion_yearly: false }), null);
});
test('slipFormProblem: an empty form gets the exact server copy', () => {
  const copy = 'Type at least a name or phone number for the sender or the receiver.';
  assert.strictEqual(sf.slipFormProblem({}), copy);
  assert.strictEqual(sf.slipFormProblem({ sender_name: '  ', receiver_phone: ' ', address: 'x', card_message: 'hi' }), copy);
  assert.strictEqual(sf.slipFormProblem(null), copy);
});
test('slipFormProblem: any one name or phone is enough', () => {
  for (const k of ['sender_name', 'sender_phone', 'receiver_name', 'receiver_phone']) {
    assert.strictEqual(sf.slipFormProblem({ [k]: 'x' }), null, k);
  }
});
test('slipFormProblem: a bad amount is refused, a good or blank one is not', () => {
  const base = { sender_name: 'Neha' };
  assert.strictEqual(sf.slipFormProblem({ ...base, amount: 'abc' }), 'Amount must be a number, like 1800.');
  assert.strictEqual(sf.slipFormProblem({ ...base, amount: '-5' }), 'Amount must be a number, like 1800.');
  assert.strictEqual(sf.slipFormProblem({ ...base, amount: '1800' }), null);
  assert.strictEqual(sf.slipFormProblem({ ...base, amount: '' }), null);
});
test('carryOver keeps only date and occasion', () => {
  const f = { sender_name: 'A', sender_phone: '1', receiver_name: 'B', address: 'x', relation: 'Wife', card_message: 'm', items_text: 'i', amount: '5',
    occasion: 'other', occasion_label: 'Retirement', occasion_yearly: true, slip_date: '11 Dec 2025', year_unknown: true, no_date: false };
  assert.deepStrictEqual(sf.carryOver(f), { occasion: 'other', occasion_label: 'Retirement', occasion_yearly: true, slip_date: '11 Dec 2025', year_unknown: true, no_date: false });
  assert.deepStrictEqual(sf.carryOver({}), { occasion: null, occasion_label: '', occasion_yearly: false, slip_date: '', year_unknown: false, no_date: false });
});
test('slipPayload: no date drops the date, trims, and sends the resolve choices', () => {
  const b = sf.slipPayload({ sender_name: ' Neha ', slip_date: '11 Dec 2025', no_date: true, amount: '', occasion: 'birthday' }, { sender: 'keep' });
  assert.strictEqual(b.sender_name, 'Neha');
  assert.strictEqual(b.date, '');
  assert.strictEqual(b.amount, '');
  assert.strictEqual(b.occasion, 'birthday');
  assert.deepStrictEqual(b.resolve, { sender: 'keep' });
  const c = sf.slipPayload({ sender_name: 'N', slip_date: '11 Dec', year_unknown: true });
  assert.strictEqual(c.date, '11 Dec'); assert.strictEqual(c.year_unknown, true); assert.strictEqual(c.resolve, undefined);
});
test('import field labels cover every server field', () => {
  const { SLIP_FIELDS } = require('../../server/utils/slip-columns.js');
  assert.deepStrictEqual(Object.keys(sf.FIELD_LABELS).sort(), [...SLIP_FIELDS].sort());
});
test('importSummary and lookupKey', () => {
  assert.deepStrictEqual(sf.importSummary({ ready: 3, existing: 2, clash: 1, no_phone: 1, duplicate: 4, bad: 2 }), { import_now: 7, review_later: 2 });
  assert.strictEqual(sf.lookupKey('+91 98765-43210'), '9876543210');
  assert.strictEqual(sf.lookupKey('98765'), '');
});
test('reviewCount adds the three lists', () => {
  assert.strictEqual(sf.reviewCount({ clashes: [1, 2], unlinked: [1], possible_same: [1] }), 4);
  assert.strictEqual(sf.reviewCount(null), 0);
});
test('app phoneKey gives the same key as the server for every shape', () => {
  const serverKey = require('../../server/utils/phone-key.js').phoneKey;
  for (const raw of ['9899930001', '+91 98999 30001', '098999 30001', '91 9899930001', '0091 9899930001', '98999', '', null, undefined, '1234567890123', '911234567890', '0123456789', '12345678901', 'abc 98999-30001'])
    assert.strictEqual(sf.phoneKey(raw), serverKey(raw), String(raw));
  assert.strictEqual(sf.lookupKey('+91 98999 30001'), '9899930001');
  assert.strictEqual(sf.lookupKey('98999300'), '');
});
test('slipDayText never prints year 2000 and says nothing for no date', () => {
  assert.strictEqual(sf.slipDayText('2025-12-11'), '11 Dec 2025');
  assert.strictEqual(sf.slipDayText('2000-12-11'), '11 Dec');
  assert.strictEqual(sf.slipDayText(null, 'No date'), 'No date');
  assert.strictEqual(sf.slipDayText('2025-12-11T00:00:00.000Z'), '11 Dec 2025');
});

test('mergeTimeline: dated rows newest first, orders before slips on the same day', () => {
  const r = tl.mergeTimeline(
    [{ id: 1, created_at: '2025-03-10T09:00:00', }, { id: 2, scheduled_date: '2025-06-01', created_at: '2025-05-01T09:00:00' }],
    [{ id: 7, slip_date: '2025-06-01', year_unknown: 0 }, { id: 8, slip_date: '2024-01-05T00:00:00.000Z', year_unknown: 0 }]);
  assert.deepStrictEqual(r.map((x) => `${x.kind}${x.id}`), ['order2', 'slip7', 'order1', 'slip8']);
  assert.strictEqual(r[0].date, '2025-06-01');
});
test('mergeTimeline: year unknown goes after every dated row, by day and month; no date last', () => {
  const r = tl.mergeTimeline(
    [{ id: 1, created_at: '2019-03-10T09:00:00' }],
    [{ id: 3, slip_date: '2000-12-11', year_unknown: 1 }, { id: 4, slip_date: '2000-02-03', year_unknown: 1 }, { id: 5, slip_date: null }, { id: 6, slip_date: '2018-01-01', year_unknown: 0 }]);
  assert.deepStrictEqual(r.map((x) => `${x.kind}${x.id}`), ['order1', 'slip6', 'slip3', 'slip4', 'slip5']);
  assert.strictEqual(tl.timelineDateNote(r[2]), 'Year unknown');
  assert.strictEqual(tl.timelineDateNote(r[4]), 'No date');
  assert.strictEqual(tl.timelineDateNote(r[0]), '');
});
test('mergeTimeline: empty and null input', () => {
  assert.deepStrictEqual(tl.mergeTimeline(null, undefined), []);
});
test('slipToForm round-trips through slipPayload', () => {
  const f = sf.slipToForm({ sender_phone_raw: '9899930001', sender_name: 'A', receiver_name: 'B', slip_date: '2025-12-11T00:00:00.000Z', year_unknown: 0, amount: '1800.00', occasion: 'birthday' });
  assert.strictEqual(f.slip_date, '11 Dec 2025');
  assert.strictEqual(f.amount, '1800');
  const p = sf.slipPayload(f);
  assert.strictEqual(p.date, '11 Dec 2025'); assert.strictEqual(p.occasion, 'birthday');
  const u = sf.slipToForm({ sender_name: 'A', slip_date: '2000-12-11', year_unknown: 1 });
  assert.strictEqual(sf.slipPayload(u).year_unknown, true);
  assert.strictEqual(sf.slipToForm({ sender_name: 'A', slip_date: null }).no_date, true);
});

test('orderCapNote only when the 20-order cap may have cut the list', () => {
  assert.strictEqual(tl.orderCapNote(Array(19).fill({})), '');
  assert.strictEqual(tl.orderCapNote(Array(20).fill({})), 'Showing the 20 newest app orders. Search Orders for older ones.');
  assert.strictEqual(tl.orderCapNote(null), '');
});

test('occasionPayload: none, plain, other, and clearing', () => {
  assert.deepStrictEqual(app.occasionPayload(null), {});
  assert.deepStrictEqual(app.occasionPayload({ occasion: null, occasion_label: 'x', occasion_yearly: true }), {});
  assert.deepStrictEqual(app.occasionPayload({ occasion: 'birthday', occasion_label: 'junk', occasion_yearly: true }), { occasion: 'birthday' });
  assert.deepStrictEqual(app.occasionPayload({ occasion: 'other', occasion_label: '  Retirement ', occasion_yearly: true }), { occasion: 'other', occasion_label: 'Retirement', occasion_yearly: 1 });
  assert.deepStrictEqual(app.occasionPayload({ occasion: 'other', occasion_label: 'Pooja', occasion_yearly: false }), { occasion: 'other', occasion_label: 'Pooja', occasion_yearly: 0 });
});
test('occasionProblem only for Other + yearly + empty label', () => {
  assert.strictEqual(app.occasionProblem(null), null);
  assert.strictEqual(app.occasionProblem({ occasion: 'birthday', occasion_yearly: true }), null);
  assert.strictEqual(app.occasionProblem({ occasion: 'other', occasion_label: '  ', occasion_yearly: false }), null);
  assert.strictEqual(app.occasionProblem({ occasion: 'other', occasion_label: 'x', occasion_yearly: true }), null);
  assert.strictEqual(app.occasionProblem({ occasion: 'other', occasion_label: ' ', occasion_yearly: true }), 'Type what the occasion is, or switch off Every year.');
});

const serverDates = require('../../server/utils/slip-dates.js');
test('parseSlipDay reads what the server reads (day first)', () => {
  const yr = new Date().getFullYear();
  for (const v of ['11/12/2025', '11-12-25', '11 Dec 2025', '11 Dec', '2025-12-11', 'Dec 11, 2025', '5/3', '31/02/2025', 'hello', '']) {
    const srv = serverDates.parseSlipDate(v, 'dmy', yr);
    const mine = sf.parseSlipDay(v);
    if (!srv.date) assert.strictEqual(mine, null, v);
    else assert.deepStrictEqual(mine, { iso: srv.date, yearUnknown: !!srv.yearUnknown }, v);
  }
  assert.deepStrictEqual(sf.parseSlipDay('11 Dec'), { iso: '2000-12-11', yearUnknown: true });
});
test('shiftSlipDay moves the day and keeps a no-year date without a year', () => {
  assert.strictEqual(sf.shiftSlipDay('11 Dec 2025', 1), '12 Dec 2025');
  assert.strictEqual(sf.shiftSlipDay('31/12/2025', 1), '1 Jan 2026');
  assert.strictEqual(sf.shiftSlipDay('1 Mar 2024', -1), '29 Feb 2024');
  assert.strictEqual(sf.shiftSlipDay('11 Dec', -1), '10 Dec');
  assert.strictEqual(sf.shiftSlipDay('31 Dec', 1), '1 Jan');
  assert.strictEqual(sf.shiftSlipDay('1 Jan', -1), '31 Dec');
  assert.strictEqual(sf.shiftSlipDay('28 Feb', 1), '29 Feb');
  assert.strictEqual(sf.shiftSlipDay('', 1), null);
  assert.strictEqual(sf.shiftSlipDay('next week', 1), null);
});
test('slipDayToIso / isoToSlipDay for the calendar', () => {
  assert.strictEqual(sf.slipDayToIso('11 Dec 2025'), '2025-12-11');
  assert.strictEqual(sf.slipDayToIso('11 Dec'), '');
  assert.strictEqual(sf.slipDayToIso('nonsense'), '');
  assert.strictEqual(sf.isoToSlipDay('2025-12-11'), '11 Dec 2025');
  assert.strictEqual(sf.isoToSlipDay(''), '');
});
test('swapParties swaps phones and names only', () => {
  const f = { ...sf.emptySlip(), sender_phone: '1', sender_name: 'A', receiver_phone: '2', receiver_name: 'B', address: 'X', relation: 'Wife' };
  const g = sf.swapParties(f);
  assert.deepStrictEqual([g.sender_phone, g.sender_name, g.receiver_phone, g.receiver_name, g.address, g.relation], ['2', 'B', '1', 'A', 'X', 'Wife']);
});
test('fillFromLastSlip fills only empty boxes', () => {
  const last = { receiver_name: 'Priya', receiver_phone: '9800000001', relation: 'Wife', address: '5 Model Town' };
  const a = sf.fillFromLastSlip(sf.emptySlip(), last);
  assert.deepStrictEqual([a.receiver_name, a.receiver_phone, a.relation, a.address], ['Priya', '9800000001', 'Wife', '5 Model Town']);
  const b = sf.fillFromLastSlip({ ...sf.emptySlip(), receiver_name: 'Typed', address: 'My addr', relation: ' ' }, last);
  assert.deepStrictEqual([b.receiver_name, b.receiver_phone, b.relation, b.address], ['Typed', '9800000001', 'Wife', 'My addr']);
  assert.deepStrictEqual(sf.fillFromLastSlip(sf.emptySlip(), null), sf.emptySlip());
});
test('lastSlipLabel', () => {
  assert.strictEqual(sf.lastSlipLabel({ receiver_name: 'Priya', relation: 'Wife', address: 'Model Town' }), 'Same as last time: Priya (Wife), Model Town');
  assert.strictEqual(sf.lastSlipLabel({ receiver_name: 'Priya', relation: '', address: '' }), 'Same as last time: Priya');
  assert.strictEqual(sf.lastSlipLabel({ receiver_name: '', relation: '', address: '1234567890123456789012345678901234567890' }), 'Same as last time: 123456789012345678901234567890…');
  assert.strictEqual(sf.lastSlipLabel({ receiver_phone: '9800000001' }), 'Same as last time: 9800000001');
});

test('nameAfterMatch: fills an empty box, follows a corrected phone, never touches typed text', () => {
  assert.deepStrictEqual(sf.nameAfterMatch('', '', { name: 'Asha' }), { name: 'Asha', auto: 'Asha' });
  assert.deepStrictEqual(sf.nameAfterMatch('Typed', '', { name: 'Asha' }), { name: 'Typed', auto: '' });
  assert.deepStrictEqual(sf.nameAfterMatch('Asha', 'Asha', null), { name: '', auto: '' });
  assert.deepStrictEqual(sf.nameAfterMatch('Asha', 'Asha', { name: 'Bina' }), { name: 'Bina', auto: 'Bina' });
  assert.deepStrictEqual(sf.nameAfterMatch('Asha K', 'Asha', { name: 'Bina' }), { name: 'Asha K', auto: '' });
  assert.deepStrictEqual(sf.nameAfterMatch('', '', null), { name: '', auto: '' });
});

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log(`PASS ${n}`); } catch (e) { failed++; console.log(`FAIL ${n}\n   ${e.message}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
