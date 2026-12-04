#!/usr/bin/env node
/**
 * Verifies POST /api/delivery-tracking/location answers active_deliveries
 * (this rider's deliveries in picked_up / in_transit). Test Loc (4), rider 13855.
 * Inserts one throwaway sale + delivery (no payments, no register), removes
 * them and this run's delivery_locations rows at the end; restores or removes
 * the delivery_partner_daily row. A crash journal lets the next run clean up.
 * Usage: API_BASE_URL=http://localhost:3031/api node server/scripts/verify-delivery-tracking.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database-async');
const { todayStr } = require('../utils/time');

const LOC = 4, RIDER = 13855, MANAGER = 8117;
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const JOURNAL = path.join(__dirname, '.verify-delivery-tracking.state.json');
const state = { saleId: null, deliveryId: null, maxLocId: null, daily: null };
const save = () => fs.writeFileSync(JOURNAL, JSON.stringify(state));
const tok = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET);
async function post(id, role, body) {
  const res = await fetch(`${API_BASE}/delivery-tracking/location`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok(id, role)}` },
    body: JSON.stringify(body),
  });
  let json = null; try { json = await res.json(); } catch { /* */ }
  return { status: res.status, body: json };
}
async function cleanup(db, s) {
  if (s.deliveryId) await db.prepare('DELETE FROM deliveries WHERE id = ?').run(s.deliveryId);
  if (s.saleId) await db.prepare('DELETE FROM sales WHERE id = ?').run(s.saleId);
  if (s.maxLocId !== null) await db.prepare('DELETE FROM delivery_locations WHERE user_id = ? AND id > ?').run(RIDER, s.maxLocId);
  if (s.daily) {
    if (s.daily.existed) {
      await db.prepare('UPDATE delivery_partner_daily SET total_distance_km=?, total_active_minutes=?, total_idle_minutes=? WHERE user_id=? AND date=?')
        .run(s.daily.km, s.daily.active, s.daily.idle, RIDER, s.daily.date);
    } else {
      await db.prepare('DELETE FROM delivery_partner_daily WHERE user_id = ? AND date = ?').run(RIDER, s.daily.date);
    }
  }
}
(async () => {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('Refusing: DATABASE_URL not local.'); process.exit(1); }
  const db = await getDb();
  if (fs.existsSync(JOURNAL)) { await cleanup(db, JSON.parse(fs.readFileSync(JOURNAL, 'utf8'))); fs.unlinkSync(JOURNAL); }
  let pass = 0, fail = 0;
  const check = (name, ok, extra) => { if (ok) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); } };
  try {
    const today = todayStr();
    state.maxLocId = (await db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM delivery_locations WHERE user_id = ?').get(RIDER)).m;
    const d = await db.prepare('SELECT * FROM delivery_partner_daily WHERE user_id = ? AND date = ?').get(RIDER, today);
    state.daily = d ? { existed: true, date: today, km: d.total_distance_km, active: d.total_active_minutes, idle: d.total_idle_minutes } : { existed: false, date: today };
    save();

    const pos = { latitude: 12.9716, longitude: 77.5946 };
    let r = await post(RIDER, 'delivery_partner', pos);
    check('no active delivery -> 0', r.status === 200 && r.body.success === true && r.body.message === 'Location recorded.' && r.body.active_deliveries === 0, r);

    const sale = await db.prepare("INSERT INTO sales (location_id, created_by, order_type, status) VALUES (?, ?, 'delivery', 'ready') RETURNING id").get(LOC, RIDER);
    state.saleId = sale.id; save();
    const del = await db.prepare("INSERT INTO deliveries (sale_id, delivery_partner_id, location_id, status, delivery_address, assigned_at) VALUES (?, ?, ?, 'assigned', 'VerifyDT address', CURRENT_TIMESTAMP) RETURNING id").get(sale.id, RIDER, LOC);
    state.deliveryId = del.id; save();

    r = await post(RIDER, 'delivery_partner', pos);
    check('assigned only -> 0', r.body && r.body.active_deliveries === 0, r);
    await db.prepare("UPDATE deliveries SET status='picked_up' WHERE id=?").run(del.id);
    r = await post(RIDER, 'delivery_partner', pos);
    check('picked_up -> 1', r.body && r.body.active_deliveries === 1, r);
    await db.prepare("UPDATE deliveries SET status='in_transit' WHERE id=?").run(del.id);
    r = await post(RIDER, 'delivery_partner', pos);
    check('in_transit -> 1', r.body && r.body.active_deliveries === 1, r);
    await db.prepare("UPDATE deliveries SET status='delivered' WHERE id=?").run(del.id);
    r = await post(RIDER, 'delivery_partner', pos);
    check('delivered -> 0', r.body && r.body.active_deliveries === 0, r);
    r = await post(MANAGER, 'manager', pos);
    check('manager -> 403', r.status === 403, r);
  } catch (e) { fail++; console.log('ERROR', e.message); }
  try { await cleanup(db, state); if (fs.existsSync(JOURNAL)) fs.unlinkSync(JOURNAL); } catch (e) { fail++; console.log('CLEANUP ERROR', e.message); }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
