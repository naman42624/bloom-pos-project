// Import of old delivery slips from an Excel or CSV sheet. A row becomes a slip
// through the same insertSlip a typed slip uses, so check and save cannot differ.
const ExcelJS = require('exceljs');
const { Readable } = require('stream');
const { withTransaction } = require('../config/database-async');
const linker = require('./slip-linker');
const { SLIP_FIELDS } = require('./slip-columns');
const { OCCASIONS, guessOccasion } = require('./occasions');

const MAX_ROWS = 10000;
const TOO_BIG = 'This file is too big. Split it into smaller files of up to 10,000 rows and import each one.';
const UNDO_DAYS = 30;

const fail = (status, message) => { const e = new Error(message); e.status = status; return e; };

function cellValue(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if (v.result !== undefined) return cellValue(v.result);
    if (v.text !== undefined) return cellValue(v.text);
    if (v.hyperlink) return String(v.hyperlink);
    return '';
  }
  return v;
}

const isEmpty = (v) => v === '' || v === null || v === undefined || (typeof v === 'string' && !v.trim());

async function readSheet(buffer, fileName) {
  const name = String(fileName || '').toLowerCase();
  const wb = new ExcelJS.Workbook();
  try {
    if (name.endsWith('.xlsx')) await wb.xlsx.load(buffer);
    else if (name.endsWith('.csv')) await wb.csv.read(Readable.from([buffer]), { map: (v) => v });  // raw text: dates and phones reach our own parser untouched
    else throw fail(400, 'Please choose an Excel file (.xlsx) or a CSV file.');
  } catch (e) {
    if (e.status) throw e;
    throw fail(400, 'This file could not be read. Save it again as .xlsx or .csv and try once more.');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw fail(400, 'This file has no rows in it.');
  const all = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const cells = [];
    for (let c = 1; c <= row.cellCount; c++) cells.push(cellValue(row.getCell(c).value));
    if (cells.some((x) => !isEmpty(x))) all.push({ cells, rowNumber });
  });
  if (!all.length) throw fail(400, 'This file has no rows in it.');
  const headers = all[0].cells.map((h) => String(h).trim());
  const width = headers.length;
  const body = all.slice(1);
  if (body.length > MAX_ROWS) throw fail(400, TOO_BIG);
  const rows = body.map((r) => Array.from({ length: width }, (_, i) => (r.cells[i] === undefined ? '' : r.cells[i])));
  return { headers, rows, rowNumbers: body.map((r) => r.rowNumber) };
}

// A cell in the occasion column -> { occasion, label }. Keys, labels and free words all work.
function readOccasion(text) {
  const t = String(text).trim();
  if (!t) return { occasion: null };
  const low = t.toLowerCase();
  const hit = OCCASIONS.find((o) => o.key === low || o.label.toLowerCase() === low);
  if (hit) return { occasion: hit.key };
  const guess = guessOccasion(t);
  if (guess) return { occasion: guess };
  return { occasion: 'other', label: t };
}

function rowToBody(row, mapping) {
  const body = {};
  Object.entries(mapping || {}).forEach(([col, field]) => {
    if (!SLIP_FIELDS.includes(field)) return;
    const v = row[Number(col)];
    if (isEmpty(v)) return;
    if (isEmpty(body[field])) body[field] = v;
  });
  return body;
}

class Rollback extends Error {}

// Runs every row the way commit will. Writes through tx; the caller decides to keep or roll back.
async function processRows(tx, rows, mapping, dateOrder, ctx, importId) {
  const nowYear = new Date().getFullYear();
  const counts = { ready: 0, existing: 0, clash: 0, no_phone: 0, duplicate: 0, bad: 0 };
  const out = [];
  let guessed = 0;
  for (let i = 0; i < rows.length; i++) {
    const body = rowToBody(rows[i], mapping);
    const occ = readOccasion(body.occasion === undefined ? '' : body.occasion);
    let wasGuessed = false;
    if (occ.occasion) { body.occasion = occ.occasion; if (occ.label) body.occasion_label = occ.label; }
    else {
      const g = guessOccasion(body.card_message);
      if (g) { body.occasion = g; wasGuessed = true; } else delete body.occasion;
    }
    const prep = linker.prepareSlipInput(body, nowYear, dateOrder);
    if (prep.error) { counts.bad++; out.push({ index: i, status: 'bad', reason: prep.error }); continue; }
    if (await linker.findDuplicate(tx, prep.values, 0)) { counts.duplicate++; out.push({ index: i, status: 'duplicate', slip: prep.values }); continue; }
    const before = ctx.createdIds.length;
    const saved = await linker.insertSlip(tx, prep.values, ctx);
    const row = await tx.prepare('SELECT sender_customer_id, receiver_customer_id FROM customer_slips WHERE id = ?').get(saved.id);
    await tx.prepare('UPDATE customer_slips SET import_batch_id = ?, occasion_guessed = ? WHERE id = ?')
      .run(importId || null, wasGuessed ? 1 : 0, saved.id);
    if (wasGuessed) guessed++;
    const linked = new Set([row.sender_customer_id, row.receiver_customer_id].filter(Boolean));
    let status;
    if (!row.sender_customer_id) status = 'no_phone';
    else if (saved.sender_clash || saved.receiver_clash) status = 'clash';
    else if (linked.size > ctx.createdIds.length - before) status = 'existing';
    else status = 'ready';
    counts[status]++;
    out.push({ index: i, status, slip: prep.values });
  }
  return { counts, rows: out, occasionGuessed: guessed };
}

