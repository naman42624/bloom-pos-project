const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const multer = require('multer');
const linker = require('../utils/slip-linker');
const importer = require('../utils/slip-import');
const { PHONE_KEY_SQL, phoneKey } = require('../utils/phone-key');
const { cleanName } = require('../utils/customer-names');
const { SLIP_FIELDS, headerKey, guessMapping } = require('../utils/slip-columns');
const reminders = require('../utils/reminders');
const { todayStr } = require('../utils/time');
const { loadProfile } = require('../utils/customer-profile');
const { loadInsights } = require('../utils/customer-insights');

const router = express.Router();
const fail = (res, status, message) => res.status(status).json({ success: false, message });
router.use(authenticate);

// The profile is read at the counter too, so it takes the roles that can open the customer screen (not riders).
// It is registered before the owner/manager gate below. Helpers stay default-denied.
router.get('/customer/:id', authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const data = await loadProfile(await getDb(), Number(req.params.id));
    res.json({ success: true, data });
  } catch (e) { if (e.status) return fail(res, e.status, e.message); next(e); }
});

// Everything else here is owner and manager only (undo and settings are owner only, set on their routes).
router.use(authorize('owner', 'manager'));


// A bad or huge :id is a plain 404 (never a Postgres cast error).
router.param('id', (req, res, next, id) => {
  if (/^\d{1,9}$/.test(id)) return next();
  const what = req.path.startsWith('/imports') ? 'import' : req.path.startsWith('/customer') ? 'customer' : 'slip';
  return fail(res, 404, what === 'slip' ? linker.SLIP_NOT_FOUND
    : `That ${what} was not found. Go back to the list and open it again.`);
});

async function newCtx(req) {
  const passwordHash = await bcrypt.hash(`bloom_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`, 10);
  return { passwordHash, createdIds: [], userId: req.user.id };
}

// Applies { sender, receiver } choices to the parties that actually clash.
async function applyResolve(tx, saved, resolve, userId) {
  const r = resolve && typeof resolve === 'object' ? resolve : {};
  let status = saved.review_status;
  for (const party of ['sender', 'receiver']) {
    if (saved[`${party}_clash`] && r[party]) {
      status = (await linker.resolveClash(tx, saved.id, party, r[party], userId)).review_status;
    }
  }
  return status;
}

async function save(req, res, id) {
  const prep = linker.prepareSlipInput(req.body);
  if (prep.error) return fail(res, 400, prep.error);
  const ctx = await newCtx(req);
  try {
    const out = await withTransaction(async (tx) => {
      if (id) {
        const exists = await tx.prepare('SELECT id FROM customer_slips WHERE id = ?').get(id);
        if (!exists) return null;
      }
      const saved = id ? await linker.updateSlip(tx, id, prep.values, ctx) : await linker.insertSlip(tx, prep.values, ctx);
      const status = await applyResolve(tx, saved, req.body.resolve, req.user.id);
      return { id: saved.id, review_status: status, duplicate_of: saved.duplicate_of };
    });
    if (!out) return fail(res, 404, linker.SLIP_NOT_FOUND);
    return res.status(id ? 200 : 201).json({ success: true, data: out });
  } catch (err) {
    if (err.status) return fail(res, err.status, err.message);
    throw err;
  }
}

router.post('/slips', async (req, res, next) => { try { await save(req, res, null); } catch (e) { next(e); } });

router.get('/slips/check-duplicate', async (req, res, next) => {
  try {
    const prep = linker.prepareSlipInput(req.query);
    if (prep.error) return res.json({ success: true, data: { duplicate_of: null } });
    const db = await getDb();
    const dup = await linker.findDuplicate(db, prep.values, 0);
    res.json({ success: true, data: { duplicate_of: dup } });
  } catch (e) { next(e); }
});

router.get('/slips/:id', async (req, res, next) => {
  try {
    const db = await getDb();
    const slip = await db.prepare(`SELECT s.*, su.name AS sender_customer_name, ru.name AS receiver_customer_name
      FROM customer_slips s LEFT JOIN users su ON su.id = s.sender_customer_id LEFT JOIN users ru ON ru.id = s.receiver_customer_id
      WHERE s.id = ?`).get(req.params.id);
    if (!slip) return fail(res, 404, linker.SLIP_NOT_FOUND);
    res.json({ success: true, data: slip });
  } catch (e) { next(e); }
});

router.put('/slips/:id', async (req, res, next) => { try { await save(req, res, Number(req.params.id)); } catch (e) { next(e); } });

