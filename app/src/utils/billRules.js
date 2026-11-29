// Who may make a bill, and the small input cleaners the bill screens share.
// Plain functions, no React, so scripts/test-bill-rules.js can run them.

const BILL_ROLES = ['owner', 'manager', 'employee', 'counter_staff'];

// Shop-local today as YYYY-MM-DD (the shop runs on India time, same zone
// datetime.js uses for every date the app shows).
export function shopToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// Mirrors POST /sales/:id/bill: four roles, not cancelled, not already billed,
// and only the owner may bill a sale whose bill day is not today.
export function canGenerateBill({ role, sale, today }) {
  if (!sale || sale.has_bill || sale.status === 'cancelled') return { show: false, reason: '' };
  if (!BILL_ROLES.includes(role)) return { show: false, reason: '' };
  if (role !== 'owner' && sale.bill_day !== today) return { show: false, reason: 'earlier_day' };
  return { show: true, reason: '' };
}

// A billed sale refuses item, discount, delivery charge, cancel and undo
// (the server answers 409); the screens hide those entry points.
export function billLocksItems(sale) {
  return !!(sale && sale.has_bill);
}

export const cleanBillPrefix = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
export const cleanGstin = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15);
