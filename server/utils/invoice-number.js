/* Invoice and credit note numbers (2026-11-05).
 *
 * One running series per financial year (April to March, shop-local date),
 * either per shop or for all shops (setting invoice_series_mode). A number is
 * taken inside the caller's money transaction: the counter row stays locked
 * until commit, and a rolled-back sale gives its number back, so the series
 * has no gaps and no repeats. Format: PREFIX/2627/0001 (16 characters at most,
 * as GST rules require).
 */
const { todayStr } = require('./time');

const MAX_LEN = 16;

function financialYear(when) {
  // A 'YYYY-MM-DD' string is already a shop-local day; a Date is converted.
  const day = typeof when === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(when) ? when : todayStr(when || new Date());
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return { fy: `${start}-${String((start + 1) % 100).padStart(2, '0')}`, short: `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}` };
}

function cleanPrefix(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
}

async function setting(db, key, fallback) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row && row.value != null && row.value !== '' ? row.value : fallback;
}

const CLASH_MESSAGE = 'Another shop already uses that bill number start. Pick a different one.';
const TOO_LATE_MESSAGE = 'Bills have already been made with this start this year, so it can\'t change until 1 April.';

// New series default prefixes (bills on request). The shop id goes first so
// that cutting to 5 characters never merges two shops.
function defaultBillPrefix(locationId, oldPrefix) {
  return cleanPrefix(`B${locationId}${oldPrefix || 'INV'}`);
}

function defaultCreditPrefix(locationId, creditPrefix) {
  return cleanPrefix(`B${locationId}${creditPrefix || 'CN'}`);
}

// The prefix new-series numbers print with for this shop (or all shops).
// Credit notes never take the custom bill prefix, only the default built from
// the credit note prefix, so a bill and a credit note never share a start.
async function billPrefixFor(db, locationId, kind) {
  const mode = await setting(db, 'invoice_series_mode', 'shop');
  const oldGlobal = cleanPrefix(await setting(db, 'invoice_prefix', 'INV')) || 'INV';
  const creditGlobal = cleanPrefix(await setting(db, 'credit_note_prefix', 'CN')) || 'CN';
  if (mode === 'all') {
    if (kind === 'credit_note') return cleanPrefix(`B${creditGlobal}`);
    return cleanPrefix(await setting(db, 'bill_prefix', '')) || cleanPrefix(`B${oldGlobal}`);
  }
  if (kind === 'credit_note') return defaultCreditPrefix(locationId, creditGlobal);
  const loc = await db.prepare('SELECT invoice_prefix, bill_prefix FROM locations WHERE id = ?').get(locationId);
  return cleanPrefix(loc && loc.bill_prefix) || defaultBillPrefix(locationId, cleanPrefix(loc && loc.invoice_prefix) || oldGlobal);
}

// Throws a 400 when the prefix equals one already used by an old or new
// number (or one that will be) at any shop. locationId = the shop being set
// (null when it is the all-shops setting); that shop's own default is allowed.
async function assertBillPrefixFree(db, prefix, { locationId } = {}) {
  const pre = cleanPrefix(prefix);
  if (!pre) return;
  const oldGlobal = cleanPrefix(await setting(db, 'invoice_prefix', 'INV')) || 'INV';
  const creditGlobal = cleanPrefix(await setting(db, 'credit_note_prefix', 'CN')) || 'CN';
  const used = new Set([oldGlobal, creditGlobal]);
  const globalBill = cleanPrefix(await setting(db, 'bill_prefix', ''));
  if (globalBill && locationId != null) used.add(globalBill);
  const locs = await db.prepare('SELECT id, invoice_prefix, bill_prefix FROM locations').all();
  for (const l of locs) {
    const own = cleanPrefix(l.invoice_prefix);
    const isSelf = locationId != null && Number(l.id) === Number(locationId);
    if (own) used.add(own);
    used.add(cleanPrefix(`${oldGlobal}${l.id}`)); // the old series default for this shop
    used.add(defaultCreditPrefix(l.id, creditGlobal));
    if (!isSelf) {
      if (cleanPrefix(l.bill_prefix)) used.add(cleanPrefix(l.bill_prefix));
      used.add(defaultBillPrefix(l.id, own || oldGlobal));
    }
  }
  if (used.has(pre)) {
    const e = new Error(CLASH_MESSAGE);
    e.statusCode = 400;
    throw e;
  }
}

