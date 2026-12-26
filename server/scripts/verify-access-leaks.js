#!/usr/bin/env node
/* Access and data leaks (flow analysis 2026-12-22, batch 1: UX-001, UX-007,
 * UX-102). Read-only against an existing database copy, except the
 * manager_sees_cost setting, which it flips and puts back.
 *
 *   API_URL=http://localhost:3070/api node scripts/verify-access-leaks.js
 *
 * Test users (bench only): owner 7777, manager 8117, counter 7778,
 * florist 8447, rider 13855, customer 7779. Fixture ids are looked up, not
 * hard-coded, so the script runs on any copy that has these users.
 */
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { execFileSync } = require('child_process');

const API = process.env.API_URL || 'http://localhost:3070/api';
const DB = process.env.PGDATABASE || (process.env.DATABASE_URL || '').split('/').pop() || 'bloomcart_km';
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

const COST_KEYS = ['estimated_cost', 'cost_per_unit', 'supplier_avg_cost', 'avg_cost', 'avg_purchase_cost', 'default_price_per_unit', 'stock_value', 'total_stock_value'];
function costKeysIn(v, found = new Set()) {
  if (Array.isArray(v)) v.forEach((x) => costKeysIn(x, found));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (COST_KEYS.includes(k) && x !== null && x !== undefined) found.add(k);
      costKeysIn(x, found);
    }
  }
  return [...found];
}

