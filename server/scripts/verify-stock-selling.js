#!/usr/bin/env node
/* Stock by variant, PR 3: selling a kind at checkout, its label, the price
 * page and helper scans (spec docs/superpowers/specs/2026-12-30-stock-variants-design.md §6.4-6.5).
 *
 *   PGDATABASE=bloomcart_sv API_URL=http://localhost:3090/api node scripts/verify-stock-selling.js
 *
 * Bench copy only: makes throwaway items, sales and one throwaway helper at
 * Test Loc (4), named with this run's time, and leaves them (the bench is
 * dropped afterwards). Refuses to run against the real dev DB. The public
 * price page has a 30-a-minute limit: this script calls it twice.
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { execFileSync } = require('child_process');

const API = process.env.API_URL || 'http://localhost:3090/api';
const DB = process.env.PGDATABASE || 'bloomcart_sv';
if (DB === 'bloomcart') { console.error('Bench copies only — not the real dev DB.'); process.exit(2); }
const LOC = 4;
const U = { owner: 7777, manager: 8117, counter: 7778, florist: 8447 };
const tok = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '15m' });
function sql(q) { return execFileSync('psql', ['-X', '-d', DB, '-Atc', q], { encoding: 'utf8' }).trim(); }
async function call(who, method, path, body) {
  const id = typeof who === 'number' ? who : U[who];
  const res = await fetch(API + path, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${tok(id)}` } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch (_e) { /* empty */ }
  return { status: res.status, json };
}
let pass = 0; let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
const kindQty = (vid) => Number(sql(`SELECT COALESCE(quantity, 0) FROM material_variant_stock WHERE variant_id = ${vid} AND location_id = ${LOC}`) || 0);
const itemQty = (mid) => Number(sql(`SELECT COALESCE(SUM(quantity), 0) FROM material_stock WHERE material_id = ${mid} AND location_id = ${LOC}`) || 0);
const walkIn = (items, payments) => ({ location_id: LOC, order_type: 'walk_in', channel: 'walk_in', items, payments });

