#!/usr/bin/env node
/**
 * Live verification of bills on request (PR 1): sales stop getting a bill
 * number automatically; a bill is made on request in its own fresh series.
 * Local dev only. Organised by task section; later tasks append below.
 *
 * Usage: API_BASE_URL=http://localhost:3105/api DATABASE_URL=<local> \
 *   VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node scripts/verify-bills-on-request.js
 */
const h = require('./lib/verify-harness');
const { getDb: getAsyncDb, withMoneyTx } = require('../config/database-async');
const inv = require('../utils/invoice-number');

const { check, api, loginOwner, assert, getDb, TEST_LOCATION_ID } = h;
const LOC = TEST_LOCATION_ID; // 4

// Runs fn inside withMoneyTx and rolls back by throwing a sentinel, so no
// counter moves for real.
const ROLLBACK = new Error('rollback-sentinel');
async function rolledBack(fn) {
  let out;
  try {
    await withMoneyTx(async (tx) => { out = await fn(tx); throw ROLLBACK; });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  return out;
}

async function counter(db, key, fy) {
  const r = await db.prepare('SELECT last_no FROM invoice_counters WHERE series_key = ? AND fy = ?').get(key, fy);
  return r ? Number(r.last_no) : 0;
}

// ─── Task 1: new series numbering and the bill prefix ────────────────

check('bill series starts at 0001 with the B prefix for shop 4', async () => {
  await saveOriginals();
  const db = await getDb();
  const { fy } = inv.financialYear();
  const before = await counter(db, 'bill:loc:4', fy);
  const prefix = await inv.billPrefixFor(db, LOC, 'invoice');
  assert(savedLocPrefix ? prefix === savedLocPrefix : prefix.startsWith('B4'), `prefix: ${prefix}`);
  const r = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice', undefined, { series: 'bill' }));
  assert(r.number.startsWith(`${prefix}/`), `number: ${r.number}`);
  assert(r.number.endsWith(`/${String(before + 1).padStart(4, '0')}`), `number: ${r.number}, counter before ${before}`);
  assert(r.seriesKey === 'bill:loc:4', `seriesKey: ${r.seriesKey}`);
  assert(await counter(db, 'bill:loc:4', fy) === before, 'bill counter moved for real');
});

check('old series untouched', async () => {
  const db = await getDb();
  const { fy } = inv.financialYear();
  const before = await counter(db, 'invoice:loc:4', fy);
  await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice', undefined, { series: 'bill' }));
  assert(await counter(db, 'invoice:loc:4', fy) === before, 'old invoice counter moved');
  // default call still uses the old series
  const old = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice'));
  assert(old.seriesKey === 'invoice:loc:4' && /^INV4\//.test(old.number), `old call: ${JSON.stringify(old)}`);
});

check('credit note bill series', async () => {
  const r = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'credit_note', undefined, { series: 'bill' }));
  assert(r.seriesKey === 'credit_bill:loc:4', `seriesKey: ${r.seriesKey}`);
  assert(r.number.startsWith('B4CN/'), `number: ${r.number}`);
});

check('string date picks the right financial year', async () => {
  assert(inv.financialYear('2027-03-31').fy === '2026-27', 'march');
  assert(inv.financialYear('2027-04-01').fy === '2027-28', 'april');
  const r = await rolledBack((tx) => inv.nextNumber(tx, LOC, 'invoice', '2027-04-01', { series: 'bill' }));
  assert(r.fy === '2027-28' && /\/2728\/0001$/.test(r.number), `number: ${r.number}`);
});

check('shop id 10 does not merge', async () => {
  assert(inv.defaultBillPrefix(10, 'INV') === 'B10IN', inv.defaultBillPrefix(10, 'INV'));
  assert(inv.defaultBillPrefix(1, 'INV') === 'B1INV', inv.defaultBillPrefix(1, 'INV'));
  assert(inv.defaultBillPrefix(10, 'INV') !== inv.defaultBillPrefix(1, 'INV'), 'merged');
});

check('assertBillPrefixFree refuses another shop prefix and allows a fresh one', async () => {
  const db = await getAsyncDb();
  let err = null;
  try { await inv.assertBillPrefixFree(db, 'B1INV', { locationId: LOC }); } catch (e) { err = e; }
  assert(err && err.statusCode === 400 && err.message === inv.CLASH_MESSAGE, `err: ${err && err.message}`);
  err = null;
  try { await inv.assertBillPrefixFree(db, 'INV', { locationId: LOC }); } catch (e) { err = e; }
  assert(err && err.statusCode === 400, 'old global prefix should clash');
  await inv.assertBillPrefixFree(db, 'ZQ4', { locationId: LOC });
});

