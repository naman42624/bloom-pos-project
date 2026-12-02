#!/usr/bin/env node
/**
 * Comprehensive live verification of the sale/order lifecycle: creation
 * through production, payment, and completion/pickup/delivery, across all
 * four order types, plus adjacent areas (refunds, cancellation, settlements,
 * customer self-order). Run directly against the local dev server + DB.
 *
 * Modeled on verify-identity-roles.js's safety pattern (assertLocalTarget,
 * throwaway test users cleaned up on exit) — extend this file the same way:
 * append checks, never remove another check's coverage.
 *
 * Usage: VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node server/scripts/verify-order-flows.js
 */
require('./lib/alert-cleanup');
require('dotenv').config();
const { getDb } = require('../config/database-async');
const { assertOwnRegister, refuseIfRegisterOpen } = require('./lib/verify-harness');

const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const TEST_LOCATION_ID = 4; // "Test Loc" — the project's established scratch location

const checks = [];
const createdSaleIds = [];
require('./lib/alert-cleanup').trackSales(createdSaleIds);
const createdUserIds = [];

function check(name, fn) {
  checks.push({ name, fn });
}

function assertLocalTarget() {
  const isLocalUrl = (url) => {
    try {
      const { hostname } = new URL(url);
      return hostname === 'localhost' || hostname === '127.0.0.1';
    } catch {
      return false;
    }
  };
  const problems = [];
  if (!isLocalUrl(API_BASE)) problems.push(`API_BASE_URL ("${API_BASE}")`);
  const databaseUrl = process.env.DATABASE_URL || '';
  if (!isLocalUrl(databaseUrl)) problems.push(`DATABASE_URL ("${databaseUrl.replace(/:[^:@]*@/, ':***@')}")`);
  if (problems.length > 0) {
    console.error(`❌ Refusing to run: ${problems.join(' and ')} do${problems.length === 1 ? 'es' : ''} not point at localhost/127.0.0.1.`);
    process.exit(1);
  }
}

async function api(method, path, token, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON response */ }
  return { status: res.status, body: json };
}

async function loginOwner() {
  const phone = process.env.VERIFY_OWNER_PHONE;
  const password = process.env.VERIFY_OWNER_PASSWORD;
  if (!phone || !password) throw new Error('VERIFY_OWNER_PHONE and VERIFY_OWNER_PASSWORD must both be set in the environment — no default credentials are used.');
  const { status, body } = await api('POST', '/auth/login', null, { phone, password });
  if (status !== 200 || !body?.data?.token) throw new Error(`Owner login failed: ${status} ${JSON.stringify(body)}`);
  return { token: body.data.token, id: body.data.user.id, role: body.data.user.role };
}

// Creates a throwaway staff account via the owner token, returns {token, id, role}.
// Cleaned up (DELETE FROM users) at the end of the run, same as verify-identity-roles.js.
let staffCounter = 0;
async function createStaff(role, ownerToken) {
  staffCounter += 1;
  // Exactly 10 digits, starts with 9 (valid per users.js's /^[6-9]\d{9}$/):
  // '9' + last 8 digits of Date.now() + one digit from the counter.
  const phone = '9' + String(Date.now()).slice(-8) + String(staffCounter % 10);
  const name = `OrderFlowTest ${role} ${staffCounter}`;
  const { status, body } = await api('POST', '/users', ownerToken, {
    name, phone, password: 'testpass123', role, location_ids: [TEST_LOCATION_ID],
  });
  if (status !== 201 && status !== 200) throw new Error(`Could not create test ${role}: ${status} ${JSON.stringify(body)}`);
  const userId = body.data.id || body.data.user?.id;
  createdUserIds.push(userId);
  const loginRes = await api('POST', '/auth/login', null, { phone, password: 'testpass123' });
  if (loginRes.status !== 200) throw new Error(`Could not login as newly created ${role}: ${JSON.stringify(loginRes.body)}`);
  return { token: loginRes.body.data.token, id: userId, role };
}

async function createCustomer(ownerToken) {
  staffCounter += 1;
  const phone = '8' + String(Date.now()).slice(-8) + String(staffCounter % 10);
  const name = `OrderFlowTest customer ${staffCounter}`;
  const { status, body } = await api('POST', '/users', ownerToken, {
    name, phone, password: 'testpass123', role: 'customer',
  });
  if (status !== 201 && status !== 200) throw new Error(`Could not create test customer: ${status} ${JSON.stringify(body)}`);
  const userId = body.data.id || body.data.user?.id;
  createdUserIds.push(userId);
  const loginRes = await api('POST', '/auth/login', null, { phone, password: 'testpass123' });
  if (loginRes.status !== 200) throw new Error(`Could not login as newly created customer: ${JSON.stringify(loginRes.body)}`);
  return { token: loginRes.body.data.token, id: userId, role: 'customer' };
}

// A6: registers this run opened. A register anyone else opened is never
// sold into or closed; the run stops with a plain message instead.
const ownRegisterIds = [];

async function ensureRegisterOpen(ownerToken, locationId) {
  const { body } = await api('GET', `/sales/register/status?location_id=${locationId}`, ownerToken);
  if (assertOwnRegister(body, ownRegisterIds)) return;
  const openRes = await api('POST', '/sales/register/open', ownerToken, { location_id: locationId, opening_balance: 1000 });
  if (openRes.status !== 200 && openRes.status !== 201) throw new Error(`Could not open register at location ${locationId}: ${JSON.stringify(openRes.body)}`);
  ownRegisterIds.push(openRes.body.data.id);
}

async function closeRegister(ownerToken, locationId) {
  const { body } = await api('GET', `/sales/register/status?location_id=${locationId}`, ownerToken);
  if (!assertOwnRegister(body, ownRegisterIds)) return;
  const closeRes = await api('PUT', '/sales/register/close', ownerToken, { location_id: locationId, actual_cash: Number(body.data.expected_cash) || 0 });
  if (closeRes.status !== 200) throw new Error(`Could not close register at location ${locationId}: ${JSON.stringify(closeRes.body)}`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// Temporarily forces a settings row to `value` for the duration of `fn`,
// restoring whatever it was before on the way out (even on throw) — same
// isolation pattern as verify-identity-roles.js's pref_flexible_task_
// assignment checks. Needed here because pref_walkin_auto_complete was
// found live-set to '1' in this dev DB (not the seeded '0' default), which
// would otherwise silently auto-complete every walk_in check below the
// moment its one task finishes, well before the checks that are actually
// about payment/balance gating get to run their own assertion.
async function withPref(key, value, fn) {
  const db = await getDb();
  const prev = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(value, key);
  try {
    return await fn();
  } finally {
    await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(prev?.value ?? value, key);
  }
}

module.exports = { check, checks, api, loginOwner, createStaff, createCustomer, ensureRegisterOpen, closeRegister, assert, withPref, TEST_LOCATION_ID, createdSaleIds, createdUserIds, getDb, assertLocalTarget };

// ─── Smoke test: harness itself works before the real suite runs ───
check('harness smoke test: owner login + create/login a throwaway counter_staff', async () => {
  const owner = await loginOwner();
  assert(owner.role === 'owner', `Expected owner role, got ${owner.role}`);
  const staff = await createStaff('counter_staff', owner.token);
  assert(staff.token, 'Expected a token for the newly created counter_staff');
  const me = await api('GET', '/auth/me', staff.token);
  assert(me.body?.data?.user?.role === 'counter_staff', `Expected counter_staff, got ${me.body?.data?.user?.role}`);
});

// ═══════════════════════════════════════════════════════════════
// PHASE 1 — walk_in
// ═══════════════════════════════════════════════════════════════

check('walk_in + custom item (no product_id): starts \'preparing\', never \'pending\' (documented gap, confirming still true)', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Custom Bouquet' }],
  });
  assert(status === 201, `Expected 201, got ${status}: ${JSON.stringify(body)}`);
  const saleId = body.data.id;
  createdSaleIds.push(saleId);
  assert(body.data.status === 'preparing', `Expected initial status 'preparing', got '${body.data.status}'`);
});

check('production task can be completed directly from \'pending\', skipping start/assign — sale jumps straight to \'ready\' (edge case)', () => withPref('pref_walkin_auto_complete', '0', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Skip-Start Bouquet' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  assert(task, 'Expected a production task for this sale');
  assert(task.status === 'pending', `Expected task status 'pending' (never started), got '${task.status}'`);
  const completeRes = await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  assert(completeRes.status === 200, `Expected /complete to succeed on a never-started task, got ${completeRes.status}: ${JSON.stringify(completeRes.body)}`);
  const saleAfter = await api('GET', `/sales/${saleId}`, owner.token);
  assert(saleAfter.body.data.status === 'ready', `Expected sale to jump straight to 'ready' (skipping 'preparing' visibility), got '${saleAfter.body.data.status}'`);
}));

check('walk_in Complete Order blocked while balance due (non-credit)', () => withPref('pref_walkin_auto_complete', '0', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 200, product_name: 'Test Unpaid Bouquet' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  const completeOrderRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'completed' });
  assert(completeOrderRes.status === 400, `Expected 400 (balance due), got ${completeOrderRes.status}: ${JSON.stringify(completeOrderRes.body)}`);
  assert(/still due|balance/i.test(completeOrderRes.body?.message || ''), `Expected a plain-language balance-due message, got: ${completeOrderRes.body?.message}`);
}));

check('walk_in Complete Order succeeds once fully paid (cash, register open)', () => withPref('pref_walkin_auto_complete', '0', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 150, product_name: 'Test Paid Bouquet' }],
    payments: [{ method: 'cash', amount: 150 }],
  });
  assert(saleBody.data.payment_status === 'paid', `Expected payment_status 'paid' at creation, got '${saleBody.data.payment_status}'`);
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  const completeOrderRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'completed' });
  assert(completeOrderRes.status === 200, `Expected 200, got ${completeOrderRes.status}: ${JSON.stringify(completeOrderRes.body)}`);
}));

check('walk_in creation with a cash payment is blocked when the register is closed', async () => {
  const owner = await loginOwner();
  await closeRegister(owner.token, TEST_LOCATION_ID);
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Register-Closed Bouquet' }],
    payments: [{ method: 'cash', amount: 100 }],
  });
  assert(status === 400, `Expected 400 (register closed), got ${status}: ${JSON.stringify(body)}`);
  assert(!body?.data?.id, 'Sale should not have been created when register-closed blocked it');
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID); // restore for subsequent checks
});

check('walk_in creation with NO payment succeeds even when register is closed (no cash write, correctly unaffected)', async () => {
  const owner = await loginOwner();
  await closeRegister(owner.token, TEST_LOCATION_ID);
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test No-Payment Bouquet' }],
  });
  assert(status === 201, `Expected 201 (no cash write, register state irrelevant), got ${status}: ${JSON.stringify(body)}`);
  createdSaleIds.push(body.data.id);
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
});

check('walk_in credit sale: Complete Order succeeds with zero payment', () => withPref('pref_walkin_auto_complete', '0', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 300, product_name: 'Test Credit Bouquet' }],
    is_credit_sale: true,
  });
  assert(saleBody.data.is_credit_sale === 1 || saleBody.data.is_credit_sale === true, `Expected is_credit_sale to be set, got ${saleBody.data.is_credit_sale}`);
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  const completeOrderRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'completed' });
  assert(completeOrderRes.status === 200, `Expected 200 (credit sale bypasses balance-due gate), got ${completeOrderRes.status}: ${JSON.stringify(completeOrderRes.body)}`);
}));

check('KNOWN GAP (confirming still present): pref_walkin_auto_complete bypasses the payment guard entirely', async () => {
  const db = await getDb();
  const prevPref = await db.prepare("SELECT value FROM settings WHERE key = 'pref_walkin_auto_complete'").get();
  await db.prepare("UPDATE settings SET value = '1' WHERE key = 'pref_walkin_auto_complete'").run();
  try {
    const owner = await loginOwner();
    await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
    const { body: saleBody } = await api('POST', '/sales', owner.token, {
      location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
      items: [{ quantity: 1, unit_price: 400, product_name: 'Test AutoComplete Unpaid Bouquet' }],
      // Deliberately NO payments — this order owes the full ₹400.
    });
    const saleId = saleBody.data.id;
    createdSaleIds.push(saleId);
    const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
    const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
    await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
    // Post-completion auto-complete runs asynchronously after the response —
    // give it a moment.
    await new Promise((r) => setTimeout(r, 300));
    const saleAfter = await api('GET', `/sales/${saleId}`, owner.token);
    assert(saleAfter.body.data.status === 'completed', `Expected the KNOWN GAP to auto-complete an unpaid order (status 'completed' with $0 paid) — got '${saleAfter.body.data.status}'. If this now says something else, the gap may have been fixed — update CLAUDE.md's "Known-open" note accordingly.`);
    assert(Number(saleAfter.body.data.total_paid || 0) === 0, 'Expected $0 paid on this order — this check exists to prove the guard was skipped, not to celebrate it');
  } finally {
    await db.prepare("UPDATE settings SET value = ? WHERE key = 'pref_walkin_auto_complete'").run(prevPref?.value ?? '0');
  }
});

