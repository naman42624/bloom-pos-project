#!/usr/bin/env node
/* Billing on/off switch (owner, 2026-12-26; utils/billing.js).
 * Flips the billing_enabled setting off and puts the old value back at the
 * end, even when a check fails. Makes one throwaway UPI walk-in sale at
 * Test Loc (4) with a buyer GSTIN while billing is off. The spare-bill
 * checks run inside a transaction that is always rolled back.
 *
 *   API_URL=http://localhost:3080/api node scripts/verify-billing-switch.js
 *
 * Test users (bench only): owner 7777, manager 8117, counter 7778,
 * helper-like counter 8699. Fixtures are looked up, not hard-coded.
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { execFileSync } = require('child_process');

const API = process.env.API_URL || 'http://localhost:3080/api';
const DB = process.env.PGDATABASE || (process.env.DATABASE_URL || '').split('/').pop() || 'bloomcart_km';
const LOC = 4;
const U = { owner: 7777, manager: 8117, counter: 7778 };
const tok = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '15m' });

function sql(q) { return execFileSync('psql', ['-d', DB, '-Atc', q], { encoding: 'utf8' }).trim(); }
async function call(who, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${tok(U[who])}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch (_e) { /* empty */ }
  return { status: res.status, json };
}

let pass = 0; let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
const off409 = (r) => r.status === 409 && r.json && r.json.code === 'BILLING_OFF' && /Billing is turned off/.test(r.json.message || '');

