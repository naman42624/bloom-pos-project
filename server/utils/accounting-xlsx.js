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
const { SIGNED_AMOUNT } = require('./expense-book');

const MONEY = '₹#,##0.00';
const P = (n) => Math.round((Number(n) || 0) * 100);
const BOLD = { bold: true };
const idList = (ids) => `{${ids.map((i) => Number(i)).join(',')}}`;

// col: { header, width, money?, qty? }. money columns are formatted and
// summed; qty columns are summed without the ₹ format; the rest are text.
const money = (header, width = 14) => ({ header, width, money: true });
const qty = (header, width = 10) => ({ header, width, qty: true });
const text = (header, width = 18) => ({ header, width });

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
  cols.forEach((c, i) => { if (c.money) row.getCell(i + 1).numFmt = MONEY; });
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

async function expenseRows(db, range) {
  const params = [range.from, range.to];
  let where = 'e.expense_date >= ? AND e.expense_date <= ?';
  if (range.locationId) { where += ' AND e.location_id = ?'; params.push(range.locationId); }
  const rows = await db.prepare(`
    SELECT to_char(e.expense_date, 'YYYY-MM-DD') AS day, COALESCE(ei.name, e.category, 'Other') AS head,
           e.description, ${SIGNED_AMOUNT} AS amount, COALESCE(pb.name, cu.name, '') AS paid_by, l.name AS shop
    FROM expenses e
    LEFT JOIN expense_items ei ON ei.id = e.item_id
    LEFT JOIN users pb ON pb.id = e.paid_by_user_id
    LEFT JOIN users cu ON cu.id = e.created_by
    LEFT JOIN locations l ON l.id = e.location_id
    WHERE ${where}
    ORDER BY e.expense_date, e.id
  `).all(...params);
  return rows;
}

const PAY_LABEL = { cash: 'Cash', upi: 'UPI', card: 'Card', credit: 'Credit', cod: 'COD' };
const payText = (methods) => methods.map((m) => PAY_LABEL[m] || m).join(', ');

function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function addGstSheet(wb, data, numberRows) {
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
      [text('Number'), text('Date'), text('Buyer GSTIN'), text('Buyer'), money('Taxable'), money('CGST'), money('SGST'), money('Total')],
      g.b2b.map((x) => [x.number, x.day, x.buyer_gstin, x.buyer_legal_name || '', x.taxable, x.cgst, x.sgst, x.total]));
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
    const mine = acc.numberRanges(numberRows.filter((r) => g.shops.includes(r.shop)));
    writeTable(ws,
      [text('Series'), text('First'), text('Last'), qty('Count'), qty('Not used')],
      mine.map((x) => [x.prefix, x.first, x.last, x.count, x.not_used]));
    gap();

    title('Credit notes', 12);
    const cn = g.credit_notes;
    writeTable(ws,
      [text('Credit notes'), qty('Count'), money('Taxable'), money('CGST'), money('SGST'), money('Amount')],
      [['Credit notes', cn.count, cn.taxable, cn.cgst, cn.sgst, cn.amount]]);
  });
  if (!data.gst.length) ws.addRow(['No shops in this range.']);
  return ws;
}

async function buildExport(db, range) {
  const data = await acc.summary(db, range);
  const numberRows = await acc.numbersInRange(db, range);
  const refunds = (await acc.refundsInRange(db, range)).filter((r) => r.credit_note_number);
  const cnTax = await acc.creditNoteTaxes(db, refunds);
  const exp = await expenseRows(db, range);
  const details = await billDetails(db, [...new Set(numberRows.filter((r) => r.kind === 'bill' && r.sale_id).map((r) => r.sale_id))]);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Petal';
  wb.created = new Date();

  const cnIdByNumber = new Map(refunds.map((r) => [r.credit_note_number, r.id]));

  // 1. Bill register: bills, Not used / empty spares and credit notes by number
  const regRows = numberRows.map((r) => {
    const d = r.kind === 'bill' ? details.get(r.sale_id) : null;
    const tax = r.kind === 'credit_note' ? (cnTax.get(cnIdByNumber.get(r.number)) || {}) : {};
    const issued = r.kind === 'bill' && r.status === 'Issued';
    return {
      cells: [
        r.number, r.day, r.shop, r.customer || '', r.business || '', r.gstin || '',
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
  const regCols = [text('Number', 20), text('Date', 12), text('Shop', 20), text('Customer', 22), text('Business', 22), text('GSTIN', 18),
    money('Taxable'), money('CGST'), money('SGST'), money('Total'), text('Payment', 14), text('Status', 34)];
  // The Total row adds issued bills only: a credit note or cancelled bill is not a sale
  tableSheet(wb, 'Bill register', regCols, regRows.map((x) => x.cells), {
    totalLabel: 'Total (issued bills)', sumFrom: regRows.filter((x) => x.issued).map((x) => x.cells),
  });

  // 2. GST summary
  addGstSheet(wb, data, numberRows);

  // 3. Credit notes
  const cnCols = [text('Number', 20), text('Date', 12), text('Against bill', 20), text('Shop', 20), text('Customer', 22),
    money('Taxable'), money('CGST'), money('SGST'), money('Amount')];
  tableSheet(wb, 'Credit notes', cnCols, refunds.map((r) => {
    const x = cnTax.get(r.id) || {};
    return [r.credit_note_number, r.day, r.against_invoice || '', r.shop, r.customer || '', x.taxable || 0, x.cgst || 0, x.sgst || 0, r.amount];
  }));

  // 4. Spares: every reserved number (used ones show the bill they became)
  const spares = numberRows.filter((r) => r.spare_id);
  const spCols = [text('Number', 20), text('Day', 12), text('Shop', 20), text('Status', 14), text('Linked sale', 14), money('Bill total'), text('Note', 30)];
  tableSheet(wb, 'Spares', spCols, spares.map((r) => [
    r.number, r.day, r.shop, r.kind === 'bill' ? 'Used' : r.status, r.sale_id || '', r.kind === 'bill' && r.total != null ? r.total : 0, r.note || '',
  ]));

  // 5. Day-wise sales
  const dwCols = [text('Date', 12), qty('Sales'), money('Cash'), money('UPI'), money('Other'), money('Due'), money('Refunds'), money('Net'),
    money('Kept outside register (cash)', 18), money('Kept outside register (UPI)', 18)];
  tableSheet(wb, 'Day-wise sales', dwCols,
    data.days.map((d) => [d.day, d.count, d.cash, d.upi, d.other, d.due, d.refunds, d.net, d.outside_cash, d.outside_upi]),
    { preface: ['Each sale is counted on its bill day (the day it was fully paid, or billed).'] });

  // 6. Day-wise expenses
  const exCols = [text('Date', 12), text('Head', 22), text('Description', 34), money('Amount'), text('Paid by', 20), text('Shop', 20)];
  tableSheet(wb, 'Day-wise expenses', exCols, exp.map((e) => [e.day, e.head, e.description || '', Number(e.amount) || 0, e.paid_by, e.shop || '']));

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
