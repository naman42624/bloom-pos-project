/**
 * "Counter or owner" orders (sales.balance_open = 1, paste-order spec §6.1):
 * the balance is simply due. The rider is not asked to collect it and it is
 * not added to the customer's dues. Every dues/COD path asks these helpers
 * instead of checking the flags inline.
 */

function isOpen(sale) {
  return Number(sale && sale.balance_open) === 1;
}

// Does an unpaid balance on this sale belong in the customer's dues?
function affectsDues(sale) {
  return !isOpen(sale);
}

// May the rider be asked to collect the balance on delivery?
function allowsCod(sale) {
  if (!sale) return true;
  if (sale.is_credit_sale === true || Number(sale.is_credit_sale) === 1) return false;
  return !isOpen(sale);
}

// Sale fields only the owner may see (spec §8). Stripped from every
// non-owner response that carries a sales row.
const OWNER_ONLY_SALE_FIELDS = ['vendor_name', 'vendor_id', 'vendor_order_ref', 'owner_paid_claim_at', 'owner_paid_claim_by'];

function stripOwnerOnlySaleFields(obj) {
  if (obj && typeof obj === 'object') for (const k of OWNER_ONLY_SALE_FIELDS) delete obj[k];
  return obj;
}

module.exports = { affectsDues, allowsCod, OWNER_ONLY_SALE_FIELDS, stripOwnerOnlySaleFields };
