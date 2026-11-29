# Spare bills (PR 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every shop day that ends gets N spare bill numbers in the new series. The owner fills each one (link a sale of that day, or type in a paper bill) or marks it Not used, gets a morning reminder while any are empty, and can lock a month. No register ever changes because of it.

**Architecture:**
- A new `server/utils/bill-spares.js` reserves spares in date order. It is called from `nextNumber` (before a new bill number is given) and from a scheduler (after 00:30 shop time), both under one advisory lock per series.
- A new owner-only router `server/routes/bill-spares.js` (`/api/bill-spares`) does list, link, take back, Not used, hand bills, buyer edits and month locks.
- Hand-bill payments are kept out of every register sum by an additive `payments.outside_register`, except the "part of the close top-up" case, which moves money between two sales inside the same closed session.
- The owner's earlier-day "Generate bill" takes that day's first open spare.
- The app gets a "Spare bills" screen, a paper-bill form, a link-a-sale sheet, a setting, a Reports tile, a dashboard row and a notification route.

**Tech Stack:** Express, `pg` through `server/config/database-async.js` (`withMoneyTx`), Expo React Native.

**Spec:** `docs/superpowers/specs/2026-11-29-bills-on-request-design.md` (§6 spare bills, §6.8 changes after PR 1, §8 constraints). Branch `feature/bill-spares`, stacked on `feature/bills-on-request` (PR #56).

## Global Constraints

- **Additive schema only,** in `server/config/database.js`, right after the bills-on-request block (`bill_prefix`, about line 717-734). Read `db-migration-safety` first. Never put an apostrophe in a `--` SQL comment.
  - `ensureColumn('payments','outside_register','INTEGER DEFAULT 0')`.
  - Table `bill_spares`: `id SERIAL PK`, `location_id INTEGER NOT NULL`, `series_key VARCHAR(40) NOT NULL`, `fy VARCHAR(9) NOT NULL`, `invoice_number VARCHAR(20) NOT NULL UNIQUE`, `for_date DATE NOT NULL`, `status VARCHAR(10) NOT NULL DEFAULT 'open'` (`open` | `used` | `not_used`), `sale_id INTEGER`, `note TEXT`, `created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`, `filled_by INTEGER`, `filled_at TEXT`. Index `(location_id, for_date)`, index `(status, for_date)`.
  - Table `bill_spare_days`: `location_id INTEGER NOT NULL`, `for_date DATE NOT NULL`, `spares INTEGER NOT NULL`, `created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`, `PRIMARY KEY (location_id, for_date)`.
  - Table `bill_locks`: `id SERIAL PK`, `location_id INTEGER` (NULL = all shops), `month CHAR(7) NOT NULL` (`YYYY-MM`), `locked_by INTEGER`, `locked_at TEXT`; unique index on `(COALESCE(location_id, 0), month)`.
  - Settings, seeded `ON CONFLICT DO NOTHING`: `bill_spares_per_day` = `'3'` ("Spare bill numbers kept free at the end of each shop day (0-10)"), `bill_spares_from` = `''` ("First shop day that gets spare bills; set once by the server").
- New code uses the async DB layer. Every action that takes or changes a number runs inside `withMoneyTx`.
- **Lock order** (to avoid deadlocks): sale row(s) → spare row → close top-up sale row → series advisory lock → counter rows. Reservation takes the series advisory lock `pg_advisory_xact_lock(41010, hashtext(<series key without fy>))` before it reads anything.
- **Times:** a spare's day is the shop-local date (`utils/time.js` `todayStr`, `shopDayRangeUtc`). Stored times are UTC ISO (`nowLocal()` style). A hand bill's sale and payment `created_at` = day D at 12:00 shop time, or the owner's `HH:MM` on day D; for the top-up case, the payment time = the top-up cash payment's own `created_at`.
- **Roles:** everything in `/api/bill-spares` is `authorize('owner')`. The owner earlier-day path in `POST /api/sales/:id/bill` is reached only by the owner (unchanged PR 1 rule).
- **Exact copy:**
  - Spare taken meanwhile: "This spare bill was already used. Refresh the list."
  - Link to a sale of another day: "That sale isn't from <D Mon>. Pick a sale from that day."
  - Link to a billed, cancelled or refunded sale: reuse PR 1's messages (`BILLED`→"That sale already has a bill.", cancelled → "This sale was cancelled, so it can't get a bill.", refunded → `REFUNDED_NO_BILL_MESSAGE`).
  - Take back / Not used on a bill with a refund: "This bill has a refund, so it can't be taken back."
  - Hand bill with no lines: "Add at least one item."
  - Hand bill total ₹0: "The bill total must be more than ₹0."
  - Top-up too small: "That's more than the ₹<X> left from the amount booked at close."
  - Top-up with more than one line: "This booked-at-close amount can't be split. Pick With the owner instead."
  - Edit Sale on a hand-bill sale (409): "Change this paper bill from Spare bills."
  - Month locked (409): "<Month YYYY> is locked. Unlock it in Spare bills to change it." (e.g. "November 2026 is locked. …")
  - Lock with empty spares (409, `code: 'OPEN_SPARES'`, `count`): "<n> spare bills in <Month YYYY> are still empty. They will be marked Not used."
  - Setting out of range (400): "Spare bills each day must be from 0 to 10."
  - Reminder title "Spare bills still empty"; body for n > 1: "<n> spare bills are still empty, the oldest from <D Mon>. Fill them or mark them Not used."; for n = 1: "1 spare bill is still empty, from <D Mon>. Fill it or mark it Not used."
  - Money place labels: "With the owner", "Already in that day's register", "Part of the ₹<X> booked at close".
  - Date format `<D Mon>` = e.g. "27 Nov" (en-IN, shop timezone).
- **Testing:** test logins only (E2E Owner 7777, Manager 8117, Counter 7778, Florist 8447, Rider 13855), Test Loc id 4. Never touch registers 83/4383/7235: a test that needs a closed session opens and closes its own register at loc 4. `DISABLE_PUSH=1`. **Never run `verify-gst-sales.js`.** Each script deletes the sales, payments, spares, spare days, locks, notifications and audit rows it created, and restores any counter row and setting it changed (save → restore, as `verify-bills-on-request.js` `withoutBillCounter()` does). Run the server in this worktree on its own port; `API_BASE_URL` points the harness at it. Never `pkill` a server you did not start. Export `TRACKING_LINK_SECRET` to both server and `verify-order-flows.js`.
- Owner screens still go through `app-ui-quality`; web-safe dialogs only (no `Alert.alert` with buttons).

## Review Focus

1. **Two shops, one series (`invoice_series_mode = 'all'`).** Day D's spares for shop 1 and shop 4 both come out of `bill:all`, ordered by date then shop id, before any later bill. Test in Task 1.
2. **31 March → 1 April.** Spares for 31 March are numbered in the earlier financial year's counter, even when reserved on 1 April. Test in Task 1.
3. **A register left open across days.** A backdated hand-bill payment with `outside_register = 1` lands inside a session that is still open; status, preview and close must not change. Test in Task 2.
4. **Owner fills day D's spare from the close top-up, then marks it Not used.** That session's computed cash equals its saved `total_cash_sales` after each step (reconcile clean). Test in Task 4.
5. **Two owner devices fill the same spare at once.** Exactly one wins; the other gets "This spare bill was already used. Refresh the list." and no sale is left behind. Test in Task 3 (link) and Task 4 (hand bill).

---

### Task 1: Schema, reserving spares, scheduler, setting

**Files:**
- Modify: `server/config/database.js` (after the bills-on-request block)
- Create: `server/utils/bill-spares.js`
- Modify: `server/utils/invoice-number.js` (`nextNumber`)
- Modify: `server/routes/settings.js` (validate `bill_spares_per_day`)
- Modify: `server/server.js` (start the scheduler next to `schedulePayReminders`, line ~221)
- Test: `server/scripts/verify-bill-spares.js` (new, `scripts/lib/verify-harness.js`)

**Interfaces:**
- Produces, in `utils/bill-spares.js`:
  - `seriesKeyFor(db, locationId) -> 'bill:loc:<id>' | 'bill:all'` (same rule as `nextNumber` with `series: 'bill'`).
  - `sparesStart(db) -> 'YYYY-MM-DD'`: reads `bill_spares_from`; when blank, sets it to `todayStr()` once (`UPDATE … WHERE value = ''`) and returns it.
  - `countingDays(db, locationIds, fromDay, beforeDay) -> [{ location_id, for_date }]`: shop days in `[fromDay, beforeDay)` with ≥1 sale (any status; `created_at` shop-local day) or a register opened that day, and no `bill_spare_days` row; ordered by `for_date`, then `location_id`.
  - `reserveDueSpares(db, { locationId = null, today = todayStr() }) -> number` (spares made). Needs `db.isMoneyTx`. Takes the series advisory lock for the shop's series (all shops in all mode; every series when `locationId` is null), then for each counting day before today: N = `bill_spares_per_day` (clamped 0-10), takes N numbers with `nextNumber(db, loc, 'invoice', for_date, { series: 'bill', skipSpares: true })`, inserts N `bill_spares` rows (`status 'open'`) and one `bill_spare_days` row (`spares = N`).
  - `runSpareReminders(db, today = todayStr()) -> 0 | 1` (Task 5 fills it in; Task 1 exports a stub that returns 0).
  - `scheduleBillSpares(getDb)`: like `schedulePayReminders`: a tick at boot and every 30 min; after 00:30 shop time runs `withMoneyTx(tx => reserveDueSpares(tx))`; after 09:00 runs `runSpareReminders`. Errors logged and swallowed.
- Changes: `nextNumber(…, { series, skipSpares = false })`. For `series: 'bill'`, `kind: 'invoice'`, `!skipSpares`: calls `reserveDueSpares(db, { locationId, today: <when as day> })` first. Credit notes never reserve.

- [ ] **Step 1: Write failing checks** in `verify-bill-spares.js` (owner 7777, loc 4). Each check sets `bill_spares_from` to a test day and restores it, and arranges counter rows with a `withoutBillCounter`-style save/restore.
  - "day with a sale gets 3 spares after it ends": a backdated test sale on day D (UPDATE its `created_at` by SQL), then `reserveDueSpares` → 3 `open` spares for D, numbers consecutive, one `bill_spare_days` row.
  - "spares sit before the next day's first bill": the next bill taken through `POST /sales/:id/bill` (today) gets the number right after D's last spare.
  - "a day is reserved once": a second `reserveDueSpares` makes 0.
  - "a day with no sale and no register gets none".
  - "setting 0 reserves 0 but marks the day done".
  - "days before bill_spares_from get none".
  - "all mode: two shops share bill:all, ordered by day then shop" (set `invoice_series_mode` to `all` and restore; use loc 4 and one other test shop only if a test shop exists, else make one and delete it).
  - "31 March spares use the earlier financial year".
  - "settings refuse bill_spares_per_day 11 with the exact copy".
- [ ] **Step 2: Run, expect FAIL** — `cd server && DISABLE_PUSH=1 PORT=<port> node server.js` in one shell; `API_BASE_URL=http://localhost:<port>/api node scripts/verify-bill-spares.js`. Expected: failures on the missing table and functions.
- [ ] **Step 3: Add the schema and `utils/bill-spares.js`, wire `nextNumber`, the settings check and the scheduler.**
- [ ] **Step 4: Run, expect PASS**, then `verify-bills-on-request.js` (still 48/48) and `verify-quick-sale.js`.
- [ ] **Step 5: Commit** `feat(bills): reserve spare bill numbers at the end of each shop day`.

### Task 2: Register safety

**Files:**
- Modify: `server/utils/register-close.js` (`computeRegisterClose` direct payment totals, about line 51; `computeShutTimePayments`, about line 18)
- Modify: `server/routes/sales.js` (`PUT /:id` Edit Sale, line ~1259: refuse `entry_mode = 'spare'` with the exact copy, before any other check)
- Test: `server/scripts/verify-bill-spares.js`

**Interfaces:**
- Consumes: `payments.outside_register` (Task 1).
- Produces: every register sum adds `AND COALESCE(p.outside_register, 0) = 0`.

- [ ] **Step 1: Write failing checks.** The test opens its own register at loc 4, makes a test sale, then inserts a test payment row with `outside_register = 1` and a `created_at` inside the session (by SQL, on a test sale with `entry_mode = 'spare'`). Before and after, compare:
  - `GET /sales/register/status` expected cash, UPI and card;
  - `PUT /sales/register/close` with `preview: true`;
  - `computeShutTimePayments` (call the util directly against a second register session opened after a closed one, with the payment in the shut gap);
  - after a real close: `computeRegisterClose(…, { until: closed_at })` equals the saved `total_cash_sales` / `total_upi_sales` (what `scripts/reconcile-registers.js` compares);
  - `GET /sales/register/history` row for that session unchanged;
  - `GET /api/helper-cash` bag figures unchanged.

  Also: "Edit Sale refuses a hand-bill sale" (409, exact copy).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Add the exclusion to both queries and the Edit Sale guard.**
- [ ] **Step 4: Run, expect PASS**; `verify-register-expenses.js` (known two-date failure only), `verify-helper-bags.js`, `verify-order-flows.js`.
- [ ] **Step 5: Commit** `fix(register): payments kept outside the register never reach a register sum`.

### Task 3: Spare list, link, take back, Not used, buyer edit, owner earlier-day bill

**Files:**
- Create: `server/routes/bill-spares.js`, mounted in `server/server.js` at `/api/bill-spares`
- Modify: `server/routes/sales.js` (`POST /:id(\\d+)/bill`, line ~1665)
- Test: `server/scripts/verify-bill-spares.js`

**Interfaces (all `authenticate, authorize('owner')`):**
- `GET /api/bill-spares?location_id=&from=&to=` → `{ days: [{ for_date, location_id, location_name, spares: [{ id, invoice_number, status, note, sale_id, sale_number, customer_name, grand_total, entry_mode }] }] }`, newest day first; default range = last 31 days.
- `GET /api/bill-spares/summary` → `{ open_older: n, oldest: 'YYYY-MM-DD' | null }` (open spares with `for_date < today`, all shops).
- `GET /api/bill-spares/:id/candidates?q=` → unbilled, not cancelled, unrefunded sales at the spare's shop whose bill day (`billDayFromRows`) is the spare's day. Fetch sales created on day D or with a payment on day D, then filter in JS. Newest first, `q` matches sale number, customer name or phone, max 50.
- `POST /api/bill-spares/:id/link { sale_id, buyer_name?, buyer_legal_name?, buyer_gstin?, buyer_address? }`: locks the sale (`FOR UPDATE`), then the spare (`FOR UPDATE`). Refuses with the exact copy when the spare is not `open`, the sale's bill day ≠ the spare's day, the sale is billed, cancelled or refunded, or the GSTIN is malformed (PR 1 message). Sets on the sale: `invoice_number`, `invoice_fy` (spare's `fy`), `bill_date` = spare's day, `billed_at = nowLocal()`, `billed_by`, buyer fields as PR 1's bill route does. Sets the spare to `used`, `sale_id`, `filled_by`, `filled_at`. Audit `bill_spare_linked`.
- `POST /api/bill-spares/:id/unlink`: only for a `used` spare whose sale has `entry_mode` ≠ `'spare'`. Refuses when the sale has any refund. Clears `invoice_number`, `invoice_fy`, `bill_date`, `billed_at`, `billed_by` on the sale; spare back to `open`, `sale_id` NULL. Audit `bill_spare_unlinked`.
- `POST /api/bill-spares/:id/not-used { note? }`: for an `open` spare → `not_used`, note. (The hand-bill case is Task 4.) Audit `bill_spare_not_used`.
- `PUT /api/bill-spares/sales/:saleId/buyer { customer_name?, buyer_legal_name?, buyer_gstin?, buyer_address? }`: any billed sale (`billed_at` set). Malformed GSTIN → PR 1 message. Audit `bill_buyer_edited` with before/after.
- Bill route change: when the caller is the owner and the bill day D < today, take the first `open` spare of D at the sale's shop (`ORDER BY invoice_number` within the day, `FOR UPDATE SKIP LOCKED` not used — plain `FOR UPDATE`, lock order sale → spare), and bill exactly as `link` does, with `bill_date = D`. No open spare → PR 1 behaviour unchanged. Response `data` gains `from_spare: true|false`.

- [ ] **Step 1: Write failing checks:**
  - "list shows day D's spares newest day first; manager gets 403";
  - "candidates show only sales whose bill day is D";
  - "link gives the sale the spare's number, bill_date D, spare used";
  - "link refuses a sale from another day with the exact copy";
  - "two links on one spare at once: one wins, the other gets the exact copy" (two concurrent requests, `Promise.all`);
  - "unlink puts the spare back to open and clears the sale's number";
  - "unlink refuses a refunded bill";
  - "Not used on an open spare";
  - "owner earlier-day Generate bill takes D's first open spare, bill_date D, no For sale on line" (`GET /sales/:id/invoice` `for_sale_on` empty);
  - "owner earlier-day bill with no open spare keeps PR 1 behaviour";
  - "buyer edit changes the buyer and is audited".
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the router and the bill-route change.**
- [ ] **Step 4: Run, expect PASS**; `verify-bills-on-request.js`.
- [ ] **Step 5: Commit** `feat(bills): owner links, takes back and closes spare bills`.

### Task 4: Hand bills (paper bills typed in)

**Files:**
- Create: `server/utils/hand-bill.js`
- Modify: `server/routes/bill-spares.js`
- Test: `server/scripts/verify-bill-spares.js`

**Interfaces:**
- Body (create and edit): `{ customer_name, customer_phone?, buyer_legal_name?, buyer_gstin?, buyer_address?, items: [{ product_id?, product_name, quantity, price, tax_rate? }], method: 'cash'|'upi', money_place: 'owner'|'register'|'topup', topup_sale_id?, time? ('HH:MM'), note? }`. `price` includes GST. `tax_rate`: from the product's tax rate when `product_id` is given and `tax_rate` is absent, else `gst_default_rate`.
- `GET /api/bill-spares/:id/topups` → close top-up sales of the spare's shop and day (`entry_mode = 'close_topup'`, not cancelled, `billed_at` NULL, `grand_total > 0`, exactly one line): `[{ sale_id, amount_left }]`.
- `POST /api/bill-spares/:id/hand-bill` (spare `open`) and `PUT /api/bill-spares/:id/hand-bill` (spare `used` by a sale with `entry_mode = 'spare'`).
- `utils/hand-bill.js`:
  - `writeHandBill(db, { spare, existingSale = null, body, user }) -> saleId`. In one `withMoneyTx` (the caller's). Lock order: spare → existing sale → old top-up → new top-up.
    1. If editing and the old money place was `topup`: give the old amount back to the old top-up (step 4 in reverse).
    2. Compute the bill with `computeBill` (`utils/gst.js`) and `readGstSettings`, `roundOff: false`, no discount, no delivery, lines built like `POST /sales` (`sales.js` ~2184-2270).
    3. Create (or, when editing, update in place and replace `sale_items` and `payments`) a sale: `sale_number` from `generateSaleNumber`, `location_id` = spare's shop, `order_type 'walk_in'`, `channel 'walk_in'`, `status 'completed'`, `payment_status 'paid'`, `stock_deducted 0`, `entry_mode 'spare'`, `created_by` = `sold_by` = owner, `created_at` and `scheduled_date`/`scheduled_time` on day D, `bill_version 2`, the spare's `invoice_number` and `fy`, `bill_date` = D, `billed_at` = now, `billed_by`, buyer fields, no `customer_id`. No production task, no stock change, no customer totals.
    4. One payment of the full total: `received_by` = owner. `owner` / `register` → `outside_register = 1`, `created_at` on day D. `topup` → `outside_register = 0`, `created_at` = the top-up cash payment's `created_at`; then lower the top-up sale through `planBill` / `writeBill` (`utils/sale-bill.js`, override its single line's `shelf_price` to the new total, quantity 1) and lower its cash payment by the same amount. Refuse with the exact copy when the amount is more than what is left or the top-up has more than one line.
  - `undoHandBill(db, { spare, sale, user })`: refuses a sale with a refund. Gives a top-up amount back, cancels the sale (`status 'cancelled'`, `reverseSaleEffects` from `utils/sale-reversal.js`), spare → `not_used`. No register write.
- `POST /api/bill-spares/:id/not-used` on a `used` hand-bill spare calls `undoHandBill`.
- Audit `bill_spare_hand_bill` (create/edit, with before/after) and `bill_spare_not_used`.

- [ ] **Step 1: Write failing checks:**
  - "hand bill with the owner: sale on day D, number from the spare, GST lines match computeBill, payment outside_register";
  - "hand bill already in that day's register: outside_register, register figures unchanged";
  - "hand bill from the close top-up": the test opens and closes its own register at loc 4 with a close top-up of ₹500 (`entry_mode close_topup`), then a ₹200 hand bill on that day → top-up `grand_total` 300, its cash payment 300, hand-bill payment 200 at the top-up payment's time; `computeRegisterClose(…, { until: closed_at })` cash equals the saved `total_cash_sales`;
  - "top-up too small" and "top-up with two lines" give the exact copy;
  - "edit a hand bill from top-up to owner gives the amount back to the top-up";
  - "Not used on a hand bill from the top-up restores it and reconcile still matches";
  - "two hand bills on one spare at once: one wins, no extra sale";
  - "no lines" and "₹0 total" give the exact copy;
  - "a hand-bill sale appears in that day's sales report" (`GET /api/reports/sales-summary` for day D).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `utils/hand-bill.js` and the routes.**
- [ ] **Step 4: Run, expect PASS**; `verify-order-flows.js`, `verify-register-expenses.js`, `verify-staff-sales.js`.
- [ ] **Step 5: Commit** `feat(bills): type a paper bill into a spare`.

### Task 5: Lock month and reminders

**Files:**
- Create: `server/utils/bill-locks.js`
- Modify: `server/routes/bill-spares.js`, `server/routes/sales.js` (bill route; refund route's credit note, about line 3765), `server/utils/bill-spares.js` (`runSpareReminders`)
- Test: `server/scripts/verify-bill-spares.js`

**Interfaces:**
- `utils/bill-locks.js`:
  - `monthLocked(db, locationId, day) -> boolean`: a `bill_locks` row for `day.slice(0, 7)` with that `location_id` or NULL.
  - `assertMonthOpen(db, locationId, day)`: throws a 409 error with the exact copy (month name in English, e.g. "November 2026").
- Routes: `GET /api/bill-spares/locks` → `[{ id, location_id, month, locked_by_name, locked_at }]`; `POST /api/bill-spares/locks { location_id|null, month, confirm? }` → 409 `OPEN_SPARES` with `count` when empty spares exist in that month (scope: that shop, or all shops when NULL) and `confirm` is not true; with `confirm`, marks them `not_used` with note "Month locked", then inserts the lock. `DELETE /api/bill-spares/locks/:id`. Both audited (`bill_month_locked` / `bill_month_unlocked`).
- Checks (409 when locked): link, unlink, Not used, hand bill create/edit, buyer edit (by the bill's `bill_date`); the bill route (by the bill date it would use: D for a spare, today otherwise); a refund's credit note when today's month is locked (only for a sale with an `invoice_number`).
- `runSpareReminders(db, today)`: if any open spare has `for_date < today`, claim `audit_logs` (`entity_type 'bill_spare_reminder'`, `entity_id 0`, `action` = today) under `pg_advisory_xact_lock(41011, 0)`, then notify active owners (copy above; `type 'bill_spares'`, `data { screen: 'SpareBills' }`). Once a day.

- [ ] **Step 1: Write failing checks:**
  - "lock asks first when empty spares exist (OPEN_SPARES, count)";
  - "lock with confirm marks them Not used";
  - "a locked month refuses link, hand bill, buyer edit and Generate bill with the exact copy";
  - "unlock lets them through again";
  - "reminder sent once a day to owners only, with the exact body" (call `runSpareReminders` directly twice; check `notifications` rows; delete them after);
  - "no reminder when no open spare is older than today".
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(bills): lock a month, and remind the owner about empty spares`.

### Task 6: App — Spare bills screen, paper bill form, link sheet, setting, entry points

**Files:**
- Modify: `app/src/services/api.js` (next to `generateBill`)
- Create: `app/src/screens/SpareBillsScreen.js`, `app/src/screens/HandBillScreen.js`, `app/src/components/bill/LinkSaleSheet.js`, `app/src/utils/spareRules.js`
- Modify: `app/src/navigation/MainNavigator.js` (MoreStack, next to `StaffSales`), `app/src/screens/ReportsHubScreen.js` (owner-only tile "Spare bills", desc "Fill or close spare bill numbers", badge = `open_older`), `app/src/screens/DashboardScreen.js` (owner-only row "N spare bills still empty" when `open_older > 0`, opens `More` → `SpareBills` with `initial: false`), `app/src/screens/NotificationCenterScreen.js` (`data.screen === 'SpareBills'` → same), `app/src/screens/BillSettingsScreen.js` (owner input "Spare bills each day", 0-10), `app/src/screens/SaleDetailScreen.js` (hide the Edit entry points for `entry_mode === 'spare'`; owner sees "Paper bill · change it in Spare bills")
- Test: `app/scripts/test-spare-rules.js` (new)

**Interfaces:**
- `spareRules.js` (pure, tested): `spareActions(spare) -> ['link','hand','not_used'] | ['open_sale','unlink'] | ['open_sale','edit_hand','not_used'] | []`; `moneyPlaceOptions(topups) -> [{ key, label }]` (the top-up option only when a top-up has an amount left, label with ₹ amount); `handBillTotal(items, cfg)` mirrors `computeBill` with `roundOff: false` (import `app/src/utils/gst.js`).
- SpareBillsScreen: shop picker (owner's locations), month header with Lock/Unlock, days newest first, each spare a row: number, status chip ("Empty" / customer and ₹ / "Not used"), tap → a web-safe action sheet with `spareActions`. Lock asks with the server's `OPEN_SPARES` copy in a web-safe confirm.
- HandBillScreen: day shown at top ("Paper bill for 27 Nov · B4INV/2627/0003"), customer name and phone, "Add business details" (as `GenerateBillSheet`), item lines (search a product or type a name, quantity, price, GST rate chips 0/5/12/18 defaulting to the product's or `gst_default_rate`), total, Cash/UPI, "Where is the money?" options, optional time, one Save button. Edit mode pre-fills.
- LinkSaleSheet: search box, list from `/candidates`, tap → optional business details → Link.

- [ ] **Step 1: Write `test-spare-rules.js`** (actions per status/entry_mode, money place options with and without a top-up, total matches server maths for a 5% and an 18% line).
- [ ] **Step 2: Run, expect FAIL** — `cd app && node scripts/test-spare-rules.js`.
- [ ] **Step 3: Implement** the util, screens and entry points; run `app-ui-quality`.
- [ ] **Step 4: Run all `app/scripts/test-*.js`, expect PASS**; babel-compile the touched files; on-screen check as the test owner at 375 px (web): fill a spare by link, type a paper bill with each money place, take back, Not used, lock and unlock a month, the reminder opening the screen. Never tap Print.
- [ ] **Step 5: Commit** `feat(app): Spare bills screen, paper bills and links`.

### Task 7: Notes and full regression

**Files:**
- Modify: `CLAUDE.md` (a "spare bills, PR 2" bullet under the bills-on-request continuation: what it is, the lock order, the `outside_register` rule and where to add it to any new register sum, the deploy note)
- Modify: `server/scripts/verify-gst-sales.js` (header note only, if needed)

- [ ] **Step 1: Run every suite:** `verify-bill-spares`, `verify-bills-on-request`, `verify-order-flows`, `verify-quick-sale`, `verify-helpers`, `verify-helper-bags`, `verify-order-requests`, `verify-slip-and-open-requests`, `verify-staff-sales`, `verify-labels-scanner`, `verify-gst`, `verify-register-expenses` (known two-date failure only), and every `app/scripts/test-*.js`. Run `verify-bill-spares` twice in a row to prove it cleans up.
- [ ] **Step 2: Write the CLAUDE.md note.** Deploy: server before the app; the first day with spares is the day the new server first runs.
- [ ] **Step 3: Commit** `docs: spare bills notes`.