// Throws a 400 when the new-series counter for this shop (null = all shops)
// has issued a number this financial year and the prefix would change.
async function assertBillPrefixChangeAllowed(db, locationId, currentPrefix, nextPrefix, when) {
  if (cleanPrefix(currentPrefix) === cleanPrefix(nextPrefix)) return;
  const { fy } = financialYear(when);
  const key = locationId == null ? 'bill:all' : `bill:loc:${locationId}`;
  const row = await db.prepare('SELECT last_no FROM invoice_counters WHERE series_key = ? AND fy = ?').get(key, fy);
  if (row && Number(row.last_no) > 0) {
    const e = new Error(TOO_LATE_MESSAGE);
    e.statusCode = 400;
    throw e;
  }
}

// kind: 'invoice' | 'credit_note'. opts.series: 'old' (default) or 'bill'.
// A new-series bill first reserves the spare numbers of earlier shop days
// that have none yet (utils/bill-spares.js), so the series stays in date
// order; skipSpares is for that reservation itself. Credit notes never do.
async function nextNumber(db, locationId, kind, when, { series = 'old', skipSpares = false } = {}) {
  if (series === 'bill' && kind === 'invoice' && !skipSpares) {
    if (!db.isMoneyTx) throw new Error('nextNumber must run inside withMoneyTx');
    const day = typeof when === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(when) ? when : todayStr(when || new Date());
    await require('./bill-spares').reserveDueSpares(db, { locationId, today: day });
  }
  const mode = await setting(db, 'invoice_series_mode', 'shop');
  const { fy, short } = financialYear(when);
  const isBill = series === 'bill';
  const counterKind = isBill ? (kind === 'credit_note' ? 'credit_bill' : 'bill') : kind;
  let prefix;
  let seriesKey = `${counterKind}:all`;
  if (isBill) {
    prefix = await billPrefixFor(db, locationId, kind);
    if (mode !== 'all') seriesKey = `${counterKind}:loc:${locationId}`;
  } else {
    if (kind === 'credit_note') {
      prefix = cleanPrefix(await setting(db, 'credit_note_prefix', 'CN')) || 'CN';
    } else {
      prefix = cleanPrefix(await setting(db, 'invoice_prefix', 'INV')) || 'INV';
    }
    if (mode !== 'all') {
      const loc = await db.prepare('SELECT invoice_prefix FROM locations WHERE id = ?').get(locationId);
      const own = kind === 'invoice' ? cleanPrefix(loc && loc.invoice_prefix) : '';
      // Shops need different prefixes or two shops would print the same number
      prefix = own || cleanPrefix(`${prefix}${locationId}`);
      seriesKey = `${kind}:loc:${locationId}`;
    }
  }
  if (!db.isMoneyTx) throw new Error('nextNumber must run inside withMoneyTx');
  await db.prepare(`
    INSERT INTO invoice_counters (series_key, fy, last_no) VALUES (?, ?, 1)
    ON CONFLICT (series_key, fy) DO UPDATE SET last_no = invoice_counters.last_no + 1
    RETURNING 1 AS ok
  `).run(seriesKey, fy);
  // Same transaction, row still locked by the write above
  const row = await db.prepare('SELECT last_no FROM invoice_counters WHERE series_key = ? AND fy = ?').get(seriesKey, fy);
  const number = `${prefix}/${short}/${String(row.last_no).padStart(4, '0')}`;
  if (number.length > MAX_LEN) {
    const e = new Error('The invoice prefix is too long. Ask the owner to shorten it in Settings → Bill.');
    e.statusCode = 400;
    throw e;
  }
  return { number, fy, seriesKey };
}

module.exports = { nextNumber, financialYear, cleanPrefix, defaultBillPrefix, defaultCreditPrefix, billPrefixFor, assertBillPrefixFree, assertBillPrefixChangeAllowed, CLASH_MESSAGE, TOO_LATE_MESSAGE };
