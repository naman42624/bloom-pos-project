// Small pure helpers for the Reminders tab.

// Only the newest request may change the screen: a slow answer for a chip the user
// has already left must be ignored.
export function makeLatest() {
  let n = 0;
  return { next: () => { n += 1; return n; }, isCurrent: (id) => id === n };
}

// A reminder card must never crash on a missing sender or receiver.
export function safeParty(p) {
  const x = p && typeof p === 'object' ? p : {};
  return { customer_id: x.customer_id || null, name: x.name || '', phone: x.phone || '', relation: x.relation || null };
}

// "Add the 2027 date for Diwali ..." needs the year the server says is missing.
export function missingYear(years, key, fallback) {
  const y = years && years[key];
  return Number.isInteger(y) ? y : fallback;
}
