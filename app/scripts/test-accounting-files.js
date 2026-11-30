// Plain-node tests for src/utils/accountingFiles.js (the pure parts of the
// two Accounting downloads). Run: node scripts/test-accounting-files.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

// App modules (and the ones they import) go through babel. Native-only
// modules the download helpers use are stubbed: these tests never call them.
const SRC = path.join(__dirname, '../src') + path.sep;
const plainJs = Module._extensions['.js'];
Module._extensions['.js'] = function (m, file) {
  if (!file.startsWith(SRC)) return plainJs(m, file);
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  m._compile(code, file);
};
const STUBS = {
  'react-native': { Platform: { OS: 'ios' } },
  'expo-print': {},
  'expo-sharing': {},
  'expo-file-system/legacy': {},
};
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
  return realLoad.call(this, request, parent, isMain);
};
const f = require(path.join(__dirname, '../src/utils/accountingFiles.js'));
const r = require(path.join(__dirname, '../src/utils/accountingRules.js'));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Shapes from GET /api/accounting/bills (views from /sales/:id/invoice and /credit-note)
const billView = (no, extra = {}) => ({
  kind: 'tax_invoice', title: 'TAX INVOICE',
  seller: { name: 'Test Loc', gstin: '29ABCDE1234F1Z5' },
  invoice_number: no, date: '2026-11-20', lines: [{ name: 'Rose', qty: 1, rate: 100, amount: 100, hsn: '0603', gst_rate: 5, discount: 0, taxable: 95.24, cgst: 2.38, sgst: 2.38 }],
  totals: { items: 100, total: 100 }, payments: [], due: 0, ...extra,
});
const cnView = (no, against) => ({
  kind: 'credit_note', title: 'CREDIT NOTE', seller: { name: 'Test Loc' },
  credit_note_number: no, against_invoice: against, date: '2026-11-21', method: 'cash', amount: 40, words: 'Forty rupees',
});
const items = [
  { kind: 'bill', number: 'B4I/2627/0001', status: 'Issued', view: billView('B4I/2627/0001') },
  { kind: 'credit_note', number: 'B4C/2627/0001', status: 'Credit note against B4I/2627/0001', view: cnView('B4C/2627/0001', 'B4I/2627/0001') },
  { kind: 'bill', number: 'B4I/2627/0002', status: 'Cancelled', view: billView('B4I/2627/0002', { cancelled: true }) },
  { kind: 'credit_note', number: 'B4C/2627/0002', status: 'Bill cancelled — not in totals', view: cnView('B4C/2627/0002', 'B4I/2627/0002') },
];
const notUsed = [
  { number: 'B4I/2627/0003', day: '2026-11-22', note: 'Torn <pad>' },
  { number: 'B4I/2627/0004', day: '2026-11-23', note: null },
];
const build = (over = {}) => f.buildBillsPdfHtml({ items, notUsed, rangeLabel: 'November 2026', shopName: 'Test Loc', ...over });
const pages = (html) => html.match(/<section class="page[^"]*"/g) || [];
const count = (s, sub) => s.split(sub).length - 1;

