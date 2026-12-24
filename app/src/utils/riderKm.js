// Pure helpers for the rider km account (Km reading form, account view).
const trim1 = (n) => String(Math.round(Number(n) * 10) / 10);

// Arriving and Going home alternate; start on Arriving. Only a last Arriving
// dated today (shop day) suggests Going home: after a missed Going home the
// next morning starts on Arriving again (spec 7).
export function suggestKind(lastReading, today = shopToday()) {
  if (!lastReading || lastReading.kind !== 'arrive') return 'arrive';
  if (lastReading.read_at && String(lastReading.read_at).slice(0, 10) !== today) return 'arrive';
  return 'leave';
}

const LAST_KIND_WORDS = { arrive: 'Arriving', leave: 'Going home' };

// "Last: Arriving 12,340 · 9:12 am" today; the date instead of the time on
// an earlier day ("Last: Arriving 1,000 · 14 Nov"). Null for a typed reading.
export function lastReadingLine(last, today = shopToday()) {
  if (!last || last.kind === 'typed' || last.meter == null) return null;
  const day = String(last.read_at || '').slice(0, 10);
  const when = day && day !== today ? dayLabel(last.read_at) : clockText(last.read_at);
  return `Last: ${LAST_KIND_WORDS[last.kind] || ''} ${Number(last.meter).toLocaleString('en-IN')} · ${when}`;
}

// Shown under the meter: the work done since the last Arriving reading.
export function workKmText(lastReading, meter) {
  if (!lastReading || lastReading.kind !== 'arrive') return null;
  if (meter === '' || meter === null || meter === undefined) return null;
  const m = Number(meter);
  const last = Number(lastReading.meter);
  if (!Number.isFinite(m) || !Number.isFinite(last) || m <= last) return null;
  return `→ ${trim1(m - last)} km of work`;
}

export function stretchLabel(stretch) {
  const s = stretch || {};
  const km = trim1(s.km || 0);
  if (s.kind === 'home') return `Home ride ${km} km (not paid)`;
  if (s.kind === 'typed') return `${km} km (typed)`;
  if (s.kind === 'gap') {
    if (!s.answer) return `Gap ${km} km — answer`;
    if (s.answer.answer === 'typed') return `Gap ${km} km · ${trim1(s.answer.work_km || 0)} km work`;
    return `Gap ${km} km · no work`;
  }
  return `${km} km`;
}

const rupees = (paise) => `₹${(Math.abs(Number(paise) || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

// "₹336"; signed adds "−" for a negative amount ("−₹200").
export function moneyText(paise, signed = false) {
  return `${signed && Number(paise) < 0 ? '−' : ''}${rupees(paise)}`;
}

export function netText(name, paise) {
  const p = Number(paise) || 0;
  if (p > 0) return `Shop pays ${name} ${rupees(p)}`;
  if (p < 0) return `${name} owes ${rupees(p)}`;
  return 'Nothing to pay';
}

// "9:12 am" for a "YYYY-MM-DD HH:MM:SS" shop-local string.
export function clockText(readAt) {
  const m = /(\d{1,2}):(\d{2})/.exec(String(readAt || '').split(/[ T]/)[1] || '');
  if (!m) return '';
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h >= 12 ? 'pm' : 'am'}`;
}

