const express = require('express');
const { helperDiscountLimit } = require('../utils/helper-sale');
const { body, validationResult } = require('express-validator');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { normalizeWhatsapp } = require('../utils/gallery-phone');
const { clearTimezoneCache } = require('../utils/time');
const { readGstSettings, cleanHsn } = require('../utils/gst-settings');
const { cleanPrefix, assertBillPrefixFree, assertBillPrefixChangeAllowed } = require('../utils/invoice-number');
const { SHOW_KEYS } = require('../utils/invoice-view');

// Staff money limits (Settings -> Expenses). Same rule as the app: a whole
// number, 1 or more. 0 or empty would make every give need a PIN.
const STAFF_MONEY_LIMITS = {
  advance_daily_limit: 'Advance limit per person per day: type a whole amount in rupees, above 0, like 500.',
  advance_monthly_limit: 'Advance limit per person per month: type a whole amount in rupees, above 0, like 2000.',
  shopping_money_daily_limit: 'Shopping money limit per person per day: type a whole amount in rupees, above 0, like 1000.',
  shopping_money_late_days: 'Mark shopping money late after (days): type a whole number of days, 1 or more, like 3.',
};
function normalizeStaffMoneyLimits(st) {
  for (const [k, message] of Object.entries(STAFF_MONEY_LIMITS)) {
    if (!Object.prototype.hasOwnProperty.call(st, k)) continue;
    const v = String(st[k] == null ? '' : st[k]).trim();
    if (!/^\d{1,7}$/.test(v) || Number(v) < 1) return message;
    st[k] = String(Number(v));
  }
  return null;
}

// Bill settings (Settings -> Bill). Cleans values in place; returns a plain
// message when one is wrong.
function normalizeBillSettings(st) {
  const has = (k) => Object.prototype.hasOwnProperty.call(st, k);
  const rate = (k, label) => {
    if (!has(k)) return null;
    const n = Number(st[k]);
    if (String(st[k]).trim() === '' || !Number.isFinite(n) || n < 0 || n > 40) return `${label} must be a GST percent from 0 to 40.`;
    st[k] = String(n);
    return null;
  };
  const e = rate('gst_delivery_rate', 'Delivery GST') || rate('gst_default_rate', 'GST for custom items');
  if (e) return e;
  for (const k of ['gst_default_hsn', 'gst_delivery_sac']) {
    if (!has(k)) continue;
    const raw = String(st[k] || '').replace(/\s/g, '');
    if (raw && !cleanHsn(raw)) return 'HSN and SAC codes are 4 to 8 numbers, like 0603.';
    st[k] = raw;
  }
  if (has('quick_sale_hsn')) {
    const raw = String(st.quick_sale_hsn || '').replace(/\s/g, '');
    if (!cleanHsn(raw)) return 'The HSN code is 4 to 8 numbers, like 0603.';
    st.quick_sale_hsn = raw;
  }
  if (has('quick_sale_label')) {
    const v = String(st.quick_sale_label || '').trim().slice(0, 30);
    if (!v) return 'Type the name the bill shows, like Fresh Flowers.';
    st.quick_sale_label = v;
  }
  for (const k of ['invoice_prefix', 'credit_note_prefix']) {
    if (!has(k)) continue;
    const raw = String(st[k] || '').trim();
    if (!raw || cleanPrefix(raw) !== raw.toUpperCase()) return 'A bill number start uses only letters and numbers, 1 to 5 of them, like INV.';
    st[k] = raw.toUpperCase();
  }
  if (has('invoice_series_mode') && !['shop', 'all'].includes(st.invoice_series_mode)) return 'Pick one bill number series per shop, or one for all shops.';
  if (has('bill_round_off')) st.bill_round_off = st.bill_round_off === true || st.bill_round_off === '1' || st.bill_round_off === 1 ? '1' : '0';
  if (has('bill_pan')) {
    const p = String(st.bill_pan || '').trim().toUpperCase();
    if (p && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(p)) return 'The PAN has 10 letters and numbers, like ABCDE1234F. Check it or leave it empty.';
    st.bill_pan = p;
  }
  for (const k of ['bill_legal_name', 'bill_terms']) {
    if (has(k)) st[k] = String(st[k] || '').trim().slice(0, k === 'bill_terms' ? 300 : 150);
  }
  if (has('bill_show_fields')) {
    let obj = st.bill_show_fields;
    if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch (err) { obj = {}; } }
    const clean = {};
    for (const k of SHOW_KEYS) if (obj && obj[k] === false) clean[k] = false;
    st.bill_show_fields = JSON.stringify(clean);
  }
  return null;
}
const { listBags, maskAmount, readCashMode } = require('../utils/helper-bags');