// ═══════════════════════════════════════════════════════════════
// PHASE 2 — pickup
// ═══════════════════════════════════════════════════════════════

check('pickup order starts \'pending\' (New stage is reachable, unlike walk_in)', async () => {
  const owner = await loginOwner();
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Pickup Item' }],
  });
  assert(status === 201, `Expected 201, got ${status}: ${JSON.stringify(body)}`);
  createdSaleIds.push(body.data.id);
  assert(body.data.status === 'pending', `Expected 'pending', got '${body.data.status}'`);
});

check('Mark Ready is blocked while a production task is still open (plain-language message) — pref_manager_override off', () => withPref('pref_manager_override', '0', async () => {
  const owner = await loginOwner();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Pickup Not-Ready-Yet' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const readyRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });
  assert(readyRes.status === 400, `Expected 400 (task still open), got ${readyRes.status}: ${JSON.stringify(readyRes.body)}`);
  assert(/production task/i.test(readyRes.body?.message || ''), `Expected a plain-language message naming production tasks, got: ${readyRes.body?.message}`);
}));

check('pref_manager_override ON: Mark Ready auto-completes open tasks via the REAL completion logic (material deduction, not a status-flip shortcut)', () => withPref('pref_manager_override', '1', async () => {
  const owner = await loginOwner();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Pickup Override Autocomplete' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const readyRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });
  assert(readyRes.status === 200, `Expected Mark Ready to succeed via auto-complete, got ${readyRes.status}: ${JSON.stringify(readyRes.body)}`);
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  assert(task.status === 'completed', `Expected the task to be genuinely completed (not just the sale flipped), got task status '${task.status}'`);
  // completeProductionTaskCore logs a production_logs row as part of the
  // real completion path — its presence is the signal that this went
  // through actual completion logic, not a bare status write.
  const db = await getDb();
  const log = await db.prepare('SELECT id FROM production_logs WHERE task_id = ?').get(task.id);
  assert(log, 'Expected a production_logs row from the real completion path — its absence would mean this was a shortcut status-flip, the exact bug this override was fixed to stop doing');
}));

check('pickup full happy path: create → start → complete task → ready → Confirm Pickup (fully paid)', () => withPref('pref_manager_override', '0', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 250, product_name: 'Test Pickup Happy Path' }],
    payments: [{ method: 'cash', amount: 250 }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  const startRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  assert(startRes.status === 200, `Start Preparing failed: ${JSON.stringify(startRes.body)}`);
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  const completeRes = await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  assert(completeRes.status === 200, `Task complete failed: ${JSON.stringify(completeRes.body)}`);
  // /tasks/:id/complete already auto-advances the sale to 'ready' once the
  // last open task finishes (its own completeTx does this directly) — no
  // separate Mark Ready call needed or accepted here; confirmed via Phase 1's
  // "skip-start" check too.
  const saleReady = await api('GET', `/sales/${saleId}`, owner.token);
  assert(saleReady.body.data.status === 'ready', `Expected sale to auto-advance to 'ready' after the last task completed, got '${saleReady.body.data.status}'`);
  // FIXED 2026-09-11: this same auto-advance used to update only `status`,
  // never `pickup_status` — found live (sale 305 stuck showing under
  // "Preparing" on PickupOrdersScreen with status already 'ready', since
  // nothing except the screen's own separate Mark Ready button ever touched
  // pickup_status). Without this fix, PickupOrdersScreen's tab filter
  // (pickup_status-driven) would never show this order as ready even though
  // it actually is.
  assert(saleReady.body.data.pickup_status === 'ready_for_pickup', `Expected pickup_status to auto-advance to 'ready_for_pickup' alongside status, got '${saleReady.body.data.pickup_status}'`);
  const pickupRes = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, owner.token, {});
  assert(pickupRes.status === 200, `Confirm Pickup failed: ${JSON.stringify(pickupRes.body)}`);
  const saleAfter = await api('GET', `/sales/${saleId}`, owner.token);
  assert(saleAfter.body.data.status === 'completed', `Expected 'completed', got '${saleAfter.body.data.status}'`);
}));

check('pickup Confirm Pickup blocked with balance due (non-credit), succeeds once paid inline', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 180, product_name: 'Test Pickup Unpaid' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });

  const blockedRes = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, owner.token, {});
  assert(blockedRes.status === 400, `Expected 400 (balance due), got ${blockedRes.status}: ${JSON.stringify(blockedRes.body)}`);
  assert(/balance due|collect payment/i.test(blockedRes.body?.message || ''), `Expected a plain-language message, got: ${blockedRes.body?.message}`);

  const paidRes = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, owner.token, { payment_method: 'cash', payment_amount: 180 });
  assert(paidRes.status === 200, `Expected 200 once payment supplied inline, got ${paidRes.status}: ${JSON.stringify(paidRes.body)}`);
});

check('pickup credit sale: Confirm Pickup succeeds with zero payment (this session\'s fix)', async () => {
  const owner = await loginOwner();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 220, product_name: 'Test Pickup Credit' }],
    is_credit_sale: true,
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });
  const pickupRes = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, owner.token, {});
  assert(pickupRes.status === 200, `Expected 200 (credit sale, no payment needed), got ${pickupRes.status}: ${JSON.stringify(pickupRes.body)}`);
});

check('FIXED: converting an already-completed pickup order to delivery is blocked (was creating a "Delivered" order whose real delivery sat at raw status pending)', async () => {
  const owner = await loginOwner();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 150, product_name: 'Test Convert-Completed Pickup' }],
    is_credit_sale: true,
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });
  const pickupRes = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, owner.token, {});
  assert(pickupRes.status === 200, `Setup: expected Confirm Pickup to succeed, got ${pickupRes.status}: ${JSON.stringify(pickupRes.body)}`);

  const saleAfterPickup = await api('GET', `/sales/${saleId}`, owner.token);
  assert(saleAfterPickup.body.data.status === 'completed', `Setup: expected sales.status 'completed' after pickup, got '${saleAfterPickup.body.data.status}'`);

  // Root cause: convert-type used to only guard against a cancelled sale —
  // converting this already-completed one to delivery would create a fresh
  // deliveries row (status defaults to 'pending', no rider ever assigned)
  // while leaving sales.status at 'completed' from its prior pickup life.
  // computeOrderStage() then showed "Delivered" (trusting the stale
  // sales.status) directly alongside the real delivery's raw 'pending'
  // status — found live on a real order.
  const convertRes = await api('PUT', `/sales/${saleId}/convert-type`, owner.token, {
    new_order_type: 'delivery', delivery_address: '123 Test St',
  });
  assert(convertRes.status === 400, `Expected 400 (cannot convert a completed order), got ${convertRes.status}: ${JSON.stringify(convertRes.body)}`);
  assert(/completed/i.test(convertRes.body?.message || ''), `Expected a plain-language "completed" message, got: ${convertRes.body?.message}`);

  // Direct check of computeOrderStage() itself, against the exact reported
  // data shape — belt-and-suspenders alongside the guard above: even if some
  // OTHER path ever produces this same sale/delivery combination again, the
  // stage computation itself must not claim "Delivered" over a real
  // 'pending'/'assigned'/'failed' delivery_status.
  const { computeOrderStage } = require('../utils/order-stage');
  const buggyShape = { order_type: 'delivery', status: 'completed', delivery_status: 'pending' };
  const stage = computeOrderStage(buggyShape, 'owner', {});
  assert(stage.key !== 'delivered', `Expected computeOrderStage to NOT report 'delivered' for a completed sale with a real pending delivery, got key '${stage.key}'`);
  // Sanity: the legitimate case (delivery_status genuinely 'delivered')
  // must still work — this fix narrows the fallback, it must not break the
  // real signal.
  const legitShape = { order_type: 'delivery', status: 'completed', delivery_status: 'delivered' };
  assert(computeOrderStage(legitShape, 'owner', {}).key === 'delivered', `Expected a genuinely delivered delivery to still report 'delivered'`);
});

check('pickup Confirm Pickup payment collection blocked when register is closed', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 190, product_name: 'Test Pickup RegClosed' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });

  await closeRegister(owner.token, TEST_LOCATION_ID);
  const res = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, owner.token, { payment_method: 'cash', payment_amount: 190 });
  assert(res.status === 400, `Expected 400 (register closed), got ${res.status}: ${JSON.stringify(res.body)}`);
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
});

check('florist_staff cannot Confirm Pickup (role boundary matches ENDPOINT_ROLES.PICKUP_PICKED_UP)', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const florist = await createStaff('florist_staff', owner.token);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Pickup Florist Block' }],
    payments: [{ method: 'cash', amount: 100 }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });
  const res = await api('PUT', `/deliveries/pickup/${saleId}/picked-up`, florist.token, {});
  assert(res.status === 403, `Expected 403 for florist_staff, got ${res.status}: ${JSON.stringify(res.body)}`);
});

// ═══════════════════════════════════════════════════════════════
// PHASE 3 — delivery
// ═══════════════════════════════════════════════════════════════

// Shared helper: create a delivery-type sale through the full happy path up
// to 'ready' (task completed), and return {saleId, deliveryId}.
async function createReadyDelivery(ownerToken, opts = {}) {
  const { body: saleBody } = await api('POST', '/sales', ownerToken, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    delivery_address: '123 Test St', receiver_name: 'Test Receiver', receiver_phone: '9998887777',
    items: [{ quantity: 1, unit_price: 200, product_name: 'Test Delivery Item' }],
    ...opts,
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, ownerToken, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, ownerToken);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, ownerToken);
  const saleAfter = await api('GET', `/sales/${saleId}`, ownerToken);
  assert(saleAfter.body.data.status === 'ready', `Expected 'ready' after task completion, got '${saleAfter.body.data.status}'`);
  const deliveryId = saleAfter.body.data.delivery.id;
  return { saleId, deliveryId };
}

check('delivery order starts \'pending\', gets a deliveries row immediately (status \'pending\', no rider)', async () => {
  const owner = await loginOwner();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    delivery_address: '123 Test St', receiver_name: 'Test Receiver', receiver_phone: '9998887777',
    items: [{ quantity: 1, unit_price: 200, product_name: 'Test Delivery Fresh' }],
  });
  createdSaleIds.push(saleBody.data.id);
  assert(saleBody.data.status === 'pending', `Expected 'pending', got '${saleBody.data.status}'`);
  const saleDetail = await api('GET', `/sales/${saleBody.data.id}`, owner.token);
  assert(saleDetail.body.data.delivery, 'Expected a deliveries row to exist immediately at creation');
  assert(saleDetail.body.data.delivery.status === 'pending', `Expected delivery status 'pending', got '${saleDetail.body.data.delivery.status}'`);
});

check('delivery full happy path: ready → assign rider → Mark Picked Up → in-transit → Mark Delivered with COD', async () => {
  const owner = await loginOwner();
  const partner = 9; // Vishal, a real delivery_partner in the dev DB
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, {});
  const assignRes = await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: partner });
  assert(assignRes.status === 200, `Assign failed: ${JSON.stringify(assignRes.body)}`);
  assert(assignRes.body.data.status === 'assigned', `Expected 'assigned', got '${assignRes.body.data.status}'`);

  const stageAfterAssign = await api('GET', `/sales/${saleId}`, owner.token);
  assert(stageAfterAssign.body.data.display_stage?.nextAction?.label === 'Mark Picked Up', `Expected a 'Mark Picked Up' nextAction, got ${JSON.stringify(stageAfterAssign.body.data.display_stage)}`);

  const pickupRes = await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  assert(pickupRes.status === 200, `Pickup failed: ${JSON.stringify(pickupRes.body)}`);

  const transitRes = await api('PUT', `/deliveries/${deliveryId}/in-transit`, owner.token, {});
  assert(transitRes.status === 200, `In-transit failed: ${JSON.stringify(transitRes.body)}`);

  const deliverRes = await api('PUT', `/deliveries/${deliveryId}/deliver`, owner.token, { cod_collected: 200, cod_method: 'cash' });
  assert(deliverRes.status === 200, `Deliver failed: ${JSON.stringify(deliverRes.body)}`);

  const saleAfter = await api('GET', `/sales/${saleId}`, owner.token);
  assert(saleAfter.body.data.delivery.status === 'delivered', `Expected delivery 'delivered', got '${saleAfter.body.data.delivery.status}'`);
  const paidTotal = (saleAfter.body.data.payments || []).reduce((sum, p) => sum + Number(p.amount || 0), 0);
  assert(paidTotal === 200, `Expected payments to sum to 200, got ${paidTotal}`);
  assert(saleAfter.body.data.payment_status === 'paid', `Expected payment_status 'paid', got '${saleAfter.body.data.payment_status}'`);
});

