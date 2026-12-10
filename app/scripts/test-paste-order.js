// Plain-node tests for src/utils/pasteOrder.js. Run: NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js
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
const p = loadModule(path.join(__dirname, '../src/utils/pasteOrder.js'));
const eq = assert.strictEqual, deq = assert.deepStrictEqual, ok = assert.ok;
const m = (actual, expected) => { for (const k of Object.keys(expected)) eq(actual[k], expected[k]); };
const tests = [];
const test = (n, f) => tests.push({ n, f });

const NOW = new Date('2026-12-09T04:30:00Z'); // 10:00 Asia/Kolkata
const tz = { now: NOW, timeZone: 'Asia/Kolkata' };

test('decodePriceCode', () => {
  eq(p.decodePriceCode('FEO'), 650); eq(p.decodePriceCode('AOOO'), 1000); eq(p.decodePriceCode('FOO'), 600);
  eq(p.decodePriceCode('EE'), 55); eq(p.decodePriceCode('BO'), 20);
  eq(p.decodePriceCode('Feo'), null); eq(p.decodePriceCode('OK'), null); eq(p.decodePriceCode('A'), null); eq(p.decodePriceCode('ABCDEF'), null);
});
test('readPhone', () => {
  eq(p.readPhone('+91 98765 43210'), '9876543210'); eq(p.readPhone('09876543210'), '9876543210');
  eq(p.readPhone('99999999999'), null);
  eq(p.readPhone('call 98765-43210 please'), '9876543210');
});
test('readMoney', () => {
  eq(p.readMoney('Bunch @500/-'), 500); eq(p.readMoney('Total 1000/-'), 1000); eq(p.readMoney('₹ 450'), 450);
  eq(p.readMoney('Rs 500'), 500); eq(p.readMoney('500'), 500); eq(p.readMoney('5 red roses'), null);
  eq(p.readMoney('2 bunches total 1,200/-'), 1200);
});
test('itemParts', () => {
  deq(p.itemParts('One sided bunch of 1 dairy milk silk, 3 fruit n nut EE, 8 dairy milk BO,  5 red roses').map(x => x.value), [null, 165, 160, null]);
  deq(p.itemParts('Standing bunch of red and pink flowers with 5 Dairy milk FEO*').map(x => x.value), [650]);
  deq(p.itemParts('4 gajre gypso and pink carnations petals @450/-').map(x => x.value), [1800]);
  eq(p.itemParts('BE happy, call HI ACE').every(x => x.value === null), true);
  m(p.itemParts('3 fruit n nut EE')[0], { qty: 3, unit: 55, value: 165 });
});
test('fix round 1: spaced star, 5 letters, code anywhere', () => {
  eq(p.itemParts('Standing bunch FOO *')[0].value, 600);
  eq(p.itemParts('Arrangement AOOO **')[0].value, 1000);
  eq(p.decodePriceCode('AOOOO'), 10000); eq(p.decodePriceCode('ABCDEF'), null);
  m(p.itemParts('3 FEO dairy milk')[0], { unit: 650, value: 1950 });
  eq(p.itemParts('3 Feo dairy milk')[0].value, null);
});
test('readWhen', () => {
  deq(p.readWhen('Abhi bhejna hai', tz), { asap: true, date: '2026-12-09' });
  deq(p.readWhen('Date - 10th December', tz), { date: '2026-12-10' });
  deq(p.readWhen('Date - 10th dec 10 am', tz), { date: '2026-12-10', time: '10:00' });
  deq(p.readWhen('11th December', tz), { date: '2026-12-11' }); deq(p.readWhen('10:30 AM', tz), { time: '10:30' });
  deq(p.readWhen('For tomorrow', tz), { date: '2026-12-10' }); deq(p.readWhen('Tomorrow 10 AM', tz), { date: '2026-12-10', time: '10:00' });
  deq(p.readWhen('10th Dec', { now: new Date('2026-12-11T04:30:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2027-12-10' });
  // 23:30 IST on the 9th: still the 9th in the shop, so tomorrow is the 10th (UTC would also say 9th here)
  deq(p.readWhen('tomorrow', { now: new Date('2026-12-09T18:00:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2026-12-10' });
  // 00:30 IST on the 10th, but still the 9th in UTC: tomorrow must be the 11th
  deq(p.readWhen('tomorrow', { now: new Date('2026-12-09T19:00:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2026-12-11' });
  eq(p.readWhen('Happy birthday', tz), null);
});

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log('ok   ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n  ' + e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