(async () => {
  const before = sql("SELECT value FROM settings WHERE key = 'billing_enabled'");
  const billed = Number(sql(`SELECT max(id) FROM sales WHERE location_id = ${LOC} AND invoice_number IS NOT NULL`));
  const refunded = Number(sql(`SELECT max(s.id) FROM sales s JOIN refunds r ON r.sale_id = s.id WHERE s.location_id = ${LOC}`));
  const unbilled = Number(sql(`SELECT max(id) FROM sales WHERE location_id = ${LOC} AND invoice_number IS NULL AND status <> 'cancelled'`));
  let r;
  try {
    console.log('Setting');
    check('the setting is seeded', before === '0' || before === '1', `value ${before}`);
    r = await call('owner', 'PUT', '/settings', { settings: { billing_enabled: '1' } });
    check('owner can turn billing on', r.status === 200, `status ${r.status}`);
    r = await call('counter', 'GET', '/settings/bill');
    check('staff read billing_enabled = true from /settings/bill', r.status === 200 && r.json.data.billing_enabled === true, JSON.stringify(r.json && r.json.data));
    r = await call('counter', 'GET', '/settings/shop-info');
    check('shop-info carries billing_enabled = true', r.status === 200 && r.json.data.billing_enabled === true);
    r = await call('owner', 'GET', '/accounting/summary');
    check('Accounting works while billing is on', r.status === 200, `status ${r.status}`);
    r = await call('manager', 'PUT', '/settings', { settings: { billing_enabled: '0' } });
    check('a manager cannot change billing', r.status === 403, `status ${r.status}`);
    r = await call('owner', 'PUT', '/settings', { settings: { billing_enabled: 'off' } });
    check('a value other than 0 or 1 is refused', r.status === 400, `status ${r.status}`);

    console.log('Billing off');
    r = await call('owner', 'PUT', '/settings', { settings: { billing_enabled: '0' } });
    check('owner can turn billing off', r.status === 200, `status ${r.status}`);
    r = await call('counter', 'GET', '/settings/bill');
    check('/settings/bill says billing_enabled = false', r.status === 200 && r.json.data.billing_enabled === false);
    r = await call('counter', 'GET', '/settings/shop-info');
    check('shop-info says billing_enabled = false', r.status === 200 && r.json.data.billing_enabled === false);
    for (const p of ['/accounting/summary', '/accounting/numbers', '/bill-spares/summary', '/bill-spares']) {
      r = await call('owner', 'GET', p);
      check(`owner GET ${p} is refused with the plain message`, off409(r), `status ${r.status}`);
    }
    r = await call('counter', 'POST', `/sales/${unbilled}/bill`, {});
    check('Generate bill is refused', off409(r), `status ${r.status}`);
    r = await call('counter', 'GET', `/sales/${billed}/invoice`);
    check('the bill / receipt print view is refused', off409(r), `status ${r.status}`);
    r = await call('counter', 'GET', `/sales/${refunded}/credit-note`);
    check('the credit note print view is refused', off409(r), `status ${r.status}`);
    r = await call('counter', 'GET', `/sales/${billed}`);
    check('orders still open as normal', r.status === 200, `status ${r.status}`);

    r = await call('owner', 'POST', '/sales', {
      location_id: LOC, order_type: 'walk_in', channel: 'walk_in', skip_assignment: true,
      items: [{ product_name: 'Billing switch test', quantity: 1, unit_price: 100, tax_rate: 0 }],
      payments: [{ method: 'upi', amount: 100 }],
      buyer_gstin: '27AAPFU0939F1ZV',
    });
    const saleId = r.json && r.json.data && r.json.data.id;
    check('a sale with a buyer GSTIN still saves', r.status === 201 && saleId, `status ${r.status} ${JSON.stringify(r.json && r.json.message)}`);
    if (saleId) {
      const row = sql(`SELECT COALESCE(invoice_number, '-') || '|' || COALESCE(buyer_gstin, '-') FROM sales WHERE id = ${saleId}`);
      check('it gets no bill number, and the buyer GSTIN is kept', row === '-|27AAPFU0939F1ZV', row);
    }

    // Spares and the reminder, inside a transaction that is always rolled back
    // Warm the shop timezone first: its first read runs config/database.js's
    // schema patches through psql, which would wait on this open transaction.
    require('../utils/time').getTimezone();
    const { withMoneyTx, getDb } = require('../config/database-async');
    const { reserveDueSpares, runSpareReminders } = require('../utils/bill-spares');
    const ROLLBACK = new Error('rollback');
    let spare = null;
    try {
      await withMoneyTx(async (tx) => {
        const n0 = Number((await tx.prepare('SELECT COUNT(*) AS n FROM bill_spares').get()).n);
        const d0 = Number((await tx.prepare('SELECT COUNT(*) AS n FROM bill_spare_days').get()).n);
        const made = await reserveDueSpares(tx, { today: '2099-01-01' });
        const n1 = Number((await tx.prepare('SELECT COUNT(*) AS n FROM bill_spares').get()).n);
        const d1 = Number((await tx.prepare('SELECT COUNT(*) AS n FROM bill_spare_days').get()).n);
        const withSpares = Number((await tx.prepare("SELECT COUNT(*) AS n FROM bill_spare_days WHERE spares > 0 AND for_date >= '2026-12-26'").get()).n);
        spare = { made, newSpares: n1 - n0, newDays: d1 - d0, withSpares };
        throw ROLLBACK;
      });
    } catch (e) { if (e !== ROLLBACK) throw e; }
    check('the daily job makes no spare bills while off', spare && spare.made === 0 && spare.newSpares === 0, JSON.stringify(spare));
    check('…and closes each day with 0 spares, so turning on never back-fills', spare && spare.withSpares === 0, JSON.stringify(spare));
    const sent = await runSpareReminders(await getDb(), '2099-01-01', { ownerIds: [U.owner], notify: async () => { throw new Error('must not notify'); } });
    check('no spare bill reminder is sent while off', sent === 0, `sent ${sent}`);

    console.log('Billing back on');
    r = await call('owner', 'PUT', '/settings', { settings: { billing_enabled: '1' } });
    check('owner can turn billing back on', r.status === 200, `status ${r.status}`);
    r = await call('owner', 'GET', '/accounting/summary');
    check('Accounting works again', r.status === 200, `status ${r.status}`);
    r = await call('counter', 'GET', `/sales/${billed}/invoice`);
    check('the bill print view works again', r.status === 200, `status ${r.status}`);
  } finally {
    await call('owner', 'PUT', '/settings', { settings: { billing_enabled: before || '1' } });
    const now = sql("SELECT value FROM settings WHERE key = 'billing_enabled'");
    check('billing_enabled is put back', now === (before || '1'), `now ${now}`);
  }
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