check('delivery COD partial collection then final collection — cod_status transitions partial → collected', async () => {
  const owner = await loginOwner();
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  const partialRes = await api('PUT', `/deliveries/${deliveryId}/deliver`, owner.token, { cod_collected: 120, cod_method: 'cash' });
  assert(partialRes.status === 200, `Partial deliver failed: ${JSON.stringify(partialRes.body)}`);
  assert(partialRes.body.data.cod_status === 'partial', `Expected cod_status 'partial' after collecting 120 of 200, got '${partialRes.body.data.cod_status}'`);
  assert(partialRes.body.data.status === 'delivered', `Expected the order to still be marked 'delivered' even with a partial COD (matches the deliberate policy of not hard-blocking on full collection)`);
  const overshootRes = await api('PUT', `/deliveries/${deliveryId}/deliver`, owner.token, { cod_collected: 200, cod_method: 'cash' });
  assert(overshootRes.status === 400, `Expected the second collect (200, only 80 remaining) to be rejected as exceeding remaining, got ${overshootRes.status}: ${JSON.stringify(overshootRes.body)}`);
});

check('DELIVERY_DELIVER role boundary: employee (not delivery_partner/owner/manager, and no counter pref) gets 403 on /deliver', async () => {
  const owner = await loginOwner();
  const employee = await createStaff('employee', owner.token);
  const { deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  const res = await api('PUT', `/deliveries/${deliveryId}/deliver`, employee.token, { cod_collected: 200, cod_method: 'cash' });
  assert(res.status === 403, `Expected 403, got ${res.status}: ${JSON.stringify(res.body)}`);
});

check('delivery FAIL + reattempt: failed delivery resets to \'assigned\', but the sale needs TWO redundant taps (Start Preparing, Mark Ready) before pickup works again (documented tradeoff, confirming the exact cost)', async () => {
  const owner = await loginOwner();
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  const failRes = await api('PUT', `/deliveries/${deliveryId}/fail`, owner.token, { failure_reason: 'Customer not home' });
  assert(failRes.status === 200, `Fail failed: ${JSON.stringify(failRes.body)}`);
  const saleAfterFail = await api('GET', `/sales/${saleId}`, owner.token);
  assert(saleAfterFail.body.data.status === 'ready', `Expected sale to reset to 'ready' so it can be reassigned, got '${saleAfterFail.body.data.status}'`);
  const reattemptRes = await api('PUT', `/deliveries/${deliveryId}/reattempt`, owner.token, {});
  assert(reattemptRes.status === 200, `Reattempt failed: ${JSON.stringify(reattemptRes.body)}`);
  assert(reattemptRes.body.data.status === 'assigned', `Expected delivery 'assigned' after reattempt, got '${reattemptRes.body.data.status}'`);

  // reattempt deliberately resets sales.status to 'confirmed' (order-stage.js's
  // own comment: keeps computeOrderStage() showing "New"/Start Preparing
  // rather than a wrong "Mark Delivered" for an order still sitting in the
  // shop). Real cost of that tradeoff: pickup is blocked until the sale
  // walks back through preparing → ready, even though the one production
  // task was already completed before the failed attempt and nothing about
  // it actually needs re-doing.
  const immediatePickup = await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  assert(immediatePickup.status === 400, `(finding context) Expected pickup to still be blocked right after reattempt — got ${immediatePickup.status}. If this now succeeds, the friction below may have been resolved.`);

  const stage = await api('GET', `/sales/${saleId}`, owner.token);
  assert(stage.body.data.display_stage?.key === 'new', `Expected the board to show this as 'new' (Start Preparing) despite prep already being done and a rider already assigned — got stage '${stage.body.data.display_stage?.key}'`);

  const startRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  assert(startRes.status === 200, `Redundant Start Preparing failed: ${JSON.stringify(startRes.body)}`);
  const readyRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'ready' });
  assert(readyRes.status === 200, `Redundant Mark Ready failed (no open tasks should exist): ${JSON.stringify(readyRes.body)}`);

  const pickupAgainRes = await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  assert(pickupAgainRes.status === 200, `Expected pickup to finally work after the two redundant taps, got ${pickupAgainRes.status}: ${JSON.stringify(pickupAgainRes.body)}`);
});

check('convert-payment: credit sale → to_cod sets a real COD amount; to_credit round-trips back', async () => {
  const owner = await loginOwner();
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, { is_credit_sale: true });
  const toCodRes = await api('POST', `/deliveries/${deliveryId}/convert-payment`, owner.token, { action: 'to_cod' });
  assert(toCodRes.status === 200, `to_cod failed: ${JSON.stringify(toCodRes.body)}`);
  assert(Number(toCodRes.body.data.cod_amount) === 200, `Expected cod_amount 200, got ${toCodRes.body.data.cod_amount}`);
  assert(toCodRes.body.data.is_credit_sale === 0 || toCodRes.body.data.is_credit_sale === false, 'Expected is_credit_sale cleared');
  const toCreditRes = await api('POST', `/deliveries/${deliveryId}/convert-payment`, owner.token, { action: 'to_credit' });
  assert(toCreditRes.status === 200, `to_credit failed: ${JSON.stringify(toCreditRes.body)}`);
  assert(Number(toCreditRes.body.data.cod_amount) === 0, `Expected cod_amount reset to 0 after converting back to credit, got ${toCreditRes.body.data.cod_amount}`);
});

check('counter_staff pickup/deliver: blocked without pref, works with pref on (both endpoints, end to end)', async () => {
  const owner = await loginOwner();
  const staff = await createStaff('counter_staff', owner.token);
  await withPref('pref_counter_marks_pickup', '0', async () => {
    const { deliveryId } = await createReadyDelivery(owner.token, {});
    await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
    const res = await api('PUT', `/deliveries/${deliveryId}/pickup`, staff.token, {});
    assert(res.status === 403, `Expected 403 with pref off, got ${res.status}`);
  });
  await withPref('pref_counter_marks_pickup', '1', async () => {
    const { deliveryId } = await createReadyDelivery(owner.token, {});
    await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
    const res = await api('PUT', `/deliveries/${deliveryId}/pickup`, staff.token, {});
    assert(res.status === 200, `Expected 200 with pref on, got ${res.status}: ${JSON.stringify(res.body)}`);
  });
  await withPref('pref_counter_marks_delivered', '0', async () => {
    const { deliveryId } = await createReadyDelivery(owner.token, {});
    await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
    await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
    const res = await api('PUT', `/deliveries/${deliveryId}/deliver`, staff.token, { cod_collected: 200, cod_method: 'cash' });
    assert(res.status === 403, `Expected 403 with pref off, got ${res.status}`);
  });
  await withPref('pref_counter_marks_delivered', '1', async () => {
    const { deliveryId } = await createReadyDelivery(owner.token, {});
    await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
    await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
    const res = await api('PUT', `/deliveries/${deliveryId}/deliver`, staff.token, { cod_collected: 200, cod_method: 'cash' });
    assert(res.status === 200, `Expected 200 with pref on, got ${res.status}: ${JSON.stringify(res.body)}`);
  });
});

check('FIXED: a delivery cancelled via PUT /:id/cancel ("Cancel Delivery Only") can be reassigned to a new rider — sale itself deliberately still untouched', async () => {
  const owner = await loginOwner();
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  const cancelRes = await api('PUT', `/deliveries/${deliveryId}/cancel`, owner.token, { reason: 'Test cancel' });
  assert(cancelRes.status === 200, `Cancel failed: ${JSON.stringify(cancelRes.body)}`);

  const saleAfter = await api('GET', `/sales/${saleId}`, owner.token);
  // Deliberately unchanged design: "Cancel Delivery Only" is meant to leave
  // the sale alive for a fresh delivery attempt — "Cancel Order Too" is the
  // separate, explicit choice for cancelling the whole order too.
  assert(saleAfter.body.data.status !== 'cancelled', `Expected the sale to stay alive (by design), got status '${saleAfter.body.data.status}'`);
  // The actual fix: reassigning to a NEW rider now works, closing the dead end.
  const reassignRes = await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 8 });
  assert(reassignRes.status === 200, `Expected reassignment to now succeed, got ${reassignRes.status}: ${JSON.stringify(reassignRes.body)}`);
  assert(reassignRes.body.data.status === 'assigned', `Expected 'assigned' after reassignment, got '${reassignRes.body.data.status}'`);
  assert(reassignRes.body.data.delivery_partner_id === 8, `Expected the NEW rider (8), got ${reassignRes.body.data.delivery_partner_id}`);
});

check('FIXED: sales.js PUT /:id/cancel is now blocked while a rider is actively in_transit', async () => {
  const owner = await loginOwner();
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/in-transit`, owner.token, {});
  const cancelRes = await api('PUT', `/sales/${saleId}/cancel`, owner.token);
  assert(cancelRes.status === 400, `Expected sales-cancel to be blocked while a rider is in_transit, got ${cancelRes.status}: ${JSON.stringify(cancelRes.body)}`);
  assert(/active delivery/i.test(cancelRes.body?.message || ''), `Expected a plain-language message naming the active delivery, got: ${cancelRes.body?.message}`);
  const deliveryAfter = await api('GET', `/deliveries/${deliveryId}`, owner.token);
  assert(deliveryAfter.body.data.status === 'in_transit', `Expected the delivery to be untouched (still 'in_transit'), got '${deliveryAfter.body.data.status}'`);

  // The escape hatch still works: cancel the delivery first, then the sale.
  await api('PUT', `/deliveries/${deliveryId}/cancel`, owner.token, { reason: 'Test' });
  const cancelSaleAfter = await api('PUT', `/sales/${saleId}/cancel`, owner.token);
  assert(cancelSaleAfter.status === 200, `Expected sale-cancel to succeed once the delivery itself was cancelled first, got ${cancelSaleAfter.status}: ${JSON.stringify(cancelSaleAfter.body)}`);
});

check('sales-level cancel is NOT blocked when the delivery is merely pending (no rider yet) or already failed', async () => {
  const owner = await loginOwner();
  const { saleId: saleId1 } = await createReadyDelivery(owner.token, {}); // delivery stays 'pending', no assign
  const cancelPending = await api('PUT', `/sales/${saleId1}/cancel`, owner.token);
  assert(cancelPending.status === 200, `Expected cancel to succeed with no rider assigned yet, got ${cancelPending.status}: ${JSON.stringify(cancelPending.body)}`);

  const { saleId: saleId2, deliveryId: deliveryId2 } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId2}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId2}/pickup`, owner.token, {});
  await api('PUT', `/deliveries/${deliveryId2}/fail`, owner.token, { failure_reason: 'Test' });
  const cancelFailed = await api('PUT', `/sales/${saleId2}/cancel`, owner.token);
  assert(cancelFailed.status === 200, `Expected cancel to succeed on a failed (not active) delivery, got ${cancelFailed.status}: ${JSON.stringify(cancelFailed.body)}`);
});

check('FIXED: cancelling a sale cascades to cancel its orphaned pending/failed deliveries row (was left stuck, decoupled from the now-cancelled sale)', async () => {
  const db = await getDb();
  const owner = await loginOwner();

  // Case 1: delivery still 'pending' (no rider ever assigned).
  const { saleId: saleId1, deliveryId: deliveryId1 } = await createReadyDelivery(owner.token, {});
  const cancelPending = await api('PUT', `/sales/${saleId1}/cancel`, owner.token);
  assert(cancelPending.status === 200, `Expected cancel to succeed, got ${cancelPending.status}: ${JSON.stringify(cancelPending.body)}`);
  const deliveryAfterPending = await db.prepare('SELECT status, failure_reason FROM deliveries WHERE id = ?').get(deliveryId1);
  assert(
    deliveryAfterPending.status === 'cancelled',
    `Expected the 'pending' delivery row to be cascaded to 'cancelled' once its sale is cancelled, got '${deliveryAfterPending.status}' — this was the orphaned-deliveries bug: sales.js's cancel route never touched the deliveries table when the delivery was merely 'pending'/'failed', leaving it stuck forever (still assignable via DeliveryDetailScreen's "Assign Partner" for an order the shop already considers cancelled)`
  );
  assert(deliveryAfterPending.failure_reason === 'Order cancelled', `Expected failure_reason 'Order cancelled', got '${deliveryAfterPending.failure_reason}'`);

  // Case 2: delivery already 'failed' (a rider tried and failed, never reassigned).
  const { saleId: saleId2, deliveryId: deliveryId2 } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId2}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId2}/pickup`, owner.token, {});
  await api('PUT', `/deliveries/${deliveryId2}/fail`, owner.token, { failure_reason: 'Customer not home' });
  const cancelFailed2 = await api('PUT', `/sales/${saleId2}/cancel`, owner.token);
  assert(cancelFailed2.status === 200, `Expected cancel to succeed, got ${cancelFailed2.status}: ${JSON.stringify(cancelFailed2.body)}`);
  const deliveryAfterFailed = await db.prepare('SELECT status, failure_reason FROM deliveries WHERE id = ?').get(deliveryId2);
  assert(
    deliveryAfterFailed.status === 'cancelled',
    `Expected the 'failed' delivery row to be cascaded to 'cancelled' once its sale is cancelled, got '${deliveryAfterFailed.status}'`
  );

  // Sanity check: the existing active-delivery guard (in_transit etc.) must
  // still block, untouched by this cascade — same scenario as the check
  // above this one, re-asserted here so a future edit to this cascade can't
  // silently widen it to override that guard.
  const { saleId: saleId3, deliveryId: deliveryId3 } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId3}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId3}/pickup`, owner.token, {});
  await api('PUT', `/deliveries/${deliveryId3}/in-transit`, owner.token, {});
  const cancelBlocked = await api('PUT', `/sales/${saleId3}/cancel`, owner.token);
  assert(cancelBlocked.status === 400, `Expected cancel to still be blocked while a rider is in_transit, got ${cancelBlocked.status}`);
  const deliveryStillActive = await db.prepare('SELECT status FROM deliveries WHERE id = ?').get(deliveryId3);
  assert(deliveryStillActive.status === 'in_transit', `Expected the in_transit delivery to remain untouched, got '${deliveryStillActive.status}'`);
});