router.delete('/slips/:id', async (req, res, next) => {
  try {
    const db = await getDb();
    const r = await db.prepare('DELETE FROM customer_slips WHERE id = ?').run(req.params.id);
    if (!r.changes) return fail(res, 404, linker.SLIP_NOT_FOUND);
    res.json({ success: true });
  } catch (e) { next(e); }
});


const guard = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { if (e.status) return fail(res, e.status, e.message); return next(e); }
};

// ---- Needs review ----
const REVIEW_CAP = 200;

router.get('/review', guard(async (req, res) => {
  const db = await getDb();
  const clashes = await db.prepare(`SELECT s.*, su.name AS sender_customer_name, ru.name AS receiver_customer_name
    FROM customer_slips s LEFT JOIN users su ON su.id = s.sender_customer_id LEFT JOIN users ru ON ru.id = s.receiver_customer_id
    WHERE s.review_status = 'name_clash' ORDER BY s.id LIMIT ${REVIEW_CAP}`).all();
  const unlinkedRows = await db.prepare(`SELECT * FROM customer_slips WHERE review_status = 'unlinked' ORDER BY id LIMIT ${REVIEW_CAP}`).all();
  const unlinked = [];
  for (const s of unlinkedRows) unlinked.push({ ...s, suggestions: await linker.suggestLinks(db, s) });
  const key = PHONE_KEY_SQL('phone');
  const rows = await db.prepare(`WITH c AS (SELECT id, name, phone, ${key} AS k FROM users WHERE role = 'customer')
    SELECT id, name, phone, k FROM c WHERE length(k) >= 10 AND k IN (
      SELECT k FROM c WHERE length(k) >= 10 GROUP BY k HAVING COUNT(*) > 1 ORDER BY MIN(id) LIMIT ${REVIEW_CAP})
    ORDER BY k, id`).all();
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.k)) groups.set(r.k, { key: r.k, customers: [] });
    groups.get(r.k).customers.push({ id: r.id, name: r.name, phone: r.phone });
  }
  res.json({ success: true, data: { clashes, unlinked, possible_same: [...groups.values()] } });
}));

// The number on the Needs review chip: counts only, so the chip is cheap to refresh (the lists are capped, these are not).
// Live match while typing a phone: same key rules as saving a slip, so a number saved as +91... still matches.
router.get('/phone-match', guard(async (req, res) => {
  const key = phoneKey(req.query.phone);
  if (key.length < 10) return res.json({ success: true, data: null });
  const db = await getDb();
  const u = await linker.findCustomerByPhone(db, key);
  if (!u || u.role !== 'customer') return res.json({ success: true, data: null });
  const slips = await db.prepare('SELECT COUNT(*) AS n FROM customer_slips WHERE sender_customer_id = ?').get(u.id);
  const sales = await db.prepare(`SELECT COUNT(*) AS n FROM sales WHERE COALESCE(sender_customer_id, customer_id) = ?
    AND status <> 'cancelled' AND undone_at IS NULL AND entry_mode IS DISTINCT FROM 'close_topup'`).get(u.id);
  res.json({
    success: true,
    data: {
      id: u.id, name: u.name, order_count: Number(slips.n || 0) + Number(sales.n || 0),
      addresses: await savedAddresses(db, u.id), last_slip: await lastSlipAsSender(db, u.id),
    },
  });
}));

// Saved addresses of one customer for the slip form: newest first, same text only once, at most 4.
async function savedAddresses(db, customerId) {
  const rows = await db.prepare(`SELECT BTRIM(COALESCE(NULLIF(BTRIM(address_line_1), ''), address)) AS a FROM customer_addresses
    WHERE customer_id = ? ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 50`).all(customerId);
  const seen = new Set(); const out = [];
  for (const r of rows) {
    const a = String(r.a || '').trim(); const k = a.toLowerCase();
    if (!a || seen.has(k)) continue;
    seen.add(k); out.push(a);
    if (out.length === 4) break;
  }
  return out;
}

// The newest slip this customer sent, so the form can offer "Same as last time".
async function lastSlipAsSender(db, customerId) {
  const s = await db.prepare(`SELECT receiver_name, receiver_phone_raw, relation, address, slip_date FROM customer_slips
    WHERE sender_customer_id = ? ORDER BY COALESCE(slip_date, created_at::date) DESC, id DESC LIMIT 1`).get(customerId);
  if (!s) return null;
  const v = (x) => String(x || '').trim();
  if (!v(s.receiver_name) && !v(s.receiver_phone_raw) && !v(s.relation) && !v(s.address)) return null;
  const d = s.slip_date instanceof Date ? s.slip_date.toISOString().slice(0, 10) : (s.slip_date ? String(s.slip_date).slice(0, 10) : null);
  return { receiver_name: v(s.receiver_name), receiver_phone: v(s.receiver_phone_raw), relation: v(s.relation), address: v(s.address), slip_date: d };
}

