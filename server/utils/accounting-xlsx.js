/* The accountant's Excel workbook (bills PR 3, 2026-11-30). Owner only.
 *
 * Six sheets, built from the figures in utils/accounting.js and the saved
 * sale, payment, refund and expense rows. Nothing is recalculated: every
 * amount is written as stored, and each Total row adds that column's own
 * values in paise. A range with nothing in it gives the same six sheets
 * with zero Total rows.
 */
const ExcelJS = require('exceljs');
const acc = require('./accounting');

const MONEY = '₹#,##0.00';
const P = (n) => Math.round((Number(n) || 0) * 100);
const BOLD = { bold: true };
const idList = (ids) => `{${ids.map((i) => Number(i)).join(',')}}`;

// col: { header, width, money?, qty? }. money columns are formatted and
// summed; qty columns are summed without the ₹ format; the rest are text.
const money = (header, width = 14) => ({ header, width, money: true });
const qty = (header, width = 10) => ({ header, width, qty: true });
const text = (header, width = 18) => ({ header, width });
const date = (header, width = 12) => ({ header, width, date: true });

// 'YYYY-MM-DD' -> a real Excel date (UTC midnight, so no day slips)
const DATE_FMT = 'dd-mm-yyyy';
function dayValue(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : (s || '');
}

function sumRows(cols, rows) {
  return cols.map((c, i) => {
    if (i === 0) return 'Total';
    if (c.money) return rows.reduce((a, r) => a + P(r[i]), 0) / 100;
    if (c.qty) return rows.reduce((a, r) => a + (Number(r[i]) || 0), 0);
    return null;
  });
}

function writeRow(ws, values, cols, style) {
  const row = ws.addRow(values);
  cols.forEach((c, i) => {
    if (c.money) row.getCell(i + 1).numFmt = MONEY;
    else if (c.date && values[i] instanceof Date) row.getCell(i + 1).numFmt = DATE_FMT;
  });
  if (style) row.font = style;
  return row;
}

// One table in a sheet: header, rows, then a Total row
// sumFrom: the rows the Total adds (default: all of them)
function writeTable(ws, cols, rows, { totalLabel, sumFrom } = {}) {
  const head = ws.addRow(cols.map((c) => c.header));
  head.font = BOLD;
  for (const r of rows) writeRow(ws, r, cols);
  const total = sumRows(cols, sumFrom || rows);
  if (totalLabel) total[0] = totalLabel;
  writeRow(ws, total, cols, BOLD);
  return head;
}

// A sheet that is one table, with the header row frozen. preface = rows
// of text above the header (they are frozen with it).
function tableSheet(wb, name, cols, rows, { preface = [], totalLabel, sumFrom } = {}) {
  const ws = wb.addWorksheet(name);
  cols.forEach((c, i) => { ws.getColumn(i + 1).width = c.width; });
  for (const line of preface) ws.addRow([line]);
  const head = writeTable(ws, cols, rows, { totalLabel, sumFrom });
  ws.views = [{ state: 'frozen', xSplit: 0, ySplit: head.number }];
  return ws;
}

async function billDetails(db, saleIds) {
  const by = new Map();
  if (!saleIds.length) return by;
  const sales = await db.prepare(
    'SELECT id, taxable_total, cgst_total, sgst_total FROM sales WHERE id = ANY(?::int[])',
  ).all(idList(saleIds));
  for (const s of sales) by.set(Number(s.id), { taxable: s.taxable_total, cgst: s.cgst_total, sgst: s.sgst_total, methods: [] });
  const pays = await db.prepare(
    'SELECT sale_id, method FROM payments WHERE sale_id = ANY(?::int[]) ORDER BY id',
  ).all(idList(saleIds));
  for (const p of pays) {
    const d = by.get(Number(p.sale_id));
    if (d && p.method && !d.methods.includes(p.method)) d.methods.push(p.method);
  }
  return by;
}

const PAY_LABEL = { cash: 'Cash', upi: 'UPI', card: 'Card', credit: 'Credit', cod: 'COD' };
const payText = (methods) => methods.map((m) => PAY_LABEL[m] || m).join(', ');