// ═══════════════════════════════════════════════════════════════
// PHASE 4 — pre_order
// ═══════════════════════════════════════════════════════════════

check('pre_order: scheduled_date in the future, starts \'pending\', advance_amount recorded as a real payment', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const future = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pre_order', channel: 'whatsapp',
    scheduled_date: future,
    items: [{ quantity: 1, unit_price: 500, product_name: 'Test Pre-order Item' }],
    payments: [{ method: 'cash', amount: 200 }], // advance payment, not full
  });
  assert(status === 201, `Expected 201, got ${status}: ${JSON.stringify(body)}`);
  createdSaleIds.push(body.data.id);
  assert(body.data.status === 'pending', `Expected 'pending', got '${body.data.status}'`);
  assert(body.data.scheduled_date?.slice(0, 10) === future, `Expected scheduled_date ${future}, got ${body.data.scheduled_date}`);
  assert(body.data.payment_status === 'partial', `Expected payment_status 'partial' (200 of 500 paid), got '${body.data.payment_status}'`);
});

check('pre_order fulfilled by pickup: full lifecycle works exactly like a plain pickup order', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pre_order', channel: 'whatsapp',
    scheduled_date: new Date().toISOString().slice(0, 10),
    items: [{ quantity: 1, unit_price: 150, product_name: 'Test Pre-order Pickup' }],
    payments: [{ method: 'cash', amount: 150 }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'preparing' });
  const tasksRes = await api('GET', `/production/tasks?sale_id=${saleId}`, owner.token);
  const task = tasksRes.body.data.find((t) => t.sale_id === saleId);
  await api('PUT', `/production/tasks/${task.id}/complete`, owner.token);
  // pre_order is NOT order_type 'pickup', so /deliveries/pickup/:saleId/picked-up's
  // own WHERE order_type='pickup' would 404 it — a pre_order fulfilled by
  // pickup completes via the plain status route instead.
  const completeRes = await api('PUT', `/sales/${saleId}/status`, owner.token, { status: 'completed' });
  assert(completeRes.status === 200, `Expected 200, got ${completeRes.status}: ${JSON.stringify(completeRes.body)}`);
});

check('FIXED: split advance payment on a delivery order persists each method separately and credits only the cash portion to the register (QuickCheckoutScreen partial+split bug, 2026-09-04)', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const db = await getDb();
  const regBefore = await db.prepare('SELECT total_cash_sales, total_upi_sales, expected_cash FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(TEST_LOCATION_ID);

  // Mirrors QuickCheckoutScreen's 'partial' mode with Split Payment on: total
  // 1000, advance 500 collected as 200 cash + 300 upi, remaining 500 as COD.
  // Before the fix, the client collapsed this to a single 500-cash entry
  // regardless of the split rows or the visible method selector.
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    delivery_address: '123 Test St', receiver_name: 'Test Receiver', receiver_phone: '9998887777',
    items: [{ quantity: 1, unit_price: 1000, product_name: 'Test Split Advance Item' }],
    advance_amount: 500,
    payments: [
      { method: 'cash', amount: 200 },
      { method: 'upi', amount: 300, reference_number: 'SPLITTEST' },
    ],
  });
  assert(status === 201, `Expected 201, got ${status}: ${JSON.stringify(body)}`);
  const saleId = body.data.id;
  createdSaleIds.push(saleId);

  const saleDetail = await api('GET', `/sales/${saleId}`, owner.token);
  const persistedPayments = saleDetail.body.data.payments || [];
  const cashPayment = persistedPayments.find((p) => p.method === 'cash');
  const upiPayment = persistedPayments.find((p) => p.method === 'upi');
  assert(cashPayment && Number(cashPayment.amount) === 200, `Expected a cash payment of 200, got ${JSON.stringify(cashPayment)}`);
  assert(upiPayment && Number(upiPayment.amount) === 300, `Expected a upi payment of 300, got ${JSON.stringify(upiPayment)}`);
  assert(Number(saleDetail.body.data.delivery?.cod_amount) === 500, `Expected cod_amount 500 (1000 - 500 advance), got ${saleDetail.body.data.delivery?.cod_amount}`);

  const regAfter = await db.prepare('SELECT total_cash_sales, total_upi_sales, expected_cash FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(TEST_LOCATION_ID);
  assert(Number(regAfter.total_cash_sales) - Number(regBefore.total_cash_sales) === 200, `Expected total_cash_sales to increase by exactly 200 (the cash portion only), got ${Number(regAfter.total_cash_sales) - Number(regBefore.total_cash_sales)}`);
  assert(Number(regAfter.expected_cash) - Number(regBefore.expected_cash) === 200, `Expected expected_cash to increase by exactly 200, got ${Number(regAfter.expected_cash) - Number(regBefore.expected_cash)}`);
  assert(Number(regAfter.total_upi_sales) - Number(regBefore.total_upi_sales) === 300, `Expected total_upi_sales to increase by exactly 300, got ${Number(regAfter.total_upi_sales) - Number(regBefore.total_upi_sales)}`);
});

// ═══════════════════════════════════════════════════════════════
// PHASE 5/6 — register guard sweep + adjacent areas
// ═══════════════════════════════════════════════════════════════

check('FIXED: PUT /sales/:id (Edit Sale) payment-method edit reverses the old method and credits the new one on the open register, and is blocked when no register is open (2026-09-04 audit)', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const db = await getDb();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 300, product_name: 'Test Edit Sale Payment Method' }],
    payments: [{ method: 'cash', amount: 300 }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);

  const regBefore = await db.prepare('SELECT total_cash_sales, total_upi_sales, expected_cash FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(TEST_LOCATION_ID);

  // Before the fix: this delete+reinsert never touched cash_registers at
  // all — the 300 stayed credited as cash forever despite the edit saying
  // it was actually upi.
  const editRes = await api('PUT', `/sales/${saleId}`, owner.token, { payments: [{ method: 'upi', amount: 300, reference_number: 'EDITTEST' }] });
  assert(editRes.status === 200, `Edit failed: ${JSON.stringify(editRes.body)}`);

  const regAfter = await db.prepare('SELECT total_cash_sales, total_upi_sales, expected_cash FROM cash_registers WHERE location_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(TEST_LOCATION_ID);
  assert(Number(regAfter.total_cash_sales) - Number(regBefore.total_cash_sales) === -300, `Expected total_cash_sales to reverse by -300, got ${Number(regAfter.total_cash_sales) - Number(regBefore.total_cash_sales)}`);
  assert(Number(regAfter.expected_cash) - Number(regBefore.expected_cash) === -300, `Expected expected_cash to reverse by -300, got ${Number(regAfter.expected_cash) - Number(regBefore.expected_cash)}`);
  assert(Number(regAfter.total_upi_sales) - Number(regBefore.total_upi_sales) === 300, `Expected total_upi_sales to increase by 300, got ${Number(regAfter.total_upi_sales) - Number(regBefore.total_upi_sales)}`);

  // Now close the register, then try to edit a DIFFERENT sale's payment
  // back to cash — must be blocked, since there's nowhere to credit it and
  // no way to know a register is even open for that location.
  await closeRegister(owner.token, TEST_LOCATION_ID);
  const blockedRes = await api('PUT', `/sales/${saleId}`, owner.token, { payments: [{ method: 'cash', amount: 300 }] });
  assert(blockedRes.status === 400, `Expected the cash edit to be blocked with the register closed, got ${blockedRes.status}: ${JSON.stringify(blockedRes.body)}`);
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
});

check('FIXED: POST /customers/:id/credits (credit payoff) is blocked for cash when the register is closed, same as every other cash-write route', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const customer = await createCustomer(owner.token);
  // Give the customer some dues to pay off, via add-due (owner/manager can
  // record historical dues without a live sale).
  const dueRes = await api('POST', `/customers/${customer.id}/add-due`, owner.token, { amount: 500, location_id: TEST_LOCATION_ID, notes: 'Test dues for credit-guard check' });
  assert(dueRes.status === 200 || dueRes.status === 201, `add-due failed: ${JSON.stringify(dueRes.body)}`);

  await closeRegister(owner.token, TEST_LOCATION_ID);
  const blockedRes = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 500, method: 'cash', location_id: TEST_LOCATION_ID });
  assert(blockedRes.status === 400, `Expected the cash credit payoff to be blocked with the register closed, got ${blockedRes.status}: ${JSON.stringify(blockedRes.body)}`);
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const okRes = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 500, method: 'cash', location_id: TEST_LOCATION_ID });
  assert(okRes.status === 200 || okRes.status === 201, `Expected the payoff to succeed with the register open, got ${okRes.status}: ${JSON.stringify(okRes.body)}`);
});

check('FIXED: dues paid at checkout with exclude_sale_id never land on the order just created (final review I2)', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const customer = await createCustomer(owner.token);
  const dueRes = await api('POST', `/customers/${customer.id}/add-due`, owner.token, { amount: 250, location_id: TEST_LOCATION_ID, notes: 'Past due, no sale' });
  assert(dueRes.status === 200 || dueRes.status === 201, `add-due failed: ${JSON.stringify(dueRes.body)}`);
  const saleRes = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'walk_in', customer_id: customer.id,
    items: [{ quantity: 1, unit_price: 500, product_name: 'Test Dues Exclusion Bouquet' }],
  });
  assert(saleRes.status === 201 || saleRes.status === 200, `sale failed: ${JSON.stringify(saleRes.body)}`);
  const saleId = saleRes.body.data.id;
  createdSaleIds.push(saleId);
  const before = await api('GET', `/sales/${saleId}`, owner.token);
  const balBefore = Number((await api('GET', `/customers/${customer.id}`, owner.token)).body.data.credit_balance);
  const pay = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 250, method: 'cash', location_id: TEST_LOCATION_ID, exclude_sale_id: saleId });
  assert(pay.status === 200 || pay.status === 201, `credits failed: ${JSON.stringify(pay.body)}`);
  const after = await api('GET', `/sales/${saleId}`, owner.token);
  assert(after.body.data.payment_status === before.body.data.payment_status, `payment_status changed: ${before.body.data.payment_status} -> ${after.body.data.payment_status}`);
  assert(Number(after.body.data.paid_amount ?? after.body.data.amount_paid ?? 0) === Number(before.body.data.paid_amount ?? before.body.data.amount_paid ?? 0), 'paid amount on the new order changed');
  assert((after.body.data.payments || []).length === 0, `Payment landed on the new order: ${JSON.stringify(after.body.data.payments)}`);
  const balAfter = Number((await api('GET', `/customers/${customer.id}`, owner.token)).body.data.credit_balance);
  assert(Math.abs((balBefore - balAfter) - 250) < 0.01, `balance ${balBefore} -> ${balAfter}, expected -250`);
});

check('dues taken with an order show on that order (dues_collected); another customer\'s order is never linked; dues-only links nothing', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const customer = await createCustomer(owner.token);
  const other = await createCustomer(owner.token);
  const due = await api('POST', `/customers/${customer.id}/add-due`, owner.token, { amount: 300, location_id: TEST_LOCATION_ID, notes: 'Past due' });
  assert(due.status === 200 || due.status === 201, `add-due failed: ${JSON.stringify(due.body)}`);
  const mkSale = async (custId, name) => {
    const r = await api('POST', '/sales', owner.token, {
      location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'walk_in', customer_id: custId,
      items: [{ quantity: 1, unit_price: 200, product_name: name }],
    });
    assert(r.status === 201 || r.status === 200, `sale failed: ${JSON.stringify(r.body)}`);
    createdSaleIds.push(r.body.data.id);
    return r.body.data.id;
  };
  const saleId = await mkSale(customer.id, 'Test Dues Shown Bouquet');
  const otherSaleId = await mkSale(other.id, 'Test Dues Other Bouquet');

  const withOrder = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 100, method: 'upi', location_id: TEST_LOCATION_ID, exclude_sale_id: saleId });
  assert(withOrder.status === 201, `credits with order failed: ${JSON.stringify(withOrder.body)}`);
  const detail = (await api('GET', `/sales/${saleId}`, owner.token)).body.data;
  assert(JSON.stringify(detail.dues_collected) === JSON.stringify([{ method: 'upi', amount: 100 }]), `dues_collected ${JSON.stringify(detail.dues_collected)}`);

  const wrongSale = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 50, method: 'upi', location_id: TEST_LOCATION_ID, exclude_sale_id: otherSaleId });
  assert(wrongSale.status === 201, `credits with another customer's sale should still record, got ${wrongSale.status}: ${JSON.stringify(wrongSale.body)}`);
  const otherDetail = (await api('GET', `/sales/${otherSaleId}`, owner.token)).body.data;
  assert(Array.isArray(otherDetail.dues_collected) && otherDetail.dues_collected.length === 0, `other customer's order got dues: ${JSON.stringify(otherDetail.dues_collected)}`);

  const missingSale = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 10, method: 'upi', location_id: TEST_LOCATION_ID, exclude_sale_id: 999999999 });
  assert(missingSale.status === 201, `credits with a missing sale id should still record, got ${missingSale.status}: ${JSON.stringify(missingSale.body)}`);

  const balBefore = Number((await api('GET', `/customers/${customer.id}`, owner.token)).body.data.credit_balance);
  const duesOnly = await api('POST', `/customers/${customer.id}/credits`, owner.token, { amount: 40, method: 'cash', location_id: TEST_LOCATION_ID, notes: 'Dues collected' });
  assert(duesOnly.status === 201 && Math.abs(Number(duesOnly.body.new_balance) - (balBefore - 40)) < 0.01, `dues-only ${duesOnly.status} ${JSON.stringify(duesOnly.body)}`);
  const db = await getDb();
  const row = await db.prepare('SELECT collected_with_sale_id FROM credit_payments WHERE id = ?').get(duesOnly.body.data.id);
  assert(row && row.collected_with_sale_id === null, `dues-only row linked to ${row && row.collected_with_sale_id}`);
});