(async () => {
  const stamp = Date.now().toString(36);
  const cat = Number(sql('SELECT id FROM material_categories WHERE is_active = 1 ORDER BY id LIMIT 1'));
  const defaultRate = Number(sql("SELECT COALESCE(NULLIF(value, ''), '0') FROM settings WHERE key = 'gst_default_rate'") || 0);
  let r;

  console.log('Setup');
  r = await call('counter', 'POST', '/stock-items', {
    name: `SS Teddy ${stamp}`, category_id: cat, sold_as_is: true,
    variants: [{ label: 'Blue · Small', selling_price: 300 }, { label: 'Grey · Big' }],
  });
  check('a sold-as-is item with two kinds is added', r.status === 201, `status ${r.status} ${r.json && r.json.message}`);
  const mid = r.json.data.material_id;
  const blue = Number(sql(`SELECT id FROM material_variants WHERE material_id = ${mid} AND label = 'Blue · Small'`));
  const grey = Number(sql(`SELECT id FROM material_variants WHERE material_id = ${mid} AND label = 'Grey · Big'`));
  r = await call('owner', 'POST', '/stock-items/arrivals', { location_id: LOC, lines: [{ variant_id: blue, packs: 2, pack_size: 1, price_per_pack: 120 }] });
  check('2 arrive', r.status === 201 && kindQty(blue) === 2, `status ${r.status} qty ${kindQty(blue)}`);

  console.log('Selling a kind (Full order)');
  const totalBefore = itemQty(mid);
  r = await call('counter', 'POST', '/sales', walkIn([{ material_variant_id: blue, quantity: 3, unit_price: 300 }], [{ method: 'upi', amount: 900 }]));
  check('counter staff sell 3 of a kind that has 2 — never refused for stock', r.status === 201, `status ${r.status} ${r.json && r.json.message}`);
  const sale1 = r.json && r.json.data;
  const line1 = sql(`SELECT material_id || '|' || material_variant_id || '|' || stock_taken || '|' || product_name || '|' || materials_deducted || '|' || tax_rate FROM sale_items WHERE sale_id = ${sale1.id}`);
  check('the line names the item and kind, and records 3 taken', line1 === `${mid}|${blue}|3.00|SS Teddy ${stamp} · Blue · Small|1|${Number(defaultRate).toFixed(2)}`, line1);
  check('the kind goes to −1 ("Count needed")', kindQty(blue) === -1, `qty ${kindQty(blue)}`);
  check('the item total goes down by 3 with it', itemQty(mid) === totalBefore - 3, `${totalBefore} → ${itemQty(mid)}`);
  const tx1 = sql(`SELECT type || '|' || quantity || '|' || qty_before || '|' || qty_after || '|' || reference_type || '|' || COALESCE(price_paid::text, '-') FROM material_transactions WHERE variant_id = ${blue} AND reference_id = ${sale1.id} AND reference_type = 'sale'`);
  check('history: "sold" 3, from 2 to −1, with no price paid', tx1 === 'sold|3.00|2.00|-1.00|sale|-', tx1);
  check('a walk-in of kinds only is completed at once', sql(`SELECT status FROM sales WHERE id = ${sale1.id}`) === 'completed');
  check('the sale answer carries no cost', !JSON.stringify(r.json).includes('avg_cost'));

  r = await call('counter', 'POST', '/sales', walkIn([{ material_variant_id: 999999999, quantity: 1, unit_price: 10 }], [{ method: 'upi', amount: 10 }]));
  check('a kind that is gone is refused in plain words', r.status === 404 && /no longer in the list/.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);
  sql(`UPDATE material_variants SET is_active = 0 WHERE id = ${grey}`);
  r = await call('counter', 'POST', '/sales', walkIn([{ material_variant_id: grey, quantity: 1, unit_price: 10 }], [{ method: 'upi', amount: 10 }]));
  check('a hidden kind is refused: not for sale', r.status === 409 && /Not for sale/.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);
  sql(`UPDATE material_variants SET is_active = 1 WHERE id = ${grey}`);

  console.log('Cancel gives back what was taken');
  r = await call('counter', 'POST', '/sales', walkIn([{ material_variant_id: blue, quantity: 2, unit_price: 300 }, { product_name: `SS custom ${stamp}`, quantity: 1, unit_price: 50 }], []));
  check('an unpaid sale with a kind line and a custom line saves', r.status === 201, `status ${r.status} ${r.json && r.json.message}`);
  const sale2 = r.json && r.json.data;
  check('the kind goes to −3', kindQty(blue) === -3, `qty ${kindQty(blue)}`);
  r = await call('counter', 'PUT', `/sales/${sale2.id}/cancel`, { reason: 'verify-stock-selling' });
  check('counter staff can cancel it', r.status === 200, `status ${r.status} ${r.json && r.json.message}`);
  check('the 2 come back: −1 again', kindQty(blue) === -1, `qty ${kindQty(blue)}`);
  check('stock_taken goes to 0 so nothing is given back twice', sql(`SELECT stock_taken FROM sale_items WHERE sale_id = ${sale2.id} AND material_variant_id IS NOT NULL`) === '0.00');
  check('history: "return" 2 from −3 to −1', sql(`SELECT type || '|' || quantity || '|' || qty_before || '|' || qty_after FROM material_transactions WHERE variant_id = ${blue} AND reference_id = ${sale2.id} AND reference_type = 'sale_cancel'`) === 'return|2.00|-3.00|-1.00');

  console.log('Give-back inside withTransaction (quick-sale undo path), rolled back');
  {
    const { withTransaction } = require('../config/database-async');
    const { reverseSaleEffects } = require('../utils/sale-reversal');
    const before = kindQty(blue);
    let seen = null;
    try {
      await withTransaction(async (tx) => {
        const sale = await tx.prepare('SELECT * FROM sales WHERE id = ?').get(sale1.id);
        await reverseSaleEffects(tx, sale, { paymentTotal: 900, userId: U.counter });
        seen = Number((await tx.prepare('SELECT quantity FROM material_variant_stock WHERE variant_id = ? AND location_id = ?').get(blue, LOC)).quantity);
        throw new Error('rollback on purpose');
      });
    } catch (e) { if (e.message !== 'rollback on purpose') seen = `error: ${e.message}`; }
    check('the give-back runs in withTransaction too (3 back, then rolled back)', seen === before + 3 && kindQty(blue) === before, `seen ${seen}, after ${kindQty(blue)}`);
  }

  console.log('Labels, scan and the price page');
  r = await call('counter', 'POST', '/products/labels', { variant_ids: [blue] });
  const lab = r.json && r.json.data && r.json.data[0];
  check('a kind gets a label: code, link, name, price', r.status === 200 && lab && /^[A-Z2-9]{8}$/.test(lab.label_code) && lab.name === `SS Teddy ${stamp} · Blue · Small` && lab.price === 300 && /\/p\//.test(lab.url), JSON.stringify(lab && { ...lab, qr_data_url: undefined }));
  r = await call('counter', 'POST', '/products/labels', { variant_ids: [blue] });
  check('printing again keeps the same code', r.json && r.json.data && r.json.data[0].label_code === lab.label_code);
  r = await call('counter', 'POST', '/products/labels', {});
  check('printing nothing is refused in plain words', r.status === 400 && /Tick/.test(r.json && r.json.message), `${r.status}`);

  r = await call('counter', 'POST', '/products/scan', { payload: lab.url, location_id: LOC, accept_variants: true });
  const sc = r.json && r.json.data;
  check('scanning the kind label answers the kind, its price and GST', r.status === 200 && sc && sc.kind === 'variant' && sc.variant_id === blue && sc.selling_price === 300 && sc.tax_percentage === defaultRate && sc.name === lab.name, JSON.stringify(sc));
  check('the scan answer has no count or cost', sc && !('qty' in sc) && !('quantity' in sc) && !JSON.stringify(sc).includes('avg_cost') && sc.in_stock === false);
  r = await call('counter', 'POST', '/products/scan', { payload: lab.label_code.toLowerCase(), location_id: LOC, accept_variants: true });
  check('a bare code (any case) works too', r.status === 200 && r.json.data.variant_id === blue, `${r.status}`);
  r = await call('counter', 'POST', '/products/scan', { payload: lab.url, location_id: LOC });
  check('an older app (no accept_variants) gets "update the app", never a product', r.status === 409 && /stock label/.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);
  const greyLab = (await call('counter', 'POST', '/products/labels', { variant_ids: [grey] })).json.data[0];
  check('a kind with no price prints with no price', greyLab && greyLab.price === null);
  r = await call('counter', 'POST', '/products/scan', { payload: greyLab.label_code, location_id: LOC, accept_variants: true });
  check('scanning a kind with no price says how to fix it', r.status === 409 && /no selling price yet/.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);

  r = await call(null, 'GET', `/price/${lab.label_code}`);
  const pg = r.json && r.json.data;
  check('the public page shows the kind and price, no count or cost', r.status === 200 && pg && pg.name === lab.name && pg.price === 300 && typeof pg.available === 'boolean' && !JSON.stringify(pg).match(/qty|quantity|avg_cost|price_paid/), JSON.stringify(pg));
  check('…and "Ask at the counter" while the count is below 0', pg && pg.available === false);

  console.log('Helpers sell a kind by scanning');
  const helperId = Number(sql(`INSERT INTO users (name, phone, role, is_active, access_until, password) VALUES ('SS Helper ${stamp}', '9${String(Date.now()).slice(-9)}', 'helper', 1, CURRENT_DATE + 2, 'x') RETURNING id`).split('\n')[0]);
  sql(`INSERT INTO user_locations (user_id, location_id) VALUES (${helperId}, ${LOC})`);
  r = await call(helperId, 'POST', '/products/scan', { payload: lab.url, location_id: LOC, accept_variants: true });
  check('a helper can scan a kind label', r.status === 200 && r.json.data.variant_id === blue, `${r.status} ${r.json && r.json.message}`);
  r = await call(helperId, 'POST', '/sales', { location_id: LOC, client_ref: `ss_${stamp}`, items: [{ material_variant_id: blue, quantity: 2, unit_price: 1 }], payments: [{ method: 'upi', amount: 600 }] });
  check('a helper sells 2 at the kind\'s own price (a sent price of ₹1 is ignored)', r.status === 201, `status ${r.status} ${r.json && r.json.message}`);
  const hs = r.json && r.json.data;
  check('the helper line is ₹300 each with 2 taken', hs && sql(`SELECT unit_price || '|' || stock_taken || '|' || material_variant_id FROM sale_items WHERE sale_id = ${hs.id}`) === `300.00|2.00|${blue}`);
  check('the kind goes to −3', kindQty(blue) === -3, `qty ${kindQty(blue)}`);
  r = await call(helperId, 'POST', '/sales', { location_id: LOC, client_ref: `ss2_${stamp}`, items: [{ material_variant_id: grey, quantity: 1 }], payments: [{ method: 'upi', amount: 10 }] });
  check('a helper cannot sell a kind with no price', r.status === 409 && /no selling price/.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);
  r = await call(helperId, 'GET', `/stock-items?location_id=${LOC}`);
  check('a helper still cannot open the stock list', r.status === 403, `status ${r.status}`);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