(async () => {
  const ownSale = Number(sql(`SELECT max(id) FROM sales WHERE customer_id = ${U.customer}`));
  const otherSale = Number(sql(`SELECT max(id) FROM sales WHERE customer_id IS DISTINCT FROM ${U.customer}`));
  const product = Number(sql('SELECT max(pm.product_id) FROM product_materials pm JOIN products p ON p.id = pm.product_id WHERE p.estimated_cost > 0'));
  const riderOwn = Number(sql(`SELECT max(id) FROM deliveries WHERE delivery_partner_id = ${U.rider}`));
  const riderOther = Number(sql(`SELECT max(id) FROM deliveries WHERE delivery_partner_id IS DISTINCT FROM ${U.rider}`));
  const custOwnDelivery = Number(sql(`SELECT COALESCE(max(d.id), 0) FROM deliveries d JOIN sales s ON s.id = d.sale_id WHERE s.customer_id = ${U.customer}`));
  const custOtherDelivery = Number(sql(`SELECT max(d.id) FROM deliveries d JOIN sales s ON s.id = d.sale_id WHERE s.customer_id IS DISTINCT FROM ${U.customer}`));
  const oldSetting = sql("SELECT value FROM settings WHERE key = 'manager_sees_cost'");

  console.log('UX-001 customers see only their own orders');
  let r = await call('customer', 'GET', '/sales?limit=100');
  const rows = (r.json && (r.json.data?.sales || r.json.data)) || [];
  check('customer list answers', r.status === 200, `status ${r.status}`);
  check('customer list has only their orders', rows.length > 0 && rows.every((s) => Number(s.customer_id) === U.customer), `${rows.length} rows, customers ${[...new Set(rows.map((s) => s.customer_id))].join(',')}`);
  r = await call('customer', 'GET', `/sales/${otherSale}`);
  check("customer cannot open another customer's order", r.status === 404, `status ${r.status}`);
  r = await call('customer', 'GET', `/sales/${ownSale}`);
  check('customer can open their own order', r.status === 200, `status ${r.status}`);
  r = await call('counter', 'GET', '/sales?limit=50');
  const staffRows = (r.json && (r.json.data?.sales || r.json.data)) || [];
  check('counter still sees all customers', new Set(staffRows.map((s) => s.customer_id)).size > 1);

  for (const path of ['/sales/customer-lookup?phone=98765', '/sales/today-summary', '/sales/register/status?location_id=4']) {
    r = await call('customer', 'GET', path);
    check(`customer: ${path.split('?')[0]} is refused`, r.status === 403, `status ${r.status}`);
  }
  r = await call('counter', 'GET', '/sales/today-summary');
  check('counter: today summary still answers', r.status === 200, `status ${r.status}`);

  console.log('UX-007 cost is hidden from everyone but the owner');
  for (const who of ['counter', 'florist', 'rider', 'customer', 'manager']) {
    r = await call(who, 'GET', `/products/${product}`);
    const leaked = r.status === 200 ? costKeysIn(r.json.data) : [];
    check(`${who}: product detail has no cost`, r.status === 200 && leaked.length === 0, `status ${r.status}, keys ${leaked.join(',')}`);
  }
  r = await call('owner', 'GET', `/products/${product}`);
  check('owner: product detail keeps cost', r.status === 200 && r.json.data.estimated_cost != null && (r.json.data.materials || []).some((m) => m.cost_per_unit != null));
  r = await call('counter', 'GET', '/products?limit=20');
  check('counter: product list has no cost', r.status === 200 && costKeysIn(r.json.data).length === 0, costKeysIn(r.json?.data).join(','));
  r = await call('counter', 'GET', '/materials');
  check('counter: material list has no cost', r.status === 200 && costKeysIn(r.json.data).length === 0, costKeysIn(r.json?.data).join(','));
  for (const path of ['/materials', '/stock']) {
    r = await call('customer', 'GET', path);
    check(`customer: ${path} is refused`, r.status === 403, `status ${r.status}`);
  }

  console.log('UX-007 owner switch: managers see cost only when turned on');
  r = await call('manager', 'PUT', '/settings', { settings: { manager_sees_cost: '1' } });
  check('manager cannot turn the switch on', r.status === 403, `status ${r.status}`);
  r = await call('owner', 'PUT', '/settings', { settings: { manager_sees_cost: 'yes' } });
  check('switch accepts only 0 or 1', r.status === 400, `status ${r.status}`);
  r = await call('owner', 'PUT', '/settings', { settings: { manager_sees_cost: '1' } });
  check('owner turns the switch on', r.status === 200, `status ${r.status}`);
  r = await call('manager', 'GET', `/products/${product}`);
  check('manager sees cost when on', r.status === 200 && r.json.data.estimated_cost != null);
  r = await call('counter', 'GET', `/products/${product}`);
  check('counter still sees no cost when on', r.status === 200 && costKeysIn(r.json.data).length === 0);
  await call('owner', 'PUT', '/settings', { settings: { manager_sees_cost: oldSetting === '1' ? '1' : '0' } });

  console.log('UX-007 people who cannot see cost cannot set it either');
  const line = sql(`SELECT material_id || ':' || cost_per_unit || ':' || quantity FROM product_materials WHERE product_id = ${product} AND cost_per_unit > 0 ORDER BY material_id LIMIT 1`).split(':');
  r = await call('manager', 'PUT', `/products/${product}/materials/${line[0]}`, { quantity: Number(line[2]), cost_per_unit: 999 });
  const after = sql(`SELECT cost_per_unit FROM product_materials WHERE product_id = ${product} AND material_id = ${line[0]}`);
  check('manager edit keeps the stored recipe cost', r.status === 200 && Number(after) === Number(line[1]), `status ${r.status}, cost ${after} (was ${line[1]})`);
  if (Number(after) !== Number(line[1])) await call('owner', 'PUT', `/products/${product}/materials/${line[0]}`, { quantity: Number(line[2]), cost_per_unit: Number(line[1]) });
  const spare = sql(`SELECT min(id) FROM materials WHERE is_active = 1 AND id NOT IN (SELECT material_id FROM product_materials WHERE product_id = ${product})`);
  r = await call('counter', 'POST', `/products/${product}/materials`, { material_id: Number(spare), quantity: 1, cost_per_unit: 999 });
  const added = sql(`SELECT cost_per_unit FROM product_materials WHERE product_id = ${product} AND material_id = ${spare}`);
  check('counter cannot set a recipe cost', (r.status === 201 || r.status === 200) && Number(added) === 0, `status ${r.status}, cost ${added}`);
  await call('owner', 'DELETE', `/products/${product}/materials/${spare}`);

  console.log('UX-102 riders and customers open only their own deliveries');
  r = await call('rider', 'GET', `/deliveries/${riderOther}`);
  check("rider cannot open another rider's delivery", r.status === 404, `status ${r.status}`);
  r = await call('rider', 'GET', `/deliveries/${riderOwn}`);
  check('rider can open their own delivery', r.status === 200, `status ${r.status}`);
  r = await call('customer', 'GET', `/deliveries/${custOtherDelivery}`);
  check("customer cannot open another customer's delivery", r.status === 404, `status ${r.status}`);
  if (custOwnDelivery) {
    r = await call('customer', 'GET', `/deliveries/${custOwnDelivery}`);
    check('customer can open their own delivery', r.status === 200, `status ${r.status}`);
  }
  r = await call('counter', 'GET', `/deliveries/${riderOther}`);
  check('counter can open any delivery', r.status === 200, `status ${r.status}`);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