function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function addGstSheet(wb, data, numberRows, gstinOfLocation) {
  const ws = wb.addWorksheet('GST summary');
  [22, 16, 18, 14, 14, 14, 14, 14, 14].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.views = [{ state: 'frozen', xSplit: 0, ySplit: 1 }];
  const title = (t, size) => { const r = ws.addRow([t]); r.font = { bold: true, size }; return r; };
  const gap = () => ws.addRow([]);
  data.gst.forEach((g, bi) => {
    if (bi > 0) gap();
    title(g.heading, 14);
    if (g.shops.length) ws.addRow([`Shops: ${g.shops.join(', ')}`]);
    gap();

    title('B2B', 12);
    writeTable(ws,
      [text('Number'), date('Date'), text('Buyer GSTIN'), text('Buyer'), money('Taxable'), money('CGST'), money('SGST'), money('Total')],
      g.b2b.map((x) => [x.number, dayValue(x.day), x.buyer_gstin, x.buyer_legal_name || '', x.taxable, x.cgst, x.sgst, x.total]));
    gap();

    title('B2C (by rate)', 12);
    writeTable(ws,
      [text('Rate'), money('Taxable'), money('CGST'), money('SGST'), money('Total')],
      g.b2c.map((x) => [`${x.rate}%`, x.taxable, x.cgst, x.sgst, x.total]));
    gap();

    title('Old bills (no GST split)', 12);
    writeTable(ws, [text('Bills'), qty('Count'), money('Total')], [['Old bills', g.old_bills.count, g.old_bills.total]]);
    gap();

    title('HSN summary', 12);
    writeTable(ws,
      [text('HSN'), qty('Quantity'), money('Taxable'), money('CGST'), money('SGST')],
      g.hsn.map((x) => [x.hsn || '(none)', x.qty, x.taxable, x.cgst, x.sgst]));
    gap();

    title('Document summary', 12);
    // This block's own numbers: by the shop's location id, through its GSTIN
    const mine = acc.numberRanges(numberRows.filter((r) => (gstinOfLocation.get(r.location_id) || null) === g.gstin));
    writeTable(ws,
      [text('Series'), text('First'), text('Last'), qty('Count'), qty('Not used'), qty('Cancelled')],
      mine.map((x) => [x.prefix, x.first, x.last, x.count, x.not_used, x.cancelled]));
    gap();

    title('Credit notes', 12);
    const cn = g.credit_notes;
    writeTable(ws,
      [text('Credit notes'), qty('Count'), money('Taxable'), money('CGST'), money('SGST'), money('Amount')],
      [['Credit notes', cn.count, cn.taxable, cn.cgst, cn.sgst, cn.amount]]);
    gap();

    // Every counted sale of the block at its full total, so the sheet agrees
    // with Day-wise sales (cash + UPI + other + due) for the same shops
    writeRow(ws, ['Block total (all sales)', g.total], [text(''), money('')], BOLD);
  });
  if (!data.gst.length) ws.addRow(['No shops in this range.']);
  return ws;
}

