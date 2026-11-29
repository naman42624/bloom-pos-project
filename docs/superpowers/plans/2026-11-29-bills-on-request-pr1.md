# Bills on request (PR 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** sales stop taking a GST bill number automatically. Staff tap "Generate bill" to give a chosen sale a number from a fresh series, and every other sale prints as a RECEIPT.

**Architecture:**
- `nextNumber` gains a `series` option: `'bill'` uses new counter keys and a new per-shop prefix.
- A new `utils/bill-day.js` works out a sale's bill day: the day it was fully paid, otherwise the day it was created.
- A new `POST /api/sales/:id/bill` route takes the number. It is idempotent, and staff may only bill today's sales.
- Billed sales are locked against item edits, cancel and undo.
- The app gets a Generate bill sheet on Sale Details and the quick-sale roll.

**Tech Stack:** Express, `pg` through `server/config/database-async.js` (`withMoneyTx`, `withTransaction`), and Expo React Native.

**Spec:** `docs/superpowers/specs/2026-11-29-bills-on-request-design.md` (§2 bill day, §5 PR 1, §8 constraints).

## Global Constraints

- Additive schema only, in `server/config/database.js`, next to the "GST bills (2026-11-05)" block. Add:
  - `ensureColumn('sales','billed_at','TEXT')`, `('sales','billed_by','INTEGER')`, `('sales','bill_date','DATE')`, `('sales','buyer_address','TEXT')`;
  - `ensureColumn('locations','bill_prefix','VARCHAR(12)')`;
  - setting `bill_prefix` seeded `''`, description "Start of every new-series bill number when a shop has none of its own".

  Read the `db-migration-safety` skill first. Never put an apostrophe in a `--` SQL comment.
- New code uses the async DB layer. A number is only taken inside `withMoneyTx` (`nextNumber` throws otherwise).
- Times: `billed_at` = `nowLocal()` (UTC ISO). Bill day = shop-local `YYYY-MM-DD` via `server/utils/time.js` `todayStr`.
- Number format stays `PREFIX/2627/0001`, at most 16 characters. `cleanPrefix` cuts to 5 characters.
- New-series counter keys: `bill:loc:<id>` / `bill:all` for bills, `credit_bill:loc:<id>` / `credit_bill:all` for credit notes. Old keys `invoice:*` / `credit_note:*` are never written again.
- **Default new prefix** when `locations.bill_prefix` (shop mode) or the setting `bill_prefix` (all mode) is blank:
  - Bills, shop mode: `cleanPrefix('B' + locationId + oldPrefix)`, where oldPrefix is the shop's `invoice_prefix`, or the `invoice_prefix` setting, or `INV`. Examples: shop 1 → `B1INV`, shop 10 → `B10IN`.
  - Bills, all mode: `cleanPrefix('B' + oldGlobalPrefix)`.
  - Credit notes: `cleanPrefix('B' + locationId + creditNotePrefix)` in shop mode (e.g. `B1CN`), `cleanPrefix('B' + creditNotePrefix)` in all mode.
- Exact copy:
  - Earlier day: "Only the owner can make a bill for an earlier day."
  - Cancelled sale: "This sale was cancelled, so it can't get a bill."
  - Bad GSTIN: "That GSTIN doesn't look right. Check it with the customer, or leave it blank."
  - No shop GSTIN: "Add the shop GSTIN in Settings → Bill first"
  - Billed sale edit/cancel/undo: "This sale has a bill, so its items can't change. Refund it instead."
  - Sheet line: "This gives the sale a bill number. It can't be undone."
  - Hidden button: "Ask the owner for a bill on an earlier day"
  - Prefix clash: "Another shop already uses that bill number start. Pick a different one."
  - Prefix change too late: "Bills have already been made with this start this year, so it can't change until 1 April."
- Roles for Generate bill: `owner`, `manager`, `employee`, `counter_staff`. Only the owner may bill a sale whose bill day is not today.
- Testing: test logins only (E2E Owner 7777, Manager 8117, Counter 7778, Florist 8447, Rider 13855), Test Loc id 4. Never touch registers 83/4383/7235. Run the server with `DISABLE_PUSH=1`. **Never run `verify-gst-sales.js`.** Delete test sales a script creates at its end. Run the server in this worktree on its own port. Never `pkill` a node server you did not start.
- Staff screens: run `staff-ux-checklist` and `app-ui-quality` before calling UI done.

