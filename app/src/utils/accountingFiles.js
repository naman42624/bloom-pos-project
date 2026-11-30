/* Accounting (owner only, bills PR 3, 2026-12-01): the two downloads.
 *
 *   "Excel for accountant"  GET /api/accounting/export.xlsx, saved as a file
 *   "All bills as PDF"      every bill and credit note in the range
 *                           (GET /api/accounting/bills, 500 a page) in one
 *                           document: a cover page, then one per page
 *
 * The pure parts (buildBillsPdfHtml, scopeCss, docParts, fetchAllBills, the
 * copy) are tested by scripts/test-accounting-files.js. The rest only moves
 * bytes: no figure is worked out here, every amount is the server's view.
 */
import { Platform } from 'react-native';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';
import { buildInvoiceA4Html, buildCreditNoteHtml } from './invoiceHtml';
import { shopSlug } from './accountingRules';

export const FILE_ERROR = "Couldn't make the file. Check the internet and try again.";
export const PRINT_HINT = "Pick 'Save as PDF' in the print window.";
export const POPUP_BLOCKED = 'Allow pop-ups for this site, then try again.';
export const CN_CANCELLED = 'Bill cancelled — not in totals'; // server acc.creditNoteStatus
export const PAGE_SIZE = 500; // server MAX_PAGE
export const BIG_RANGE = 1500;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// 'YYYY-MM-DD' -> '22 Nov 2026'
function plainDay(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  return m ? `${Number(m[3])} ${MONTHS_SHORT[Number(m[2]) - 1]} ${m[1]}` : '';
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export const isBigRange = (total) => Number(total) > BIG_RANGE;
export const bigRangeMessage = (total) => `This range has ${total} bills. Making the file can take a minute. Go ahead?`;

// A failed download's body: the server's plain message when it is JSON
export function fileError(text) {
  try {
    const body = JSON.parse(String(text || ''));
    if (body && typeof body.message === 'string' && body.message.trim()) return body.message;
  } catch (e) { /* not JSON (a proxy page, nothing at all) */ }
  return FILE_ERROR;
}

// The PDF's name (the print window's title is what "Save as PDF" offers)
export function pdfFileTitle({ shopName, locationId, from, to }) {
  return `${shopSlug(shopName, locationId)}-bills-${from}-to-${to}`;
}

// The <style> and the <body> of one full bill document
export function docParts(html) {
  const s = String(html || '');
  const css = (/<style[^>]*>([\s\S]*?)<\/style>/i.exec(s) || [])[1] || '';
  const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(s);
  return { css, body: body ? body[1] : s };
}

// Each bill layout's CSS kept to its own wrapper, so a bill and a credit
// note can share one page set: `body` becomes the wrapper, `*` covers it,
// every other selector is put under it, and @page is dropped (the joined
// document has one). The layouts' CSS is flat: no nested blocks.
export function scopeCss(css, scope) {
  const out = [];
  String(css || '').split('}').forEach((chunk) => {
    const i = chunk.indexOf('{');
    if (i < 0) return;
    const sel = chunk.slice(0, i).trim();
    const decl = chunk.slice(i + 1).trim();
    if (!sel || sel.startsWith('@')) return;
    const scoped = sel.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
      if (x === '*') return `${scope}, ${scope} *`;
      if (x === 'body' || x === 'html') return scope;
      return `${scope} ${x}`;
    }).join(', ');
    out.push(`${scoped} { ${decl} }`);
  });
  return out.join('\n');
}

const LAYOUTS = {
  bill: { cls: 'lay-a4', build: buildInvoiceA4Html },
  credit_note: { cls: 'lay-cn', build: buildCreditNoteHtml },
};

const PAGE_CSS = `
  @page { size: A4 portrait; margin: 14mm; }
  html, body { margin: 0; padding: 0; background: #FFF; }
  .page { position: relative; }
  .brk { page-break-after: always; break-after: page; }
  .banner { border: 2px solid #000; padding: 2mm 3mm; margin: 0 auto 4mm; font: bold 14px Arial, Helvetica, sans-serif; text-align: center; max-width: 120mm; }
  .cover { font-family: Arial, Helvetica, sans-serif; color: #000; font-size: 14px; line-height: 1.5; }
  .cover h1 { font-size: 26px; margin: 0 0 2mm; }
  .cover .range { font-size: 18px; margin-bottom: 6mm; }
  .cover .counts { font-size: 16px; font-weight: bold; margin-bottom: 6mm; }
  .cover .none { font-size: 16px; margin: 6mm 0; }
  .cover h2 { font-size: 16px; margin: 6mm 0 2mm; border-bottom: 1px solid #000; padding-bottom: 1mm; }
  .cover .nu { display: flex; gap: 6mm; padding: 1mm 0; border-bottom: 1px solid #DDD; }
  .cover .nu .no { font-weight: bold; min-width: 45mm; }
  .cover .nu .day { min-width: 28mm; }
`;

