// Plain-node tests for src/utils/spareRules.js. Run: node scripts/test-spare-rules.js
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
const r = loadModule(path.join(__dirname, '../src/utils/spareRules.js'));
// The server's own bill maths (the app's gst.js is a byte copy of it)
const serverGst = require(path.join(__dirname, '../../server/utils/gst.js'));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ─── spareActions ────────────────────────────────────────────
test('open spare: link, paper bill, not used', () =>
  assert.deepStrictEqual(r.spareActions({ status: 'open', sale_id: null }), ['link', 'hand', 'not_used']));
test('spare linked to a normal sale: open it, take it back', () => {
  assert.deepStrictEqual(r.spareActions({ status: 'used', sale_id: 5, entry_mode: null }), ['open_sale', 'unlink']);
  assert.deepStrictEqual(r.spareActions({ status: 'used', sale_id: 5, entry_mode: 'quick' }), ['open_sale', 'unlink']);
  assert.deepStrictEqual(r.spareActions({ status: 'used', sale_id: 5, entry_mode: 'close_topup' }), ['open_sale', 'unlink']);
});
test('spare holding a paper bill: open, change, not used (never take back)', () =>
  assert.deepStrictEqual(r.spareActions({ status: 'used', sale_id: 9, entry_mode: 'spare' }), ['open_sale', 'edit_hand', 'not_used']));
test('not used spare: nothing to do', () =>
  assert.deepStrictEqual(r.spareActions({ status: 'not_used', sale_id: null }), []));
test('not used paper bill (its sale cancelled): nothing to do', () =>
  assert.deepStrictEqual(r.spareActions({ status: 'not_used', sale_id: 9, entry_mode: 'spare' }), []));
test('used spare with no sale, or nothing at all: nothing to do', () => {
  assert.deepStrictEqual(r.spareActions({ status: 'used', sale_id: null }), []);
  assert.deepStrictEqual(r.spareActions(null), []);
  assert.deepStrictEqual(r.spareActions({ status: 'weird' }), []);
});

// ─── moneyPlaceOptions ───────────────────────────────────────
const BASE = [
  { key: 'owner', label: 'With the owner' },
  { key: 'register', label: "Already in that day's register" },
];
test('no top-up: owner and register only', () => {
  assert.deepStrictEqual(r.moneyPlaceOptions([]), BASE);
  assert.deepStrictEqual(r.moneyPlaceOptions(null), BASE);
});
test('a top-up with an amount left adds its option', () => {
  assert.deepStrictEqual(r.moneyPlaceOptions([{ sale_id: 41, amount_left: 350 }]), [
    ...BASE, { key: 'topup:41', label: 'Part of the ₹350 booked at close', topupSaleId: 41, amountLeft: 350 },
  ]);
});
test('paise in the amount are shown', () =>
  assert.strictEqual(r.moneyPlaceOptions([{ sale_id: 7, amount_left: 120.5 }])[2].label, 'Part of the ₹120.50 booked at close'));
test('a top-up with nothing left is not offered', () =>
  assert.deepStrictEqual(r.moneyPlaceOptions([{ sale_id: 41, amount_left: 0 }, { sale_id: 42, amount_left: -1 }]), BASE));
test('UPI: no top-up option (the amount booked at close is cash)', () =>
  assert.deepStrictEqual(r.moneyPlaceOptions([{ sale_id: 41, amount_left: 350 }], { method: 'upi' }), BASE));
test('editing a paper bill from a top-up: its own amount counts as left', () => {
  const opts = r.moneyPlaceOptions([{ sale_id: 41, amount_left: 100 }], { current: { topupSaleId: 41, amount: 250 } });
  assert.strictEqual(opts[2].key, 'topup:41');
  assert.strictEqual(opts[2].label, 'Part of the ₹350 booked at close');
  assert.strictEqual(opts[2].amountLeft, 350);
});
test('editing: a top-up the list no longer shows (all used by this bill) comes back', () => {
  const opts = r.moneyPlaceOptions([], { current: { topupSaleId: 41, amount: 250 } });
  assert.deepStrictEqual(opts[2], { key: 'topup:41', label: 'Part of the ₹250 booked at close', topupSaleId: 41, amountLeft: 250 });
});

