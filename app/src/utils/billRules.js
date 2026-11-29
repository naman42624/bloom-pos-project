// What the bill buttons show, read from the flags the server works out for
// the signed-in role (GET /sales/:id and the quick-sale roll: can_bill and
// bill_locked). Plain functions, no React, so scripts/test-bill-rules.js can
// run them. The screens never re-derive the rules or read the phone clock.

const NO_GSTIN_LINE = 'Add the shop GSTIN in Settings → Bill first';
const EARLIER_DAY_LINE = 'Ask the owner for a bill on an earlier day';

// Whether to show Generate bill: the server's can_bill as { show, reason }.
// A sale (or roll row) without the flag shows nothing.
export function canGenerateBill(sale) {
  const c = sale && sale.can_bill;
  if (!c) return { show: false, reason: '' };
  return { show: !!c.show, reason: c.show ? '' : String(c.reason || '') };
}

// The one line shown in place of the button, or ''. A shop with no GSTIN:
// only the owner can fix it, so only the owner is told; staff see nothing.
export function billHint({ role, sale }) {
  const { show, reason } = canGenerateBill(sale);
  if (show) return '';
  if (reason === 'earlier_day') return EARLIER_DAY_LINE;
  if (reason === 'no_gstin' && role === 'owner') return NO_GSTIN_LINE;
  return '';
}

// A billed sale that is not all refunded refuses item, discount, delivery
// charge, type change, cancel and undo (the server answers 409); the screens
// hide those entry points.
export function billLocksItems(sale) {
  return !!(sale && sale.bill_locked);
}

// A locked billed sale that is not finished yet has no Cancel, so it gets
// Refund instead (the refund route takes a sale in any status; one refund
// per sale, so not once a refund exists).
export function showBilledRefund(sale) {
  return !!(sale && sale.bill_locked && sale.status !== 'cancelled' && sale.status !== 'completed' && !sale.refund);
}

export const cleanBillPrefix = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
export const cleanGstin = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15);