// One document for "All bills as PDF": a cover page (shop, range, how many
// bills and credit notes, the Not used spares), then each item on its own
// page in the given order. Pure.
export function buildBillsPdfHtml({ items, notUsed, rangeLabel, shopName, locationId, title: docTitle } = {}) {
  const list = Array.isArray(items) ? items : [];
  const spares = Array.isArray(notUsed) ? notUsed : [];
  const shop = shopName ? String(shopName) : (locationId == null || locationId === '' ? 'All shops' : `Shop ${locationId}`);
  const bills = list.filter((x) => x && x.kind === 'bill').length;
  const notes = list.filter((x) => x && x.kind === 'credit_note').length;

  const cover = [
    '<div class="cover">',
    `<h1>${esc(shop)}</h1>`,
    `<div class="range">Bills for ${esc(rangeLabel || '')}</div>`,
    list.length
      ? `<div class="counts">${plural(bills, 'bill', 'bills')} · ${plural(notes, 'credit note', 'credit notes')}</div>`
      : '<div class="none">No bills in this range.</div>',
    spares.length ? `<h2>Not used spare bills · ${spares.length}</h2>` : '',
    ...spares.map((s) => `<div class="nu"><span class="no">${esc(s && s.number)}</span><span class="day">${esc(plainDay(s && s.day))}</span><span class="note">${esc((s && s.note) || '')}</span></div>`),
    '</div>',
  ].join('');

  const css = {};
  const bodies = [cover];
  for (const it of list) {
    const lay = LAYOUTS[it && it.kind];
    if (!lay) continue;
    const parts = docParts(lay.build((it && it.view) || {}));
    if (!(lay.cls in css)) css[lay.cls] = scopeCss(parts.css, `.${lay.cls}`);
    const banner = it.status === CN_CANCELLED ? `<div class="banner">${esc(CN_CANCELLED)}</div>` : '';
    bodies.push(`${banner}<div class="${lay.cls}">${parts.body}</div>`);
  }

  const pages = bodies.map((b, i) => `<section class="page${i < bodies.length - 1 ? ' brk' : ''}">${b}</section>`).join('\n');
  // the window's title is the name "Save as PDF" offers
  const title = docTitle || `Bills · ${shop} · ${rangeLabel || ''}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PAGE_CSS}\n${Object.values(css).join('\n')}</style></head><body>\n${pages}\n</body></html>`;
}

// Every page of /accounting/bills (500 each). fetchPage(offset, limit)
// returns the route's data. The next page starts after the page the server
// used (a skipped view must not repeat or stall the loop). onFirst(total),
// when given, runs after the first page: false stops (returns null).
export async function fetchAllBills(fetchPage, { onFirst } = {}) {
  const first = (await fetchPage(0, PAGE_SIZE)) || {};
  const total = Number(first.total) || 0;
  if (onFirst && !(await onFirst(total))) return null;
  const items = [...(first.items || [])];
  let offset = 0;
  let step = Number(first.limit) || PAGE_SIZE;
  while (offset + step < total) {
    offset += step;
    const next = (await fetchPage(offset, PAGE_SIZE)) || {};
    const got = next.items || [];
    items.push(...got);
    step = Number(next.limit) || PAGE_SIZE;
  }
  return { items, notUsed: first.not_used || [], total };
}

// ─── Excel ───────────────────────────────────────────────────
// Native: save to the document folder with the token, then the share sheet.
// Web: fetch with the token, then a <a download> click. Throws { message }.
export async function downloadExcel({ url, token, fileName }) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (Platform.OS === 'web') {
    let res;
    try {
      res = await fetch(url, { headers });
    } catch (e) {
      throw { message: FILE_ERROR };
    }
    if (!res.ok) throw { message: fileError(await res.text().catch(() => '')) };
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    return { fileName };
  }
  const target = `${FileSystem.documentDirectory}${fileName}`;
  let res;
  try {
    res = await FileSystem.downloadAsync(url, target, { headers });
  } catch (e) {
    throw { message: FILE_ERROR };
  }
  if (!res || res.status < 200 || res.status >= 300) {
    // the error body was saved in place of the file
    const text = await FileSystem.readAsStringAsync(target).catch(() => '');
    await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
    throw { message: fileError(text) };
  }
  await Sharing.shareAsync(res.uri, { mimeType: XLSX_MIME, dialogTitle: 'Excel for accountant', UTI: 'org.openxmlformats.spreadsheetml.sheet' });
  return { fileName, uri: res.uri };
}

// ─── Bills PDF ───────────────────────────────────────────────
// Web: open the window inside the tap, before any await, or it is blocked.
// Returns null when the browser blocked it.
export function openPrintWindow() {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  const win = window.open('', '_blank');
  if (!win) return null;
  try {
    win.document.write('<!doctype html><title>Making the file…</title><p style="font:18px Arial,sans-serif;padding:24px">Making the file… This page fills in by itself.</p>');
  } catch (e) { /* the page fills in later */ }
  return win;
}

// Web: put the document in the window, wait for it to load, then print.
export function printInWindow(win, html) {
  if (!win || win.closed) return false;
  win.document.open();
  win.document.write(html);
  win.document.close();
  let tries = 0;
  const go = () => {
    if (win.closed) return;
    if (win.document.readyState !== 'complete' && tries < 50) {
      tries += 1;
      setTimeout(go, 100);
      return;
    }
    win.focus();
    win.print();
  };
  setTimeout(go, 100);
  return true;
}

// Native: the PDF file, then the share sheet
export async function shareBillsPdf(html) {
  const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
  await Sharing.shareAsync(uri, { mimeType: 'application/pdf', dialogTitle: 'All bills as PDF', UTI: 'com.adobe.pdf' });
  return uri;
}
