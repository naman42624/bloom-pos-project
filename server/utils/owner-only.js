// Sale fields only the owner may see (spec section 8). Stripped from every
// non-owner response that carries a sales row, an audit row or its states.

const OWNER_ONLY_SALE_FIELDS = ['vendor_name', 'vendor_id', 'vendor_order_ref', 'owner_paid_claim_at', 'owner_paid_claim_by', 'owner_money_left'];

function stripFields(o) {
  if (!o || typeof o !== 'object') return;
  for (const k of OWNER_ONLY_SALE_FIELDS) delete o[k];
  if (Array.isArray(o.payments)) stripOwnerPayments(o.payments, 'staff');
}

function parseState(v) {
  if (typeof v !== 'string') return null;
  try { const p = JSON.parse(v); return p && typeof p === 'object' ? p : null; } catch (_e) { return null; }
}

// Mutates and returns obj. No-op for the owner. Walks audit-row states too
// (objects or JSON strings).
function stripOwnerOnly(obj, role) {
  if (role === 'owner' || !obj || typeof obj !== 'object') return obj;
  stripFields(obj);
  for (const key of ['previous_state', 'new_state']) {
    const v = obj[key];
    if (v && typeof v === 'object') stripFields(v);
    else {
      const p = parseState(v);
      if (p) { stripFields(p); obj[key] = JSON.stringify(p); }
    }
  }
  return obj;
}

// A payment the owner took outside the register must not name the owner,
// and its OWNER-... reference (advance, order book) is owner wording too.
function stripOwnerPayments(payments, role) {
  if (role === 'owner' || !Array.isArray(payments)) return payments;
  for (const p of payments) {
    if (!p) continue;
    if (Number(p.outside_register) === 1) { delete p.received_by; delete p.received_by_name; }
    if (typeof p.reference_number === 'string' && p.reference_number.startsWith('OWNER-')) p.reference_number = null;
  }
  return payments;
}

module.exports = { OWNER_ONLY_SALE_FIELDS, stripOwnerOnly, stripOwnerPayments };