// ─── handBillTotal (same maths as the server, never rounded) ─
const cfg = { default_rate: 0, delivery_rate: 18, round_off: true };
test('5% and 18% lines match the server exactly, not rounded off', () => {
  const items = [
    { product_name: 'Roses', quantity: 3, price: 110.35, tax_rate: 5 },
    { product_name: 'Vase', quantity: 1, price: 499.99, tax_rate: 18 },
  ];
  const app = r.handBillTotal(items, cfg);
  const srv = serverGst.computeBill(
    items.map((it) => ({ unitPrice: it.price, qty: it.quantity, taxRate: it.tax_rate })),
    null, { amount: 0, taxRate: 18 }, { roundOff: false }
  );
  assert.strictEqual(app.payableP, srv.payableP);
  assert.strictEqual(app.taxP, srv.taxP);
  assert.strictEqual(app.payableP, 83104); // 331.05 + 499.99
  assert.strictEqual(app.roundOffP, 0);
  // 5%: 33105 -> taxable 31529, tax 1576; 18%: 49999 -> taxable 42372, tax 7627
  assert.strictEqual(app.taxP, 1576 + 7627);
});
test('a line with no rate uses the custom-item rate', () => {
  const t = r.handBillTotal([{ product_name: 'Bouquet', quantity: 1, price: 105 }], { default_rate: 5, delivery_rate: 18 });
  assert.strictEqual(t.payableP, 10500);
  assert.strictEqual(t.taxP, 500);
});
test('text quantities and prices from inputs work; blanks count as 0', () => {
  const t = r.handBillTotal([{ quantity: '2', price: '50', tax_rate: 0 }, { quantity: '', price: '10', tax_rate: 0 }], cfg);
  assert.strictEqual(t.payableP, 10000);
});
test('no lines: total 0', () => assert.strictEqual(r.handBillTotal([], cfg).payableP, 0));

// ─── paymentRefText (Sale Details' Ref line) ─────────────────
test('paper:* refs show where the money is, never the raw text', () => {
  assert.strictEqual(r.paymentRefText('paper:owner'), 'With the owner');
  assert.strictEqual(r.paymentRefText('paper:register'), "Already in that day's register");
  assert.strictEqual(r.paymentRefText('paper:topup:41'), 'From the amount booked at close');
  assert.strictEqual(r.paymentRefText('paper:something'), '');
});
test('a normal reference keeps its Ref line; none shows nothing', () => {
  assert.strictEqual(r.paymentRefText('UPI123'), 'Ref: UPI123');
  assert.strictEqual(r.paymentRefText(''), '');
  assert.strictEqual(r.paymentRefText(null), '');
});
test('placeFromRef reads the money place back for editing', () => {
  assert.deepStrictEqual(r.placeFromRef('paper:owner'), { key: 'owner', topupSaleId: null });
  assert.deepStrictEqual(r.placeFromRef('paper:register'), { key: 'register', topupSaleId: null });
  assert.deepStrictEqual(r.placeFromRef('paper:topup:41'), { key: 'topup:41', topupSaleId: 41 });
  assert.strictEqual(r.placeFromRef('UPI123'), null);
  assert.strictEqual(r.placeFromRef(null), null);
});