// "Raju", "Raju and Priya", "Raju, Priya and Sam"
function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// The refusal copy when any helper at any shop still holds cash, else null.
async function helperCashOut(adb) {
  const locations = await adb.prepare('SELECT id FROM locations ORDER BY id').all();
  const names = new Map(); // staff_id -> name
  let totalPaise = 0;
  for (const loc of locations) {
    for (const b of await listBags(adb, loc.id)) {
      const p = Math.round(Number(b.held) * 100);
      if (p === 0) continue;
      totalPaise += p;
      names.set(b.staff_id, b.name);
    }
  }
  if (names.size === 0) return null;
  return `Collect the cash from ${joinNames([...names.values()])} first (${maskAmount(totalPaise / 100)}).`;
}

const router = express.Router();
router.use(authenticate);

// ─── GET /api/settings ──────────────────────────────────────
// Owner and Manager can view all settings
// ─── GET /api/settings/bill ─────────────────────────────────
// What every staff screen needs to work a bill out exactly as the server
// does (utils/gst.js). No amounts, no secrets.
router.get('/bill', async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const cfg = await readGstSettings(db);
    const billing = await require('../utils/billing').billingOn(db);
    res.json({ success: true, data: { round_off: cfg.roundOff, delivery_rate: cfg.deliveryRate, default_rate: cfg.defaultRate, default_hsn: cfg.defaultHsn, billing_enabled: billing } });
  } catch (error) {
    next(error);
  }
});

router.get('/', authorize('owner', 'manager'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const settings = await db.prepare('SELECT * FROM settings ORDER BY key').all();

    // Convert to key-value object for easier consumption
    const settingsMap = {};
    for (const s of settings) {
      settingsMap[s.key] = {
        value: s.value,
        description: s.description,
        updated_at: s.updated_at,
      };
    }

    res.json({ success: true, data: { settings: settingsMap } });
  } catch (error) {
    next(error);
  }
});

// Shift pass and gallery access: owner only, every change audited.
const SHIFT_SETTING_KEYS = ['shift_pass_required', 'shift_wifi_check', 'gallery_roles'];
const GALLERY_ROLE_CHOICES = ['manager', 'counter_staff', 'employee', 'florist_staff'];
const NEED_SHOP_DEVICE = "Approve the counter computer as a shop device first, or staff can't start a shift.";

function ownerOnlyShiftSettings(req, res, next) {
  const settings = req.body && req.body.settings;
  const touches = settings && typeof settings === 'object'
    && SHIFT_SETTING_KEYS.some((k) => Object.prototype.hasOwnProperty.call(settings, k));
  if (touches && req.user.role !== 'owner') {
    return res.status(403).json({ success: false, message: 'Only the owner can change the shift pass and gallery settings.' });
  }
  return next();
}