// ─── buildBillsPdfHtml ───────────────────────────────────────
test('one document: one html, one head, one body', () => {
  const html = build();
  assert.strictEqual(count(html, '<html'), 1);
  assert.strictEqual(count(html, '<head>'), 1);
  assert.strictEqual(count(html, '<body'), 1);
  assert.strictEqual(count(html, '</html>'), 1);
  assert.ok(html.startsWith('<!doctype html>'));
});
test('page count = items + the cover', () => {
  assert.strictEqual(pages(build()).length, items.length + 1);
});
test('a page break after every page but the last', () => {
  const html = build();
  const p = pages(html);
  p.slice(0, -1).forEach((x) => assert.ok(x.includes(' brk'), `missing break: ${x}`));
  assert.ok(!p[p.length - 1].includes(' brk'), 'the last page must not break after');
  assert.ok(/\.brk\s*\{[^}]*page-break-after:\s*always/.test(html));
  assert.ok(/\.brk\s*\{[^}]*break-after:\s*page/.test(html));
});
test('the cover: shop, range, counts of bills and credit notes', () => {
  const cover = build().split('<section class="page')[1];
  assert.ok(cover.includes('Test Loc'));
  assert.ok(cover.includes('November 2026'));
  assert.ok(cover.includes('2 bills'), cover);
  assert.ok(cover.includes('2 credit notes'));
});
test('the cover: one bill / one credit note read in the singular', () => {
  const cover = build({ items: items.slice(0, 2) }).split('<section class="page')[1];
  assert.ok(cover.includes('1 bill<') || cover.includes('1 bill '), cover);
  assert.ok(cover.includes('1 credit note'));
  assert.ok(!cover.includes('1 bills') && !cover.includes('1 credit notes'));
});
test('the cover: one line per Not used spare (number, day, note), escaped', () => {
  const cover = build().split('<section class="page')[1];
  assert.ok(cover.includes('Not used'));
  assert.ok(cover.includes('B4I/2627/0003'));
  assert.ok(cover.includes('22 Nov 2026'));
  assert.ok(cover.includes('Torn &lt;pad&gt;'));
  assert.ok(!cover.includes('<pad>'));
  assert.ok(cover.includes('B4I/2627/0004'));
  assert.ok(cover.includes('23 Nov 2026'));
  assert.strictEqual(count(cover, 'class="nu"'), 2);
});
test('no Not used spares: no Not used heading', () => {
  const cover = build({ notUsed: [] }).split('<section class="page')[1];
  assert.ok(!cover.includes('Not used'));
});
test('All shops when there is no shop name; the shop name is escaped', () => {
  assert.ok(build({ shopName: '' }).includes('All shops'));
  const html = build({ shopName: 'Rose & <Co>' });
  assert.ok(html.includes('Rose &amp; &lt;Co&gt;'));
  assert.ok(!html.includes('<Co>'));
});
test('items in the given order; bills in the A4 layout, credit notes in the credit-note layout', () => {
  const html = build();
  const p = html.split('<section class="page').slice(2);
  assert.strictEqual(p.length, 4);
  assert.ok(p[0].includes('lay-a4') && p[0].includes('B4I/2627/0001'));
  assert.ok(p[1].includes('lay-cn') && p[1].includes('B4C/2627/0001'));
  assert.ok(p[2].includes('lay-a4') && p[2].includes('B4I/2627/0002') && p[2].includes('CANCELLED'));
  assert.ok(p[3].includes('lay-cn') && p[3].includes('B4C/2627/0002'));
});
test('the banner only on a credit note whose bill was cancelled', () => {
  const html = build();
  const p = html.split('<section class="page').slice(1);
  assert.strictEqual(count(html, 'class="banner"'), 1);
  assert.ok(p[4].includes('<div class="banner">Bill cancelled — not in totals</div>'));
});
test('each layout style is in the head once, scoped to its layout', () => {
  const html = build();
  const head = html.split('</head>')[0];
  assert.strictEqual(count(head, '.lay-a4 .shop'), 1);
  assert.strictEqual(count(head, '.lay-cn .shop'), 1);
  // the item documents' own body and @page rules are not carried over
  assert.strictEqual(count(head, '@page'), 1);
  assert.ok(!/(^|[}\s])body\s*\{[^}]*width:\s*72mm/.test(head));
  // nothing of the item documents left in the body
  const body = html.split('<body')[1];
  assert.ok(!body.includes('<style') && !body.includes('<head') && !body.includes('<html'));
});
test('empty range: the cover only, saying "No bills in this range."', () => {
  const html = build({ items: [], notUsed: [] });
  assert.strictEqual(pages(html).length, 1);
  assert.ok(!pages(html)[0].includes(' brk'));
  assert.ok(html.includes('No bills in this range.'));
  assert.ok(!build().includes('No bills in this range.'));
});
test('empty range still lists Not used spares', () => {
  const html = build({ items: [] });
  assert.strictEqual(pages(html).length, 1);
  assert.ok(html.includes('No bills in this range.') && html.includes('B4I/2627/0003'));
});
test('odd input never throws', () => {
  assert.doesNotThrow(() => f.buildBillsPdfHtml({}));
  assert.doesNotThrow(() => f.buildBillsPdfHtml());
  assert.ok(f.buildBillsPdfHtml().includes('No bills in this range.'));
});

