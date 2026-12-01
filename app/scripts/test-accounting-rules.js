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
  assert.strictEqual(r.validRange({ from: '2026-11-18', to: '2026-11-03' }), 'Pick a start date on or before the end date.');
  assert.strictEqual(r.validRange({ from: '', to: '2026-11-03' }), 'Pick both dates.');
  assert.strictEqual(r.validRange({ from: '2026-02-30', to: '2026-03-03' }), 'Pick both dates.');
  assert.strictEqual(r.validRange(null), 'Pick both dates.');
});

// ─── excelFileName ───────────────────────────────────────────
test('file name: shop slug, or all-shops', () => {
  assert.strictEqual(r.excelFileName({ shopName: 'Test Loc', locationId: 4, from: '2026-11-01', to: '2026-11-30' }), 'test-loc-accounts-2026-11-01-to-2026-11-30.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: '  Rose & Lily (Main)! ', locationId: 4, from: '2026-11-03', to: '2026-11-18' }), 'rose-lily-main-accounts-2026-11-03-to-2026-11-18.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: null, locationId: null, from: '2026-11-01', to: '2026-11-30' }), 'all-shops-accounts-2026-11-01-to-2026-11-30.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: '', locationId: null, from: '2026-11-01', to: '2026-11-30' }), 'all-shops-accounts-2026-11-01-to-2026-11-30.xlsx');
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

test('excelFileName: All shops only when no shop is picked; else name or shop-<id>', () => {
  const d = { from: '2026-11-01', to: '2026-11-30' };
  assert.strictEqual(r.excelFileName({ shopName: '', locationId: null, ...d }), 'all-shops-accounts-2026-11-01-to-2026-11-30.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: '', locationId: 4, ...d }), 'shop-4-accounts-2026-11-01-to-2026-11-30.xlsx', 'shop list failed');
  assert.strictEqual(r.excelFileName({ shopName: '!!!', locationId: 4, ...d }), 'shop-4-accounts-2026-11-01-to-2026-11-30.xlsx', 'slugs to nothing');
  assert.strictEqual(r.excelFileName({ shopName: 'Test Loc', locationId: 4, ...d }), 'test-loc-accounts-2026-11-01-to-2026-11-30.xlsx');
});

// ─── canLock ─────────────────────────────────────────────────
const NOV = { from: '2026-11-01', to: '2026-11-30' };
test('Lock month works once the shop, the start view and the locks are loaded', () => {
  assert.strictEqual(r.canLock({ locationId: 4, shopsLoaded: true, startReady: true, locksLoaded: true, range: NOV }), true);
  assert.strictEqual(r.canLock({ locationId: null, shopsLoaded: true, startReady: true, locksLoaded: true, range: NOV }), true, 'All shops is a choice');
});
test('Lock month stays off while the shop list has not loaded (or failed)', () => {
  assert.strictEqual(r.canLock({ locationId: 4, shopsLoaded: false, startReady: true, locksLoaded: true, range: NOV }), false);
  assert.strictEqual(r.canLock({ locationId: 4, startReady: true, locksLoaded: true, range: NOV }), false);
});
test('Lock month waits while anything is still loading', () => {
  assert.strictEqual(r.canLock({ locationId: undefined, startReady: true, locksLoaded: true, range: NOV }), false, 'shops not loaded');
  assert.strictEqual(r.canLock({ locationId: 4, startReady: false, locksLoaded: true, range: NOV }), false, 'start view not ready');
  assert.strictEqual(r.canLock({ locationId: 4, startReady: true, locksLoaded: false, range: NOV }), false, 'locks not loaded');
});
test('Lock month needs one whole month', () => {
  assert.strictEqual(r.canLock({ locationId: 4, shopsLoaded: true, startReady: true, locksLoaded: true, range: { from: '2026-11-03', to: '2026-11-18' } }), false);
  assert.strictEqual(r.canLock(null), false);
});

// ─── numberLabel ─────────────────────────────────────────────
const row = (o) => ({ kind: 'bill', number: 'B4/2627/0001', day: '2026-11-03', status: 'Issued', sale_id: 10, spare_id: null, paper: false, ...o });
test('a bill: Bill, its status, issued or cancelled', () => {
  assert.deepStrictEqual(r.numberLabel(row()), { title: 'Bill', status: 'Issued', tone: 'issued' });
  assert.deepStrictEqual(r.numberLabel(row({ status: 'Cancelled' })), { title: 'Bill', status: 'Cancelled', tone: 'cancelled' });
});
test('a paper bill says Paper bill', () => {
  assert.deepStrictEqual(r.numberLabel(row({ paper: true })), { title: 'Paper bill', status: 'Issued', tone: 'issued' });
  assert.deepStrictEqual(r.numberLabel(row({ paper: true, status: 'Cancelled' })), { title: 'Paper bill', status: 'Cancelled', tone: 'cancelled' });
});
test('a credit note: against its bill, or its bill cancelled', () => {
  assert.deepStrictEqual(r.numberLabel(row({ kind: 'credit_note', number: 'CN4/2627/0001', status: 'Credit note against B4/2627/0001' })), { title: 'Credit note', status: 'Against B4/2627/0001', tone: 'credit' });
  assert.deepStrictEqual(r.numberLabel(row({ kind: 'credit_note', status: 'Credit note' })), { title: 'Credit note', status: 'Issued', tone: 'credit' });
  assert.deepStrictEqual(r.numberLabel(row({ kind: 'credit_note', status: 'Bill cancelled — not in totals' })), { title: 'Credit note', status: 'Bill cancelled — not in totals', tone: 'cancelled' });
});
test('spares: Empty spare and Not used', () => {
  assert.deepStrictEqual(r.numberLabel(row({ kind: 'spare', status: 'Empty spare', sale_id: null, spare_id: 5 })), { title: 'Spare bill', status: 'Empty', tone: 'empty' });
  assert.deepStrictEqual(r.numberLabel(row({ kind: 'spare', status: 'Not used', sale_id: null, spare_id: 5 })), { title: 'Spare bill', status: 'Not used', tone: 'not_used' });
});
test('numberLabel never throws on odd input', () => {
  assert.deepStrictEqual(r.numberLabel(null), { title: '', status: '', tone: 'not_used' });
  assert.deepStrictEqual(r.numberLabel({ kind: 'what', status: 'Odd' }), { title: '', status: 'Odd', tone: 'not_used' });
});

// ─── numberAction ────────────────────────────────────────────
test('tap: a bill or paper bill opens the bill, a credit note its note', () => {
  assert.strictEqual(r.numberAction(row()), 'bill');
  assert.strictEqual(r.numberAction(row({ paper: true })), 'bill');
  assert.strictEqual(r.numberAction(row({ status: 'Cancelled' })), 'bill');
  assert.strictEqual(r.numberAction(row({ kind: 'credit_note', status: 'Credit note against X' })), 'credit_note');
});
test('tap: an empty spare opens its sheet; Not used and rows with no sale do nothing', () => {
  assert.strictEqual(r.numberAction(row({ kind: 'spare', status: 'Empty spare', sale_id: null, spare_id: 5 })), 'spare');
  assert.strictEqual(r.numberAction(row({ kind: 'spare', status: 'Not used', sale_id: null, spare_id: 5 })), null);
  assert.strictEqual(r.numberAction(row({ sale_id: null })), null);
  assert.strictEqual(r.numberAction(row({ kind: 'credit_note', sale_id: null })), null);
  assert.strictEqual(r.numberAction(row({ kind: 'spare', status: 'Empty spare', spare_id: null })), null);
  assert.strictEqual(r.numberAction(null), null);
});

// ─── dayMoneyLines ───────────────────────────────────────────
const D = { day: '2026-11-03', count: 2, cash: 100, upi: 50.5, other: 0, refunds: 0, net: 150.5, outside_cash: 0, outside_upi: 0, due: 0 };
test('money by day: cash, UPI and other always; due and outside only when not 0', () => {
  assert.deepStrictEqual(r.dayMoneyLines(D), [
    { key: 'cash', label: 'Cash', amount: 100 },
    { key: 'upi', label: 'UPI', amount: 50.5 },
    { key: 'other', label: 'Other', amount: 0 },
  ]);
});
test('money by day: refunds, due, and outside-register cash and UPI apart, as the server sends them', () => {
  assert.deepStrictEqual(r.dayMoneyLines({ ...D, refunds: 20, due: 30, outside_cash: 0.1, outside_upi: 0.2 }), [
    { key: 'cash', label: 'Cash', amount: 100 },
    { key: 'upi', label: 'UPI', amount: 50.5 },
    { key: 'other', label: 'Other', amount: 0 },
    { key: 'refunds', label: 'Refunds', amount: 20 },
    { key: 'due', label: 'Due', amount: 30 },
    { key: 'outside_cash', label: 'Kept outside register — cash', amount: 0.1 },
    { key: 'outside_upi', label: 'Kept outside register — UPI', amount: 0.2 },
  ]);
});
test('money by day: each outside-register line only when not 0', () => {
  const keys = (d) => r.dayMoneyLines({ ...D, ...d }).map((l) => l.key);
  assert.deepStrictEqual(keys({ outside_cash: 500 }), ['cash', 'upi', 'other', 'outside_cash']);
  assert.deepStrictEqual(keys({ outside_upi: 70 }), ['cash', 'upi', 'other', 'outside_upi']);
  assert.deepStrictEqual(keys({ outside_cash: 0.001 }), ['cash', 'upi', 'other']);
});
test('money by day: newest first', () => {
  const out = r.daysNewestFirst([{ day: '2026-11-01' }, { day: '2026-11-03' }, { day: '2026-11-02' }]).map((d) => d.day);
  assert.deepStrictEqual(out, ['2026-11-03', '2026-11-02', '2026-11-01']);
  assert.deepStrictEqual(r.daysNewestFirst(null), []);
});

// ─── b2bTotals ───────────────────────────────────────────────
test('business bills add up in paise', () => {
  assert.deepStrictEqual(r.b2bTotals([
    { taxable: 0.1, cgst: 0.2, sgst: 0.2, total: 0.5 },
    { taxable: 0.2, cgst: 0.01, sgst: 0.01, total: 0.22 },
  ]), { count: 2, taxable: 0.3, cgst: 0.21, sgst: 0.21, total: 0.72 });
  assert.deepStrictEqual(r.b2bTotals(null), { count: 0, taxable: 0, cgst: 0, sgst: 0, total: 0 });
});

// ─── accountingRupees ────────────────────────────────────────
test('rupees: en-IN grouping and exactly 2 decimals', () => {
  assert.strictEqual(r.accountingRupees(123456.1), '₹1,23,456.10');
  assert.strictEqual(r.accountingRupees(40), '₹40.00');
  assert.strictEqual(r.accountingRupees(0.95), '₹0.95');
  assert.strictEqual(r.accountingRupees(10000000), '₹1,00,00,000.00');
  assert.strictEqual(r.accountingRupees(285.705), '₹285.71');
});
test('rupees: zero, missing and negative', () => {
  assert.strictEqual(r.accountingRupees(0), '₹0.00');
  assert.strictEqual(r.accountingRupees(null), '₹0.00');
  assert.strictEqual(r.accountingRupees('x'), '₹0.00');
  assert.strictEqual(r.accountingRupees(-40), '− ₹40.00');
  assert.strictEqual(r.accountingRupees(-0.001), '₹0.00');
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log(`PASS ${t.name}`); } catch (e) { failed += 1; console.log(`FAIL ${t.name}\n     ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
