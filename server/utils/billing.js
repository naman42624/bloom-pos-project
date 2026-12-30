/* Billing on/off (owner switch, 2026-12-26). Setting billing_enabled:
 * '1' (default, nothing changes) or '0'. While it is '0':
 *   - no bill numbers are given: Generate Bill, the buyer-GSTIN bill at
 *     checkout, the bill/receipt print view, spare bills, paper bills and
 *     Accounting all answer 409 with BILLING_OFF_MESSAGE;
 *   - each shop day is closed with 0 spare bills and no spare reminder is
 *     sent, so turning billing back on never back-fills numbers for days it
 *     was off (utils/bill-spares.js);
 *   - a refund on a sale that already had a bill still gets its credit note
 *     number, so the bill books stay complete.
 * Anything missing or not '0' counts as on. */
const { getDb: getAsyncDb } = require('../config/database-async');

const BILLING_OFF_MESSAGE = 'Billing is turned off. The owner can turn it on in Settings → Billing.';

async function billingOn(db) {
  const conn = db || await getAsyncDb();
  const row = await conn.prepare("SELECT value FROM settings WHERE key = 'billing_enabled'").get();
  return !(row && String(row.value) === '0');
}

// Express middleware: 409 while billing is off
function requireBilling() {
  return async (req, res, next) => {
    try {
      if (await billingOn()) return next();
      return res.status(409).json({ success: false, code: 'BILLING_OFF', message: BILLING_OFF_MESSAGE });
    } catch (err) { return next(err); }
  };
}

module.exports = { billingOn, requireBilling, BILLING_OFF_MESSAGE };
