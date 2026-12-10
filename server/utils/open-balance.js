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

module.exports = { affectsDues, allowsCod };