async function putLocation(token, id, body) {
  return api('PUT', `/locations/${id}`, token, body);
}

check('PUT /locations/4 refuses a bill_prefix used by another shop', async () => {
  const owner = await loginOwner();
  const r = await putLocation(owner.token, LOC, { bill_prefix: 'B1INV' });
  assert(r.status === 400, `status ${r.status}: ${JSON.stringify(r.body)}`);
  assert(r.body.message === inv.CLASH_MESSAGE, `message: ${r.body.message}`);
});

check('PUT /locations/4 saves a free bill_prefix and a blank clears it', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  try {
    const r = await putLocation(owner.token, LOC, { bill_prefix: 'zq4' });
    assert(r.status === 200, `status ${r.status}: ${JSON.stringify(r.body)}`);
    const row = await db.prepare('SELECT bill_prefix FROM locations WHERE id = ?').get(LOC);
    assert(row.bill_prefix === 'ZQ4', `stored: ${row.bill_prefix}`);
    assert(await inv.billPrefixFor(db, LOC, 'invoice') === 'ZQ4', 'billPrefixFor does not use the custom prefix');
  } finally {
    await db.prepare('UPDATE locations SET bill_prefix = ? WHERE id = ?').run(savedLocPrefix == null ? null : savedLocPrefix, LOC);
  }
});

check('PUT /locations/4 refuses a bill_prefix change once the bill series has a number this year', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const { fy } = inv.financialYear();
  const had = await db.prepare('SELECT last_no FROM invoice_counters WHERE series_key = ? AND fy = ?').get('bill:loc:4', fy);
  if (!had) await db.prepare("INSERT INTO invoice_counters (series_key, fy, last_no) VALUES ('bill:loc:4', ?, 1) RETURNING 1 AS ok").run(fy);
  else await db.prepare("UPDATE invoice_counters SET last_no = GREATEST(last_no, 1) WHERE series_key = 'bill:loc:4' AND fy = ?").run(fy);
  try {
    const r = await putLocation(owner.token, LOC, { bill_prefix: 'ZQ4' });
    assert(r.status === 400, `status ${r.status}: ${JSON.stringify(r.body)}`);
    assert(r.body.message === inv.TOO_LATE_MESSAGE, `message: ${r.body.message}`);
    // blank is always allowed
    const blank = await putLocation(owner.token, LOC, { bill_prefix: '' });
    assert(blank.status === 200, `blank status ${blank.status}: ${JSON.stringify(blank.body)}`);
  } finally {
    if (!had) await db.prepare("DELETE FROM invoice_counters WHERE series_key = 'bill:loc:4' AND fy = ?").run(fy);
  }
});

check('PUT /settings refuses a clashing bill_prefix setting', async () => {
  const owner = await loginOwner();
  const r = await api('PUT', '/settings', owner.token, { settings: { bill_prefix: 'B1INV' } });
  assert(r.status === 400, `status ${r.status}: ${JSON.stringify(r.body)}`);
  assert(r.body.message === inv.CLASH_MESSAGE, `message: ${r.body.message}`);
});

check('PUT /settings saves a free bill_prefix and blank clears it', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  try {
    const r = await api('PUT', '/settings', owner.token, { settings: { bill_prefix: 'zq9' } });
    assert(r.status === 200, `status ${r.status}: ${JSON.stringify(r.body)}`);
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'bill_prefix'").get();
    assert(row.value === 'ZQ9', `stored: ${row.value}`);
  } finally {
    await db.prepare("UPDATE settings SET value = ? WHERE key = 'bill_prefix'").run(savedSetting == null ? '' : savedSetting);
  }
});

// Restore what was there before this run (saved at first use below)
let savedLocPrefix; let savedSetting; let saved = false;
async function saveOriginals() {
  if (saved) return;
  const db = await getDb();
  savedLocPrefix = (await db.prepare('SELECT bill_prefix FROM locations WHERE id = ?').get(LOC)).bill_prefix;
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'bill_prefix'").get();
  savedSetting = row ? row.value : '';
  saved = true;
}
async function cleanup() {
  const db = await getDb();
  await db.prepare('UPDATE locations SET bill_prefix = ? WHERE id = ?').run(savedLocPrefix == null ? null : savedLocPrefix, LOC);
  await db.prepare("UPDATE settings SET value = ? WHERE key = 'bill_prefix'").run(savedSetting == null ? '' : savedSetting);
}

h.run({ cleanup });