// Dry run: the real inserts, then everything is rolled back.
async function classifyRows(rows, mapping, dateOrder, ctx) {
  let result;
  try {
    await withTransaction(async (tx) => {
      result = await processRows(tx, rows, mapping, dateOrder, { ...ctx, createdIds: [] }, null);
      throw new Rollback('dry run');
    });
  } catch (e) { if (!(e instanceof Rollback)) throw e; }
  return result;
}

async function commitImport(tx, importId, ctx) {
  const imp = await tx.prepare('SELECT * FROM customer_slip_imports WHERE id = ? FOR UPDATE').get(importId);
  if (!imp) throw fail(404, 'That import was not found.');
  if (imp.status !== 'draft') throw fail(409, 'This import was already saved. Open Past imports to see it.');
  const data = imp.rows_json || {};
  const c = { ...ctx, createdIds: [] };
  const res = await processRows(tx, data.rows || [], imp.mapping_json || {}, imp.date_order || 'dmy', c, importId);
  const counts = { ...res.counts, saved: res.counts.ready + res.counts.existing + res.counts.clash + res.counts.no_phone };
  await tx.prepare(`UPDATE customer_slip_imports SET status = 'done', committed_at = CURRENT_TIMESTAMP, rows_json = NULL,
    counts_json = ?::jsonb, created_customer_ids = ?::jsonb WHERE id = ?`).run(JSON.stringify(counts), JSON.stringify(c.createdIds), importId);
  return counts;
}

const canUndo = (imp) => imp.status === 'done' && imp.committed_at
  && Date.now() - new Date(imp.committed_at).getTime() <= UNDO_DAYS * 86400000;

// Tables that hold a customer's own orders or standing orders; some may not exist everywhere.
async function usedByOrderTables(tx, id) {
  for (const table of ['recurring_orders', 'pre_orders', 'order_requests']) {
    const there = await tx.prepare("SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = 'customer_id'").get(table);
    if (!there) continue;
    if (Number((await tx.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE customer_id = ?`).get(id)).n) > 0) return true;
  }
  return false;
}

async function undoImport(tx, importId) {
  const imp = await tx.prepare('SELECT * FROM customer_slip_imports WHERE id = ? FOR UPDATE').get(importId);
  if (!imp) throw fail(404, 'That import was not found.');
  if (imp.status !== 'done') throw fail(409, 'This import was never saved or was already undone. Open Past imports to check it.');
  if (!canUndo(imp)) throw fail(409, "This import is more than 30 days old, so it can't be undone. Edit or delete its slips one by one instead.");

  const slips = await tx.prepare('SELECT id, created_address_id FROM customer_slips WHERE import_batch_id = ?').all(importId);
  await tx.prepare('DELETE FROM customer_slips WHERE import_batch_id = ?').run(importId);
  for (const s of slips) {
    if (s.created_address_id) await tx.prepare('DELETE FROM customer_addresses WHERE id = ?').run(s.created_address_id);
  }

  let namesRestored = 0;
  for (const r of Array.isArray(imp.renamed_json) ? imp.renamed_json : []) {
    const u = await tx.prepare('UPDATE users SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(r.old_name, r.id);
    namesRestored += u.changes;
  }
  for (const id of Array.isArray(imp.shared_set_ids) ? imp.shared_set_ids : []) {
    await tx.prepare('UPDATE users SET is_shared_phone = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
  }

  const removed = [];
  const kept = [];
  for (const id of Array.isArray(imp.created_customer_ids) ? imp.created_customer_ids : []) {
    const u = await tx.prepare("SELECT id, name, credit_balance FROM users WHERE id = ? AND role = 'customer'").get(id);
    if (!u) continue;
    let reason = null;
    if (Number((await tx.prepare('SELECT COUNT(*) AS n FROM sales WHERE customer_id = ? OR sender_customer_id = ? OR receiver_customer_id = ?').get(id, id, id)).n) > 0) reason = 'has an order';
    else if (await usedByOrderTables(tx, id)) reason = 'has an order';
    else if (Number((await tx.prepare('SELECT COUNT(*) AS n FROM special_dates WHERE customer_id = ?').get(id)).n) > 0) reason = 'has saved dates';
    else if (Number((await tx.prepare('SELECT COUNT(*) AS n FROM customer_slips WHERE sender_customer_id = ? OR receiver_customer_id = ?').get(id, id)).n) > 0) reason = 'has other slips';
    else if (Number(u.credit_balance || 0) !== 0 || Number((await tx.prepare('SELECT COUNT(*) AS n FROM credit_payments WHERE customer_id = ?').get(id)).n) > 0) reason = 'has dues';
    else if (Number((await tx.prepare('SELECT COUNT(*) AS n FROM customer_addresses WHERE customer_id = ?').get(id)).n) > 0) reason = 'has addresses added outside this import';
    if (!reason) {
      // Anything else that points at the customer makes the delete fail; keep them then.
      await tx.prepare('SAVEPOINT undo_cust').run();
      try {
        await tx.prepare('DELETE FROM users WHERE id = ?').run(id);
        await tx.prepare('RELEASE SAVEPOINT undo_cust').run();
        removed.push(id);
        continue;
      } catch (e) {
        await tx.prepare('ROLLBACK TO SAVEPOINT undo_cust').run();
        reason = 'is used elsewhere in the app';
      }
    }
    kept.push({ id: u.id, name: u.name, reason });
  }
  await tx.prepare("UPDATE customer_slip_imports SET status = 'undone', undone_at = CURRENT_TIMESTAMP WHERE id = ?").run(importId);
  return { slips_removed: slips.length, customers_removed: removed.length, customers_kept: kept, names_restored: namesRestored };
}

module.exports = { readSheet, classifyRows, commitImport, undoImport, canUndo, MAX_ROWS, TOO_BIG };