// ─── scopeCss / docParts ─────────────────────────────────────
test('scopeCss: body becomes the scope, * covers the scope, @page dropped, lists split', () => {
  const css = '@page { size: 80mm auto; margin: 0; }\n * { box-sizing: border-box; }\n body { width: 72mm; }\n .c { a: 1; } .b { b: 2; }\n .grid th.r, .grid td.r { text-align: right; }';
  const out = f.scopeCss(css, '.x');
  assert.ok(!out.includes('@page'));
  assert.ok(out.includes('.x, .x * { box-sizing: border-box; }'));
  assert.ok(out.includes('.x { width: 72mm; }'));
  assert.ok(out.includes('.x .c { a: 1; }'));
  assert.ok(out.includes('.x .b { b: 2; }'));
  assert.ok(out.includes('.x .grid th.r, .x .grid td.r { text-align: right; }'));
});
test('docParts: the style and the body of a full document', () => {
  const d = f.docParts('<html><head><title>x</title><style> .a { b: 1; } </style></head><body class="q">\n<p>hi</p>\n</body></html>');
  assert.strictEqual(d.css.trim(), '.a { b: 1; }');
  assert.strictEqual(d.body.trim(), '<p>hi</p>');
  assert.deepStrictEqual(f.docParts('<p>plain</p>'), { css: '', body: '<p>plain</p>' });
});

// ─── paging ──────────────────────────────────────────────────
test('fetchAllBills: every page until offset + items >= total, 500 each', async () => {
  const docs = Array.from({ length: 1203 }, (_, i) => ({ kind: 'bill', number: `N${i}`, view: {} }));
  const calls = [];
  const page = async (offset, limit) => {
    calls.push([offset, limit]);
    return { items: docs.slice(offset, offset + limit), not_used: offset === 0 ? [{ number: 'S1' }] : [], total: docs.length, offset, limit };
  };
  const out = await f.fetchAllBills(page);
  assert.deepStrictEqual(calls, [[0, 500], [500, 500], [1000, 500]]);
  assert.strictEqual(out.items.length, 1203);
  assert.strictEqual(out.items[1202].number, 'N1202');
  assert.deepStrictEqual(out.notUsed, [{ number: 'S1' }]);
  assert.strictEqual(out.total, 1203);
});
test('fetchAllBills: a page with a skipped view still moves on (no endless loop)', async () => {
  const calls = [];
  const page = async (offset, limit) => {
    calls.push(offset);
    // the server skips a doc whose view is gone: 499 items on the first page
    const n = offset === 0 ? 499 : 100;
    return { items: Array.from({ length: n }, () => ({ kind: 'bill', view: {} })), not_used: [], total: 600, offset, limit };
  };
  const out = await f.fetchAllBills(page);
  assert.deepStrictEqual(calls, [0, 500]);
  assert.strictEqual(out.items.length, 599);
});
test('fetchAllBills: an empty range is one call', async () => {
  let n = 0;
  const out = await f.fetchAllBills(async () => { n += 1; return { items: [], not_used: [], total: 0, offset: 0, limit: 500 }; });
  assert.strictEqual(n, 1);
  assert.deepStrictEqual(out.items, []);
});
test('fetchAllBills: onFirst can stop it after the first page', async () => {
  let n = 0;
  const page = async (offset, limit) => { n += 1; return { items: [{}], not_used: [], total: 2000, offset, limit }; };
  const out = await f.fetchAllBills(page, { onFirst: async (total) => total <= 1500 });
  assert.strictEqual(n, 1);
  assert.strictEqual(out, null);
});
test('big range: confirm only over 1500, with the copy', () => {
  assert.strictEqual(f.isBigRange(1500), false);
  assert.strictEqual(f.isBigRange(1501), true);
  assert.strictEqual(f.bigRangeMessage(1820), 'This range has 1820 bills. Making the file can take a minute. Go ahead?');
});