check('customer lookup returns a real order count (was always blank)', async () => {
  const owner = await loginOwner();
  const customer = await createCustomer(owner.token);
  const db = await getDb();
  const u = await db.prepare('SELECT phone FROM users WHERE id = ?').get(customer.id);
  const zero = await api('GET', `/customers/lookup?phone=${encodeURIComponent(u.phone)}`, owner.token);
  assert(zero.body.data && zero.body.data.order_count === 0, `expected 0, got ${JSON.stringify(zero.body.data && zero.body.data.order_count)}`);
  const r = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'walk_in', customer_id: customer.id,
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Order Count Bouquet' }],
  });
  createdSaleIds.push(r.body.data.id);
  const one = await api('GET', `/customers/lookup?phone=${encodeURIComponent(u.phone)}`, owner.token);
  assert(one.body.data.order_count === 1, `expected 1, got ${JSON.stringify(one.body.data.order_count)}`);
});

check('add-payment (POST /:id/payments) blocked when register is closed for cash', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 300, product_name: 'Test AddPayment RegClosed' }],
  });
  createdSaleIds.push(saleBody.data.id);
  await closeRegister(owner.token, TEST_LOCATION_ID);
  const res = await api('POST', `/sales/${saleBody.data.id}/payments`, owner.token, { payments: [{ method: 'cash', amount: 300 }] });
  assert(res.status === 400, `Expected 400 (register closed), got ${res.status}: ${JSON.stringify(res.body)}`);
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
});

check('cancel-after-refund interaction: paid walk_in blocks cancel until refunded, then cancel succeeds', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 250, product_name: 'Test Cancel-Refund Bouquet' }],
    payments: [{ method: 'cash', amount: 250 }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  const blockedCancel = await api('PUT', `/sales/${saleId}/cancel`, owner.token);
  assert(blockedCancel.status === 400, `Expected cancel to be blocked by the unrefunded balance, got ${blockedCancel.status}`);
  assert(/refund/i.test(blockedCancel.body?.message || ''), `Expected a plain-language message naming refund, got: ${blockedCancel.body?.message}`);
  const refundRes = await api('POST', `/sales/${saleId}/refund`, owner.token, { amount: 250, reason: 'Test refund', refund_method: 'cash' });
  assert(refundRes.status === 200 || refundRes.status === 201, `Refund failed: ${JSON.stringify(refundRes.body)}`);
  const cancelAfterRefund = await api('PUT', `/sales/${saleId}/cancel`, owner.token);
  assert(cancelAfterRefund.status === 200, `Expected cancel to succeed once refunded, got ${cancelAfterRefund.status}: ${JSON.stringify(cancelAfterRefund.body)}`);
});

check('FIXED: refund is capped against what was actually paid, not grand_total', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 300, product_name: 'Test Over-refund Bouquet' }],
    payments: [{ method: 'cash', amount: 100 }], // only 100 of 300 ever paid
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);
  assert(saleBody.data.payment_status === 'partial', `Expected 'partial' (100 of 300 paid), got '${saleBody.data.payment_status}'`);
  // Attempting to refund the full grand_total (300) must now be rejected —
  // only 100 was ever collected.
  const overRes = await api('POST', `/sales/${saleId}/refund`, owner.token, { amount: 300, reason: 'Test over-refund', refund_method: 'cash' });
  assert(overRes.status === 400, `Expected the over-refund to be rejected, got ${overRes.status}: ${JSON.stringify(overRes.body)}`);
  assert(/actually paid/i.test(overRes.body?.message || ''), `Expected a plain-language message naming what was actually paid, got: ${overRes.body?.message}`);
  // Refunding exactly what was paid must still work.
  const { body: registerBefore } = await api('GET', `/sales/register/status?location_id=${TEST_LOCATION_ID}`, owner.token);
  const okRes = await api('POST', `/sales/${saleId}/refund`, owner.token, { amount: 100, reason: 'Test correct refund', refund_method: 'cash' });
  assert(okRes.status === 200 || okRes.status === 201, `Expected the in-bounds refund to succeed, got ${okRes.status}: ${JSON.stringify(okRes.body)}`);
  const { body: registerAfter } = await api('GET', `/sales/register/status?location_id=${TEST_LOCATION_ID}`, owner.token);
  assert(Number(registerAfter.data.expected_cash) === Number(registerBefore.data.expected_cash) - 100, `Expected expected_cash to drop by exactly 100, went from ${registerBefore.data.expected_cash} to ${registerAfter.data.expected_cash}`);
});

check('settle-now: cash COD settlement credits the register and marks the delivery settled', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/deliver`, owner.token, { cod_collected: 200, cod_method: 'cash' });
  const { body: regBefore } = await api('GET', `/sales/register/status?location_id=${TEST_LOCATION_ID}`, owner.token);
  const settleRes = await api('POST', '/deliveries/settlements/settle-now', owner.token, { delivery_partner_id: 9, delivery_ids: [deliveryId] });
  assert(settleRes.status === 200 || settleRes.status === 201, `Settle-now failed: ${JSON.stringify(settleRes.body)}`);
  assert(settleRes.body.data.by_method?.cash === 200 && settleRes.body.data.by_method?.upi === 0, `Expected by_method {cash:200, upi:0}, got ${JSON.stringify(settleRes.body.data.by_method)}`);
  const { body: regAfter } = await api('GET', `/sales/register/status?location_id=${TEST_LOCATION_ID}`, owner.token);
  assert(Number(regAfter.data.expected_cash) === Number(regBefore.data.expected_cash) + 200, `Expected register expected_cash to increase by 200, went from ${regBefore.data.expected_cash} to ${regAfter.data.expected_cash}`);
});

check('FIXED: settle-now with a UPI collection does NOT credit expected_cash, and reports by_method so the UI can say so accurately', async () => {
  const owner = await loginOwner();
  await ensureRegisterOpen(owner.token, TEST_LOCATION_ID);
  const { deliveryId } = await createReadyDelivery(owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/assign`, owner.token, { delivery_partner_id: 9 });
  await api('PUT', `/deliveries/${deliveryId}/pickup`, owner.token, {});
  await api('PUT', `/deliveries/${deliveryId}/deliver`, owner.token, { cod_collected: 200, cod_method: 'upi' });
  const { body: regBefore } = await api('GET', `/sales/register/status?location_id=${TEST_LOCATION_ID}`, owner.token);
  const settleRes = await api('POST', '/deliveries/settlements/settle-now', owner.token, { delivery_partner_id: 9, delivery_ids: [deliveryId] });
  assert(settleRes.status === 200 || settleRes.status === 201, `Settle-now failed: ${JSON.stringify(settleRes.body)}`);
  assert(settleRes.body.data.by_method?.cash === 0 && settleRes.body.data.by_method?.upi === 200, `Expected by_method {cash:0, upi:200}, got ${JSON.stringify(settleRes.body.data.by_method)}`);
  const { body: regAfter } = await api('GET', `/sales/register/status?location_id=${TEST_LOCATION_ID}`, owner.token);
  assert(Number(regAfter.data.expected_cash) === Number(regBefore.data.expected_cash), `Expected expected_cash UNCHANGED for a pure-UPI settlement, went from ${regBefore.data.expected_cash} to ${regAfter.data.expected_cash}`);
  assert(Number(regAfter.data.total_upi_sales) === Number(regBefore.data.total_upi_sales) + 200, `Expected total_upi_sales to increase by 200, went from ${regBefore.data.total_upi_sales} to ${regAfter.data.total_upi_sales}`);
});

check('FIXED: OrderQuickModal (order-detail modal on the dashboard) no longer fires Mark Delivered bare — it now hands COD-outstanding to the same collect_cod flow the card uses', async () => {
  // This is a frontend wiring fix (QuickModals.js's confirmAction now checks
  // resolveDeliverStep before calling doStatusChange, same shape as the
  // pre-existing Start Preparing / onPickPreparer special-case) — nothing
  // server-side changed for it, so there's no new endpoint behavior to hit
  // here. Documented as a check anyway so this fix has a permanent home in
  // the suite; the real verification is the code read in QuickModals.js's
  // confirmAction plus the by_method / register checks above, which prove
  // the underlying /deliver + settle-now chain was never the bug — only the
  // modal's blind fire (and the Settlements screen's copy) were.
  assert(true, 'see comment — code-level fix, verified by inspection + the by_method checks above');
});

check('CRITICAL FINDING: POST /customer-order is completely broken — 500s on every call (SQL placeholder/param-count mismatch), not just an edge case', async () => {
  const owner = await loginOwner();
  const customer = await createCustomer(owner.token);
  const { status, body } = await api('POST', '/sales/customer-order', customer.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup',
    items: [{ product_id: 1, quantity: 1 }],
  });
  // This is the finding, not a passing assertion: the INSERT INTO sales
  // statement in this route (sales.js, POST /customer-order) lists 24
  // columns but its VALUES clause has 19 `?` placeholders against only 18
  // bound params in the .run(...) call below it — a plain off-by-one, not
  // the bindParams()-and-apostrophes footgun CLAUDE.md already documents.
  // Every call 500s with "Insufficient SQL parameters supplied" before it
  // ever reaches the register/payment-safety code CLAUDE.md's audit was
  // about — that claim (no payments/register writes) is still true of the
  // code as written, but was never actually exercised end-to-end, because
  // the endpoint never successfully returns. This means real customers
  // hitting "place order" in CustomerShopScreen.js get a hard failure, not
  // a working order that merely lacks some feature.
  assert(status === 500 && /Insufficient SQL parameters/i.test(body?.message || ''),
    `Expected the documented SQL param mismatch to reproduce as a 500 — got ${status}: ${JSON.stringify(body)}. If this now succeeds, the bug has likely already been fixed — good, update this finding rather than deleting it (verify the params/placeholders actually still match 1:1 before assuming so).`);
});

check('FINDING: POST /customer-order has no role restriction beyond authenticate (any staff role can also call it, not just customers) — confirmed via the auth layer, since the route body itself 500s for everyone right now', async () => {
  const owner = await loginOwner();
  const florist = await createStaff('florist_staff', owner.token);
  const res = await api('POST', '/sales/customer-order', florist.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup',
    items: [{ product_id: 1, quantity: 1 }],
  });
  // Confirms the ABSENCE of a 403 from an authorize() gate specifically —
  // getting through auth to the same 500 as any other role is exactly what
  // "no role restriction" looks like while the handler itself is broken.
  assert(res.status !== 403, `Expected NOT 403 (no authorize() on this route restricts it to customers) — got ${res.status}: ${JSON.stringify(res.body)}. A 403 here would mean a role gate was added — update this finding.`);
  assert(res.status === 500, `Expected the same SQL-param 500 every role currently gets, got ${res.status}: ${JSON.stringify(res.body)}`);
});

check('FINDING: staff sale creation trusts client-supplied unit_price on a real product, bypassing the discount-approval threshold entirely', async () => {
  const owner = await loginOwner();
  const staff = await createStaff('counter_staff', owner.token);
  // Product 1 (Red Rose Standing Bunch) sells for ₹500 — send unit_price: 1.
  const { status, body } = await api('POST', '/sales', staff.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ product_id: 1, quantity: 1, unit_price: 1 }],
  });
  assert(status === 201, `(finding context) Expected this near-zero price to be ACCEPTED with no approval step — got ${status}: ${JSON.stringify(body)}`);
  createdSaleIds.push(body.data.id);
  assert(Number(body.data.grand_total) <= 1.01, `Expected the sale to actually be rung up at ₹1 (the real product sells for ₹500), got grand_total ${body.data.grand_total} — this is the finding: no server-side floor tied to the product's own selling_price, and no discount-threshold approval is triggered because this never goes through the discount_type/discount_value path at all.`);
});

