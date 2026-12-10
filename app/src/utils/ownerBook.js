// Owner's order book (spec section 7): pure helpers for the screen,
// the printed statement and the WhatsApp-ready summary.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The financial year (1 April to 31 March) a YYYY-MM-DD date falls in.
export function financialYear(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const start = Number(m[2]) >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

// The financial year before the one dateStr falls in.
export function previousFinancialYear(dateStr) {
  const fy = financialYear(dateStr);
  if (!fy) return null;
  const start = Number(fy.from.slice(0, 4)) - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

// "2026-27" for the year starting 1 April 2026.
export function financialYearLabel(fy) {
  if (!fy) return '';
  const start = Number(fy.from.slice(0, 4));
  return `${start}-${String(start + 1).slice(2)}`;
}

// Indian grouping: 125000 -> "₹1,25,000"; keeps up to 2 decimals.
export function formatRupees(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  const neg = v < 0;
  const abs = Math.abs(v);
  const whole = Math.floor(abs);
  const paise = Math.round((abs - whole) * 100);
  const s = String(whole);
  let grouped = s;
  if (s.length > 3) {
    const last3 = s.slice(-3);
    const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    grouped = `${rest},${last3}`;
  }
  const dec = paise ? `.${String(paise).padStart(2, '0')}` : '';
  return `${neg ? '-' : ''}₹${grouped}${dec}`;
}

// "2026-12-10" -> "10 Dec"
export function shortDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
}

// "2026-12-10" -> "10 Dec 2026"
export function longDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

// Our order number: many orders have no bill number yet.
export const orderNo = (o) => (o && (o.invoice_number || o.sale_number)) || '';

const clip = (s, max) => {
  const t = String(s || '').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

// One statement row as WhatsApp text:
// "10 Dec · #INV-12 (their 556) · Bunch… · ₹1,000 · left ₹1,000"
function rowText(r) {
  const no = orderNo(r);
  const parts = [shortDate(r.date)];
  if (no) parts.push(`#${no}${r.vendor_order_ref ? ` (their ${r.vendor_order_ref})` : ''}`);
  else if (r.vendor_order_ref) parts.push(`their ${r.vendor_order_ref}`);
  if (r.items_short) parts.push(clip(r.items_short, 24));
  parts.push(formatRupees(r.total));
  parts.push(Number(r.left) > 0 ? `left ${formatRupees(r.left)}` : 'paid');
  return parts.filter(Boolean).join(' · ');
}

const totalsText = (t) => `Total ${formatRupees(t.total)} · Paid ${formatRupees(t.paid)} · Left ${formatRupees(t.left)}`;

export function statementText(statement) {
  const s = statement || {};
  const rows = s.rows || [];
  const totals = s.totals || { total: 0, paid: 0, left: 0 };
  const lines = [];
  if (s.party && s.party.name) lines.push(s.party.name);
  if (s.from && s.to) lines.push(`${longDate(s.from)} to ${longDate(s.to)}`);
  if (lines.length) lines.push('');
  for (const r of rows) lines.push(rowText(r));
  if (!rows.length) lines.push('No orders in these dates.');
  lines.push('');
  lines.push(totalsText(totals));
  return lines.join('\n');
}

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// A4 statement for Print / Save PDF. Every value is escaped (item names and
// vendor refs are typed by people).
export function statementHtml(statement, shopName) {
  const s = statement || {};
  const rows = s.rows || [];
  const totals = s.totals || { total: 0, paid: 0, left: 0 };
  const td = 'padding:6px 8px;border-bottom:1px solid #ddd;font-size:12px;vertical-align:top;';
  const num = `${td}text-align:right;white-space:nowrap;`;
  const th = 'padding:6px 8px;border-bottom:2px solid #333;font-size:12px;text-align:left;';
  const body = rows.length
    ? rows.map((r) => `<tr>
        <td style="${td}white-space:nowrap;">${esc(shortDate(r.date))}</td>
        <td style="${td}">${esc(orderNo(r))}</td>
        <td style="${td}">${esc(r.vendor_order_ref || '')}</td>
        <td style="${td}">${esc(r.items_short || '')}</td>
        <td style="${num}">${esc(formatRupees(r.total))}</td>
        <td style="${num}">${esc(formatRupees(r.paid))}</td>
        <td style="${num}">${esc(formatRupees(r.left))}</td>
      </tr>`).join('')
    : `<tr><td colspan="7" style="${td}">No orders in these dates.</td></tr>`;
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#111;padding:16px;">
    <div style="font-size:18px;font-weight:bold;">${esc(shopName || '')}</div>
    <div style="font-size:15px;margin-top:8px;">Statement for <b>${esc((s.party && s.party.name) || '')}</b></div>
    <div style="font-size:12px;color:#444;margin-top:2px;">${esc(longDate(s.from))} to ${esc(longDate(s.to))}</div>
    <table style="width:100%;border-collapse:collapse;margin-top:12px;">
      <thead><tr>
        <th style="${th}">Date</th><th style="${th}">Our no.</th><th style="${th}">Their no.</th><th style="${th}">Items</th>
        <th style="${th}text-align:right;">Amount</th><th style="${th}text-align:right;">Paid</th><th style="${th}text-align:right;">Left</th>
      </tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr>
        <td colspan="4" style="${td}font-weight:bold;border-top:2px solid #333;">Total</td>
        <td style="${num}font-weight:bold;border-top:2px solid #333;">${esc(formatRupees(totals.total))}</td>
        <td style="${num}font-weight:bold;border-top:2px solid #333;">${esc(formatRupees(totals.paid))}</td>
        <td style="${num}font-weight:bold;border-top:2px solid #333;">${esc(formatRupees(totals.left))}</td>
      </tr></tfoot>
    </table>
  </div>`;
}

// The statement query for a book group, or null when the group has no party
// a statement can be made for (orders with no customer at all).
export function statementParams(group) {
  if (!group) return null;
  if (group.vendor_id != null) return { vendor_id: group.vendor_id };
  if (group.kind === 'vendor' && group.name) return { vendor_name: group.name };
  if (group.customer_id != null) return { customer_id: group.customer_id };
  return null;
}

// Sum of what is left on the picked orders (never below 0 per order).
export function selectedDue(orders, selectedIds) {
  const pick = new Set(selectedIds || []);
  let sum = 0;
  for (const o of orders || []) if (pick.has(o.id)) sum += Math.max(0, Number(o.left) || 0);
  return Math.round(sum * 100) / 100;
}

// Plain copy for a mark-paid result {marked, amount, skipped}.
export function markPaidMessage(res) {
  const r = res || {};
  const marked = Number(r.marked) || 0;
  const skipped = Number(r.skipped) || 0;
  const parts = [];
  if (marked > 0) parts.push(`Marked ${marked} order${marked === 1 ? '' : 's'} paid, ${formatRupees(r.amount)}.`);
  else if (skipped === 0) parts.push('Nothing was left to pay on these orders.');
  if (skipped > 0) parts.push(`${skipped} could not be marked. Pull down to see the latest.`);
  return parts.join(' ');
}