// Typeahead for the slip Address box: addresses the shop has seen (saved addresses and slips), most used first.
router.get('/address-suggest', guard(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (q.length < 3) return res.json({ success: true, data: [] });
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const db = await getDb();
  const rows = await db.prepare(`WITH a AS (
      SELECT BTRIM(COALESCE(NULLIF(BTRIM(address_line_1), ''), address)) AS a FROM customer_addresses
      UNION ALL SELECT BTRIM(address) FROM customer_slips
    )
    SELECT MAX(a) AS a, COUNT(*) AS n FROM a WHERE a IS NOT NULL AND a <> '' AND a ILIKE ?
    GROUP BY LOWER(a) ORDER BY COUNT(*) DESC, MIN(length(a)) ASC LIMIT 5`).all(like);
  res.json({ success: true, data: rows.map((r) => r.a) });
}));

// The most common recent Items and Card message values, offered as tap buttons on the slip form.
router.get('/slip-recents', guard(async (req, res) => {
  const db = await getDb();
  const top = (col) => db.prepare(`WITH s AS (SELECT id, BTRIM(${col}) AS v FROM customer_slips ORDER BY id DESC LIMIT 500)
    SELECT MAX(v) AS v FROM s WHERE v IS NOT NULL AND v <> '' GROUP BY LOWER(v) ORDER BY COUNT(*) DESC, MAX(id) DESC LIMIT 5`).all();
  const [items, cards] = await Promise.all([top('items_text'), top('card_message')]);
  res.json({ success: true, data: { items: items.map((r) => r.v), card_messages: cards.map((r) => r.v) } });
}));

router.get('/review/count', guard(async (req, res) => {
  const db = await getDb();
  const status = await db.prepare(`SELECT COUNT(*) FILTER (WHERE review_status = 'name_clash') AS clashes,
    COUNT(*) FILTER (WHERE review_status = 'unlinked') AS unlinked FROM customer_slips`).get();
  const key = PHONE_KEY_SQL('phone');
  const same = await db.prepare(`WITH c AS (SELECT ${key} AS k FROM users WHERE role = 'customer')
    SELECT COUNT(*) AS n FROM (SELECT k FROM c WHERE length(k) >= 10 GROUP BY k HAVING COUNT(*) > 1) g`).get();
  const clashes = Number(status.clashes || 0); const unlinked = Number(status.unlinked || 0); const possibleSame = Number(same.n || 0);
  res.json({ success: true, data: { clashes, unlinked, possible_same: possibleSame, total: clashes + unlinked + possibleSame } });
}));

router.post('/slips/:id/resolve', guard(async (req, res) => {
  const { party, choice } = req.body || {};
  const out = await withTransaction((tx) => linker.resolveClash(tx, Number(req.params.id), party, choice, req.user.id));
  res.json({ success: true, data: out });
}));

router.post('/slips/:id/link', guard(async (req, res) => {
  const out = await withTransaction((tx) => linker.linkSlip(tx, Number(req.params.id), (req.body || {}).customer_id));
  res.json({ success: true, data: out });
}));

async function loadCustomer(db, id) {
  const u = await db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'customer'").get(Number(id));
  if (!u) { const e = new Error('That customer was not found. Go back to the list and open it again.'); e.status = 404; throw e; }
  return u;
}

router.put('/customer/:id/main-name', guard(async (req, res) => {
  const db = await getDb();
  const u = await loadCustomer(db, req.params.id);
  const wanted = cleanName((req.body || {}).name);
  let chosen = wanted && wanted === cleanName(u.name) ? u.name : null;
  if (!chosen && wanted) {
    const hit = (await linker.alsoCalled(db, u.id)).find((a) => cleanName(a.name) === wanted);
    if (hit) chosen = hit.name;
  }
  if (!chosen) return fail(res, 400, 'Pick one of the names shown.');
  if (chosen !== u.name) {
    await db.prepare('UPDATE users SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(chosen, u.id);
    await db.prepare(`INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
      VALUES ('customer', ?, ?, 'customer_renamed', ?, ?, CURRENT_TIMESTAMP)`)
      .run(u.id, req.user.id, JSON.stringify({ name: u.name }), JSON.stringify({ name: chosen, via: 'main_name' }));
  }
  res.json({ success: true, data: { id: u.id, name: chosen } });
}));

router.put('/customer/:id/shared-phone', guard(async (req, res) => {
  const shared = (req.body || {}).shared;
  if (typeof shared !== 'boolean') return fail(res, 400, 'Say whether this number is shared.');
  const db = await getDb();
  const u = await loadCustomer(db, req.params.id);
  await withTransaction(async (tx) => {
    await tx.prepare('UPDATE users SET is_shared_phone = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(shared ? 1 : 0, u.id);
    if (shared) await linker.clearClashesFor(tx, u.id);
  });
  res.json({ success: true, data: { id: u.id, is_shared_phone: shared ? 1 : 0 } });
}));

// ---- Excel / CSV import ----
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const TOO_LARGE = 'This file is too big. Split it into smaller files of up to 10,000 rows and import each one.';
const uploadFile = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return fail(res, 400, TOO_LARGE);
  return err ? next(err) : next();
});