## Review Focus

1. **Pre-order paid in parts.** Advance Monday, rest Wednesday. The bill day is Wednesday, so counter staff can bill it on Wednesday and the bill is dated Wednesday. Test in Task 2.
2. **Double tap or retry on Make bill.** It must answer the same number and never use two. A concurrent second call waits on the row lock and then returns the first number. Test in Task 3.
3. **Old app after deploy.** An old phone's Print on an unbilled sale must print RECEIPT with no number and no GST table. This is decided by the server view. Test in Task 2.
4. **A sale created with a GSTIN at Quick Checkout** still gets a new-series number at creation, with `bill_date` and `billed_at` set. Test in Task 2.
5. **Refund on an unbilled sale.** It gets a refund receipt with no credit-note number. A refund on a billed sale takes a `credit_bill:` number. Test in Task 2.

---

### Task 1: New series numbering and the bill prefix

**Files:**
- Modify: `server/config/database.js` (GST bills block, about lines 685-735)
- Modify: `server/utils/invoice-number.js`
- Modify: `server/routes/locations.js` (the `invoice_prefix` normaliser, about line 31, and the UPDATE, about line 222)
- Modify: `server/routes/settings.js` (prefix normaliser, about line 59)
- Test: `server/scripts/verify-bills-on-request.js` (new; uses `scripts/lib/verify-harness.js`)

**Interfaces:**
- Produces: `nextNumber(db, locationId, kind, when, { series } = {}) -> { number, fy, seriesKey }`.
  - `kind` is `'invoice' | 'credit_note'`; `series` is `'old' | 'bill'` and defaults to `'old'`, so existing callers are unchanged.
  - `when` may be a Date or a `'YYYY-MM-DD'` string.
- Produces: `financialYear(when)`, which accepts a `'YYYY-MM-DD'` string as well as a Date.
- Produces: `billPrefixFor(db, locationId, kind) -> string`, the new-series prefix after defaults and `cleanPrefix`.
- Produces: `assertBillPrefixFree(db, prefix, { locationId }) -> void`. It throws `statusCode 400` with the clash copy.

- [ ] **Step 1: Write failing checks** in `verify-bills-on-request.js`. Each check calls `nextNumber` directly inside `withMoneyTx` and rolls back by throwing a sentinel at the end, so no counter moves for real.
  - `check('bill series starts at 0001 with the B prefix for shop 4')`: `number` starts with `(await billPrefixFor(db, 4, 'invoice')) + '/'`, and that prefix starts with `B4`. The number ends `/0001` when no `bill:loc:4` counter exists for the year; otherwise it is one more than the existing counter. Assert the `seriesKey === 'bill:loc:4'`.
  - `check('old series untouched')`: the `invoice:loc:4` `last_no` is the same before and after.
  - `check('credit note bill series')`: `nextNumber(db,4,'credit_note',undefined,{series:'bill'}).seriesKey === 'credit_bill:loc:4'`.
  - `check('string date picks the right financial year')`: `financialYear('2027-03-31').fy === '2026-27'` and `financialYear('2027-04-01').fy === '2027-28'`.
  - `check('shop id 10 does not merge')`: `billPrefixFor` for a fake location row with id 10 and prefix `INV` gives `B10IN`. Use a pure helper `defaultBillPrefix(locationId, oldPrefix)` exported for the test.
  - `check('PUT /locations/4 refuses a bill_prefix used by another shop')`: 400 with the clash copy.
  - `check('PUT /locations/4 refuses a bill_prefix change once the bill series has a number this year')`: 400 with the too-late copy. Arrange it by temporarily inserting a `bill:loc:4` counter row and deleting it after.