// Cleans the three values in place; returns a message when one is wrong.
function normalizeShiftSettings(st) {
  for (const k of ['shift_pass_required', 'shift_wifi_check']) {
    if (!Object.prototype.hasOwnProperty.call(st, k)) continue;
    const v = String(st[k] == null ? '' : st[k]).trim();
    if (v !== '0' && v !== '1') return 'Pick on or off.';
    st[k] = v;
  }
  if (Object.prototype.hasOwnProperty.call(st, 'gallery_roles')) {
    const picked = String(st.gallery_roles == null ? '' : st.gallery_roles)
      .split(',').map((r) => r.trim()).filter(Boolean);
    if (picked.some((r) => !GALLERY_ROLE_CHOICES.includes(r))) {
      return 'Pick who can see the gallery: manager, counter staff, employee or florist.';
    }
    st.gallery_roles = GALLERY_ROLE_CHOICES.filter((r) => picked.includes(r)).join(',');
  }
  return null;
}

// ─── PUT /api/settings ──────────────────────────────────────
// Only Owner can update settings
router.put(
  '/',
  ownerOnlyShiftSettings,
  authorize('owner'),
  [
    body('settings')
      .isObject()
      .withMessage('Settings must be an object of key-value pairs'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const db = getDb();
      const { settings } = req.body;

      // Helper cash mode (spec 11.1): only 'register' or 'bag', and no
      // switch while any helper still holds cash at any shop.
      if (Object.prototype.hasOwnProperty.call(settings, 'helper_cash_mode')) {
        const wanted = String(settings.helper_cash_mode).trim();
        if (wanted !== 'register' && wanted !== 'bag') {
          return res.status(400).json({ success: false, message: 'Pick where helper cash goes: straight to the register, or a separate bag per helper.' });
        }
        settings.helper_cash_mode = wanted;
        const adb = await getAsyncDb();
        const current = await readCashMode(adb);
        if (wanted !== current) {
          const blocked = await helperCashOut(adb);
          if (blocked) return res.status(409).json({ success: false, message: blocked });
        }
      }

      // Billing on/off (utils/billing.js): only '0' or '1'
      if (Object.prototype.hasOwnProperty.call(settings, 'billing_enabled')) {
        const v = String(settings.billing_enabled == null ? '' : settings.billing_enabled).trim();
        if (v !== '0' && v !== '1') return res.status(400).json({ success: false, message: 'Turn billing on or off.' });
        settings.billing_enabled = v;
      }

      // Gallery: the shop WhatsApp number (stored as digits with the country
      // code, or empty to clear it) and the default link life in days.
      if (Object.prototype.hasOwnProperty.call(settings, 'gallery_whatsapp_number')) {
        const raw = String(settings.gallery_whatsapp_number == null ? '' : settings.gallery_whatsapp_number).trim();
        if (raw === '') {
          settings.gallery_whatsapp_number = '';
        } else {
          const phone = normalizeWhatsapp(raw);
          if (!phone) return res.status(400).json({ success: false, message: "Type the shop's WhatsApp number with 10 digits, or with the country code." });
          settings.gallery_whatsapp_number = phone;
        }
      }
      // Gallery watermark: the switch is only off or on. The logo path is set
      // by the logo upload route alone, never typed in here.
      if (Object.prototype.hasOwnProperty.call(settings, 'gallery_watermark_on')) {
        const v = String(settings.gallery_watermark_on == null ? '' : settings.gallery_watermark_on).trim();
        if (v !== '0' && v !== '1') return res.status(400).json({ success: false, message: 'Pick on or off.' });
        settings.gallery_watermark_on = v;
      }
      if (Object.prototype.hasOwnProperty.call(settings, 'gallery_watermark_logo')) {
        return res.status(400).json({ success: false, message: 'Use the logo upload to change the watermark logo.' });
      }
      if (Object.prototype.hasOwnProperty.call(settings, 'gallery_link_default_days')) {
        const v = String(settings.gallery_link_default_days == null ? '' : settings.gallery_link_default_days).trim();
        if (!['7', '30', '90', '0'].includes(v)) return res.status(400).json({ success: false, message: 'Pick 7, 30 or 90 days, or never.' });
        settings.gallery_link_default_days = v;
      }

      // Riders must add a km reading to clock in and out: only off or on.
      if (Object.prototype.hasOwnProperty.call(settings, 'rider_km_required')) {
        const v = String(settings.rider_km_required == null ? '' : settings.rider_km_required).trim();
        if (v !== '0' && v !== '1') return res.status(400).json({ success: false, message: 'Pick on or off.' });
        settings.rider_km_required = v;
      }

      // Sound for urgent alerts: only off or on.
      if (Object.prototype.hasOwnProperty.call(settings, 'urgent_alert_sound')) {
        const v = String(settings.urgent_alert_sound == null ? '' : settings.urgent_alert_sound).trim();
        if (v !== '0' && v !== '1') return res.status(400).json({ success: false, message: 'Pick on or off.' });
        settings.urgent_alert_sound = v;
      }

      // Reminder settings (customer history): plain checks with plain messages.
      for (const [k, max, msg] of [
        ['reminder_lead_days', 30, 'Remind how many days before: type a whole number from 1 to 30.'],
        ['gone_quiet_months', 36, 'Gone quiet after (months): type a whole number from 1 to 36.'],
      ]) {
        if (Object.prototype.hasOwnProperty.call(settings, k)) {
          const raw = String(settings[k] == null ? '' : settings[k]).trim();
          if (!/^\d{1,2}$/.test(raw) || Number(raw) < 1 || Number(raw) > max) return res.status(400).json({ success: false, message: msg });
          settings[k] = String(Number(raw));
        }
      }
      for (const k of ['reminder_template_sender', 'reminder_template_receiver', 'reminder_template_quiet']) {
        if (Object.prototype.hasOwnProperty.call(settings, k)) {
          const v = String(settings[k] == null ? '' : settings[k]).trim();
          if (!v || v.length > 500) return res.status(400).json({ success: false, message: 'Type the message, up to 500 letters.' });
          settings[k] = v;
        }
      }
      if (Object.prototype.hasOwnProperty.call(settings, 'festival_dates')) {
        const bad = { success: false, message: 'Pick a date for each festival.' };
        let parsed = settings.festival_dates;
        if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return res.status(400).json(bad); } }
        const known = new Set(require('../utils/occasions').OCCASIONS.filter((o) => o.kind === 'festival').map((o) => o.key));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return res.status(400).json(bad);
        for (const [yr, byKey] of Object.entries(parsed)) {
          if (!/^\d{4}$/.test(yr) || !byKey || typeof byKey !== 'object' || Array.isArray(byKey)) return res.status(400).json(bad);
          for (const [fk, dv] of Object.entries(byKey)) {
            const okDate = typeof dv === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dv) && new Date(`${dv}T00:00:00Z`).toISOString().slice(0, 10) === dv;
            if (!known.has(fk) || !okDate) return res.status(400).json(bad);
          }
        }
        settings.festival_dates = JSON.stringify(parsed);
      }

      const billErr = normalizeBillSettings(settings);
      if (billErr) return res.status(400).json({ success: false, message: billErr });

      // All-shops bill number start (used in one-series-for-all mode)
      if (Object.prototype.hasOwnProperty.call(settings, 'bill_prefix')) {
        const raw = String(settings.bill_prefix || '').trim();
        const pre = cleanPrefix(raw);
        if (raw && pre !== raw.toUpperCase()) {
          return res.status(400).json({ success: false, message: 'A bill number start uses only letters and numbers, 1 to 5 of them, like INV.' });
        }
        if (pre) {
          const adb = await getAsyncDb();
          const current = await adb.prepare("SELECT value FROM settings WHERE key = 'bill_prefix'").get();
          try {
            if (cleanPrefix(current && current.value) !== pre) {
              await assertBillPrefixFree(adb, pre, { locationId: null });
              await assertBillPrefixChangeAllowed(adb, null, current && current.value, pre);
            }
          } catch (err) {
            if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
            throw err;
          }
        }
        settings.bill_prefix = pre;
      }
      const limitErr = normalizeStaffMoneyLimits(settings);
      if (limitErr) return res.status(400).json({ success: false, message: limitErr });
      const shiftErr = normalizeShiftSettings(settings);
      if (shiftErr) return res.status(400).json({ success: false, message: shiftErr });
      const shiftKeys = SHIFT_SETTING_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(settings, k));
      const adbShift = shiftKeys.length ? await getAsyncDb() : null;
      const shiftBefore = adbShift
        ? await adbShift.prepare(`SELECT id, key, value FROM settings WHERE key IN (${shiftKeys.map(() => '?').join(',')})`).all(...shiftKeys)
        : [];
      // Turning the shift pass on with no shop device would leave staff with
      // no Start shift code to scan.
      const passWas = shiftBefore.find((r) => r.key === 'shift_pass_required');
      if (settings.shift_pass_required === '1' && !(passWas && String(passWas.value) === '1')) {
        const device = await adbShift.prepare('SELECT 1 AS ok FROM shop_devices WHERE removed_at IS NULL LIMIT 1').get();
        if (!device) return res.status(409).json({ success: false, message: NEED_SHOP_DEVICE });
      }

      // Spare bills (bills PR 2): a whole number from 0 to 10. The first
      // spare day is set once by the server, never from here (no backfill).
      if (Object.prototype.hasOwnProperty.call(settings, 'bill_spares_per_day')) {
        const raw = String(settings.bill_spares_per_day).trim();
        if (!/^\d{1,2}$/.test(raw) || Number(raw) > 10) {
          return res.status(400).json({ success: false, message: 'Spare bills each day must be from 0 to 10.' });
        }
        settings.bill_spares_per_day = String(Number(raw));
      }
      delete settings.bill_spares_from;

      const update = db.prepare(
        "UPDATE settings SET value = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?"
      );

      const tx = db.transaction(() => {
        for (const [key, value] of Object.entries(settings)) {
          const existing = db.prepare('SELECT id FROM settings WHERE key = ?').get(key);
          if (existing) {
            update.run(String(value), req.user.id, key);
          }
        }
      });
      tx();
      require('../utils/settings-cache').clearSettingsCache();

      // Shift pass and gallery access: audit each real change, and let the
      // gate see the new values at once.
      for (const row of shiftBefore) {
        const newValue = String(settings[row.key]);
        if (String(row.value) === newValue) continue;
        await adbShift.prepare(`
          INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
          VALUES ('setting', ?, ?, 'setting_changed', ?, ?, CURRENT_TIMESTAMP)
        `).run(row.id, req.user.id, JSON.stringify({ key: row.key, value: row.value }), JSON.stringify({ key: row.key, value: newValue }));
      }
      if (shiftKeys.length) require('../utils/shift-gate').clearShiftSettingsCache();

      // The watermark text or switch changed: rebuild the customer copies in the background
      if ('gallery_watermark_on' in settings || 'shop_name' in settings) {
        require('../utils/gallery-media').startWatermarkBackfill(getAsyncDb);
      }

      // Clear timezone cache if timezone was updated
      if ('timezone' in settings) {
        clearTimezoneCache();
      }

      // Return updated settings
      const allSettings = db.prepare('SELECT * FROM settings ORDER BY key').all();
      const settingsMap = {};
      for (const s of allSettings) {
        settingsMap[s.key] = {
          value: s.value,
          description: s.description,
          updated_at: s.updated_at,
        };
      }

      res.json({
        success: true,
        message: 'Settings updated successfully',
        data: { settings: settingsMap },
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Tax Rates ──────────────────────────────────────────────

// GET /api/settings/tax-rates
router.get('/tax-rates', authorize('owner', 'manager', 'employee', 'counter_staff'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const taxRates = await db
      .prepare('SELECT * FROM tax_rates WHERE is_active = 1 ORDER BY percentage')
      .all();

    res.json({ success: true, data: { taxRates } });
  } catch (error) {
    next(error);
  }
});

// GET /api/settings/shop-info
// The one setting every staff role needs to read: the shop name printed on
// delivery challans / pickup slips. GET / stays owner/manager-only (it holds
// prefs and flags staff shouldn't see), so this exposes shop_name (and the UPI QR) only —
// same narrow-endpoint pattern as /tax-rates above and /auth/staff-roster.
// upi_qr_image_url is the shop's UPI QR, shown on the helper payment screen
// (already public on the customer order page).
router.get('/shop-info', authorize('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'helper'), async (req, res, next) => {
  try {
    const db = await getAsyncDb();
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'shop_name'").get();
    const qr = await db.prepare("SELECT value FROM settings WHERE key = 'upi_qr_image_url'").get();
    const data = { shop_name: row?.value || null, upi_qr_image_url: qr?.value || null };
    // The owner's Billing switch (utils/billing.js): off hides bill buttons
    data.billing_enabled = await require('../utils/billing').billingOn(db);
    // A1: a helper's phone asks for the counter's OK as soon as a discount
    // goes over this, before any money is taken.
    if (req.user.role === 'helper') data.helper_discount_limit = await helperDiscountLimit(db);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

// POST /api/settings/tax-rates
router.post(
  '/tax-rates',
  authorize('owner'),
  [
    body('name').trim().notEmpty().withMessage('Tax name is required'),
    body('percentage')
      .isFloat({ min: 0, max: 100 })
      .withMessage('Percentage must be between 0 and 100'),
    body('is_default').optional().isBoolean(),
  ],
  (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { name, percentage, is_default } = req.body;
      const db = getDb();

      const tx = db.transaction(() => {
        // If marking as default, unset existing default
        if (is_default) {
          db.prepare('UPDATE tax_rates SET is_default = 0').run();
        }

        db.prepare(
          'INSERT INTO tax_rates (name, percentage, is_default, created_by) VALUES (?, ?, ?, ?)'
        ).run(name, percentage, is_default ? 1 : 0, req.user.id);
      });
      tx();

      const taxRates = db
        .prepare('SELECT * FROM tax_rates WHERE is_active = 1 ORDER BY percentage')
        .all();

      res.status(201).json({
        success: true,
        message: 'Tax rate created',
        data: { taxRates },
      });
    } catch (error) {
      next(error);
    }
  }
);

// PUT /api/settings/tax-rates/:id
router.put(
  '/tax-rates/:id',
  authorize('owner'),
  [
    body('name').optional().trim().notEmpty(),
    body('percentage').optional().isFloat({ min: 0, max: 100 }),
    body('is_default').optional().isBoolean(),
    body('is_active').optional().isBoolean(),
  ],
  (req, res, next) => {
    try {
      const db = getDb();
      const existing = db
        .prepare('SELECT id FROM tax_rates WHERE id = ?')
        .get(req.params.id);

      if (!existing) {
        return res.status(404).json({ success: false, message: 'Tax rate not found' });
      }

      const { name, percentage, is_default, is_active } = req.body;

      const tx = db.transaction(() => {
        if (is_default) {
          db.prepare('UPDATE tax_rates SET is_default = 0').run();
        }

        const updates = [];
        const values = [];

        if (name !== undefined) { updates.push('name = ?'); values.push(name); }
        if (percentage !== undefined) { updates.push('percentage = ?'); values.push(percentage); }
        if (is_default !== undefined) { updates.push('is_default = ?'); values.push(is_default ? 1 : 0); }
        if (is_active !== undefined) { updates.push('is_active = ?'); values.push(is_active ? 1 : 0); }

        if (updates.length > 0) {
          updates.push("updated_at = CURRENT_TIMESTAMP");
          values.push(parseInt(req.params.id));
          db.prepare(`UPDATE tax_rates SET ${updates.join(', ')} WHERE id = ?`).run(...values);
        }
      });
      tx();

      const taxRates = db
        .prepare('SELECT * FROM tax_rates WHERE is_active = 1 ORDER BY percentage')
        .all();

      res.json({
        success: true,
        message: 'Tax rate updated',
        data: { taxRates },
      });
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
