// Merges a customer's app orders and old slips into one History list, newest first.
// Rows: { kind: 'order' | 'slip', date, group, id, data }.
//   group 0 = has a real date, 1 = slip with a day and month only ("Year unknown"), 2 = slip with no date.

const ymd = (v) => {
  if (!v) return '';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

export function mergeTimeline(orders, slips) {
  const rows = [];
  for (const o of orders || []) {
    rows.push({ kind: 'order', date: ymd(o.scheduled_date) || ymd(o.created_at), group: 0, id: o.id, data: o });
  }
  for (const s of slips || []) {
    const date = ymd(s.slip_date);
    let group = 0;
    if (!date) group = 2;
    else if (Number(s.year_unknown) === 1 || s.year_unknown === true) group = 1;
    rows.push({ kind: 'slip', date, group, id: s.id, data: s });
  }
  // Year unknown rows sort by day and month only, so compare "MM-DD".
  const key = (r) => (r.group === 1 ? r.date.slice(5) : r.date);
  rows.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;
    const ka = key(a); const kb = key(b);
    if (ka !== kb) return ka < kb ? 1 : -1;
    if (a.kind !== b.kind) return a.kind === 'order' ? -1 : 1;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
  return rows;
}

// Plain label for the date of a timeline row's slip: "Year unknown" / "No date" otherwise the caller formats the date.
export function timelineDateNote(row) {
  if (!row || row.kind !== 'slip') return '';
  if (row.group === 1) return 'Year unknown';
  if (row.group === 2) return 'No date';
  return '';
}

// GET /customers/:id returns at most this many newest app orders.
export const ORDER_CAP = 20;
// The note under History when the order list may be cut short, or '' when it is complete.
export function orderCapNote(orders) {
  return Array.isArray(orders) && orders.length >= ORDER_CAP
    ? `Showing the ${ORDER_CAP} newest app orders. Search Orders for older ones.` : '';
}
