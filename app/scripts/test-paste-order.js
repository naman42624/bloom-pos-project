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
  deq(p.readWhen('10th Dec', { now: new Date('2026-12-11T04:30:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2026-12-10', datePassed: true }); // 1 day ago: this year, flagged
  deq(p.readWhen('10th Dec', { now: new Date('2027-01-20T04:30:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2027-12-10' }); // 41 days ago: next year
  // 23:30 IST on the 9th: still the 9th in the shop, so tomorrow is the 10th (UTC would also say 9th here)
  deq(p.readWhen('tomorrow', { now: new Date('2026-12-09T18:00:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2026-12-10' });
  // 00:30 IST on the 10th, but still the 9th in UTC: tomorrow must be the 11th
  deq(p.readWhen('tomorrow', { now: new Date('2026-12-09T19:00:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2026-12-11' });
  eq(p.readWhen('Happy birthday', tz), null);
});

// ---- Task 2: message -> labelled lines -> fields -> Log Order form ----
const F = require('./fixtures/paste-orders');
const ctx = { ...tz, words: [], isOwner: true, vendors: [] };
const r = (k) => p.parseOrderMessage(F[k], { ...tz, words: [], isOwner: true, vendors: [] }).fields;

test('E1-E4: asap, labelled, unlabelled item, no date', () => {
  m(r('e1'), { asap: true, date: '2026-12-09', rush: true, price: 650, plan: 'open', fulfilment: 'delivery' });
  m(r('e2'), { date: '2026-12-10', time: '10:00', fulfilment: 'delivery' }); eq(r('e2').address, '');
  // "Address- address" and "Landmark- landmark" echo their headings: placeholders
  eq(r('e2').cardMessage, ''); eq(r('e2').senderName, 'sender name');
  m(r('e3'), { date: '2026-12-10', time: '10:00', cardMessage: 'Happy Anniversary' }); ok(r('e3').itemText.startsWith('6 Red roses'));
  m(r('e4'), { date: '2026-12-09', time: '17:00', timeGuessed: true, rush: true }); ok(r('e4').notes.some(n => /photo/i.test(n)));
});
test('E5-E8: cod + bad phone, blocks, customer hint, comma split', () => {
  m(r('e5'), { plan: 'cod', codAmount: 500, price: 500, receiverPhone: null }); ok(p.parseOrderMessage(F.e5, ctx).warnings.some(w => w.startsWith('Phone looks wrong')));
  m(r('e6'), { receiverPhone: '9876543206', address: 'pims hospital' }); ok(r('e6').itemText.includes('16 Ferrero'));
  m(r('e7'), { customerHint: '', price: 1000, priceSource: 'total', address: 'abcd bakery' });
  m(r('e8'), { receiverName: 'receiver_name', address: 'addrees', receiverPhone: '9876543208' });
});
test('E9-E12: pickup, stars, pending dues, qty x @price', () => {
  m(r('e9'), { fulfilment: 'pickup', date: '2026-12-11', time: '10:30', price: 450, advance: 100, plan: 'open' });
  m(r('e10'), { price: 600, rush: true, asap: true });
  m(r('e11'), { date: '2026-12-10', time: '09:00', price: 1000, rush: true, plan: 'dues', pendingAmount: 1000, customerHint: 'Mr Abcdddd', receiverName: 'Mrs Sarika' });
  m(r('e12'), { fulfilment: 'pickup', price: 1800, advance: 500, pickupPayAmount: 1300, receiverPhone: '9876543210', plan: 'open' });
});
test('learned words and owner-only vendors', () => {
  const lw = p.parseOrderMessage('Venue - Hotel Blue\n9876543211\nBunch FOO', { ...tz, words: [{ phrase: 'venue', meaning: 'address' }], isOwner: true, vendors: [] });
  eq(lw.fields.address, 'Hotel Blue');
  const v = { ...tz, words: [], vendors: [{ id: 3, name: 'Rose Point' }] };
  eq(p.parseOrderMessage('Rose Point\nBunch FOO', { ...v, isOwner: true }).fields.vendorId, 3);
  eq(p.parseOrderMessage('Rose Point\nBunch FOO', { ...v, isOwner: false }).fields.vendorId, null);
});
test('relabel recompute, form mapping, headWord', () => {
  const L = p.labelLines(F.e8, ctx); L[0].label = 'note'; L[0].source = 'manual'; eq(p.fieldsFromLines(L, ctx).fields.receiverName, '');
  const f = p.pasteToForm(r('e9'));
  m(f, { channel: 'whatsapp', fulfilment: 'pickup', scheduledDate: '2026-12-11', scheduledTime: '10:30', balancePlan: 'open' });
  deq(f.ownerAdvance, { amount: 100, method: 'upi' }); eq(f.items[0].unit_price, 450);
  ok(p.pasteToForm(r('e4')).note.includes('Any time before 5 PM'));
  eq(p.headWord('Location - pims hospital'), 'location');
});

// ---- Fix round 1 (Task 2 review) ----
test('fix 1: learned when word means ASAP and does not swallow lines', () => {
  for (const phrase of ['jaldi bhejo', 'turant']) {
    const fx = p.parseOrderMessage(`${phrase}\nRavi\nMG road\n9876543210\nBunch FOO`, { ...ctx, words: [{ phrase, meaning: 'when' }] }).fields;
    m(fx, { asap: true, rush: true, date: '2026-12-09', receiverName: 'Ravi', address: 'MG road', price: 600 });
  }
});
test('fix 2: Total with an amount is a total, Total with @ is an item', () => {
  m(p.parseOrderMessage('Total 2 bouquets 1000/-', ctx).fields, { price: 1000, priceSource: 'total' });
  eq(r('e12').price, 1800);
});
test('fix 3: price with no item text gives one custom line', () => {
  deq(p.pasteToForm(p.parseOrderMessage('Ravi\n9876543210\nTotal 700/-', ctx).fields).items,
    [{ product_id: null, product_name: 'Order from WhatsApp', quantity: 1, unit_price: 700 }]);
});
test('fix 4: kal, urgent/asap, 10/12, two phones on a line', () => {
  deq(p.readWhen('Kal 10 am', tz), { date: '2026-12-10', time: '10:00' });
  m(p.parseOrderMessage('Kal 10 am\nBunch FOO', ctx).fields, { date: '2026-12-10', time: '10:00' });
  for (const w of ['urgent', 'asap']) m(p.parseOrderMessage(`${w}\nBunch FOO`, ctx).fields, { asap: true, rush: true, date: '2026-12-09', time: null });
  deq(p.readWhen('10/12', tz), { date: '2026-12-10' });
  deq(p.readWhen('5/12 6 pm', tz), { date: '2026-12-05', datePassed: true, time: '18:00' });
  eq(p.readPhone('9876543210 9876543211'), '9876543210');
  const two = p.parseOrderMessage('Ravi\n9876543210 9876543211\nBunch FOO', ctx);
  eq(two.fields.receiverPhone, '9876543210'); ok(!two.warnings.some(w => w.startsWith('Phone looks wrong')));
});

test('fix 4a: an unreadable Date/Time heading is a note, not ASAP', () => {
  const fx = p.parseOrderMessage('Time - evening\nRavi\n9876543210\nBunch FOO', ctx).fields;
  m(fx, { asap: false, rush: false, date: '2026-12-09', time: '20:00', timeGuessed: false }); // "evening" is a time word now
  ok(!fx.notes.includes('Time: evening'));
  const dx = p.parseOrderMessage('Date - after diwali\nBunch FOO', ctx).fields;
  m(dx, { asap: false, rush: false, date: '2026-12-09', time: '17:00', timeGuessed: true }); ok(dx.notes.includes('Date: after diwali'));
});

test('task 7: chip names, choices and built-in words', () => {
  for (const l of p.LABELS) ok(p.LABEL_NAMES[l], 'name for ' + l);
  eq(p.LABEL_NAMES.cod, 'Collect on delivery'); eq(p.LABEL_NAMES.pickup_pay, 'Pay at pickup'); eq(p.LABEL_NAMES.vendor_ref, 'Their order no.');
  ok(p.labelChoices(true).includes('vendor')); ok(!p.labelChoices(false).includes('vendor')); ok(!p.labelChoices(false).includes('vendor_ref'));
  ok(p.BUILT_IN_WORDS.find((w) => w.label === 'address').phrases.includes('location'));
});
test('task 7: price working and plan sentence', () => {
  const f = { priceSource: 'parts', price: 325, itemParts: [{ text: 'x', qty: 8, unit: 20, value: 160 }, { text: 'y', qty: null, unit: null, value: null }, { text: 'z', qty: 3, unit: 55, value: 165 }] };
  eq(p.priceWorking(f), '8 × 20 + 3 × 55 = ₹325');
  eq(p.priceWorking({ priceSource: 'parts', price: 600, itemParts: [{ qty: null, unit: 600, value: 600 }] }), null);
  eq(p.priceWorking({ priceSource: 'total', price: 1000, itemParts: [{ qty: 2, unit: 500, value: 1000 }] }), null);
  eq(p.planSentence({ plan: 'open', price: 450, advance: 100 }, true), '₹350 left — paid at the counter or to you');
  eq(p.planSentence({ plan: 'open', price: 450, advance: 100 }, false), '₹350 left — paid at the counter or to the owner');
  eq(p.planSentence({ plan: 'open', price: 450, advance: 450 }, true), 'Paid in full');
  eq(p.planSentence({ plan: 'cod', codAmount: 500 }, true), 'Rider collects ₹500');
  eq(p.planSentence({ plan: 'dues', pendingAmount: 1000, price: 1000 }, true), "₹1,000 added to the customer's dues");
  ok(p.planSentence({ plan: 'open', price: null }, true).startsWith('Price not known'));
  eq(p.planSentence(p.parseOrderMessage(F.e9, ctx).fields, true), '₹350 left — paid at the counter or to you');
  ok(p.warningText('No phone found').includes('next screen'));
});
test('task 7: duplicate check (same date, last 10 minutes)', () => {
  const now = new Date('2026-12-09T10:00:00Z');
  const sales = [
    { id: 1, scheduled_date: '2026-12-10', created_at: '2026-12-09T09:45:00.000Z' }, // 15 min ago
    { id: 2, scheduled_date: '2026-12-11', created_at: '2026-12-09T09:58:00.000Z' }, // other date
    { id: 3, scheduled_date: '2026-12-10', created_at: '2026-12-09T09:57:00.000Z' }, // 3 min ago
  ];
  deq(p.recentDuplicate(sales, { date: '2026-12-10', now }), { minutes: 3, saleId: 3 });
  eq(p.recentDuplicate(sales, { date: '2026-12-12', now }), null);
  eq(p.recentDuplicate(sales.slice(0, 2), { date: '2026-12-10', now }), null);
  eq(p.recentDuplicate([], { date: '2026-12-10', now }), null);
  deq(p.recentDuplicate([{ id: 4, scheduled_date: '2026-12-10', created_at: '2026-12-09T10:01:00.000Z' }], { date: '2026-12-10', now }), { minutes: 0, saleId: 4 });
});

test('task 8: balanceChoiceDefault', () => {
  eq(p.balanceChoiceDefault({ pasted: 'open', fulfilment: 'delivery' }), 'open');
  eq(p.balanceChoiceDefault({ pasted: 'cod', fulfilment: 'pickup' }), 'open');
  eq(p.balanceChoiceDefault({ pasted: 'cod', fulfilment: 'delivery' }), 'cod');
  eq(p.balanceChoiceDefault({ pasted: 'dues', fulfilment: 'pickup' }), 'dues');
  eq(p.balanceChoiceDefault({ pasted: null, fulfilment: 'delivery' }), 'today');
  eq(p.balanceChoiceDefault({ fulfilment: 'pickup' }), 'today');
  eq(p.balanceChoiceDefault({ pasted: 'something', fulfilment: 'pickup' }), 'open');
});

// ---- Final review I2: addresses are not dates ----
test('I2: month names only as whole words; addresses stay addresses', () => {
  eq(p.readWhen('B-4 Mayur Vihar Phase 1', tz), null);
  eq(p.readWhen('C-2 Janakpuri, New Delhi', tz), null);
  eq(p.readWhen('12 Marine Drive', tz), null);
  eq(p.readWhen('5 Octagon Tower', tz), null);
  deq(p.readWhen('14 Feb', tz), { date: '2027-02-14' });
  deq(p.readWhen('Sept 20', tz), { date: '2027-09-20' });
  deq(p.readWhen('20 dec. 6 pm', tz), { date: '2026-12-20', time: '18:00' });
  const a = p.parseOrderMessage('Ravi\nB-4 Mayur Vihar Phase 1\n9876543210\nBunch FOO', ctx);
  m(a.fields, { receiverName: 'Ravi', address: 'B-4 Mayur Vihar Phase 1', date: '2026-12-09' });
  const b = p.parseOrderMessage('Ravi\nC-2 Janakpuri, New Delhi\n9876543210\nBunch FOO', ctx);
  m(b.fields, { receiverName: 'Ravi', date: '2026-12-09' }); ok(b.fields.address.includes('Janakpuri'), b.fields.address);
});
test('I2: marigold / genda / garlands are items', () => {
  const g = p.parseOrderMessage('Ravi\nMG road\n9876543210\n4 marigold garlands 300/-', ctx);
  eq(g.lines[3].label, 'item'); ok(g.fields.itemText.includes('marigold'));
  eq(p.parseOrderMessage('genda mala', ctx).lines[0].label, 'item');
  eq(p.parseOrderMessage('1 garland', ctx).lines[0].label, 'item');
});
test('I2: a bare a/b is a date only on its own line or after a Date heading', () => {
  eq(p.readWhen('Flat 23/4, Rohini sector 7', tz), null);
  const x = p.parseOrderMessage('Ravi\nFlat 23/4, Rohini sector 7\n9876543210\nBunch FOO', ctx);
  m(x.fields, { date: '2026-12-09' }); ok(x.fields.address.includes('23/4'), x.fields.address);
  deq(p.readWhen('14/2', tz), { date: '2027-02-14' });
  deq(p.readWhen('14/2 evening 6 pm', tz), { date: '2027-02-14', time: '18:00' });
  m(p.parseOrderMessage('Date: 14/2\nBunch FOO', ctx).fields, { date: '2027-02-14' });
  m(p.parseOrderMessage('Date:\n14/2 deliver at gate\nBunch FOO', ctx).fields, { date: '2027-02-14' });
});
test('I2: impossible dates are not read; the text is kept as a note', () => {
  const d = p.parseOrderMessage('31/4\nRavi\nMG road\n9876543210\nBunch FOO', ctx);
  eq(d.fields.date, '2026-12-09'); ok(d.fields.notes.some((n) => n.includes('31/4')), JSON.stringify(d.fields.notes));
  ok(d.warnings.some((w) => w.includes('31/4')), JSON.stringify(d.warnings));
  const f = p.parseOrderMessage('Date - 31 feb\nBunch FOO', ctx);
  eq(f.fields.date, '2026-12-09'); ok(f.fields.notes.some((n) => /31 feb/i.test(n)), JSON.stringify(f.fields.notes));
  eq(p.readWhen('30/2', tz).date, undefined);
  deq(p.readWhen('29/2', { now: new Date('2027-12-01T04:30:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2028-02-29' });
});
test('I2: a delivery with no address warns', () => {
  const w = p.parseOrderMessage('Abhi bhejna hai\n9876543210\nBunch FOO', ctx);
  eq(w.fields.fulfilment, 'delivery'); ok(w.warnings.includes('No address found'), JSON.stringify(w.warnings));
  ok(p.warningText('No address found').includes('next screen'));
  ok(!p.parseOrderMessage(F.e9, ctx).warnings.includes('No address found'));
  ok(!p.parseOrderMessage(F.e7, ctx).warnings.includes('No address found'));
});

// ---- Task 1 (v2): sender, card, time words, midnight, past dates, placeholders ----
const fixtures = Object.keys(F).map((k) => F[k]); // E1..E12 in order
const P = (t, extra = {}) => p.parseOrderMessage(t, { ...tz, words: [], isOwner: true, vendors: [], ...extra }).fields;
test('sender lines fill sender, not card', () => {
  const f2 = P(fixtures[1]); eq(f2.senderName, 'sender name'); eq(f2.cardMessage, '');
  const f4 = P(fixtures[3]); eq(f4.senderName, 'sender name 1 🫶🏻, sender name 2 🫶🏻'); eq(f4.cardMessage, 'Happy birthday');
  const f8 = P(fixtures[7]); eq(f8.senderName, 'Sender name'); eq(f8.cardMessage, 'Happy anniversary mom and dad.');
  const f11 = P(fixtures[10]); eq(f11.senderName, 'Abcdddd'); eq(f11.cardMessage, 'Happy birthday');
  eq(P('From - Ravi 9876500001\nItem bunch').senderPhone, '9876500001');
  eq(P('From - Ravi 9876500001\nItem bunch').senderName, 'Ravi');
  eq(P('Item bunch').senderName, ''); eq(P('Item bunch').senderPhone, null);
});
test('time-of-day words mean "by"', () => {
  for (const [t, time] of [['Time - morning', '12:00'], ['subah', '12:00'], ['tomorrow afternoon', '16:00'], ['evening', '20:00'],
    ['shaam', '20:00'], ['raat', '22:00'], ['night', '22:00'], ['evening 6-7', '19:00'], ['between 4 to 5 pm', '17:00'],
    ['10-11 am', '11:00'], ['before 12', '12:00'], ['till 5', '17:00'], ['kal shaam 6 baje', '18:00']]) {
    const f = P(t); eq(f.time, time, t); eq(f.timeGuessed, false, t);
  }
  eq(P('kal shaam 6 baje').date, '2026-12-10'); eq(P('tomorrow afternoon').date, '2026-12-10');
});
test('midnight is 23:59 the night before, rush', () => {
  const f = P('12th midnight'); m(f, { date: '2026-12-11', time: '23:59', midnight: true, rush: true });
  m(P('Midnight delivery'), { date: '2026-12-09', time: '23:59', midnight: true });
  m(P('raat 12 baje'), { date: '2026-12-09', time: '23:59' });
  eq(P('Midnight delivery').receiverName, ''); eq(P('evening 6-7').address, '');
});
test('a recent past date stays this year and warns', () => {
  const r = p.parseOrderMessage('Date - 5th December', { ...tz, words: [], isOwner: true, vendors: [] });
  eq(r.fields.date, '2026-12-05'); eq(r.fields.datePassed, true); ok(r.warnings.includes('This date has already passed — check it'));
  eq(P('Date - 1st October').date, '2027-10-01');
});
test('placeholder headings give no value', () => {
  const f = P(fixtures[0]); eq(f.receiverName, ''); eq(f.address, '');
  eq(P(fixtures[6]).customerHint, '');
});
test('task 1: later-hour rule and unrelated lines stay as they were', () => {
  eq(P('before 9').time, '09:00'); eq(P('till 8 pm').time, '20:00'); eq(P('11 am to 1 pm').time, '13:00');
  eq(P('Ravi\nFlat 4-5 night market road\n9876543210\nBunch FOO').address, 'Flat 4-5 night market road');
  eq(P('Item bunch').datePassed, false); eq(P('Item bunch').midnight, false);
});

test('fix round 1: dates with dashes, placeholder echo, midnight on the day, raat 12:30', () => {
  for (const t of ['10-12-2026', 'Date - 10-12-2026', 'Date - 10-12']) { const f = P(t); m(f, { date: '2026-12-10', timeGuessed: true, time: '17:00' }); }
  eq(P('evening 6-7').time, '19:00'); eq(P('10-11 am').time, '11:00');
  eq(P('Address - address').address, ''); eq(P('Receiver name - receiver name').receiverName, ''); eq(P('Address - 12 MG road').address, '12 MG road');
  const on12 = { ...tz, now: new Date('2026-12-12T04:30:00Z') };
  const r12 = p.parseOrderMessage('12th midnight', { ...on12, words: [], isOwner: true, vendors: [] });
  m(r12.fields, { date: '2026-12-11', time: '23:59', midnight: true, datePassed: true }); ok(r12.warnings.includes('This date has already passed — check it'));
  m(P('today midnight'), { date: '2026-12-09', midnight: true });
  const h = P('raat 12:30'); m(h, { time: '00:30', midnight: false, date: '2026-12-09' }); eq(P('12:30 raat').time, '00:30');
});

const pw = (words) => ({ ...tz, words, isOwner: true, vendors: [] });
test('built-in phrase table', () => {
  for (const [line, label] of [['turant', 'when'], ['jaldi bhejo', 'when'], ['parso', 'when'], ['tonight', 'when'],
    ['khud le jayenge', 'pickup'], ['takeaway', 'pickup'], ['msg - hbd', 'card'], ['likhna hai - love you', 'card'],
    ['regards - Amit', 'from'], ['bhejne wala - Amit', 'from'], ['opp city mall', 'landmark'], ['pata - 12 MG road', 'address'],
    ['cash on delivery 700', 'cod'], ['delivery pe payment 700', 'cod'], ['udhaar', 'pending'], ['baad mein dega', 'pending'],
    ['baaki 300', 'pickup_pay'], ['payment done', 'paid'], ['gpay done', 'paid'], ['full paid', 'paid'],
    ['call before', 'note'], ['surprise hai', 'note'], ['ring mat karna', 'note'], ['booking amount 200', 'advance'],
    ['jitna jaldi ho sake', 'when'], ['fast', 'when'], ['day after tomorrow', 'when'], ['aaj raat', 'when'], ['friday', 'when'],
    ['shop se le lenge', 'pickup'], ['self pickup', 'pickup'], ['mob - 9876543210', 'phone'], ['rcvr - Ravi', 'receiver'],
    ['to - Ravi', 'receiver'], ['near - city mall', 'landmark'], ['by - Amit', 'from'], ['add - 12 MG road', 'address'],
    ['no. - 9876543210', 'phone'], ['token 100', 'advance'], ['credit', 'pending'], ['remaining 400', 'pickup_pay'],
    ['paid online', 'paid'], ['upi done', 'paid'], ['pay on delivery 500', 'cod'], ['collect cash 500', 'cod'],
    ['photo bhejna', 'note'], ["don't call", 'note'], ['call karke', 'note'], ['wishes - Happy bday', 'card'],
    ['occasion - birthday', 'occasion']]) {
    eq(p.labelLines(line, pw([]))[0].label, label, line);
  }
});
test('everyday words are headings only before a separator or alone', () => {
  // each line must not take the label its first word would give it as a heading
  for (const [line, not] of [['Bunch for mom', 'receiver'], ['Near the shop', 'landmark'], ['Name tag ribbon', 'receiver'],
    ['Dairy milk by Cadbury', 'from'], ['No. of roses 12', 'phone']]) {
    ok(p.labelLines(line, pw([]))[0].label !== not, line);
  }
  eq(P('Bunch for mom').items[0].name, 'Bunch for mom');
  eq(P('Item - Bunch FOO\nNear the shop').items[0].name, 'Bunch');
  eq(P('2 bunch by hand').items[0].name, '2 bunch by hand');
});
test('whole-line notes keep their words', () => {
  deq(P('Call before delivery\nBunch FOO').notes, ['Call before delivery']);
  eq(P('Surprise birthday cake FOO').items.length, 1);
});
test('occasion words fill occasion', () => {
  eq(P('Message - Happy bday').occasion, 'birthday'); eq(P('anniversary flowers\nItem bunch').occasion, 'anniversary');
  eq(P('get well soon').occasion, 'get_well'); eq(P('condolence wreath').occasion, 'sympathy');
  eq(P('Item bunch').occasion, null); eq(P('wedding shaadi').occasion, null);
  eq(P('Mother\'s day special\nItem bunch').occasion, 'mothers_day');
});
test('paid in full', () => {
  eq(P('Total 900\npayment done').paidInFull, true); eq(P('Total 900').paidInFull, false);
  eq(P('Total 900\ngpay done\nBunch').paidInFull, true);
  const d = P('Total 900\npaid 400'); eq(d.paidInFull, false); eq(d.advance, 400);
});
test('item names lose price codes and amounts', () => {
  deq(P(F.e1).items, [{ name: 'Standing bunch of red and pink flowers with 5 Dairy milk', quantity: 1, price: 650 }]);
  deq(P(F.e5).items, [{ name: 'Bunch', quantity: 1, price: 500 }]);
  deq(P(F.e10).items, [{ name: 'Standing bunch', quantity: 1, price: 600 }]);
});
test('every part priced -> one line each', () => {
  deq(P('Item - 3 fruit n nut EE, 8 dairy milk BO').items,
    [{ name: 'fruit n nut', quantity: 3, price: 55 }, { name: 'dairy milk', quantity: 8, price: 20 }]);
  eq(P(F.e7).items.length, 1); eq(P(F.e7).items[0].price, 1000);
  deq(P(F.e12).items, [{ name: 'gajre gypso and pink carnations petals', quantity: 4, price: 450 }]);
  eq(P('Item - 3 fruit n nut EE, 8 dairy milk BO\nTotal 500').items.length, 1); // total differs from the sum
});
test('weekday, parso and urgency words in When', () => {
  eq(P('parso').date, '2026-12-11'); eq(P('day after tomorrow').date, '2026-12-11');
  eq(P('friday').date, '2026-12-11'); eq(P('wednesday').date, '2026-12-16'); // today is Wednesday
  m(P('tonight'), { date: '2026-12-09', time: '22:00' });
  m(P('turant'), { asap: true, rush: true }); m(P('jitna jaldi ho sake'), { asap: true });
});
test('learned words still win over built-in', () => {
  eq(p.labelLines('turant', pw([{ phrase: 'turant', meaning: 'note' }]))[0].label, 'note');
  eq(p.labelLines('udhaar', pw([{ phrase: 'udhaar', meaning: 'note' }]))[0].label, 'note');
});
test('new labels have names', () => {
  ok(p.LABELS.includes('paid') && p.LABELS.includes('occasion')); eq(p.LABEL_NAMES.paid, 'Paid in full'); eq(p.LABEL_NAMES.occasion, 'Occasion');
});
test('fix round 1: occasion lines keep their normal label and text', () => {
  for (const line of ['get well soon', 'condolence wreath', 'Royal Wedding Hall']) ok(p.labelLines(line, pw([]))[0].label !== 'occasion', line);
  eq(P('get well soon').occasion, 'get_well');
  ok(P('Ravi\nRoyal Wedding Hall, MG road\n9876543210\nBunch FOO').address.includes('Royal Wedding Hall'));
  const by = p.fieldsFromLines([{ text: 'Happy bday dear', label: 'occasion' }], pw([])).fields;
  eq(by.occasion, 'birthday'); ok(by.notes.includes('Happy bday dear'));
});
test('fix round 1: weekday and tonight words only on date lines', () => {
  for (const [line, not] of [['Sunday Market Lane', 'when'], ['Parsons Road', 'when'], ['Tonight Club, MG road', 'when'], ['Friday Cafe', 'when']]) {
    ok(p.labelLines(line, pw([]))[0].label !== not, line);
  }
  eq(P('Tonight Club, MG road\n9876543210\nBunch FOO').date, '2026-12-09');
  { const tc = P('Tonight Club, MG road\n9876543210\nBunch FOO'); ok((tc.receiverName + tc.address).includes('Tonight Club')); }
  eq(P('friday evening').date, '2026-12-11'); eq(P('Date - Monday').date, '2026-12-14');
});
test('fix round 1: price code removed by token', () => {
  eq(P('Item - Standing bunch * FOO').items[0].name, 'Standing bunch');
  eq(P('Item - 2 roses * FOO').items[0].name, 'roses');
});
test('fix round 1: paid amount equal to the total is paid in full', () => {
  let x = P('Total 900\npayment done 900'); eq(x.paidInFull, true); eq(x.advance, null);
  x = P('Bunch FOO\ngpay done 600'); eq(x.paidInFull, true); eq(x.advance, null);
  x = P('Total 900\npaid 400'); eq(x.paidInFull, false); eq(x.advance, 400);
});
test('fix round 1: bare Note heading opens no block', () => {
  const ls = p.labelLines('Note\nBunch FOO', pw([]));
  eq(ls[0].label, 'note'); eq(ls[1].label, 'item');
});

// ---- Task 4 (v2): paste fills Quick Checkout ----
test('pasteToCheckout: E11 owner', () => {
  const v = p.pasteToCheckout(P(fixtures[10]), { isOwner: true });
  m(v, { channel: 'whatsapp', orderType: 'delivery', scheduledDate: '2026-12-10', scheduledTime: '09:00', senderName: 'Abcdddd',
    receiverName: 'Mrs Sarika', cardMessage: 'Happy birthday', occasion: 'birthday', paymentMode: 'credit', rush: true });
});
test('pasteToCheckout: E9 pickup with advance, staff', () => {
  const v = p.pasteToCheckout(P(fixtures[8]), { isOwner: false });
  m(v, { orderType: 'pickup', paymentMode: 'open', advance: null, vendorId: null });
  ok(v.notes.includes('Advance ₹100 — taken by owner?'));
});
test('pasteToCheckout: cod on pickup -> open; cod delivery -> later', () => {
  eq(p.pasteToCheckout(P('Self pick\nItem bunch\nCOD 500'), { isOwner: true }).paymentMode, 'open');
  eq(p.pasteToCheckout(P(fixtures[4]), { isOwner: true }).paymentMode, 'later');
});
test('pasteToCheckout: midnight note', () => {
  ok(p.pasteToCheckout(P('12th midnight\nItem bunch'), { isOwner: true }).notes.includes('Midnight — night of 11 Dec'));
});
test('pasteToCheckout: staff paid-in-full note and no vendor', () => {
  const v = p.pasteToCheckout(P('Total 900\npayment done 900'), { isOwner: false });
  eq(v.paidInFull, false); ok(v.notes.includes('Paid in full — taken by owner?')); eq(v.vendorRef, '');
});
test('pasteToCheckout: pickup with no sender makes the receiver the customer', () => {
  const v = p.pasteToCheckout(P(fixtures[11]), { isOwner: true });
  eq(v.orderType, 'pickup'); eq(v.senderPhone, '9876543210'); eq(v.receiverPhone, '');
  const d = p.pasteToCheckout(P(fixtures[10]), { isOwner: true });
  eq(d.senderName, 'Abcdddd'); eq(d.receiverName, 'Mrs Sarika');
});

test('final I1: a bare hour range line is a time, never a date', () => {
  const base = 'Deliver to Riya 9876543210\nAddress: 5 Park Road\n2 red roses 500\n';
  for (const [line, time] of [['5-6', '18:00'], ['6-7', '19:00'], ['12-1', '13:00']]) {
    const f = P(base + line);
    eq(f.date, '2026-12-09', line); eq(f.time, time, line);
  }
  eq(P(base + 'Time: 5-6').time, '18:00'); eq(P(base + 'evening 6-7').time, '19:00');
  eq(P(base + '14/12').date, '2026-12-14'); eq(P(base + '14-12').date, '2026-12-14'); eq(P(base + '14-12-2026').date, '2026-12-14');
});
test('final I1 leftover: a two-part dash date is never read months ahead', () => {
  const base = 'Deliver to Riya 9876543210\nAddress: 5 Park Road\n2 red roses 500\n';
  for (const line of ['5-7', '4-6', '6-8', 'On 5-6', 'for 5-6']) {
    const f = P(base + line);
    eq(f.date, '2026-12-09', line);
  }
  eq(P(base + '5-7').time, '19:00'); eq(P(base + '4-6').time, '18:00');
  eq(P(base + 'On 5-1').date, '2027-01-05'); eq(P(base + 'Date: 20-12').date, '2026-12-20');
  eq(P(base + '5-7-2027').date, '2027-07-05'); eq(P(base + '5/7').date, '2027-07-05');
});
test('final: polite ASAP lines are still rush, polite notes are not', () => {
  const base = 'Riya 9876543210\nAddress: 5 Park Road\n2 red roses 500\n';
  for (const line of ['Please deliver asap', 'Urgent please', 'Abhi bhejo please']) eq(P(base + line).rush, true, line);
  eq(P(base + 'Please call before coming, jaldi mat karna').rush, false);
});
test('final I2: an ASAP word inside a note sentence is not rush', () => {
  const f = P('Deliver on 14/12 evening\nRiya 9876543210\nAddress: 5 Park Road\n2 red roses 500\nSurprise hai, jaldi mat batana');
  eq(f.date, '2026-12-14'); eq(f.time, '20:00'); eq(f.asap, false); eq(f.rush, false);
  ok(f.notes.some((x) => /jaldi mat batana/.test(x)));
  const g = P('Riya 9876543210\nAddress: 5 Park Road\n2 red roses 500\nJaldi chahiye');
  eq(g.asap, true); eq(g.rush, true);
});
test('final I3: a total with no item line becomes one line for Quick Checkout', () => {
  const v = p.pasteToCheckout(P('Deliver to Riya 9876543210\nAddress: 5 Park Road\nTotal 1200'), { isOwner: true });
  deq(v.items, [{ name: 'Order from WhatsApp', quantity: 1, price: 1200 }]);
});

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log('ok   ' + n); } catch (e) { failed++; console.log('FAIL ' + n + '\n  ' + e.message); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
