# Faster Slip Typing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Customers → Add slips → Type a slip faster: address suggestions, a sender's "same as last time", calendar and ±1 day, Enter-to-next, recent items/card messages, and swap sender ↔ receiver.

**Architecture:** Three owner/manager reads in `server/routes/customer-history.js` (extend `phone-match`, add `address-suggest` and `slip-recents`). Pure helpers in `app/src/utils/slipForm.js`, a small `SlipDateField` component, and wiring in `SlipForm.js`.

**Tech Stack:** Express + pg (async layer `config/database-async`), Expo React Native / web.

**Spec:** `docs/superpowers/specs/2026-12-26-slip-entry-speed-design.md`

## Global Constraints
- No schema change. Response changes are additive only.
- New routes sit after `router.use(authorize('owner', 'manager'))` in `customer-history.js`.
- No apostrophe in SQL `--` comments (bindParams footgun).
- Auto-fill never overwrites a box that already has text.
- Save rules, duplicate check, clash review and `carryOver` (date + occasion) are unchanged.
- Copy is plain; tap targets ≥ 48 px (`TouchTarget.minHeight`).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus
1. Phone matches a customer with no saved addresses or slips → no empty chip row and no "Same as last time" button.
2. Typed text already in Address or Receiver name → a later match or "Same as last time" never replaces it silently (Same as last time fills only empty boxes).
3. Typeahead answer arrives after the box has changed → ignored (same `makeLatest` pattern as phone lookup).
4. ±1 day on "11 Dec" with Year unknown, on an empty box, and on unreadable text → year-unknown stays day/month; empty/unreadable leaves the box alone.
5. Address search text with `%` or `_` → treated literally, not as a wildcard.

---

### Task 1: Server reads

**Files:**
- Modify: `server/routes/customer-history.js`
- Test: `server/scripts/verify-customer-history.js`

**Interfaces — Produces:**
- `GET /api/customer-history/phone-match?phone=` → `data: { id, name, order_count, addresses: string[] (≤4, newest first, distinct case-insensitive, from customer_addresses COALESCE(address_line_1, address)), last_slip: null | { receiver_name, receiver_phone, relation, address, slip_date } }` (`last_slip` = newest slip where this customer is the sender, by `COALESCE(slip_date, created_at::date)` then id).
- `GET /api/customer-history/address-suggest?q=` → `data: string[]` ≤5. `q` trimmed, under 3 chars → `[]`. Matches `ILIKE '%q%'` with `%`, `_`, `\` escaped, over `customer_addresses` and `customer_slips.address`; distinct case-insensitive; ordered by how many times seen desc, then shortest.
- `GET /api/customer-history/slip-recents` → `data: { items: string[] ≤5, card_messages: string[] ≤5 }`: most frequent non-empty trimmed values among the newest 500 slips, ties by most recent.

- [ ] Step 1: add checks to `verify-customer-history.js`: phone-match returns `addresses` (seeded customer with 2 addresses → both, newest first) and `last_slip` after creating a slip as that sender; a matched customer with nothing → `addresses: []`, `last_slip: null`; address-suggest `q='ab'` → `[]`, a seeded unique fragment → contains it, `q='%'`-only text matches nothing extra; slip-recents returns arrays; counter_staff gets 403 on both new routes.
- [ ] Step 2: run against a fresh :3070 server → new checks fail.
- [ ] Step 3: implement.
- [ ] Step 4: run → pass. Commit.

### Task 2: App helpers

**Files:**
- Modify: `app/src/utils/slipForm.js`
- Test: `app/scripts/test-customer-history.js`

**Interfaces — Produces:**
- `parseSlipDay(text) -> { iso: 'YYYY-MM-DD', yearUnknown: bool } | null` — day-first formats the server accepts (`11/12/2025`, `11-12-25`, `11 Dec 2025`, `11 Dec`, `2025-12-11`); no year → `yearUnknown: true`, iso year 2000.
- `shiftSlipDay(text, delta) -> string | null` — parsed day ± delta days, returned as `slipDayText` (year-unknown keeps no year; 28 Feb +1 in year 2000 → 29 Feb is fine). Null when unreadable/empty.
- `isoToSlipDay(iso) -> string` (= `slipDayText(iso)`), `slipDayToIso(text) -> 'YYYY-MM-DD' | ''` (year-unknown → '' since a calendar needs a year).
- `swapParties(f) -> f` — swaps `sender_phone/receiver_phone` and `sender_name/receiver_name`, rest kept.
- `fillFromLastSlip(f, last) -> f` — fills only empty `receiver_name`, `receiver_phone`, `relation`, `address`.
- `lastSlipLabel(last) -> string` — `Same as last time: Priya (Wife), Model Town` (parts omitted when empty; address cut to 30 chars with …).

- [ ] Step 1: tests for each helper incl. Review Focus 2 and 4.
- [ ] Step 2: run → fail. Step 3: implement. Step 4: pass. Commit.

### Task 3: Slip form wiring

**Files:**
- Create: `app/src/components/customers/SlipDateField.js`
- Modify: `app/src/components/customers/SlipForm.js`, `app/src/services/api.js`

**Interfaces — Consumes:** Task 1 routes; Task 2 helpers. **Produces:** `api.addressSuggest(q)`, `api.slipRecents()`.

- [ ] `SlipDateField({ value, onChange, disabled, yearUnknown })`: the typed box plus a calendar button (web: hidden `<input type="date">` opened with `showPicker()`, falling back to focusing it; native: `@react-native-community/datetimepicker` dialog on Android, `DateTimePickerModal` on iOS) and "− 1 day" / "+ 1 day" chips using `shiftSlipDay`. Max date today.
- [ ] Match state keeps `addresses` and `last_slip`; a match fills an empty name box.
- [ ] Address chips (receiver match, else sender), typeahead list under Address (debounce 250 ms, `makeLatest`, hidden once the box equals a suggestion).
- [ ] "Same as last time" button under the sender block when `last_slip` is present.
- [ ] `returnKeyType="next"` + `onSubmitEditing` focus chain: sender phone → sender name → receiver phone → receiver name → address (multiline: no submit) …; items → amount.
- [ ] Recents chips under Items and Card message (loaded once when the tab becomes active, refreshed after each save).
- [ ] "Swap sender ↔ receiver" link above the receiver block.
- [ ] babel-check, app tests, on-screen check on desktop web and 375 px. Commit.

### Task 4: Docs and full check
- [ ] CLAUDE.md roadmap continuation entry (short). Run `verify-customer-history.js`, app `test-customer-history.js`. Commit.