- [ ] **Step 2: Run** `cd server && DISABLE_PUSH=1 PORT=<port> node server.js` in the background, then `VERIFY_BASE_URL=http://localhost:<port> node scripts/verify-bills-on-request.js`. Expected: the new checks FAIL. Use the same login env variables as `verify-quick-sale.js`.
- [ ] **Step 3: Implement** the schema lines (Global Constraints), `defaultBillPrefix`, `billPrefixFor`, `assertBillPrefixFree` and the `series` option in `invoice-number.js`.
  - The clash check covers every location's `bill_prefix` and `invoice_prefix`, the `invoice_prefix`, `bill_prefix` and `credit_note_prefix` settings, and the default prefixes of every other shop. It compares after `cleanPrefix`.
  - `locations.js` and `settings.js` accept `bill_prefix`. They clean it, check for a clash, and refuse a change once that shop's (or the `all`) `bill:` counter has `last_no > 0` for the current financial year. A blank value is always allowed.
  - Keep the 16-character check for the new series too.
- [ ] **Step 4: Run** the checks again. Expected: all PASS. Then run `node scripts/verify-gst.js` (not `verify-gst-sales.js`). Expected: unchanged.
- [ ] **Step 5: Commit** `feat(bills): fresh bill number series with its own per-shop prefix`.

### Task 2: No automatic numbers, bill day, receipt view, credit notes

**Files:**
- Create: `server/utils/bill-day.js`
- Modify: `server/routes/sales.js`. Change:
  - `POST /sales` near the `nextInvoiceNumber(db, location_id, 'invoice')` call (about line 2398);
  - the refund credit note (about line 3649);
  - `GET /sales/:id` and `GET /sales` (add fields).
- Modify: `server/routes/recurring-orders.js` (about line 236)
- Modify: `server/utils/invoice-view.js`
- Modify: `server/scripts/verify-gst-sales.js`. Header comment only, do not run it: "Out of date since 2026-11-29: sales no longer get a number unless billed (see docs/superpowers/specs/2026-11-29-bills-on-request-design.md). Update before running."
- Test: `server/scripts/verify-bills-on-request.js`

**Interfaces:**
- Produces: `billDayFor(db, saleId) -> Promise<'YYYY-MM-DD'>`, and the pure `billDayFromRows(sale, payments) -> 'YYYY-MM-DD'`.
  - Walk the payments in `created_at, id` order, skipping `method = 'write_off'`, and add them up in whole paise.
  - The first payment that brings the running total to at least `grand_total` gives the day: `todayStr(parseServerDate(created_at))`.
  - If the total never reaches it, the day is the sale's `created_at`, worked out the same way.
- Produces on `GET /sales/:id` and in `GET /sales` rows: `has_bill` (boolean) and `billed_at`. The detail also gets `bill_day` (from `billDayFor`) and `bill_date`.
- Produces in the invoice view:
  - `kind: 'receipt'` and `title: 'RECEIPT'` when `invoice_number` is empty, with `show.gst_table = false`;
  - `bill_date` (the printed date) when set;
  - `for_sale_on` (`'YYYY-MM-DD'`) when `bill_date` differs from the bill day, otherwise `''`.

- [ ] **Step 1: Write failing checks.**
  - `check('a counter sale has no bill number')`: POST a cash walk-in as the owner. `GET /sales/:id` has `invoice_number === null` and `has_bill === false`.
  - `check('a sale with a buyer GSTIN is billed at creation')`: POST with `buyer_gstin: '27AAPFU0939F1ZV'`. `invoice_number` starts with the shop 4 bill prefix (`billPrefixFor`), `bill_date` is today, and `billed_at` is set.
  - `check('unbilled invoice view is a receipt')`: `GET /sales/:id/invoice` has `kind === 'receipt'`, `title === 'RECEIPT'`, `invoice_number === ''` and `show.gst_table === false`.
  - `check('bill day is the day it was fully paid')`: pure `billDayFromRows`.
    - Sale `created_at` `2026-11-23T05:00:00.000Z`, grand_total 1000; payments 300 on `2026-11-23T05:00:00Z` and 700 on `2026-11-25T06:00:00Z` → `'2026-11-25'`.
    - With only the 300 payment → `'2026-11-23'`.
    - A write_off of 700 on the 25th instead → `'2026-11-23'`.
  - `check('refund on unbilled sale has no credit note number')` and `check('refund on billed sale takes a credit_bill number')`. Use the existing refund route. The billed sale is the GSTIN one above. The credit note number starts with `billPrefixFor(db, 4, 'credit_note')` (e.g. `B4CN`).
  - `check('recurring order sale has no number')`: run the recurring processor's create path the same way `verify-order-flows.js` does, if it covers it. Otherwise assert by reading `recurring-orders.js` through a unit call to its exported create function. If neither exists, record that in the report and check the code path by hand.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **`POST /sales`:** take a number only when `buyerGstin` is set: `nextNumber(db, location_id, 'invoice', todayStr(), { series: 'bill' })`. Also set `bill_date = today`, `billed_at = nowLocal()` and `billed_by = req.user.id`. Otherwise the four fields are NULL.
  - **Recurring orders:** never take a number.
  - **Credit note:** when the sale has an `invoice_number`, take `nextNumber(db, sale.location_id, 'credit_note', todayStr(), { series: 'bill' })`. This applies to old-series bills too.
  - **Invoice view:** add the three fields from Interfaces. The kind is `'receipt'` whenever there is no number, ahead of the tax_invoice/bill rule.
  - **The side bug** (handoff): add the missing `await` on the `generateSaleNumber` call near the old `sales.js:3737`. Grep for it.