const pad2 = (n) => String(n).padStart(2, '0');
const dateOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const dateTimeOf = (d) => `${dateOf(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

// A picked time can never be later than now (the server refuses the future).
export function clampToNow(picked, now = new Date()) {
  return picked.getTime() > now.getTime() ? new Date(now.getTime()) : picked;
}

// The read_at to send, or undefined to let the server stamp now.
// Typed km: today -> undefined; an earlier day -> noon. Meter: the picked
// date and time, held back to now.
export function readAtFor({ typedMode, when, now = new Date() }) {
  if (!when) return undefined;
  if (typedMode) return dateOf(when) === dateOf(now) ? undefined : `${dateOf(when)} 12:00`;
  return dateTimeOf(clampToNow(when, now));
}

// ─── Rider km screen: settle sheet, money card, history ──────
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHOP_TZ = 'Asia/Kolkata';

// "10 Nov" for a shop-local "YYYY-MM-DD[ HH:MM:SS]".
export function dayLabel(local) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(local || ''));
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
}

// When a Km rate counts from: "from 1 Nov", or "since the start" for the
// first rate the server seeded (effective 2000-01-01), which has no real day.
export const SEED_RATE_DATE = '2000-01-01';
export function rateFromText(effectiveFrom) {
  if (String(effectiveFrom || '').slice(0, 10) === SEED_RATE_DATE) return 'since the start';
  return `from ${dayLabel(effectiveFrom)}`;
}

// "12–14 Nov", "12 Nov", or "31 Oct – 2 Nov" for two shop-local times.
export function rangeLabel(fromLocal, toLocal) {
  const a = String(fromLocal || '').slice(0, 10);
  const b = String(toLocal || '').slice(0, 10);
  if (!a || a === b) return dayLabel(b || a);
  if (a.slice(0, 7) === b.slice(0, 7)) return `${Number(a.slice(8, 10))}–${dayLabel(b)}`;
  return `${dayLabel(a)} – ${dayLabel(b)}`;
}

// A server created_at (an instant) as the shop day, "8 Nov".
export function shopDayOf(instant) {
  const d = new Date(instant);
  if (Number.isNaN(d.getTime())) return '';
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: SHOP_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)) parts[p.type] = p.value;
  return dayLabel(`${parts.year}-${parts.month}-${parts.day}`);
}

// Settle sheet day lines: "10 Nov  46 km", "11 Nov  66 km (2 trips)".
export function settleDays(lines) {
  return ((lines && lines.stretches_by_day) || [])
    .filter((d) => Number(d.paid_km) > 0)
    .map((d) => {
      const trips = (d.stretches || []).filter((s) => Number(s.paid_km) > 0).length;
      return { date: d.date, label: dayLabel(d.date), text: `${trim1(d.paid_km)} km${trips > 1 ? ` (${trips} trips)` : ''}` };
    });
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Settle sheet money lines (spec 9 sketch), each { key, label, paise } with
// paise signed as it moves the total. Lines that are 0 are left out.
export function settleMoneyLines(lines, name) {
  const l = lines || {};
  const out = [];
  for (const g of l.by_rate || []) {
    out.push({ key: `rate${g.rate}`, label: `${trim1(g.km)} km × ₹${trim1(g.rate)}`, paise: Number(g.amount_paise) || 0 });
  }
  if (Number(l.petrol_taken_paise)) {
    out.push({ key: 'petrol', label: `Petrol taken (${(l.petrol || []).length})`, paise: -Number(l.petrol_taken_paise) });
  }
  if (Number(l.carried_in_paise)) out.push({ key: 'carry', label: 'Carried from last time', paise: Number(l.carried_in_paise) });
  if (Number(l.supply_held_paise)) out.push({ key: 'supply', label: `Supply money with ${name}`, paise: -Number(l.supply_held_paise) });
  if (Number(l.cod_held_paise)) {
    const n = (l.cod || []).filter((d) => Number(d.cash_paise) > 0 || d.own_upi).length;
    out.push({ key: 'cod', label: `COD with ${name} (${plural(n, 'order', 'orders')})`, paise: -Number(l.cod_held_paise) });
  }
  return out;
}

// COD orders that have a UPI part: each gets a "Paid to {Name}'s own UPI" switch.
export function upiCodOrders(lines) {
  return ((lines && lines.cod) || []).filter((d) => Number(d.upi_paise) > 0);
}

// The buttons by the sign of the net (Task 3 actions table).
export function settleChoices(net, name, { owner = false } = {}) {
  const n = Number(net) || 0;
  if (n > 0) {
    return { primary: { action: 'pay', label: `Pay ${name} ${rupees(n)}` }, carry: `Carry ${rupees(n)} to next time`, take: null, salary: owner ? 'Take from salary' : null };
  }
  if (n < 0) {
    return { primary: { action: 'carry', label: `Carry ${rupees(n)} to next time` }, carry: null, take: 'Take some now', salary: owner ? 'Take from salary' : null };
  }
  return { primary: { action: 'zero', label: 'Settle' }, carry: null, take: null, salary: null };
}

const METHOD_WORDS = { cash: 'Cash', upi: 'UPI' };
const amountWords = (amount) => `₹${String(amount || '0').trim()}`;

export function moveButtonLabel(action, name, amount, method) {
  const m = METHOD_WORDS[method] || '';
  return action === 'pay'
    ? `Pay ${name} ${amountWords(amount)} (${m})`
    : `Take ${amountWords(amount)} from ${name} (${m})`;
}

// null when the typed amount is 0.01 up to |net|; else the plain error.
export function checkMoveAmount(text, net) {
  const max = Math.abs(Number(net) || 0);
  const msg = `Type an amount from ₹0.01 to ${rupees(max)}.`;
  const t = String(text || '').trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return msg;
  const p = Math.round(Number(t) * 100);
  return p >= 1 && p <= max ? null : msg;
}

// Money card line: "L · 142 km · L owes ₹414" or "· Gaps to answer".
export function riderCardLine(r) {
  const head = `${r.name} · ${trim1(r.unsettled_km || 0)} km`;
  if (Number(r.gaps) > 0 || r.balance_paise === null || r.balance_paise === undefined) return `${head} · Gaps to answer`;
  return `${head} · ${netText(r.name, r.balance_paise)}`;
}

// Riders shown on the money card: those with readings.
export function cardRiders(list) {
  return (list || []).filter((r) => r.has_account === true);
}

// Past settlements on the rider screen (amounts in rupees, from the account view).
export function pastSettlementText(h) {
  const head = `${shopDayOf(h.created_at)} · ${trim1(h.paid_km || 0)} km`;
  const paise = (rs) => Math.round((Number(rs) || 0) * 100);
  const m = METHOD_WORDS[h.moved_method];
  if (h.for_salary || h.action === 'salary') return `${head} · taken at payroll`;
  if (h.action === 'pay') return `${head} · paid ${rupees(paise(h.moved_amount))}${m ? ` (${m})` : ''}`;
  if (h.action === 'take') return `${head} · took ${rupees(paise(h.moved_amount))}${m ? ` (${m})` : ''}`;
  if (h.action === 'carry') return `${head} · carried ${moneyText(paise(h.carry_out), true)}`;
  return `${head} · settled`;
}

// Settlements history line for a km settlement.
export function kmHistoryLine(row) {
  return `Km · ${row.rider_name} · ${trim1(row.paid_km || 0)} km · COD ${rupees(row.cod_held_paise)}`;
}

// Delivery settlements and km settlements in one list, newest first by the
// row's created_at (both are server timestamps of the same kind).
export function mergeSettlementHistory(deliveryRows, kmRows) {
  const t = (x) => { const v = Date.parse(x.created_at); return Number.isNaN(v) ? 0 : v; };
  return [
    ...(deliveryRows || []).map((x) => ({ kind: 'delivery', key: `d${x.id}`, at: t(x), item: x })),
    ...(kmRows || []).map((x) => ({ kind: 'km', key: `km${x.id}`, at: t(x), item: x })),
  ].sort((a, b) => b.at - a.at);
}

// The own-UPI picks still on the sheet: an order settled elsewhere drops out
// of the preview, and a pick left behind would make every commit CHANGED.
export function trimUpiOwn(ids, lines) {
  const onSheet = new Set(upiCodOrders(lines).map((d) => Number(d.delivery_id)));
  return (ids || []).filter((id) => onSheet.has(Number(id)));
}

// Counter staff may add or change readings back to 7 days before the shop
// day (server minBackDate); today is "YYYY-MM-DD".
export function withinBackDays(local, today, days = 7) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(today || ''));
  if (!m) return true;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  d.setUTCDate(d.getUTCDate() - days);
  return String(local || '').slice(0, 10) >= d.toISOString().slice(0, 10);
}

// The server's change/remove rule: owner and manager any unsettled reading;
// others only their own, within the last 7 days.
export function canChangeReading(reading, { role, userId, today }) {
  if (role === 'owner' || role === 'manager') return true;
  if (!reading || reading.created_by == null || Number(reading.created_by) !== Number(userId)) return false;
  return withinBackDays(reading.read_at, today);
}

// Today's shop date, "YYYY-MM-DD".
export function shopToday(now = new Date()) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: SHOP_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// ─── Task 7: rider view, settings, close reminder, payroll ───
export function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'The rider';
}

// Register close: riders still out (last reading today is Arriving).
// "L has no going-home reading — Add now".
export function goingHomeReminders(list) {
  return (list || [])
    .filter((r) => r && r.open_day === true && r.is_active !== false)
    .map((r) => ({
      id: Number(r.id), name: r.name, first: firstName(r.name),
      text: `${firstName(r.name)} has no going-home reading — Add now`,
    }));
}

// My km money on Profile (spec 10), from the /staff-money/mine km block.
export function myKmMoney(km) {
  if (!km) return null;
  const taken = [];
  if (Number(km.petrol_taken_paise) > 0) taken.push(`Petrol taken ${rupees(km.petrol_taken_paise)}`);
  if (Number(km.petrol_waiting_paise) > 0) taken.push(`Petrol after the last Going home ${rupees(km.petrol_waiting_paise)}`);
  if (Number(km.cod_held_paise) > 0) taken.push(`COD ${rupees(km.cod_held_paise)}`);
  const b = km.balance_paise;
  let balance;
  if (Number(km.gaps_open) > 0 || b === null || b === undefined) balance = 'Some km need a check at the counter first.';
  else if (Number(b) < 0) balance = `Owed by you now: ${rupees(b)}`;
  else if (Number(b) > 0) balance = `Shop owes you now: ${rupees(b)}`;
  else balance = 'Nothing owed now';
  return {
    notSettled: `Not settled yet: ${trim1(km.unsettled_km || 0)} km · ${rupees(km.unsettled_paise)}`,
    taken: taken.length ? taken.join(' · ') : null,
    balance,
    past: (km.last || []).map((h) => ({
      id: h.id,
      text: pastSettlementText({
        ...h,
        moved_amount: (Number(h.moved_paise) || 0) / 100,
        carry_out: (Number(h.carry_out_paise) || 0) / 100,
      }),
    })),
  };
}

// Payroll's Km balance line. payPaise is the pay before the carry (what the
// app sends as net_amount; the server applies the carry, Ruling 11). The
// take-home shown is display only.
export function payrollKmView(km, name, payPaise, apply) {
  if (!km) return null;
  const carry = Number(km.carried_paise) || 0;
  const pay = Number(payPaise) || 0;
  const first = firstName(name);
  const tooBig = carry < 0 && pay + carry < 0;
  const canApply = carry !== 0 && !tooBig;
  const applied = !!apply && canApply;
  let balanceText = 'Nothing carried';
  if (carry > 0) balanceText = `Shop owes ${first} ${rupees(carry)}`;
  if (carry < 0) balanceText = `${first} owes ${rupees(carry)}`;
  return {
    carry, balanceText, canApply, tooBig, applied,
    unsettled: !!km.unsettled,
    settleFirst: km.unsettled ? (km.settle_first_message || `${first} has km not settled — Settle km first`) : null,
    takeHomePaise: pay + (applied ? carry : 0),
  };
}

// The tick starts on only when nothing is waiting to be settled.
export function kmApplyDefault(km) {
  return !!km && !km.unsettled && (Number(km.carried_paise) || 0) !== 0;
}

// Extra disburse fields; empty unless the carry is applied.
export function kmDisburseFields(view) {
  if (!view || !view.applied) return {};
  return { apply_km_carry: true, expected_km_carry_paise: view.carry };
}

// Km rate (owner): null when the text is a rate the server takes.
export function kmRateProblem(text) {
  const t = String(text === undefined || text === null ? '' : text).trim();
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(t) || Math.round(Number(t) * 100) <= 0) return 'Type a rate above ₹0, like 3.';
  return null;
}

// Usual home ride (owner/manager): empty = work it out from the readings.
export function usualHomeProblem(text) {
  const t = String(text === undefined || text === null ? '' : text).trim();
  if (t === '') return null;
  if (!/^\d{1,3}(\.\d)?$/.test(t) || Number(t) <= 0 || Number(t) > 200) return 'Type the usual home ride in km, like 8, or leave it empty.';
  return null;
}

// ─── Rider km place: the meter step beside Clock In / Clock Out ───
export const KM_ARRIVE_MISSING_AT_CLOCK_OUT =
  'Your Arriving bike meter reading is missing. Tap Add km reading at the top, or ask the counter to add it.';

// What the rider must do before this clock action: null (nothing),
// { kind: 'arrive' | 'leave' } (take the meter photo), or { blocked } (message).
export function meterStepFor(status, action) {
  if (!status || !status.required) return null;
  if (action === 'clock_in') return status.has_arrive ? null : { kind: 'arrive' };
  if (action === 'clock_out') {
    if (!status.has_arrive) return { blocked: KM_ARRIVE_MISSING_AT_CLOCK_OUT };
    return status.has_leave ? null : { kind: 'leave' };
  }
  return null;
}

// The "Add km reading" banner: clocked in (even automatically) without Arriving.
export function showKmBanner(status) {
  return !!(status && status.required && status.clocked_in && !status.has_arrive);
}

// Counter list line: "Arrived 12,340 · 9:12 am · Going home 12,402".
export function riderTodayLine(r) {
  const a = r && r.today_arrive;
  if (!a) return 'Not arrived yet';
  const n = (v) => Number(v).toLocaleString('en-IN');
  const head = `Arrived ${n(a.meter)} · ${clockText(a.read_at)}`;
  const l = r.today_leave;
  return `${head} · ${l ? `Going home ${n(l.meter)}` : 'Going home: not yet'}`;
}

// ── Rider petrol in the Add expense sheet (fix 2026-12-22) ──
// Shop cash or UPI for a Rider petrol item must name the rider, or say it
// is not for one, or it never counts against anyone's km.
export const PETROL_WHO_MESSAGE = 'Pick the rider who got the petrol — or tap Not for a rider.';

export function petrolAsk({ isRiderPetrol, method, isReturn = false, editing = false } = {}) {
  return !!isRiderPetrol && !isReturn && !editing && (method === 'cash' || method === 'upi');
}

export function petrolWhoError(o = {}) {
  if (!petrolAsk(o)) return null;
  if (o.notForRider) return null;
  return o.givenTo && o.givenTo.user_id ? null : PETROL_WHO_MESSAGE;
}

// The rider picked for petrol at first: whoever got this item last if they
// are a rider here, else the only rider, else nobody.
export function petrolDefaultRider(lastGivenTo, riders) {
  const list = riders || [];
  const last = lastGivenTo && lastGivenTo.user_id ? list.find((r) => Number(r.id) === Number(lastGivenTo.user_id)) : null;
  const r = last || (list.length === 1 ? list[0] : null);
  return r ? { user_id: Number(r.id), name: r.name } : null;
}

// Fuel given to a rider on an item not marked Rider petrol: warn once.
const FUEL_WORDS = /\b(petrol|fuel|diesel|cng)\b/i;
export function fuelNotCounted({ name, isRiderPetrol, givenTo, riders } = {}) {
  if (isRiderPetrol || !givenTo || !givenTo.user_id || !FUEL_WORDS.test(String(name || ''))) return null;
  const r = (riders || []).find((x) => Number(x.id) === Number(givenTo.user_id));
  return r ? `This won't count against ${firstName(r.name)}'s km. Only the Petrol item does.` : null;
}

// ── The km page's full working (fix 2026-12-22) ──
// money: the server's money block. Lines with no money are left out.
export function kmMoneyView(money, name, { mine = false } = {}) {
  if (!money) return null;
  const first = firstName(name);
  const lines = [{ key: 'km', label: 'Km money', amount: moneyText(money.km_paise || 0) }];
  const minus = (key, label, paise, hint) => {
    if (Number(paise) > 0) lines.push({ key, label, amount: moneyText(-paise, true), ...(hint ? { hint } : {}) });
  };
  minus('petrol', 'Petrol taken', money.petrol_taken_paise);
  minus('waiting', 'Petrol after the last Going home', money.petrol_waiting_paise, 'Counts at the next Going home reading');
  minus('cod', mine ? 'COD with you' : `COD with ${first}`, money.cod_held_paise);
  minus('supply', mine ? 'Supply money with you' : `Supply money with ${first}`, money.supply_held_paise);
  if (Number(money.carried_in_paise)) lines.push({ key: 'carry', label: 'Carried from last time', amount: moneyText(money.carried_in_paise, true) });
  const b = money.balance_paise;
  let headline;
  if (Number(money.gaps_open) > 0 || b === null || b === undefined) headline = 'Answer the gaps to see the money';
  else if (b < 0) headline = mine ? `You owe ${moneyText(b)}` : `${first} owes ${moneyText(b)}`;
  else if (b > 0) headline = mine ? `Shop owes you ${moneyText(b)}` : `Shop owes ${first} ${moneyText(b)}`;
  else headline = 'Nothing owed';
  return { lines, headline, owes: Number(b) < 0 };
}

// Settle sheet: petrol given after the cutoff waits for the next settle.
export function settleWaitingNote(lines) {
  const p = Number(lines && lines.petrol_waiting_paise) || 0;
  return p > 0 ? `Petrol after the last Going home (${moneyText(p)}) is not in this. It counts next time.` : null;
}
