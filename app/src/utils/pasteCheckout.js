// Pure helpers for the extra fields Quick Checkout sends for phone and online
// orders (most of them only for an order pasted from WhatsApp).

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Reads what the owner typed in the advance box. Allows a leading rupee sign
// and commas ("₹1,200" is 1200). Returns null when it is not an amount above 0.
export function parseAdvance(text) {
  const t = String(text == null ? '' : text).trim().replace(/^₹\s*/, '').replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = money(t);
  return n > 0 ? n : null;
}

// What is left to pay after the owner's advance (or all of it paid). Never below 0.
export function amountLeft(grandTotal, advanceText, paidInFull) {
  const total = money(grandTotal);
  if (paidInFull) return 0;
  const adv = parseAdvance(advanceText) || 0;
  return Math.max(0, money(total - adv));
}

// What to add to the sale body. A typed order with rush off and a mode other
// than "Counter or owner" adds nothing, so its body stays what it always was.
// Owner fields (advance, vendor) go out only for the owner on a pasted order.
export function pasteSaleExtras({ pasted, paymentMode, isOwner, advance, paidInFull, grandTotal, vendorId, vendorRef, rush }) {
  const out = {};
  if (paymentMode === 'open') out.balance_open = true;
  if (rush) out.priority = 'rush';
  if (pasted && isOwner) {
    const method = advance && advance.method === 'cash' ? 'cash' : 'upi';
    const amount = paidInFull ? money(grandTotal) : money(advance && advance.amount);
    if (amount > 0) out.owner_advance = { amount, method };
    if (vendorId) out.vendor_id = vendorId;
    const ref = String(vendorRef || '').trim();
    if (ref) out.vendor_order_ref = ref;
  }
  return out;
}

// A pasted order has no separate sender/receiver details to insist on:
// only an address (for a delivery) and at least one item.
export function pasteValidation({ pasted, needsDelivery, address, itemCount }) {
  if (!pasted) return [];
  const errors = [];
  if (needsDelivery && !String(address || '').trim()) errors.push('Delivery address is required.');
  if (!itemCount) errors.push('Add at least one item.');
  return errors;
}