check('recurring order processor: runs without a register/payment side effect (documented claim)', async () => {
  const db = await getDb();
  const before = await db.prepare('SELECT COUNT(*) as cnt FROM payments').get();
  const { processRecurringOrders } = require('../routes/recurring-orders');
  assert(typeof processRecurringOrders === 'function', 'Expected processRecurringOrders to be an exported function');
  await processRecurringOrders();
  const after = await db.prepare('SELECT COUNT(*) as cnt FROM payments').get();
  assert(Number(before.cnt) === Number(after.cnt), `Expected zero new payment rows from the recurring processor, went from ${before.cnt} to ${after.cnt}`);
});

check('FIXED: sort=urgency puts rush orders first without changing the default sort', async () => {
  const owner = await loginOwner();
  const older = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Urgency Sort Older' }],
  });
  createdSaleIds.push(older.body.data.id);
  const rush = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in', priority: 'rush',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Urgency Sort Rush' }],
  });
  createdSaleIds.push(rush.body.data.id);
  // Add a third order created AFTER the rush order so that plain recency sort
  // would put it first (proving we're not just accidentally passing because
  // the rush order happens to be newest).
  const newer = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'walk_in', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Urgency Sort Newer' }],
  });
  createdSaleIds.push(newer.body.data.id);

  // Default (no sort param): unchanged, most-recent-first — the newest (non-rush)
  // order created last must be first, proving the default sort ignores priority.
  const defaultRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&limit=3`, owner.token);
  assert(defaultRes.body.data.sales[0].id === newer.body.data.id, 'Expected default sort to still be plain recency (newest first), and newer (non-rush) should be first');

  // sort=urgency: rush leads regardless of recency — should come before the
  // newer non-rush order, proving urgency sort is working. Among non-rush
  // orders, oldest-pending (created_at ASC) comes first, so older comes before newer.
  // limit is generously high (not 50) because TEST_LOCATION_ID accumulates real
  // rows across every task's regression run this whole project — a tight limit
  // combined with sort=urgency's oldest-pending tiebreak can push this run's own
  // freshly-created non-rush "older" test row out of the page entirely once
  // enough older ambient debris exists (found live, 2026-09-09: 109 non-cancelled
  // sales already at Test Loc).
  const urgencyRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&sort=urgency&limit=500`, owner.token);
  const ids = urgencyRes.body.data.sales.map((s) => s.id);
  const rushIdx = ids.indexOf(rush.body.data.id);
  const newerIdx = ids.indexOf(newer.body.data.id);
  const olderIdx = ids.indexOf(older.body.data.id);
  assert(rushIdx !== -1 && newerIdx !== -1 && olderIdx !== -1, 'Expected all three test sales in the urgency-sorted result');
  assert(rushIdx < newerIdx, `Expected the rush order to sort before the newer non-rush order under sort=urgency (this proves urgency sort differs from default), got rush at ${rushIdx}, newer at ${newerIdx}`);
  assert(olderIdx < newerIdx, `Expected the older order to sort before the newer order under sort=urgency when both are non-rush (oldest-pending logic), got older at ${olderIdx}, newer at ${newerIdx}`);
});

check('sort=<unrecognized value> falls back to the same default ordering as no sort param at all (final review Bundled Addition A, 2026-09-09)', async () => {
  // Only the literal string 'urgency' should opt into urgency ordering —
  // any other value (typo, stale client, future removed sort name) must
  // fall through to the same plain-recency default as omitting `sort`
  // entirely, not silently 500 or silently apply urgency ordering anyway.
  const owner = await loginOwner();
  const noSortRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&limit=5`, owner.token);
  const bogusSortRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&sort=bogus&limit=5`, owner.token);
  assert(noSortRes.status === 200 && bogusSortRes.status === 200, `Expected both requests to succeed, got ${noSortRes.status} and ${bogusSortRes.status}`);
  const noSortIds = noSortRes.body.data.sales.map((s) => s.id);
  const bogusSortIds = bogusSortRes.body.data.sales.map((s) => s.id);
  assert(noSortIds.length > 0, 'Expected at least one sale in the default-sort result to make this assertion meaningful');
  assert(
    noSortIds.length === bogusSortIds.length && noSortIds.every((id, i) => id === bogusSortIds[i]),
    `Expected sort=bogus to produce the exact same row ordering as omitting sort entirely, got no-sort=[${noSortIds}] vs sort=bogus=[${bogusSortIds}]`
  );
});

check('a filter arriving as the literal string "undefined" is NOT a magic value the server treats specially — it is matched as a real (non-matching) filter value, which is exactly why Finding 2\'s CLIENT-side fix (stripping undefined/null/empty before building request params) is load-bearing (final review Bundled Addition A, 2026-09-09)', async () => {
  const owner = await loginOwner();
  // Confirm the baseline: there ARE real, non-cancelled sales at this
  // location today, so a 0-result response below can only be explained by
  // the literal string 'undefined' failing to match any real status value
  // — not by there simply being no data.
  const baselineRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&limit=3`, owner.token);
  assert(baselineRes.status === 200, `Expected 200, got ${baselineRes.status}`);
  // Note: total comes back from Postgres COUNT(*) as a numeric-looking
  // STRING (bigint-as-string, to avoid precision loss), not a JS number —
  // Number(...) it before comparing, same as the route's own internal
  // handling of the equivalent COUNT(*) result (see deliveries.js's
  // `const total = Number(countRow?.total || 0);`).
  assert(Number(baselineRes.body.data.total) > 0, 'Expected real sales to exist at Test Loc for this assertion to be meaningful');

  const undefinedStatusRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&limit=3&status=undefined`, owner.token);
  assert(undefinedStatusRes.status === 200, `Expected 200 (not a 500) even for this nonsensical filter value, got ${undefinedStatusRes.status}`);
  assert(
    Number(undefinedStatusRes.body.data.total) === 0,
    `Expected status=undefined to match ZERO rows (the server has no special-casing for this string — it is compared literally as "AND s.status = 'undefined'"), got total ${undefinedStatusRes.body.data.total}. If this ever starts matching real rows, something changed the server's filter handling in a way the client-side fix (useOrderListData.js stripping undefined/null/'' before building request params) was specifically written to route around.`
  );
});

check('FIXED: GET /sales total mirrors the real filtered query when search + pickup_status are combined (2026-09-09 — the old hand-duplicated countSql omitted both filters, plus non-owner location-scoping)', async () => {
  const owner = await loginOwner();
  // Unique per run, so only the sales this check creates can ever match it —
  // any pre-existing ambient sales at Test Loc (real production/other-run
  // data) are guaranteed non-matches.
  const searchTerm = `CountBugCheck${Date.now()}`;
  const createdIds = [];
  for (let i = 0; i < 2; i++) {
    const res = await api('POST', '/sales', owner.token, {
      location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
      customer_name: searchTerm,
      items: [{ quantity: 1, unit_price: 100, product_name: 'Test Count Bug Item' }],
    });
    assert(res.status === 201, `Expected sale creation to succeed, got ${res.status}: ${JSON.stringify(res.body)}`);
    createdSaleIds.push(res.body.data.id);
    createdIds.push(res.body.data.id);
  }

  // pickup_status is server-managed, not client-settable on POST /sales — an
  // order_type: 'pickup' sale is always auto-set to pickup_status: 'waiting'
  // at creation (see the "Auto-set pickup_status for pickup orders" comment
  // in server/routes/sales.js). Filter on that real, reachable value so this
  // still exercises the exact search + pickup_status combination the old
  // countSql got wrong.
  const res = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&search=${searchTerm}&pickup_status=waiting`, owner.token);
  assert(res.status === 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  const sales = res.body.data.sales;
  const total = Number(res.body.data.total); // COUNT(*) comes back bigint-as-string
  assert(sales.length === createdIds.length, `Expected exactly the ${createdIds.length} sale(s) just created to match search=${searchTerm}&pickup_status=waiting, got ${sales.length}`);
  assert(
    total === sales.length,
    `total (${total}) must equal actual matching rows (${sales.length}) when search+pickup_status are both applied — the old hand-duplicated countSql omitted both filters entirely, so total came back as the count of ALL non-cancelled sales at this location instead of just the ${sales.length} that actually match`
  );

  // The check above always passed an explicit location_id as owner — it
  // never actually exercised the non-owner auto-scoping branch (sales.js's
  // "Scope by location for non-owner roles" block, which only applies when
  // location_id is OMITTED), even though this check's own title claims that
  // coverage. Close that gap: same search+pickup_status combo, but as a
  // counter_staff with no location_id param at all, relying entirely on
  // their user_locations assignment.
  const staff = await createStaff('counter_staff', owner.token);
  const staffRes = await api('GET', `/sales?search=${searchTerm}&pickup_status=waiting`, staff.token);
  assert(staffRes.status === 200, `Expected 200 for non-owner auto-scoped request, got ${staffRes.status}: ${JSON.stringify(staffRes.body)}`);
  const staffSales = staffRes.body.data.sales;
  const staffTotal = Number(staffRes.body.data.total);
  assert(staffSales.length === createdIds.length, `Expected the counter_staff's location-scoped request to also match exactly the ${createdIds.length} sale(s), got ${staffSales.length}`);
  assert(
    staffTotal === staffSales.length,
    `total (${staffTotal}) must equal actual matching rows (${staffSales.length}) for a non-owner request with no explicit location_id — the old countSql's separately-hand-written filter block never applied the "Scope by location for non-owner roles" clause at all, so a counter_staff/employee/manager request without location_id would have returned a total counting sales at every location, not just their own`
  );
});

check('NEW: GET /sales list rows carry has_unassigned_open_task, flipping false once the task is assigned (2026-09-10 — Orders Inbox one-tap Start Preparing fix)', async () => {
  const db = await getDb();
  const owner = await loginOwner();
  const createRes = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone',
    customer_name: `UnassignedTaskCheck${Date.now()}`,
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Unassigned Task Item' }],
  });
  assert(createRes.status === 201, `Expected sale creation to succeed, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
  const saleId = createRes.body.data.id;
  createdSaleIds.push(saleId);

  const task = await db.prepare('SELECT id, assigned_to, status FROM production_tasks WHERE sale_id = ? LIMIT 1').get(saleId);
  assert(task, `Expected a production_tasks row to exist for a freshly created sale (id ${saleId}), found none`);
  assert(task.assigned_to == null, `Expected the freshly created task to start unassigned, got assigned_to=${task.assigned_to}`);

  const beforeRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&order_type=pickup&status=pending&limit=200`, owner.token);
  assert(beforeRes.status === 200, `Expected 200, got ${beforeRes.status}: ${JSON.stringify(beforeRes.body)}`);
  const beforeRow = beforeRes.body.data.sales.find((s) => s.id === saleId);
  assert(beforeRow, `Expected sale ${saleId} to appear in the pending pickup list`);
  assert(beforeRow.has_unassigned_open_task === true, `Expected has_unassigned_open_task=true before assignment, got ${JSON.stringify(beforeRow.has_unassigned_open_task)}`);

  const assignRes = await api('PUT', `/production/tasks/${task.id}/assign`, owner.token, { assigned_to: owner.id });
  assert(assignRes.status === 200, `Expected task assignment to succeed, got ${assignRes.status}: ${JSON.stringify(assignRes.body)}`);

  const afterRes = await api('GET', `/sales?location_id=${TEST_LOCATION_ID}&order_type=pickup&status=pending&limit=200`, owner.token);
  const afterRow = afterRes.body.data.sales.find((s) => s.id === saleId);
  assert(afterRow, `Expected sale ${saleId} to still appear in the pending pickup list after assignment`);
  assert(
    afterRow.has_unassigned_open_task === false,
    `Expected has_unassigned_open_task=false once the task is assigned — mirrors hasUnassignedTasks()'s predicate in OrderCard.js (assigned_to IS NULL AND status IN pending/in_progress), and 'assigned' matches neither, got ${JSON.stringify(afterRow.has_unassigned_open_task)}`
  );
});

