// Pure rules for the notification list screen. No React in here.
import { alertKeyOf } from './alertRules';

export const PAGE_SIZE = 30;

const unread = (n) => Number(n.is_read) !== 1;
const needsAttention = (n) => n.priority === 'urgent' && unread(n);

// Rows to draw. People who get urgent alerts see two sections; everyone else
// one plain list. The server already sorts unread urgent first.
export function buildItems(rows, alertRole) {
  const list = Array.isArray(rows) ? rows : [];
  const toRow = (n) => ({ kind: 'row', key: `r:${n.id}`, row: n });
  if (!alertRole) return list.map(toRow);
  if (list.length === 0) return [];
  const needs = list.filter(needsAttention);
  const rest = list.filter((n) => !needsAttention(n));
  const items = [{ kind: 'header', key: 'h:needs', title: 'Needs attention' }];
  if (needs.length) items.push(...needs.map(toRow));
  else items.push({ kind: 'note', key: 'n:none', text: 'Nothing needs your attention right now.' });
  if (rest.length) items.push({ kind: 'header', key: 'h:rest', title: 'Everything else' }, ...rest.map(toRow));
  return items;
}

// Same list object back when nothing changed, so the screen does not redraw.
function mapRows(rows, test, change) {
  let hit = false;
  const next = rows.map((n) => {
    if (!test(n)) return n;
    hit = true;
    return { ...n, ...change };
  });
  return hit ? next : rows;
}

// Someone answered this alert (here or on another device).
export function markKeyRead(rows, key) {
  return mapRows(rows, (n) => n.priority === 'urgent' && unread(n) && alertKeyOf(n) === key, { is_read: 1 });
}

export function markIdRead(rows, id) {
  return mapRows(rows, (n) => Number(n.id) === Number(id) && unread(n), { is_read: 1 });
}

export function markRoutineRead(rows) {
  return mapRows(rows, (n) => n.priority !== 'urgent' && unread(n), { is_read: 1 });
}

export function routineUnread(rows) {
  return rows.filter((n) => n.priority !== 'urgent' && unread(n)).length;
}

// An older page, without repeating rows the list moved under us.
export function addPage(rows, page) {
  const seen = new Set(rows.map((n) => Number(n.id)));
  const fresh = (page || []).filter((n) => !seen.has(Number(n.id)));
  return fresh.length ? rows.concat(fresh) : rows;
}

// A quiet reload asks for everything already on screen, never less than a page.
export function reloadLimit(loaded) {
  return Math.max(PAGE_SIZE, loaded);
}

export function hasMore(received, asked) {
  return received >= asked;
}

// Alerts answered lately. seq counts every key ever added, so each screen can
// take only what is new to it.
export function addCleared(cleared, keys) {
  return { seq: cleared.seq + keys.length, keys: cleared.keys.concat(keys).slice(-100) };
}

export function keysSince(cleared, seq) {
  const added = cleared.seq - seq;
  return added > 0 ? cleared.keys.slice(-added) : [];
}

// An alert can be raised again after it was answered (a late order tried
// again): forget the old answer. Changes the set.
export function dropRaised(keys, rows) {
  for (const n of rows) if (needsAttention(n)) keys.delete(alertKeyOf(n));
}