- [ ] **Step 4: Run** the checks, then `verify-order-flows.js`, `verify-quick-sale.js`, `verify-helpers.js` and `verify-order-requests.js`. Export `TRACKING_LINK_SECRET` for both the server and the script, as CLAUDE.md says. Expected: all PASS. If a check fails only because it expected an `invoice_number` on every sale, update that check's expectation, and list each one in the report.
- [ ] **Step 5: Commit** `feat(bills): sales get a number only when billed; unbilled sales print as a receipt`.

### Task 3: Generate bill route

**Files:**
- Modify: `server/routes/sales.js`. Add `POST /:id(\\d+)/bill` next to `GET /:id/invoice`.
- Test: `server/scripts/verify-bills-on-request.js`

**Interfaces:**
- Consumes: `nextNumber(..., { series: 'bill' })` (Task 1), `billDayFor` (Task 2), and `GSTIN_RE` from `utils/gst-settings.js`.
- Produces: `POST /api/sales/:id/bill`.
  - Body: `{ buyer_name?, buyer_legal_name?, buyer_gstin?, buyer_address? }`.
  - Returns `200 { success: true, data: { invoice_number, bill_date, already: boolean } }`.
  - Errors are `{ success:false, message }` with 403, 404, 409 or 400.

- [ ] **Step 1: Write failing checks.** Mint counter staff (7778) and owner tokens the same way `verify-pay-access.js` does.
  - `check('counter staff bills a sale from today')`: 200, the number matches the bill series, `bill_date` is today and `already === false`. Afterwards, `GET /sales/:id/invoice` has a `kind` other than `'receipt'`.
  - `check('second call returns the same number')`: 200 with the same `invoice_number` and `already === true`. The `bill:loc:4` counter went up by exactly 1 across the two calls.
  - `check('two calls at once use one number')`: `Promise.all` of two POSTs on a fresh sale. Both return the same number, and the counter goes up by 1.
  - `check('counter staff refused on a sale whose bill day is yesterday')`: set the sale's `created_at` and its payment `created_at` to yesterday by SQL. Expect 403 with the earlier-day copy.
  - `check('owner bills an earlier-day sale with today as bill date')`: the same sale as the owner gives 200, `bill_date` today, and an invoice view with `for_sale_on` = yesterday.
  - `check('pre-order paid off today can be billed by counter staff')`: a sale created yesterday with a part payment yesterday and the rest today gives 200.
  - `check('cancelled sale refused')`: 409 with the cancelled copy.
  - `check('bad GSTIN refused and uses no number')`: 400 with the GSTIN copy, and the counter is unchanged.
  - `check('shop without GSTIN refused')`: temporarily blank `locations.gst_number` for shop 4, then restore it. Expect 409 "Add the shop GSTIN in Settings → Bill first".
  - `check('florist refused')`: 403.
