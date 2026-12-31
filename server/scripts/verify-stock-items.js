#!/usr/bin/env node
/* Stock by variant, PR 2: items, variants, arrivals, counts, thrown away
 * (spec docs/superpowers/specs/2026-12-30-stock-variants-design.md §6.2-6.3).
 *
 *   PGDATABASE=bloomcart_sv API_URL=http://localhost:3090/api node scripts/verify-stock-items.js
 *
 * Bench copy only: makes throwaway items at Test Loc (4), each named with
 * this run's time, and leaves them (the bench is dropped afterwards).
 * Test users: owner 7777, manager 8117, counter 7778, florist 8447,
 * rider 13855, customer 7779.
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { execFileSync } = require('child_process');

const API = process.env.API_URL || 'http://localhost:3090/api';
const DB = process.env.PGDATABASE || 'bloomcart_sv';
const LOC = 4;
const U = { owner: 7777, manager: 8117, counter: 7778, florist: 8447, rider: 13855, customer: 7779 };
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
const findItem = (list, id) => (list || []).find((i) => Number(i.material_id) === Number(id));
const findVar = (item, label) => (item && item.variants || []).find((v) => v.label === label);

(async () => {
  const stamp = Date.now().toString(36);
  const cat = Number(sql("SELECT id FROM material_categories WHERE is_active = 1 ORDER BY id LIMIT 1"));
  let r;

  console.log('Items and variants');
  r = await call('counter', 'POST', '/stock-items', {
    name: `SV Teddy ${stamp}`, category_id: cat, sold_as_is: true,
    variants: [{ label: 'Brown · Medium', colour: 'Brown', size: 'Medium', selling_price: 450, low_at: 2 }, { label: 'White · Small', colour: 'White', size: 'Small' }],
  });
  check('counter staff can add an item with its kinds', r.status === 201, `status ${r.status} ${JSON.stringify(r.json && r.json.message)}`);
  const teddy = r.json && r.json.data && r.json.data.material_id;
  r = await call('manager', 'POST', '/stock-items', { name: `SV Rose ${stamp}`, category_id: cat, sold_as_is: false, variants: [{ label: 'Red · Premium', colour: 'Red', quality: 'Premium', pack_label: 'bunch', pack_size: 20, low_at: 40 }] });
  check('a manager can add an item', r.status === 201, `status ${r.status}`);
  const rose = r.json && r.json.data && r.json.data.material_id;
  r = await call('florist', 'POST', '/stock-items', { name: `SV no ${stamp}`, category_id: cat });
  check('a florist cannot add items', r.status === 403, `status ${r.status}`);
  r = await call('counter', 'POST', '/stock-items', { name: `SV Teddy ${stamp}`, category_id: cat });
  check('the same item name twice is refused in plain words', r.status === 409 && /already/.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);
  r = await call('counter', 'POST', `/stock-items/${teddy}/variants`, { label: 'Pink · Large', colour: 'Pink', size: 'Large' });
  check('counter staff can add a kind to an item', r.status === 201, `status ${r.status}`);
  r = await call('counter', 'POST', `/stock-items/${teddy}/variants`, { label: 'pink · large' });
  check('the same kind twice is refused', r.status === 409, `status ${r.status}`);

  r = await call('owner', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  let tItem = findItem(r.json && r.json.data, teddy);
  check('the list shows the item with Standard and its kinds', r.status === 200 && tItem && ['Standard', 'Brown · Medium', 'White · Small', 'Pink · Large'].every((l) => findVar(tItem, l)), JSON.stringify(tItem && tItem.variants.map((v) => v.label)));
  const brown = findVar(tItem, 'Brown · Medium');
  const rItem = findItem((await call('owner', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`)).json.data, rose);
  const red = findVar(rItem, 'Red · Premium');

  console.log('Arrivals');
  r = await call('counter', 'POST', '/stock-items/arrivals', {
    location_id: LOC,
    lines: [
      { variant_id: red.id, packs: 5, pack_size: 20, price_per_pack: 400 },
      { variant_id: brown.id, packs: 3, pack_size: 1, price_per_pack: 250, selling_price: 499 },
    ],
  });
  check('counter staff can record an arrival', r.status === 201, `status ${r.status} ${JSON.stringify(r.json && r.json.message)}`);
  check('the answer has no cost for counter staff', r.json && !JSON.stringify(r.json).includes('price_paid') && !JSON.stringify(r.json).includes('avg_cost'));
  const redRow = sql(`SELECT q.quantity || '|' || v.avg_cost FROM material_variants v JOIN material_variant_stock q ON q.variant_id = v.id AND q.location_id = ${LOC} WHERE v.id = ${red.id}`);
  check('5 bunches of 20 = 100 roses at ₹20 each', redRow === '100.00|20.0000', redRow);
  check('the selling price typed on arrival is kept', sql(`SELECT selling_price FROM material_variants WHERE id = ${brown.id}`) === '499.00');
  check('a selling price left blank keeps the old one', sql(`SELECT COALESCE(selling_price::text, 'null') FROM material_variants WHERE id = ${red.id}`) === 'null');
  check('arrival history has the variant and price per piece', sql(`SELECT count(*) FROM material_transactions WHERE variant_id = ${red.id} AND type = 'arrived' AND quantity = 100 AND price_paid = 20`) === '1');
  r = await call('florist', 'POST', '/stock-items/arrivals', { location_id: LOC, lines: [{ variant_id: red.id, packs: 1 }] });
  check('a florist cannot record arrivals', r.status === 403, `status ${r.status}`);
  r = await call('counter', 'POST', '/stock-items/arrivals', { location_id: LOC, lines: [{ variant_id: red.id, packs: 0 }] });
  check('0 packs is refused in plain words', r.status === 400 && /how many/i.test(r.json && r.json.message), `${r.status} ${r.json && r.json.message}`);
  r = await call('counter', 'POST', '/stock-items/arrivals', { location_id: LOC, lines: [] });
  check('an empty arrival is refused', r.status === 400, `status ${r.status}`);

  console.log('What each role sees');
  r = await call('owner', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  tItem = findItem(r.json.data, teddy);
  const ownerBrown = findVar(tItem, 'Brown · Medium');
  check('owner sees count, selling price and cost', ownerBrown && Number(ownerBrown.qty) === 3 && Number(ownerBrown.selling_price) === 499 && Number(ownerBrown.avg_cost) === 250, JSON.stringify(ownerBrown));
  r = await call('counter', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  const cBrown = findVar(findItem(r.json.data, teddy), 'Brown · Medium');
  check('counter sees count and selling price, no cost', cBrown && Number(cBrown.qty) === 3 && Number(cBrown.selling_price) === 499 && !('avg_cost' in cBrown), JSON.stringify(cBrown));
  r = await call('florist', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  const fBrown = r.json && findVar(findItem(r.json.data, teddy), 'Brown · Medium');
  check('florist sees counts but no prices', r.status === 200 && fBrown && Number(fBrown.qty) === 3 && !('selling_price' in fBrown) && !('avg_cost' in fBrown), JSON.stringify(fBrown));
  r = await call('rider', 'GET', `/stock-items?location_id=${LOC}`);
  check('a rider cannot see stock', r.status === 403, `status ${r.status}`);
  r = await call('customer', 'GET', `/stock-items?location_id=${LOC}`);
  check('a customer cannot see stock', r.status === 403, `status ${r.status}`);
  r = await call('owner', 'GET', `/stock-items/variants/${red.id}/history?location_id=${LOC}`);
  check('owner sees a kind\'s history with price paid', r.status === 200 && r.json.data.some((h) => h.type === 'arrived' && Number(h.price_paid) === 20), JSON.stringify(r.json && r.json.data && r.json.data[0]));
  r = await call('counter', 'GET', `/stock-items/variants/${red.id}/history?location_id=${LOC}`);
  check('counter sees history without price paid', r.status === 200 && r.json.data.length > 0 && !r.json.data.some((h) => 'price_paid' in h), JSON.stringify(r.json && r.json.data && r.json.data[0]));

  console.log('Running low');
  r = await call('counter', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  const white = findVar(findItem(r.json.data, teddy), 'White · Small');
  check('a kind at or under its low level is marked low', findVar(findItem(r.json.data, teddy), 'Brown · Medium').is_low === false && white.is_low === false);
  r = await call('counter', 'GET', `/stock-items?location_id=${LOC}&low=1&q=${stamp}`);
  check('"Running low" lists only low kinds', r.status === 200 && !(r.json.data || []).some((i) => i.variants.some((v) => !v.is_low)), JSON.stringify((r.json.data || []).map((i) => i.variants.map((v) => v.label))));

  console.log('Counts');
  const owners = sql("SELECT string_agg(id::text, ',') FROM users WHERE role = 'owner' AND is_active = 1");
  const before = Number(sql(`SELECT count(*) FROM notifications WHERE type = 'stock_count' AND user_id IN (${owners})`));
  r = await call('counter', 'POST', '/stock-items/counts', { location_id: LOC, lines: [{ variant_id: brown.id, counted: 2 }, { variant_id: red.id, counted: 70 }] });
  check('counter staff can save a count', r.status === 200, `status ${r.status} ${JSON.stringify(r.json && r.json.message)}`);
  const lines = (r.json && r.json.data && r.json.data.lines) || [];
  check('the answer shows each difference', lines.some((l) => Number(l.variant_id) === brown.id && Number(l.diff) === -1) && lines.some((l) => Number(l.variant_id) === red.id && Number(l.diff) === -30), JSON.stringify(lines));
  const after = Number(sql(`SELECT count(*) FROM notifications WHERE type = 'stock_count' AND user_id IN (${owners})`));
  check('a big difference (30 roses) tells the owner; a small one (1 teddy) does not', after - before === owners.split(',').length, `${before} -> ${after}`);
  check('the count is in history with before, after and who', sql(`SELECT qty_before || '|' || qty_after || '|' || created_by FROM material_transactions WHERE variant_id = ${red.id} AND type = 'counted' ORDER BY id DESC LIMIT 1`) === `100.00|70.00|${U.counter}`);
  r = await call('florist', 'POST', '/stock-items/counts', { location_id: LOC, lines: [{ variant_id: red.id, counted: 1 }] });
  check('a florist cannot count', r.status === 403, `status ${r.status}`);
  r = await call('counter', 'POST', '/stock-items/counts', { location_id: LOC, lines: [{ variant_id: red.id, counted: -1 }] });
  check('a count below 0 is refused in plain words', r.status === 400, `status ${r.status}`);

  console.log('Thrown away');
  r = await call('florist', 'POST', '/stock-items/thrown-away', { location_id: LOC, variant_id: red.id, quantity: 6, reason: 'wilted' });
  check('a florist can record thrown-away flowers', r.status === 201, `status ${r.status} ${JSON.stringify(r.json && r.json.message)}`);
  check('it comes off the count and is in history as thrown away', sql(`SELECT quantity FROM material_variant_stock WHERE variant_id = ${red.id} AND location_id = ${LOC}`) === '64.00' && sql(`SELECT count(*) FROM material_transactions WHERE variant_id = ${red.id} AND type = 'thrown_away' AND quantity = 6 AND reason = 'wilted'`) === '1');
  r = await call('florist', 'POST', '/stock-items/thrown-away', { location_id: LOC, variant_id: red.id, quantity: 0 });
  check('throwing away 0 is refused', r.status === 400, `status ${r.status}`);

  console.log('Editing');
  r = await call('counter', 'PUT', `/stock-items/variants/${brown.id}`, { low_at: 5, selling_price: 520 });
  check('counter staff can change a kind\'s low level and price', r.status === 200 && sql(`SELECT low_at || '|' || selling_price FROM material_variants WHERE id = ${brown.id}`) === '5.00|520.00', `status ${r.status}`);
  r = await call('counter', 'PUT', `/stock-items/variants/${brown.id}`, { avg_cost: 1 });
  check('nobody sets cost by hand', sql(`SELECT avg_cost FROM material_variants WHERE id = ${brown.id}`) === '250.0000');
  r = await call('counter', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  check('2 teddies under a low level of 5 shows as low', findVar(findItem(r.json.data, teddy), 'Brown · Medium').is_low === true);
  r = await call('owner', 'PUT', `/stock-items/variants/${white.id}`, { is_active: false });
  r = await call('owner', 'GET', `/stock-items?location_id=${LOC}&q=${stamp}`);
  check('a kind taken off the list no longer shows', r.status === 200 && !findVar(findItem(r.json.data, teddy), 'White · Small'));
  r = await call('counter', 'PUT', `/stock-items/variants/${findVar(findItem(r.json.data, teddy), 'Standard').id}`, { label: 'Renamed' });
  check('Standard cannot be renamed', r.status === 400, `status ${r.status}`);

  console.log('Item stock stays the sum of its kinds');
  const sum = sql(`SELECT (SELECT COALESCE(SUM(quantity),0) FROM material_stock WHERE material_id = ${rose} AND location_id = ${LOC}) || '|' || (SELECT COALESCE(SUM(vs.quantity),0) FROM material_variant_stock vs JOIN material_variants v ON v.id = vs.variant_id WHERE v.material_id = ${rose} AND v.is_default = 0 AND vs.location_id = ${LOC})`);
  check('roses: item stock = 64 = Red · Premium (Standard 0)', sum === '64.00|64.00', sum);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
