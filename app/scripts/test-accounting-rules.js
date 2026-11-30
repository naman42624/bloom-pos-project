// Plain-node tests for src/utils/accountingRules.js. Run: node scripts/test-accounting-rules.js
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
// App modules it imports (spareRules, gst) go through babel too
const SRC = path.join(__dirname, '../src') + path.sep;
const plainJs = Module._extensions['.js'];
Module._extensions['.js'] = function (m, file) {
  if (!file.startsWith(SRC)) return plainJs(m, file);
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  m._compile(code, file);
};
const r = loadModule(path.join(__dirname, '../src/utils/accountingRules.js'));
// Server rules mirrored here (they need a database to load):
// utils/accounting.js parseRange (MAX_DAYS 366, RANGE_MESSAGE) and
// utils/accounting-xlsx.js slug

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ─── monthBounds ──────────────────────────────────────────────
test('month range: a 30-day and a 31-day month', () => {
  assert.deepStrictEqual(r.monthBounds('2026-11'), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepStrictEqual(r.monthBounds('2026-12'), { from: '2026-12-01', to: '2026-12-31' });
});
test('month range: February, plain and leap years', () => {
  assert.deepStrictEqual(r.monthBounds('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepStrictEqual(r.monthBounds('2028-02'), { from: '2028-02-01', to: '2028-02-29' });
  assert.deepStrictEqual(r.monthBounds('2100-02'), { from: '2100-02-01', to: '2100-02-28' });
  assert.deepStrictEqual(r.monthBounds('2000-02'), { from: '2000-02-01', to: '2000-02-29' });
});

// ─── monthOfRange ────────────────────────────────────────────
test('a whole month is one month; anything else is not', () => {
  assert.strictEqual(r.monthOfRange({ from: '2026-11-01', to: '2026-11-30' }), '2026-11');
  assert.strictEqual(r.monthOfRange({ from: '2028-02-01', to: '2028-02-29' }), '2028-02');
  assert.strictEqual(r.monthOfRange({ from: '2026-02-01', to: '2026-02-27' }), null);
  assert.strictEqual(r.monthOfRange({ from: '2026-11-02', to: '2026-11-30' }), null);
  assert.strictEqual(r.monthOfRange({ from: '2026-11-01', to: '2026-12-31' }), null);
  assert.strictEqual(r.monthOfRange(null), null);
});

// ─── rangeLabel ──────────────────────────────────────────────
test('label: a whole month reads as the month', () => {
  assert.strictEqual(r.rangeLabel({ from: '2026-11-01', to: '2026-11-30' }), 'November 2026');
  assert.strictEqual(r.rangeLabel({ from: '2028-02-01', to: '2028-02-29' }), 'February 2028');
});
test('label: any dates read as day Mon – day Mon year', () => {
  assert.strictEqual(r.rangeLabel({ from: '2026-11-03', to: '2026-11-18' }), '3 Nov – 18 Nov 2026');
  assert.strictEqual(r.rangeLabel({ from: '2026-10-15', to: '2026-11-14' }), '15 Oct – 14 Nov 2026');
});
test('label: across a year, and one day', () => {
  assert.strictEqual(r.rangeLabel({ from: '2025-12-20', to: '2026-01-05' }), '20 Dec 2025 – 5 Jan 2026');
  assert.strictEqual(r.rangeLabel({ from: '2026-11-03', to: '2026-11-03' }), '3 Nov 2026');
});

// ─── validRange ──────────────────────────────────────────────
test('valid ranges pass: a month, a day, a full year of 366 days', () => {
  assert.strictEqual(r.validRange({ from: '2026-11-01', to: '2026-11-30' }), null);
  assert.strictEqual(r.validRange({ from: '2026-11-03', to: '2026-11-03' }), null);
  assert.strictEqual(r.validRange({ from: '2027-04-01', to: '2028-03-31' }), null); // 366 days (leap year)
});
test('a 367-day range is refused with the server copy', () => {
  assert.strictEqual(r.validRange({ from: '2027-04-01', to: '2028-04-01' }), 'Pick a range of a year or less.');
  assert.strictEqual(r.validRange({ from: '2026-01-01', to: '2027-01-02' }), 'Pick a range of a year or less.');
});
test('start after end, a missing or a made-up date is refused in plain words', () => {
  assert.strictEqual(r.validRange({ from: '2026-11-18', to: '2026-11-03' }), 'The start date must be on or before the end date.');
  assert.strictEqual(r.validRange({ from: '', to: '2026-11-03' }), 'Pick both dates.');
  assert.strictEqual(r.validRange({ from: '2026-02-30', to: '2026-03-03' }), 'Pick both dates.');
  assert.strictEqual(r.validRange(null), 'Pick both dates.');
});

// ─── excelFileName ───────────────────────────────────────────
test('file name: shop slug, or all-shops', () => {
  assert.strictEqual(r.excelFileName({ shopName: 'Test Loc', from: '2026-11-01', to: '2026-11-30' }), 'test-loc-accounts-2026-11-01-to-2026-11-30.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: '  Rose & Lily (Main)! ', from: '2026-11-03', to: '2026-11-18' }), 'rose-lily-main-accounts-2026-11-03-to-2026-11-18.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: null, from: '2026-11-01', to: '2026-11-30' }), 'all-shops-accounts-2026-11-01-to-2026-11-30.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: '', from: '2026-11-01', to: '2026-11-30' }), 'all-shops-accounts-2026-11-01-to-2026-11-30.xlsx');
});
test('file name slug works like the server one', () => {
  assert.strictEqual(r.slug('Test Loc'), 'test-loc');
  assert.strictEqual(r.slug('A--B'), 'a-b');
  assert.strictEqual(r.slug('---'), '');
  assert.strictEqual(r.slug(null), '');
});

// ─── accountingQuery ─────────────────────────────────────────
test('query: All shops sends no location_id; one shop sends its id', () => {
  assert.deepStrictEqual(r.accountingQuery({ from: '2026-11-01', to: '2026-11-30' }, null), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepStrictEqual(r.accountingQuery({ from: '2026-11-01', to: '2026-11-30' }, 4), { from: '2026-11-01', to: '2026-11-30', location_id: 4 });
});

// ─── canLock ─────────────────────────────────────────────────
const NOV = { from: '2026-11-01', to: '2026-11-30' };
test('Lock month works once the shop, the start view and the locks are loaded', () => {
  assert.strictEqual(r.canLock({ locationId: 4, startReady: true, locksLoaded: true, range: NOV }), true);
  assert.strictEqual(r.canLock({ locationId: null, startReady: true, locksLoaded: true, range: NOV }), true, 'All shops is a choice');
});
test('Lock month waits while anything is still loading', () => {
  assert.strictEqual(r.canLock({ locationId: undefined, startReady: true, locksLoaded: true, range: NOV }), false, 'shops not loaded');
  assert.strictEqual(r.canLock({ locationId: 4, startReady: false, locksLoaded: true, range: NOV }), false, 'start view not ready');
  assert.strictEqual(r.canLock({ locationId: 4, startReady: true, locksLoaded: false, range: NOV }), false, 'locks not loaded');
});
test('Lock month needs one whole month', () => {
  assert.strictEqual(r.canLock({ locationId: 4, startReady: true, locksLoaded: true, range: { from: '2026-11-03', to: '2026-11-18' } }), false);
  assert.strictEqual(r.canLock(null), false);
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log(`PASS ${t.name}`); } catch (e) { failed += 1; console.log(`FAIL ${t.name}\n     ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