async function loadDraft(db, id) {
  const imp = await db.prepare('SELECT * FROM customer_slip_imports WHERE id = ?').get(id);
  if (!imp) { const e = new Error('That import was not found.'); e.status = 404; throw e; }
  if (imp.status !== 'draft') { const e = new Error('This import was already saved. Open Past imports to see it.'); e.status = 409; throw e; }
  return imp;
}

router.post('/imports', uploadFile, guard(async (req, res) => {
  if (!req.file) return fail(res, 400, 'Choose a file to import.');
  const sheet = await importer.readSheet(req.file.buffer, req.file.originalname);
  const db = await getDb();
  const saved = await db.prepare('SELECT mapping_json FROM customer_slip_mappings WHERE header_key = ?').get(headerKey(sheet.headers));
  const mapping = saved ? saved.mapping_json : guessMapping(sheet.headers);
  const r = await db.prepare(`INSERT INTO customer_slip_imports (file_name, status, rows_json, mapping_json, created_by)
    VALUES (?, 'draft', ?::jsonb, ?::jsonb, ?)`).run(req.file.originalname, JSON.stringify({ headers: sheet.headers, rows: sheet.rows, rowNumbers: sheet.rowNumbers }),
    JSON.stringify(mapping), req.user.id);
  res.status(201).json({ success: true, data: { import_id: r.lastInsertRowid, file_name: req.file.originalname, headers: sheet.headers, sample_rows: sheet.rows.slice(0, 5), mapping } });
}));

router.post('/imports/:id/check', guard(async (req, res) => {
  const { mapping, date_order: dateOrder } = req.body || {};
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)
    || Object.values(mapping).some((f) => f !== 'skip' && !SLIP_FIELDS.includes(f))) return fail(res, 400, 'Match each column to a field, or choose Skip.');
  if (!['dmy', 'mdy'].includes(dateOrder)) return fail(res, 400, 'Choose day first or month first for the dates.');
  const db = await getDb();
  const imp = await loadDraft(db, req.params.id);
  const data = imp.rows_json || { headers: [], rows: [], rowNumbers: [] };
  await db.prepare('UPDATE customer_slip_imports SET mapping_json = ?::jsonb, date_order = ? WHERE id = ?').run(JSON.stringify(mapping), dateOrder, imp.id);
  await db.prepare(`INSERT INTO customer_slip_mappings (header_key, mapping_json, updated_at) VALUES (?, ?::jsonb, CURRENT_TIMESTAMP)
    ON CONFLICT (header_key) DO UPDATE SET mapping_json = EXCLUDED.mapping_json, updated_at = CURRENT_TIMESTAMP
    RETURNING header_key`).run(headerKey(data.headers), JSON.stringify(mapping));
  const ctx = await newCtx(req);
  const result = await importer.classifyRows(data.rows, mapping, dateOrder, ctx);
  const badRows = result.rows.filter((r) => r.status === 'bad')
    .map((r) => ({ row_number: (data.rowNumbers && data.rowNumbers[r.index]) || r.index + 2, reason: r.reason }));
  res.json({ success: true, data: { counts: result.counts, bad_rows: badRows, occasion_guessed_count: result.occasionGuessed } });
}));

router.post('/imports/:id/commit', guard(async (req, res) => {
  const db = await getDb();
  const imp = await loadDraft(db, req.params.id);
  if (!imp.date_order) return fail(res, 400, 'Check the rows first, then import.');
  const ctx = await newCtx(req);
  const counts = await withTransaction((tx) => importer.commitImport(tx, imp.id, ctx));
  res.json({ success: true, data: { import_id: imp.id, counts } });
}));

