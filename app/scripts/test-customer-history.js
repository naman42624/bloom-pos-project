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

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log(`PASS ${n}`); } catch (e) { failed++; console.log(`FAIL ${n}\n   ${e.message}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
