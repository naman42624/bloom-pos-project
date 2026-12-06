#!/usr/bin/env node
/**
 * Live verification of old customer slips, slip imports and reminders.
 * Local dev only. Organised by task section; later tasks append below.
 *
 * Usage: source the test env, then
 *   API_BASE_URL=http://localhost:3031/api node server/scripts/verify-customer-history.js
 */
const h = require('./lib/verify-harness');

const { check, assert, getDb } = h;

// ---- Task 1: schema ----
const EXPECTED_COLUMNS = {
  customer_slips: ['id', 'sender_customer_id', 'receiver_customer_id', 'sender_name', 'sender_phone_raw', 'receiver_name', 'receiver_phone_raw',
    'relation', 'address', 'occasion', 'occasion_label', 'occasion_guessed', 'occasion_yearly', 'slip_date', 'year_unknown', 'card_message',
    'items_text', 'amount', 'note', 'dup_key', 'sender_clash', 'receiver_clash', 'review_status', 'import_batch_id', 'created_address_id',
    'created_by', 'created_at'],
  customer_slip_imports: ['id', 'file_name', 'status', 'rows_json', 'mapping_json', 'date_order', 'counts_json', 'created_customer_ids',
    'renamed_json', 'shared_set_ids', 'created_by', 'created_at', 'committed_at', 'undone_at'],
  customer_slip_mappings: ['header_key', 'mapping_json', 'updated_at'],
  customer_reminder_actions: ['id', 'reminder_key', 'year', 'action', 'user_id', 'created_at'],
  users: ['is_shared_phone'],
  sales: ['occasion', 'occasion_label', 'occasion_yearly'],
};

check('schema: new tables and columns exist', async () => {
  const db = await getDb();
  const missing = [];
  for (const [table, cols] of Object.entries(EXPECTED_COLUMNS)) {
    const rows = await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?").all(table);
    const have = new Set(rows.map((r) => r.column_name));
    for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
  }
  assert(missing.length === 0, `missing: ${missing.join(', ')}`);
});

check('schema: indexes and default settings exist', async () => {
  const db = await getDb();
  const idx = new Set((await db.prepare("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'").all()).map((r) => r.indexname));
  const wantIdx = ['idx_users_phone_key', 'idx_customer_slips_sender', 'idx_customer_slips_receiver', 'idx_customer_slips_date',
    'idx_customer_slips_batch', 'idx_customer_slips_dup_key', 'idx_customer_slips_review', 'idx_customer_reminder_actions_key_year'];
  const missingIdx = wantIdx.filter((n) => !idx.has(n));
  assert(missingIdx.length === 0, `missing indexes: ${missingIdx.join(', ')}`);
  const keys = ['reminder_lead_days', 'gone_quiet_months', 'reminder_template_sender', 'reminder_template_receiver', 'reminder_template_quiet', 'festival_dates'];
  const rows = await db.prepare('SELECT key, value FROM settings WHERE key IN (' + keys.map(() => '?').join(',') + ')').all(...keys);
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const missingKeys = keys.filter((k) => byKey[k] === undefined);
  assert(missingKeys.length === 0, `missing settings: ${missingKeys.join(', ')}`);
  assert(byKey.reminder_lead_days === '5' && byKey.gone_quiet_months === '6' && byKey.festival_dates === '{}', 'wrong numeric/json defaults');
  const { DEFAULT_TEMPLATES } = require('../utils/reminder-messages');
  assert(byKey.reminder_template_quiet === DEFAULT_TEMPLATES.quiet, 'quiet template differs (apostrophe quoting?)');
  assert(byKey.reminder_template_sender === DEFAULT_TEMPLATES.sender, 'sender template differs');
  assert(byKey.reminder_template_receiver === DEFAULT_TEMPLATES.receiver, 'receiver template differs');
});

h.run({});