- [ ] **Step 2: Run them.** Expected: FAIL (404 route).
- [ ] **Step 3: Implement** inside `withMoneyTx`:
  - Lock the sale `FOR UPDATE`.
  - Run the checks in this order: 404, cancelled or undone (`status = 'cancelled'`), already billed (save buyer fields only where the sale's own are NULL, then return `already: true`), shop GSTIN, GSTIN shape, bill day vs today for non-owners.
  - Take the number with `when = today`.
  - Update `invoice_number`, `invoice_fy`, `bill_date`, `billed_at`, `billed_by`, `buyer_gstin`, `buyer_legal_name`, `buyer_address`, and `customer_name` (only when the sale has none and `buyer_name` is given).
  - Write an audit_logs row with action `bill_generated`, written as the other `audit_logs` inserts in `sales.js` are.
- [ ] **Step 4: Run.** Expected: all PASS.
- [ ] **Step 5: Commit** `feat(bills): Generate bill route, idempotent, today only for staff`.

### Task 4: A billed sale is fixed

**Files:**
- Modify: `server/routes/sales.js`: `PUT /:id` (Edit Sale, about line 1257) and `PUT /:id/cancel`.
- Modify: `server/routes/quick-sale.js`: `POST /:saleId/undo`.
- Test: `server/scripts/verify-bills-on-request.js`

**Interfaces:**
- Produces: `isFullyRefunded(db, sale) -> Promise<boolean>`, in `server/utils/bill-day.js`. It is true when the processed refunds add up to at least `grand_total` in paise.

- [ ] **Step 1: Write failing checks** on a billed sale:
  - `check('payment method change still allowed on a billed sale')`: Edit Sale with only `payments` gives 200.
  - `check('item change refused on a billed sale')`: Edit Sale with `items` gives 409 with the billed copy.
  - `check('cancel refused on a billed sale')`: 409 with the same copy.
  - `check('quick sale undo refused once billed')`: a quick sale, then billed, then undo gives 409 with the same copy.
  - `check('cancel allowed after full refund')`: a fully refunded billed sale's cancel is not refused for being billed. It may still be refused for another existing reason; assert the message is not the billed copy.
  - `check('unbilled sale edits unchanged')`: Edit Sale with `items` on an unbilled sale behaves as before (200).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Edit Sale:** refuse when `invoice_number` is set and the body has any key other than `payments`, `payment_status`, `customer_name`, `customer_phone`, `order_notes`, `customer_notes` or `delivery_address`. `items`, discount and delivery charge fields are refused.
  - **Cancel and undo:** refuse when `invoice_number` is set and not `isFullyRefunded`. Undo checks after its row lock.
- [ ] **Step 4: Run** the checks and `verify-quick-sale.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(bills): a billed sale keeps its items; refund instead`.

### Task 5: App — Generate bill

**Files:**
- Modify: `app/src/services/api.js`. Add `generateBill(saleId, body)` → `POST /sales/:id/bill`, next to `getSaleInvoice`.
- Create: `app/src/components/bill/GenerateBillSheet.js`
- Create: `app/src/utils/billRules.js`
- Modify: `app/src/screens/SaleDetailScreen.js` (Print area, about lines 900-920 and 1480-1650)
- Modify: `app/src/components/quickSale/QuickSaleRoll.js` and `QuickSalePanel.js` (line menu)
- Modify: `app/src/utils/printHelpers.js` `printSaleBill`. The title is `'Receipt'` when `view.kind === 'receipt'`.
- Modify: `app/src/utils/invoiceHtml.js`. Print `for_sale_on` as "For sale on <D Mon YYYY>" under the date on both layouts. A receipt shows no "Bill no." line.
- Modify: `app/src/screens/BillSettingsScreen.js`. Add the "New bill number start" input (`bill_prefix`, 5 characters, same cleaning as `invoice_prefix`), with the helper line "Used when all shops share one series. Each shop can have its own in Shops."
- Modify: `app/src/screens/LocationFormScreen.js`. Add the "New bill number start" input (`bill_prefix`), saved with the shop. Show the server's 400 message as is.
- Test: `app/scripts/test-bill-rules.js` (new; the same style as `app/scripts/test-rider-km.js`)

**Interfaces:**
- Consumes: `POST /api/sales/:id/bill` (Task 3) and `has_bill`, `bill_day`, `bill_date` on `GET /sales/:id` (Task 2).
- Produces: `canGenerateBill({ role, sale, today }) -> { show: boolean, reason: '' | 'earlier_day' }` in `billRules.js`.
  - `show` is false when `sale.has_bill`, when `sale.status === 'cancelled'`, or when the role is not one of the four.
  - For a role other than the owner with `sale.bill_day !== today`, the answer is `{ show:false, reason:'earlier_day' }`.

- [ ] **Step 1: Write failing tests** in `test-bill-rules.js`:
  - owner + yesterday → show;
  - counter_staff + today → show;
  - counter_staff + yesterday → `reason 'earlier_day'`;
  - florist_staff → no;
  - has_bill → no;
  - cancelled → no.
- [ ] **Step 2: Run** `node app/scripts/test-bill-rules.js`. Expected: FAIL.
- [ ] **Step 3: Implement `billRules.js`**, then the sheet and its wiring.
  - **Sheet:** customer name pre-filled from the sale. An "Add business details" row expands business name, GSTIN (upper-case, 15 characters) and address. The one primary button is "Make bill", with the sheet line under it.
  - **After success:** the sheet shows "Bill no. X" with "Print" (`printSaleBill`) and "Share as PDF" (`printSaleBill(id, { a4: true })`, which on native gives the share sheet and on web the print dialog's Save as PDF). The server's message shows as is on error. Wrap the button with `useSubmitGuard`.
  - **Sale Details:** show "Generate bill" next to Print when `canGenerateBill(...).show`. When the reason is `earlier_day`, show the line "Ask the owner for a bill on an earlier day". When `has_bill`, show "Bill no. X". Refetch the sale after the sheet succeeds.
  - **Quick-sale roll** line sheet: show "Generate bill" next to "Print bill", opening the same sheet. The roll is today's register session, so the staff rule passes. Still use `canGenerateBill` with the row's sale.
  - **Ruling:** Quick Checkout has no Print bill or banner today. Generate bill is reached from Sale Details, and Quick Checkout is not changed.
  - **Helpers' TakePaymentSheet** is not changed: helpers can't generate bills, and their print gets RECEIPT from the server.
- [ ] **Step 4: Run** `node app/scripts/test-bill-rules.js` and every other `app/scripts/test-*.js`. Expected: all PASS.
  - Then check on screen at 375 px (the same-origin iframe recipe in memory), as Counter 7778: make a cash sale → Sale Details → Generate bill → Make bill → Print shows a TAX INVOICE with a new-series (`B4…`) number; the second open shows "Bill no.".
  - As Owner 7777 on an earlier-day sale: billed, and "For sale on" is printed.
  - Run the `staff-ux-checklist` and `app-ui-quality` skills on the sheet.
- [ ] **Step 5: Commit** `feat(app): Generate bill on Sale Details and the quick-sale roll`.

### Task 6: Notes and full regression

**Files:**
- Modify: `CLAUDE.md`. Add a roadmap continuation bullet under sub-project 1, following the style of the existing ones. It records:
  - sales are numbered only on Generate bill or when a GSTIN is given;
  - the new `bill:` series and per-shop default prefix `B<id><old>`;
  - the bill day rule;
  - billed sales are locked (refund instead);
  - the recurring orders are not billed;
  - `verify-gst-sales.js` is out of date;
  - deploy the server before the app;
  - PR 2 (spares) and PR 3 (accounting) come next.
- [ ] **Step 1: Run** every server verify suite touched by sales: `verify-bills-on-request.js`, `verify-order-flows.js`, `verify-quick-sale.js`, `verify-helpers.js`, `verify-helper-bags.js`, `verify-order-requests.js`, `verify-slip-and-open-requests.js`, `verify-staff-sales.js`, `verify-labels-scanner.js` and `verify-gst.js`, plus every `app/scripts/test-*.js`.
  - Expected: all PASS, except `verify-register-expenses.js`'s known two-date check (it fails on main too; report it, don't fix it).
  - Not `verify-gst-sales.js`.
- [ ] **Step 2: Clean up** every test sale and counter row the scripts made. A `bill:loc:4` counter row created only by tests is deleted, so the real series starts at 0001.
- [ ] **Step 3: Commit** `docs: CLAUDE.md note for bills on request`.