async function buildExport(db, range) {
  // One load: the figures and the rows behind them
  const { data, refunds: allRefunds, numbers: numberRows, expense_rows: exp } = await acc.summaryWithRows(db, range);
  const refunds = allRefunds.filter((r) => r.credit_note_number);
  const cnTaxAll = await acc.creditNoteTaxes(db, refunds);
  const details = await billDetails(db, [...new Set(numberRows.filter((r) => r.kind === 'bill' && r.sale_id).map((r) => r.sale_id))]);
  const locs = await db.prepare('SELECT id, gst_number FROM locations').all();
  const gstinOfLocation = new Map(locs.map((l) => [Number(l.id), acc.cleanGstin(l.gst_number)]));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Petal';
  wb.created = new Date();
  const cnIdByNumber = new Map(refunds.map((r) => [r.credit_note_number, r.id]));

  // 1. Bill register: bills, Not used / empty spares and credit notes by number
  const regRows = numberRows.map((r) => {
    const d = r.kind === 'bill' ? details.get(r.sale_id) : null;
    const tax = r.kind === 'credit_note' ? (cnTaxAll.get(cnIdByNumber.get(r.number)) || {}) : {};
    const issued = r.kind === 'bill' && r.status === 'Issued';
    return {
      cells: [
        r.number, dayValue(r.day), r.shop, r.customer || '', r.business || '', r.gstin || '',
        d ? Number(d.taxable) || 0 : (tax.taxable || 0),
        d ? Number(d.cgst) || 0 : (tax.cgst || 0),
        d ? Number(d.sgst) || 0 : (tax.sgst || 0),
        r.total == null ? 0 : r.total,
        d ? payText(d.methods) : '',
        r.paper ? `${r.status} (paper bill)` : r.status,
      ],
      issued,
    };
  });
  const regCols = [text('Number', 20), date('Date'), text('Shop', 20), text('Customer', 22), text('Business', 22), text('GSTIN', 18),
    money('Taxable'), money('CGST'), money('SGST'), money('Total'), text('Payment', 14), text('Status', 34)];
  // The Total row adds issued bills only: a credit note or cancelled bill is not a sale
  tableSheet(wb, 'Bill register', regCols, regRows.map((x) => x.cells), {
    totalLabel: 'Total (issued bills)', sumFrom: regRows.filter((x) => x.issued).map((x) => x.cells),
  });

  // 2. GST summary
  addGstSheet(wb, data, numberRows, gstinOfLocation);

  // 3. Credit notes: all listed; one on a cancelled bill is labelled and not in the Total
  const cnCols = [text('Number', 20), date('Date'), text('Against bill', 20), text('Shop', 20), text('Customer', 22),
    money('Taxable'), money('CGST'), money('SGST'), money('Amount'), text('Status', 30)];
  const cnRows = refunds.map((r) => {
    const x = cnTaxAll.get(r.id) || {};
    return [r.credit_note_number, dayValue(r.day), r.against_invoice || '', r.shop, r.customer || '',
      x.taxable || 0, x.cgst || 0, x.sgst || 0, r.amount, r.sale_cancelled ? 'Bill cancelled — not in totals' : 'Issued'];
  });
  tableSheet(wb, 'Credit notes', cnCols, cnRows, { sumFrom: cnRows.filter((_, i) => !refunds[i].sale_cancelled) });

  // 4. Spares: every reserved number (used ones show the bill they became)
  const spares = numberRows.filter((r) => r.spare_id);
  const spCols = [text('Number', 20), date('Day'), text('Shop', 20), text('Status', 22), text('Linked sale', 14), money('Bill total'), text('Note', 30)];
  const spRow = (r) => [r.number, dayValue(r.day), r.shop,
    r.kind === 'bill' ? (r.status === 'Cancelled' ? 'Used (bill cancelled)' : 'Used') : r.status,
    r.sale_id || '', r.kind === 'bill' && r.total != null ? r.total : 0, r.note || ''];
  tableSheet(wb, 'Spares', spCols, spares.map(spRow), {
    sumFrom: spares.filter((r) => !(r.kind === 'bill' && r.status === 'Cancelled')).map(spRow),
  });

  // 5. Day-wise sales
  const dwCols = [date('Date'), qty('Sales'), money('Cash'), money('UPI'), money('Other'), money('Due'), money('Refunds'), money('Net'),
    money('Kept outside register (cash)', 18), money('Kept outside register (UPI)', 18)];
  tableSheet(wb, 'Day-wise sales', dwCols,
    data.days.map((d) => [dayValue(d.day), d.count, d.cash, d.upi, d.other, d.due, d.refunds, d.net, d.outside_cash, d.outside_upi]),
    { preface: ['Each sale is counted on its bill day (the day it was fully paid, or billed).'] });

  // 6. Day-wise expenses
  const exCols = [date('Date'), text('Head', 22), text('Description', 34), money('Amount'), text('Paid by', 20), text('Shop', 20)];
  tableSheet(wb, 'Day-wise expenses', exCols, exp.map((e) => [dayValue(e.day), e.head, e.description, e.amount, e.paid_by, e.shop]));

  let fileName = 'all-shops';
  if (range.locationId) {
    const shop = data.shops.find((s) => s.id === range.locationId);
    fileName = slug(shop && shop.name) || `shop-${range.locationId}`;
  }
  return { workbook: wb, fileName: `${fileName}-accounts-${range.from}-to-${range.to}.xlsx` };
}

async function buildWorkbook(db, range) {
  return (await buildExport(db, range)).workbook;
}

module.exports = { buildWorkbook, buildExport, slug };