// ─── chips and dates ─────────────────────────────────────────
test('status chip: Empty / customer and amount / Not used', () => {
  assert.deepStrictEqual(r.spareChip({ status: 'open' }), { label: 'Empty', tone: 'empty' });
  assert.deepStrictEqual(r.spareChip({ status: 'used', customer_name: 'Asha', grand_total: 450 }), { label: 'Asha · ₹450', tone: 'used' });
  assert.deepStrictEqual(r.spareChip({ status: 'used', customer_name: '', grand_total: 99.5 }), { label: 'Sale · ₹99.50', tone: 'used' });
  assert.deepStrictEqual(r.spareChip({ status: 'not_used' }), { label: 'Not used', tone: 'not_used' });
});
test('dates: D Mon, Month YYYY, month of a day', () => {
  assert.strictEqual(r.dayMon('2026-11-27'), '27 Nov');
  assert.strictEqual(r.dayMon('2026-03-01'), '1 Mar');
  assert.strictEqual(r.monthLabel('2026-11'), 'November 2026');
  assert.strictEqual(r.monthOf('2026-11-27'), '2026-11');
  assert.strictEqual(r.shiftMonth('2026-01', -1), '2025-12');
  assert.strictEqual(r.shiftMonth('2026-12', 1), '2027-01');
});
test('month range stops at today in the running month', () => {
  assert.deepStrictEqual(r.monthRange('2026-11', '2026-11-30'), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepStrictEqual(r.monthRange('2026-11', '2026-11-12'), { from: '2026-11-01', to: '2026-11-12' });
  assert.deepStrictEqual(r.monthRange('2026-02', '2026-11-12'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepStrictEqual(r.monthRange('2024-02', '2026-11-12'), { from: '2024-02-01', to: '2024-02-29' });
});
test('lockFor finds the shop lock or the all-shops lock for that month', () => {
  const locks = [{ id: 1, location_id: null, month: '2026-10' }, { id: 2, location_id: 4, month: '2026-11' }, { id: 3, location_id: 1, month: '2026-09' }];
  assert.strictEqual(r.lockFor(locks, 4, '2026-11').id, 2);
  assert.strictEqual(r.lockFor(locks, 4, '2026-10').id, 1);
  assert.strictEqual(r.lockFor(locks, 4, '2026-09'), null);
  assert.strictEqual(r.lockFor(null, 4, '2026-09'), null);
});
test('handBillBody builds the request the server reads', () => {
  const body = r.handBillBody({
    customerName: ' Asha ', customerPhone: '98', legalName: '', gstin: '', address: '', note: 'n',
    lines: [{ product_id: 3, product_name: 'Roses', quantity: '2', price: '55', tax_rate: 5 }, { product_id: null, product_name: 'Ribbon', quantity: '1', price: '10', tax_rate: 0 }],
    method: 'cash', place: 'topup:41', time: ' 14:30 ',
  });
  assert.deepStrictEqual(body, {
    customer_name: 'Asha', customer_phone: '98', buyer_legal_name: '', buyer_gstin: '', buyer_address: '', note: 'n',
    items: [
      { product_id: 3, product_name: 'Roses', quantity: 2, price: 55, tax_rate: 5 },
      { product_id: null, product_name: 'Ribbon', quantity: 1, price: 10, tax_rate: 0 },
    ],
    method: 'cash', money_place: 'topup', topup_sale_id: 41, time: '14:30',
  });
  const b2 = r.handBillBody({ customerName: 'A', lines: [], method: 'upi', place: 'owner', time: '' });
  assert.strictEqual(b2.money_place, 'owner');
  assert.strictEqual(b2.topup_sale_id, undefined);
  assert.strictEqual(b2.time, undefined);
});

let failed = 0;

// ─── Review round 1 ─────────────────────────────────────────
// Saving an unchanged paper bill must keep its total: the server keeps the
// price to the paisa and multiplies by the quantity
const saveGrossP = (l) => serverGst.computeBill([{ unitPrice: Number(l.price), qty: Number(l.quantity), taxRate: 0 }], null, { amount: 0, taxRate: 0 }, { roundOff: false }).payableP;
test('prefill line: exact price per piece is kept with its quantity', () => {
  const l = r.prefillLine(330, 3);
  assert.deepStrictEqual(l, { quantity: '3', price: '110' });
  assert.strictEqual(saveGrossP(l), 33000);
  assert.deepStrictEqual(r.prefillLine(331.05, 3), { quantity: '3', price: '110.35' });
});
test('prefill line: qty 3 for ₹100 keeps ₹100 (no 33.33 × 3 = 99.99)', () => {
  const l = r.prefillLine(100, 3);
  assert.strictEqual(saveGrossP(l), 10000);
  assert.strictEqual(l.quantity, '1');
  assert.strictEqual(l.price, '100');
});
test('prefill line: a half quantity that rounds still finds a price that saves the same', () => {
  const l = r.prefillLine(16.67, 0.5); // 33.33 × 0.5 = 16.665 → 16.67 on the server
  assert.strictEqual(saveGrossP(l), 1667);
  assert.strictEqual(l.quantity, '0.5');
});
test('prefill line: no quantity counts as 1', () =>
  assert.deepStrictEqual(r.prefillLine(50, 0), { quantity: '1', price: '50' }));
test('prefill time: the noon default stays blank, a real time is kept', () => {
  assert.strictEqual(r.prefillTime('12:00:00'), '');
  assert.strictEqual(r.prefillTime('12:00'), '');
  assert.strictEqual(r.prefillTime('14:30:00'), '14:30');
  assert.strictEqual(r.prefillTime(null), '');
  assert.strictEqual(r.prefillTime(''), '');
});
test('UPI note only when a top-up still has money (or this bill sits on one)', () => {
  assert.strictEqual(r.hasTopupMoney([]), false);
  assert.strictEqual(r.hasTopupMoney([{ sale_id: 7, amount_left: 0 }]), false);
  assert.strictEqual(r.hasTopupMoney([{ sale_id: 7, amount_left: 120 }]), true);
  assert.strictEqual(r.hasTopupMoney([{ sale_id: 7, amount_left: 0 }], { topupSaleId: 7, amount: 200 }), true);
});
test('start view: the oldest empty spare, else today and the active shop', () => {
  assert.deepStrictEqual(r.startView({ open_older: 3, oldest: '2026-10-04', oldest_location_id: 2 }, '2026-11-30', 4), { month: '2026-10', locationId: 2 });
  assert.deepStrictEqual(r.startView({ open_older: 0, oldest: null, oldest_location_id: null }, '2026-11-30', 4), { month: '2026-11', locationId: 4 });
  assert.deepStrictEqual(r.startView(null, '2026-11-30', 4), { month: '2026-11', locationId: 4 });
});
test('older hint: says where the empty spares are, only when this view has none', () => {
  const shops = [{ id: 2, name: 'Main Shop' }, { id: 4, name: 'Test Loc' }];
  const sum = { open_older: 3, oldest: '2026-10-04', oldest_location_id: 2 };
  assert.strictEqual(r.olderHint(sum, { month: '2026-11', locationId: 4, emptyCount: 0, shops }),
    '3 empty spare bills are waiting. The oldest is from 4 Oct 2026 at Main Shop.');
  assert.strictEqual(r.olderHint({ open_older: 1, oldest: '2026-11-03', oldest_location_id: 4 }, { month: '2026-12', locationId: 4, emptyCount: 0, shops }),
    '1 empty spare bill is waiting, from 3 Nov 2026 at Test Loc.');
  assert.strictEqual(r.olderHint(sum, { month: '2026-11', locationId: 4, emptyCount: 2, shops }), '');
  assert.strictEqual(r.olderHint({ open_older: 0 }, { month: '2026-11', locationId: 4, emptyCount: 0, shops }), '');
  assert.strictEqual(r.olderHint(sum, { month: '2026-10', locationId: 2, emptyCount: 0, shops }), '');
});

for (const t of tests) {
  try { t.fn(); console.log(`PASS ${t.name}`); } catch (e) { failed += 1; console.log(`FAIL ${t.name}\n  ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