// ─── errors and names ────────────────────────────────────────
test('fileError: the server message when the body is JSON, else the plain copy', () => {
  assert.strictEqual(f.fileError('{"success":false,"message":"Pick a range of a year or less."}'), 'Pick a range of a year or less.');
  assert.strictEqual(f.fileError('<html>502 Bad Gateway</html>'), f.FILE_ERROR);
  assert.strictEqual(f.fileError('{"success":false}'), f.FILE_ERROR);
  assert.strictEqual(f.fileError(''), f.FILE_ERROR);
  assert.strictEqual(f.fileError(undefined), f.FILE_ERROR);
  assert.strictEqual(f.FILE_ERROR, "Couldn't make the file. Check the internet and try again.");
});
test('copy for the web print and a blocked pop-up', () => {
  assert.strictEqual(f.PRINT_HINT, "Pick 'Save as PDF' in the print window.");
  assert.strictEqual(f.POPUP_BLOCKED, 'Allow pop-ups for this site, then try again.');
});
test('the Excel file name: shop slug or all-shops', () => {
  assert.strictEqual(r.excelFileName({ shopName: 'Test Loc', locationId: 4, from: '2026-11-01', to: '2026-11-30' }), 'test-loc-accounts-2026-11-01-to-2026-11-30.xlsx');
  assert.strictEqual(r.excelFileName({ shopName: '', locationId: null, from: '2026-11-01', to: '2026-11-30' }), 'all-shops-accounts-2026-11-01-to-2026-11-30.xlsx');
});
test('the document title: given, else shop and range', () => {
  assert.ok(build({ title: 'test-loc-bills-2026-11-01-to-2026-11-30' }).includes('<title>test-loc-bills-2026-11-01-to-2026-11-30</title>'));
  assert.ok(build().includes('<title>Bills · Test Loc · November 2026</title>'));
});
test('pdfFileTitle: shop slug or all-shops', () => {
  assert.strictEqual(f.pdfFileTitle({ shopName: 'Test Loc', locationId: 4, from: '2026-11-01', to: '2026-11-30' }), 'test-loc-bills-2026-11-01-to-2026-11-30');
  assert.strictEqual(f.pdfFileTitle({ shopName: null, locationId: null, from: '2026-11-01', to: '2026-11-30' }), 'all-shops-bills-2026-11-01-to-2026-11-30');
});
test('shop list failed: title says shop-<id>, cover says Shop <id>; All shops only without a shop', () => {
  assert.strictEqual(f.pdfFileTitle({ shopName: '', locationId: 4, from: '2026-11-01', to: '2026-11-30' }), 'shop-4-bills-2026-11-01-to-2026-11-30');
  assert.strictEqual(f.pdfFileTitle({ shopName: '', locationId: null, from: '2026-11-01', to: '2026-11-30' }), 'all-shops-bills-2026-11-01-to-2026-11-30');
  assert.ok(build({ shopName: '', locationId: 4 }).includes('<h1>Shop 4</h1>'));
  assert.ok(!build({ shopName: '', locationId: 4 }).includes('All shops'));
  assert.ok(build({ shopName: '', locationId: null }).includes('<h1>All shops</h1>'));
});

(async () => {
  let pass = 0;
  for (const t of tests) {
    try { await t.fn(); pass += 1; console.log(`ok   ${t.name}`); } catch (e) { console.log(`FAIL ${t.name}\n     ${e.message}`); }
  }
  console.log(`\n${pass}/${tests.length} passed`);
  process.exit(pass === tests.length ? 0 : 1);
})();