router.get('/imports', guard(async (req, res) => {
  const db = await getDb();
  const rows = await db.prepare(`SELECT i.id, i.file_name, i.status, i.counts_json, i.created_at, i.committed_at, i.undone_at, u.name AS imported_by
    FROM customer_slip_imports i LEFT JOIN users u ON u.id = i.created_by WHERE i.status IN ('done', 'undone') ORDER BY i.id DESC LIMIT 100`).all();
  res.json({ success: true, data: rows.map((r) => ({
    id: r.id, file_name: r.file_name, status: r.status, counts: r.counts_json, imported_by: r.imported_by,
    created_at: r.created_at, committed_at: r.committed_at, undone_at: r.undone_at, can_undo: importer.canUndo(r),
  })) });
}));

router.post('/imports/:id/undo', authorize('owner'), guard(async (req, res) => {
  const out = await withTransaction((tx) => importer.undoImport(tx, req.params.id));
  res.json({ success: true, data: out });
}));

// ---- Reminders and gone quiet ----
const REMINDER_ACTIONS = ['messaged_sender', 'wished_receiver', 'ordered', 'skip', 'never', 'quiet_messaged', 'quiet_never'];

router.get('/reminders', guard(async (req, res) => {
  const db = await getDb();
  const days = req.query.days === '30' ? 30 : 7;
  const today = todayStr();
  const st = await reminders.loadSettings(db);
  const [events, actions, ordersBySender] = await Promise.all([
    reminders.loadReminderEvents(db), reminders.loadActions(db), reminders.loadOrdersBySender(db, today)]);
  const out = reminders.buildReminders(events, { today, windowDays: days, leadDays: st.leadDays, festivalDates: st.festivalDates, actions, ordersBySender });
  res.json({ success: true, data: { items: out.items, missing_festivals: out.missing_festivals, missing_years: out.missing_years, templates: st.templates, shop_name: st.shopName } });
}));

router.post('/reminders/action', guard(async (req, res) => {
  const { reminder_key: key, action } = req.body || {};
  const year = Number(req.body && req.body.year);
  if (typeof key !== 'string' || !key.trim() || key.length > 300 || !Number.isInteger(year) || year < 2000 || year > 2200
    || !REMINDER_ACTIONS.includes(action)) {
    return fail(res, 400, 'That reminder could not be saved. Close the list, open it again and try once more.');
  }
  const db = await getDb();
  const dup = await db.prepare('SELECT id FROM customer_reminder_actions WHERE reminder_key = ? AND year = ? AND action = ?').get(key, year, action);
  if (!dup) {
    await db.prepare('INSERT INTO customer_reminder_actions (reminder_key, year, action, user_id) VALUES (?, ?, ?, ?)').run(key, year, action, req.user.id);
  }
  res.json({ success: true, data: { reminder_key: key, year, action } });
}));

router.get('/quiet', guard(async (req, res) => {
  const db = await getDb();
  const st = await reminders.loadSettings(db);
  const items = await reminders.goneQuiet(db, { today: todayStr(), months: st.quietMonths });
  res.json({ success: true, data: { items, templates: st.templates, shop_name: st.shopName } });
}));

router.post('/quiet/:customerId/action', guard(async (req, res) => {
  const id = req.params.customerId;
  const action = req.body && req.body.action;
  if (!/^\d{1,9}$/.test(id) || !['quiet_messaged', 'quiet_never'].includes(action)) {
    return fail(res, 400, 'That could not be saved. Go back to the list and try again.');
  }
  const db = await getDb();
  const c = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'customer'").get(id);
  if (!c) return fail(res, 404, 'That customer was not found. Go back to the list and open it again.');
  const year = Number(todayStr().slice(0, 4));
  await db.prepare('INSERT INTO customer_reminder_actions (reminder_key, year, action, user_id) VALUES (?, ?, ?, ?)').run(`quiet|c:${id}`, year, action, req.user.id);
  res.json({ success: true, data: { customer_id: Number(id), action } });
}));

router.get('/unlinked', guard(async (req, res) => {
  const q = String(req.query.search || '').trim().slice(0, 100);
  if (!q) return res.json({ success: true, data: [] });
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const db = await getDb();
  const rows = await db.prepare(`SELECT * FROM customer_slips WHERE sender_customer_id IS NULL
    AND (sender_name ILIKE ? OR receiver_name ILIKE ? OR address ILIKE ? OR card_message ILIKE ?)
    ORDER BY slip_date DESC NULLS LAST, id DESC LIMIT 50`).all(like, like, like, like);
  res.json({ success: true, data: rows });
}));

router.get('/insights', guard(async (req, res) => {
  res.json({ success: true, data: await loadInsights(await getDb()) });
}));

module.exports = router;