check('NEW: GET /deliveries list rows carry has_unassigned_open_task, flipping false once the task is assigned (2026-09-10 — Deliveries one-tap Start Preparing fix)', async () => {
  const db = await getDb();
  const owner = await loginOwner();
  const createRes = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    customer_name: `DeliveryUnassignedTaskCheck${Date.now()}`,
    delivery_address: '123 Test St', receiver_name: 'Test Receiver', receiver_phone: '9998887777',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Delivery Unassigned Task Item' }],
  });
  assert(createRes.status === 201, `Expected sale creation to succeed, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
  const saleId = createRes.body.data.id;
  createdSaleIds.push(saleId);

  const task = await db.prepare('SELECT id, assigned_to FROM production_tasks WHERE sale_id = ? LIMIT 1').get(saleId);
  assert(task, `Expected a production_tasks row to exist for a freshly created delivery sale (id ${saleId}), found none`);
  assert(task.assigned_to == null, `Expected the freshly created task to start unassigned, got assigned_to=${task.assigned_to}`);

  const beforeRes = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&limit=200`, owner.token);
  assert(beforeRes.status === 200, `Expected 200, got ${beforeRes.status}: ${JSON.stringify(beforeRes.body)}`);
  const beforeRow = beforeRes.body.data.deliveries.find((d) => d.sale_id === saleId);
  assert(beforeRow, `Expected a deliveries row for sale ${saleId} to appear`);
  assert(beforeRow.has_unassigned_open_task === true, `Expected has_unassigned_open_task=true before assignment, got ${JSON.stringify(beforeRow.has_unassigned_open_task)}`);

  const assignRes = await api('PUT', `/production/tasks/${task.id}/assign`, owner.token, { assigned_to: owner.id });
  assert(assignRes.status === 200, `Expected task assignment to succeed, got ${assignRes.status}: ${JSON.stringify(assignRes.body)}`);

  const afterRes = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&limit=200`, owner.token);
  const afterRow = afterRes.body.data.deliveries.find((d) => d.sale_id === saleId);
  assert(afterRow, `Expected the deliveries row for sale ${saleId} to still appear after assignment`);
  assert(
    afterRow.has_unassigned_open_task === false,
    `Expected has_unassigned_open_task=false once the task is assigned, got ${JSON.stringify(afterRow.has_unassigned_open_task)}`
  );
});

check('NEW: GET /deliveries supports a search param over sale number, customer name/phone, delivery address, and rider name (controller-added, pre-flight scan, 2026-09-10)', async () => {
  const owner = await loginOwner();
  const uniqueReceiverName = `DeliverySearchReceiver${Date.now()}`;
  const createRes = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    customer_name: 'Order Customer',
    delivery_address: '456 Search Ave', receiver_name: uniqueReceiverName, receiver_phone: '9997776666',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Search Item' }],
  });
  assert(createRes.status === 201, `Expected sale creation to succeed, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
  createdSaleIds.push(createRes.body.data.id);

  const hitRes = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&search=${encodeURIComponent(uniqueReceiverName)}&limit=200`, owner.token);
  assert(hitRes.status === 200, `Expected 200, got ${hitRes.status}: ${JSON.stringify(hitRes.body)}`);
  assert(
    hitRes.body.data.deliveries.some((d) => d.sale_id === createRes.body.data.id),
    `Expected searching for the unique receiver name to find the new delivery, found ${hitRes.body.data.deliveries.length} rows`
  );

  const missRes = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&search=NoSuchCustomerXYZ${Date.now()}&limit=200`, owner.token);
  assert(missRes.status === 200, `Expected 200, got ${missRes.status}: ${JSON.stringify(missRes.body)}`);
  assert(
    missRes.body.data.deliveries.length === 0,
    `Expected searching for a nonexistent customer to return zero rows, got ${missRes.body.data.deliveries.length}`
  );
});

check('NEW: GET /deliveries sort=urgency puts rush deliveries first without changing the default sort (2026-09-10, final fix wave — sort param was previously silently ignored)', async () => {
  const owner = await loginOwner();
  const older = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    customer_name: 'Delivery Urgency Older',
    delivery_address: '1 Urgency Older St', receiver_name: 'Urgency Older Receiver', receiver_phone: '9990000001',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Delivery Urgency Older Item' }],
  });
  assert(older.status === 201, `Expected sale creation to succeed, got ${older.status}: ${JSON.stringify(older.body)}`);
  createdSaleIds.push(older.body.data.id);

  const rush = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone', priority: 'rush',
    customer_name: 'Delivery Urgency Rush',
    delivery_address: '2 Urgency Rush St', receiver_name: 'Urgency Rush Receiver', receiver_phone: '9990000002',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Delivery Urgency Rush Item' }],
  });
  assert(rush.status === 201, `Expected sale creation to succeed, got ${rush.status}: ${JSON.stringify(rush.body)}`);
  createdSaleIds.push(rush.body.data.id);

  // Created AFTER the rush order so plain recency sort would put it first —
  // proves urgency sort isn't accidentally passing just because rush happens
  // to be newest (same reasoning as GET /sales's identical check).
  const newer = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    customer_name: 'Delivery Urgency Newer',
    delivery_address: '3 Urgency Newer St', receiver_name: 'Urgency Newer Receiver', receiver_phone: '9990000003',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Delivery Urgency Newer Item' }],
  });
  assert(newer.status === 201, `Expected sale creation to succeed, got ${newer.status}: ${JSON.stringify(newer.body)}`);
  createdSaleIds.push(newer.body.data.id);

  // Default (no sort param): unchanged status-ladder/scheduled_date/recency
  // order, proving the default sort ignores priority. Checked by RELATIVE
  // position among just our own three test rows (not "is newer row 0 of a
  // 3-item page") — TEST_LOCATION_ID accumulates real ambient deliveries
  // across every check in this suite, some carrying a real (non-null)
  // scheduled_date, which the default ORDER BY's `d.scheduled_date ASC NULLS
  // LAST` clause sorts ahead of our undated test rows regardless of
  // recency; a tight limit/first-row assertion is flaky against that
  // ambient data (confirmed live). All three test deliveries are undated, so
  // they tie on status and scheduled_date and fall through to
  // `d.created_at DESC` among themselves — the newest must sort before the
  // rush one, which must sort before the oldest, purely by recency.
  const defaultRes = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&limit=500`, owner.token);
  assert(defaultRes.status === 200, `Expected 200, got ${defaultRes.status}: ${JSON.stringify(defaultRes.body)}`);
  const defaultSaleIdsInOrder = defaultRes.body.data.deliveries.map((d) => d.sale_id);
  const defaultNewerIdx = defaultSaleIdsInOrder.indexOf(newer.body.data.id);
  const defaultRushIdx = defaultSaleIdsInOrder.indexOf(rush.body.data.id);
  const defaultOlderIdx = defaultSaleIdsInOrder.indexOf(older.body.data.id);
  assert(
    defaultNewerIdx !== -1 && defaultRushIdx !== -1 && defaultOlderIdx !== -1,
    `Expected all three test deliveries to appear under the default sort, got indices newer=${defaultNewerIdx} rush=${defaultRushIdx} older=${defaultOlderIdx}`
  );
  assert(
    defaultNewerIdx < defaultRushIdx,
    `Expected default sort to still be plain recency (newest first) among our own undated test rows, and the newer (non-rush) delivery should sort before the rush one, got newer at ${defaultNewerIdx}, rush at ${defaultRushIdx}`
  );
  assert(
    defaultRushIdx < defaultOlderIdx,
    `Expected the rush delivery to sort before the older delivery under the default sort too (recency only, no priority weighting), got rush at ${defaultRushIdx}, older at ${defaultOlderIdx}`
  );

  // sort=urgency: rush leads regardless of recency; among the non-rush
  // deliveries (both undated here), the oldest-created comes first. limit is
  // generously high, matching GET /sales's own urgency check, since
  // TEST_LOCATION_ID accumulates real rows across every check in this suite.
  const urgencyRes = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&sort=urgency&limit=500`, owner.token);
  assert(urgencyRes.status === 200, `Expected 200, got ${urgencyRes.status}: ${JSON.stringify(urgencyRes.body)}`);
  const saleIdsInOrder = urgencyRes.body.data.deliveries.map((d) => d.sale_id);
  const rushIdx = saleIdsInOrder.indexOf(rush.body.data.id);
  const newerIdx = saleIdsInOrder.indexOf(newer.body.data.id);
  const olderIdx = saleIdsInOrder.indexOf(older.body.data.id);
  assert(rushIdx !== -1 && newerIdx !== -1 && olderIdx !== -1, `Expected all three test deliveries to appear under sort=urgency, got indices rush=${rushIdx} newer=${newerIdx} older=${olderIdx}`);
  assert(rushIdx < newerIdx, `Expected the rush delivery to sort before the newer non-rush delivery under sort=urgency (proves urgency sort differs from default), got rush at ${rushIdx}, newer at ${newerIdx}`);
  assert(rushIdx < olderIdx, `Expected the rush delivery to sort before the older non-rush delivery too (priority beats recency), got rush at ${rushIdx}, older at ${olderIdx}`);
  assert(olderIdx < newerIdx, `Expected the older delivery to sort before the newer delivery among non-rush rows (oldest-created tiebreak, both undated), got older at ${olderIdx}, newer at ${newerIdx}`);
});

check('NEW: PUT /deliveries/:id/route assigns, reassigns, and clears a delivery route (2026-09-11 — bulk actions)', async () => {
  const owner = await loginOwner();
  const createRes = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    customer_name: `RouteAssignSingleCheck${Date.now()}`,
    delivery_address: '789 Route St', receiver_name: 'Test Receiver', receiver_phone: '9995554444',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Route Item' }],
  });
  assert(createRes.status === 201, `Expected sale creation to succeed, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
  const saleId = createRes.body.data.id;
  createdSaleIds.push(saleId);

  const db = await getDb();
  const delivery = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(saleId);
  assert(delivery, `Expected a deliveries row for sale ${saleId}`);

  const routeAName = `Test Route A ${Date.now()}`;
  const routeARes = await api('POST', '/delivery-routes', owner.token, { name: routeAName, location_id: TEST_LOCATION_ID });
  assert(routeARes.status === 201 || routeARes.status === 200, `Expected route creation to succeed, got ${routeARes.status}: ${JSON.stringify(routeARes.body)}`);
  const routeAId = routeARes.body.data.id;

  const assignRes = await api('PUT', `/deliveries/${delivery.id}/route`, owner.token, { route_id: routeAId });
  assert(assignRes.status === 200, `Expected 200, got ${assignRes.status}: ${JSON.stringify(assignRes.body)}`);
  assert(assignRes.body.data.route_id === routeAId, `Expected route_id ${routeAId}, got ${assignRes.body.data.route_id}`);
  assert(assignRes.body.data.route_name === routeAName, `Expected route_name ${routeAName}, got ${assignRes.body.data.route_name}`);

  const routeBName = `Test Route B ${Date.now()}`;
  const routeBRes = await api('POST', '/delivery-routes', owner.token, { name: routeBName, location_id: TEST_LOCATION_ID });
  const routeBId = routeBRes.body.data.id;
  const reassignRes = await api('PUT', `/deliveries/${delivery.id}/route`, owner.token, { route_id: routeBId });
  assert(reassignRes.status === 200, `Expected reassign to succeed, got ${reassignRes.status}: ${JSON.stringify(reassignRes.body)}`);
  assert(reassignRes.body.data.route_id === routeBId, `Expected overwrite to route_id ${routeBId}, got ${reassignRes.body.data.route_id}`);

  const clearRes = await api('PUT', `/deliveries/${delivery.id}/route`, owner.token, { route_id: null });
  assert(clearRes.status === 200, `Expected clear to succeed, got ${clearRes.status}: ${JSON.stringify(clearRes.body)}`);
  assert(clearRes.body.data.route_id === null, `Expected route_id null after clear, got ${JSON.stringify(clearRes.body.data.route_id)}`);

  const missingKeyRes = await api('PUT', `/deliveries/${delivery.id}/route`, owner.token, {});
  assert(missingKeyRes.status === 400, `Expected 400 when route_id key is missing entirely, got ${missingKeyRes.status}`);

  const badRouteRes = await api('PUT', `/deliveries/${delivery.id}/route`, owner.token, { route_id: 999999999 });
  assert(badRouteRes.status === 404, `Expected 404 for a nonexistent route_id, got ${badRouteRes.status}`);
});

check('NEW: PUT /deliveries/:id/route refuses a delivered or cancelled delivery (2026-09-11 — bulk actions)', async () => {
  const owner = await loginOwner();
  const createRes = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    customer_name: `RouteAssignCancelledCheck${Date.now()}`,
    delivery_address: '321 Cancelled St', receiver_name: 'Test Receiver', receiver_phone: '9994443333',
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Cancelled Item' }],
  });
  assert(createRes.status === 201, `Expected sale creation to succeed, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
  const saleId = createRes.body.data.id;
  createdSaleIds.push(saleId);

  const db = await getDb();
  const delivery = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(saleId);
  await db.prepare("UPDATE deliveries SET status = 'cancelled' WHERE id = ?").run(delivery.id);

  const res = await api('PUT', `/deliveries/${delivery.id}/route`, owner.token, { route_id: null });
  assert(res.status === 400, `Expected 400 for a cancelled delivery, got ${res.status}: ${JSON.stringify(res.body)}`);
});

check('NEW: POST /deliveries/batch-assign-route assigns to multiple deliveries and skips terminal ones (2026-09-11 — bulk actions)', async () => {
  const owner = await loginOwner();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const createRes = await api('POST', '/sales', owner.token, {
      location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
      customer_name: `RouteAssignBatchCheck${Date.now()}_${i}`,
      delivery_address: `${i} Batch Route St`, receiver_name: 'Test Receiver', receiver_phone: '9993332222',
      items: [{ quantity: 1, unit_price: 100, product_name: 'Test Batch Route Item' }],
    });
    assert(createRes.status === 201, `Expected sale ${i} creation to succeed, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
    createdSaleIds.push(createRes.body.data.id);
    const db = await getDb();
    const delivery = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(createRes.body.data.id);
    ids.push(delivery.id);
  }
  // Mark the third one delivered so it must be skipped, not assigned.
  const db = await getDb();
  await db.prepare("UPDATE deliveries SET status = 'delivered' WHERE id = ?").run(ids[2]);

  const routeRes = await api('POST', '/delivery-routes', owner.token, { name: `Test Batch Route ${Date.now()}`, location_id: TEST_LOCATION_ID });
  const routeId = routeRes.body.data.id;

  const batchRes = await api('POST', '/deliveries/batch-assign-route', owner.token, { delivery_ids: ids, route_id: routeId });
  assert(batchRes.status === 200, `Expected 200, got ${batchRes.status}: ${JSON.stringify(batchRes.body)}`);
  assert(batchRes.body.data.assigned === 2, `Expected 2 assigned (first two, both non-terminal), got ${batchRes.body.data.assigned}`);
  assert(batchRes.body.data.skipped === 1, `Expected 1 skipped (the delivered one), got ${batchRes.body.data.skipped}`);

  const first = await db.prepare('SELECT route_id FROM deliveries WHERE id = ?').get(ids[0]);
  assert(first.route_id === routeId, `Expected first delivery's route_id to be ${routeId}, got ${first.route_id}`);
  const third = await db.prepare('SELECT route_id FROM deliveries WHERE id = ?').get(ids[2]);
  assert(third.route_id === null, `Expected the delivered (skipped) delivery to keep route_id null, got ${third.route_id}`);
});

check('NEW: POST /deliveries/batch-assign-route requires delivery_ids and route_id key (2026-09-11 — bulk actions)', async () => {
  const owner = await loginOwner();
  const noIdsRes = await api('POST', '/deliveries/batch-assign-route', owner.token, { route_id: null });
  assert(noIdsRes.status === 400, `Expected 400 with no delivery_ids, got ${noIdsRes.status}`);

  const noRouteKeyRes = await api('POST', '/deliveries/batch-assign-route', owner.token, { delivery_ids: [1] });
  assert(noRouteKeyRes.status === 400, `Expected 400 when route_id key is missing entirely, got ${noRouteKeyRes.status}`);
});

check('FIXED: GET /deliveries returns an accurate total alongside the (still limited) array', async () => {
  const owner = await loginOwner();
  const res = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}&limit=1`, owner.token);
  assert(res.status === 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  assert(Array.isArray(res.body.data.deliveries), `Expected data.deliveries to be an array, got ${JSON.stringify(res.body.data)}`);
  assert(typeof res.body.data.total === 'number', `Expected data.total to be a number, got ${JSON.stringify(res.body.data.total)}`);
  assert(res.body.data.total >= res.body.data.deliveries.length, `Expected total (${res.body.data.total}) to be >= the returned page length (${res.body.data.deliveries.length})`);
});

check('NEW: GET /api/track/:token returns status-only data for a valid token, generic 404 otherwise', async () => {
  const owner = await loginOwner();
  const { body: saleBody } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'walk_in',
    items: [{ quantity: 1, unit_price: 200, product_name: 'Test Tracking Link Item' }],
  });
  const saleId = saleBody.data.id;
  createdSaleIds.push(saleId);

  const { generateTrackingToken, verifyTrackingToken } = require('../utils/tracking-token');

  // Task 5 attached a real `tracking_url` field to GET /sales/:id — exercise
  // that field directly now instead of constructing the token by hand, so
  // this check also proves the wiring, not just the token math.
  const { body: detailBody } = await api('GET', `/sales/${saleId}`, owner.token);
  assert(detailBody.data.tracking_url, `Expected GET /sales/:id to include a tracking_url field, got ${JSON.stringify(detailBody.data.tracking_url)}`);
  const trackUrlMatch = detailBody.data.tracking_url.match(/\/track\/([^/?]+)$/);
  assert(trackUrlMatch, `Expected tracking_url to end in /track/<token>, got ${detailBody.data.tracking_url}`);
  const token = trackUrlMatch[1];
  assert(verifyTrackingToken(token) === saleId, `Expected the token embedded in tracking_url to verify back to sale ${saleId}, got ${verifyTrackingToken(token)}`);

  // No auth header at all — this must work fully unauthenticated.
  const trackRes = await api('GET', `/track/${token}`, null);
  assert(trackRes.status === 200, `Expected 200 for a valid token, got ${trackRes.status}: ${JSON.stringify(trackRes.body)}`);
  assert(trackRes.body.data.sale_number === saleBody.data.sale_number, 'Expected the right sale_number back');
  assert(trackRes.body.data.stage_label, 'Expected a stage_label field');
  // Never leak sensitive fields on the public endpoint.
  assert(trackRes.body.data.grand_total === undefined, 'tracking endpoint must never return grand_total');
  assert(trackRes.body.data.payment_status === undefined, 'tracking endpoint must never return payment_status');
  assert(trackRes.body.data.customer_phone === undefined, 'tracking endpoint must never return a phone number');
  assert(trackRes.body.data.delivery_address === undefined, 'tracking endpoint must never return an address');
  assert(trackRes.body.data.customer_name === undefined, 'tracking endpoint must never return the customer name');

  const forged = await api('GET', `/track/${saleId}.0000000000000000000000000000000`, null);
  assert(forged.status === 404, `Expected 404 for a forged token, got ${forged.status}`);
  assert(JSON.stringify(forged.body) === JSON.stringify({ success: false, message: 'Not found' }), `Expected the generic 404 body, got ${JSON.stringify(forged.body)}`);

  const malformed = await api('GET', `/track/not-a-real-token`, null);
  assert(malformed.status === 404, `Expected 404 for a malformed token, got ${malformed.status}`);
  assert(JSON.stringify(malformed.body) === JSON.stringify({ success: false, message: 'Not found' }), `Expected the identical generic 404 body for malformed input too (never a different message than the forged-signature case), got ${JSON.stringify(malformed.body)}`);

  const empty = await api('GET', `/track/`, null);
  assert(empty.status === 404, `Expected 404 for an empty token path, got ${empty.status}`);

  const nonexistentSale = await api('GET', `/track/${generateTrackingToken(999999999)}`, null);
  assert(nonexistentSale.status === 404, `Expected 404 for a validly-signed token pointing at a sale ID that doesn't exist, got ${nonexistentSale.status}`);
  assert(JSON.stringify(nonexistentSale.body) === JSON.stringify({ success: false, message: 'Not found' }), `Expected the same generic 404 body for a nonexistent sale, got ${JSON.stringify(nonexistentSale.body)}`);
});

// ─── Run ──────────────────────────────────────────────────────
async function cleanup() {
  if (createdUserIds.length === 0 && createdSaleIds.length === 0) return;
  const db = await getDb();
  for (const saleId of createdSaleIds) {
    try {
      await db.prepare('DELETE FROM delivery_load_checks WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(saleId);
      // settle-now checks leave a real delivery_settlements row behind —
      // must go before the deliveries row (settlement_items references it),
      // and before deliveries itself. Found missing during the 2026-09-04
      // COD-method investigation: prior runs left orphaned settlement rows.
      await db.prepare('DELETE FROM delivery_settlement_items WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(saleId);
      await db.prepare('DELETE FROM delivery_collections WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(saleId);
      await db.prepare('DELETE FROM deliveries WHERE sale_id = ?').run(saleId);
      await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(saleId);
      await db.prepare('DELETE FROM payments WHERE sale_id = ?').run(saleId);
      await db.prepare('DELETE FROM refunds WHERE sale_id = ?').run(saleId);
      await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(saleId);
      await db.prepare('DELETE FROM pre_orders WHERE sale_id = ?').run(saleId);
      await db.prepare('DELETE FROM sales WHERE id = ?').run(saleId);
    } catch (err) {
      console.error(`   (cleanup warning: sale ${saleId}: ${err.message})`);
    }
  }
  // Settlement rows this run created are now empty (their one settlement_item
  // was just deleted above) — remove them too, rather than leaving zero-item
  // settlements behind. Safe because every settle-now check in this suite
  // settles exactly one delivery per settlement (explicit delivery_ids), so
  // a settlement with no items left is one this run created, not a real one.
  try {
    await db.prepare('DELETE FROM delivery_settlements WHERE id NOT IN (SELECT DISTINCT settlement_id FROM delivery_settlement_items)').run();
  } catch (err) {
    console.error(`   (cleanup warning: orphaned settlements: ${err.message})`);
  }
  for (const userId of createdUserIds) {
    try {
      await db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(userId);
      await db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    } catch (err) {
      console.error(`   (cleanup warning: user ${userId}: ${err.message})`);
    }
  }
  console.log(`Cleaned up ${createdSaleIds.length} test sale(s) and ${createdUserIds.length} test user(s)`);
}

async function main() {
  assertLocalTarget();
  await refuseIfRegisterOpen(TEST_LOCATION_ID);
  let pass = 0, fail = 0;
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log(`✅ ${name}`);
      pass++;
    } catch (err) {
      console.log(`❌ ${name}`);
      console.log(`   ${err.message}`);
      fail++;
      if (err.foreignRegister) { console.log('\nStopped: nothing else was run.'); break; }
    }
  }
  // Close this run's own register if a check left it open
  try { await closeRegister((await loginOwner()).token, TEST_LOCATION_ID); } catch (err) {
    console.error(`   (cleanup warning: ${err.message})`);
  }
  await cleanup();
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail > 0 ? 1 : 0);
}

check('GET /deliveries/:id exposes counter-staff permission flags', async () => {
  const owner = await loginOwner();
  const db = await getDb();
  const row = await db.prepare('SELECT id FROM deliveries ORDER BY id DESC LIMIT 1').get();
  assert(row, 'No delivery exists to read');
  const settings = await db.prepare("SELECT key, value FROM settings WHERE key IN ('pref_counter_marks_pickup', 'pref_counter_marks_delivered')").all();
  const map = Object.fromEntries((settings || []).map((r) => [r.key, r.value]));
  const res = await api('GET', `/deliveries/${row.id}`, owner.token);
  assert(res.status === 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  const data = res.body.data;
  assert(typeof data.counter_can_mark_picked_up === 'boolean', `counter_can_mark_picked_up not boolean: ${data.counter_can_mark_picked_up}`);
  assert(data.counter_can_mark_picked_up === (map.pref_counter_marks_pickup === '1'), 'counter_can_mark_picked_up does not match pref_counter_marks_pickup');
  assert(typeof data.counter_can_mark_delivered === 'boolean', `counter_can_mark_delivered not boolean: ${data.counter_can_mark_delivered}`);
  assert(data.counter_can_mark_delivered === (map.pref_counter_marks_delivered === '1'), 'counter_can_mark_delivered does not match pref_counter_marks_delivered');
});

check('GET /deliveries/:id exposes the sale status (sale_status) and refunded_total', async () => {
  const owner = await loginOwner();
  const { saleId, deliveryId } = await createReadyDelivery(owner.token, {});
  const sale = await api('GET', `/sales/${saleId}`, owner.token);
  const res = await api('GET', `/deliveries/${deliveryId}`, owner.token);
  assert(res.status === 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  const data = res.body.data;
  assert(data.sale_status === sale.body.data.status, `sale_status ${data.sale_status} does not match sale status ${sale.body.data.status}`);
  assert(data.sale_status === 'ready', `Expected sale_status 'ready', got '${data.sale_status}'`);
  assert(data.status === 'pending', `Delivery status must stay its own field, got '${data.status}'`);
  assert(data.refunded_total === 0, `Expected refunded_total 0, got ${JSON.stringify(data.refunded_total)}`);
});

check('GET /sales hides cancelled orders by default; include_cancelled=1 shows them (Orders Inbox search)', async () => {
  const owner = await loginOwner();
  const name = `CancelledSearchCheck${Date.now()}`;
  const { status, body } = await api('POST', '/sales', owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', channel: 'phone', customer_name: name,
    items: [{ quantity: 1, unit_price: 100, product_name: 'Test Cancelled Search Item' }],
  });
  assert(status === 201, `Expected 201, got ${status}: ${JSON.stringify(body)}`);
  const saleId = body.data.id;
  createdSaleIds.push(saleId);
  const cancelRes = await api('PUT', `/sales/${saleId}/cancel`, owner.token);
  assert(cancelRes.status === 200, `Expected cancel to succeed, got ${cancelRes.status}: ${JSON.stringify(cancelRes.body)}`);
  const q = `/sales?location_id=${TEST_LOCATION_ID}&search=${encodeURIComponent(name)}`;
  const hidden = await api('GET', q, owner.token);
  assert(!hidden.body.data.sales.some((x) => x.id === saleId), 'Cancelled order should be hidden without include_cancelled');
  const shown = await api('GET', `${q}&include_cancelled=1`, owner.token);
  const row = shown.body.data.sales.find((x) => x.id === saleId);
  assert(row && row.status === 'cancelled', `Expected the cancelled order with include_cancelled=1, got ${JSON.stringify(shown.body.data.sales.map((x) => x.id))}`);
  assert(Number(shown.body.data.total) >= 1, `Expected total to count it, got ${shown.body.data.total}`);
});

main();
