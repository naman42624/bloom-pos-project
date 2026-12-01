# Accounting screen and downloads (bills PR 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An owner-only Accounting screen (Bills / Spares / Summary tabs, month or any range, one shop or all) and two downloads for the accountant: one Excel workbook and one PDF of every bill and credit note.

**Architecture:** One server module (`server/utils/accounting.js`) works out every figure from stored sale, payment, refund, spare and expense rows with one day rule; three owner-only routes under `/api/accounting` serve the screen, the workbook (`exceljs`, `server/utils/accounting-xlsx.js`) and the bill views for the PDF. The app adds `AccountingScreen` with a shared top bar, reuses the PR 2 spare screen as its Spares tab, and builds the PDF on the phone from the existing bill layouts.

**Tech Stack:** Express + `pg` async layer, `exceljs` (new), Expo React Native (web + native), `expo-print`, `expo-sharing`, `expo-file-system`.

**Spec:** `docs/superpowers/specs/2026-11-29-bills-on-request-design.md` — §7 and §7.4 (changes after PR 2). §2, §3 (anti-goals) and §8 bind every task.

## Global Constraints

- Owner only, server and app: every `/api/accounting/*` route is `authorize('owner')`; non-owners never see the tile, the row or the screen (the screen shows a plain refusal if deep-linked).
- **Additive schema only.** This PR needs no schema change; if one turns out to be needed, read `db-migration-safety` first.
- **Async DB layer only** (`database-async.js`). Read-only routes need no `withMoneyTx`.
- **No recalculated money.** Every amount comes from stored figures: `sales.grand_total/taxable_total/cgst_total/sgst_total/delivery_charges/delivery_tax/delivery_tax_rate`, `sale_items.taxable_value/cgst_amount/sgst_amount/tax_rate/hsn_code/quantity`, `payments.amount/method/outside_register`, `refunds.amount/credit_note_number/status/processed_at|created_at`, expenses through `SIGNED_AMOUNT` (returns subtract). Sums are done in paise and rounded once.
- **The day rule (§7.4.3):** a billed sale counts on `bill_date`; an unbilled sale on `billDayFromRows(sale, payments)` (`server/utils/bill-day.js`); cancelled sales (`status = 'cancelled'`) never count; a refund counts on the shop-local day it was processed (`processed_at`, else `created_at`), only `COALESCE(status,'processed') = 'processed'`. Shop-local days via `utils/time.js` (`todayStr`, `parseServerDate`, `shopDayRangeUtc`).
- **Anti-goal (§3):** the GST summary totals every sale; bills are listed on top. Unbilled sales must be in B2C.
- **Grouped by GSTIN (§7.4.5):** per GSTIN block; a shop with no GSTIN goes in a block with heading exactly `No GSTIN — not in any return`.
- **Paper-bill money (§7.4.4):** day-wise sales column header exactly `Kept outside register`.
- **Lock copy (§7.4.1):** `<Month YYYY> is locked. Unlock it in Accounting to change it.`
- **Copy for web PDF:** `Pick 'Save as PDF' in the print window.`
- **Excel file name:** `<shop>-accounts-<from>-to-<to>.xlsx` (shop = shop name slug, or `all-shops`).
- Range limits: `from`/`to` are `YYYY-MM-DD`, `from <= to`, at most 366 days (400 → plain message "Pick a range of a year or less."). `location_id` optional (all shops).
- `/api/accounting/bills` page size 500 (`limit` max 500, `offset`).
- Staff/owner screens go through `staff-ux-checklist` and `app-ui-quality`: plain words, big targets, one primary action, web-safe dialogs only (no `Alert.alert` with buttons), `useSubmitGuard` on submits.
- Tests: test logins only (owner 7777 via the scratchpad preload wrapper — never change a password); never touch registers 83/4383/7235; `DISABLE_PUSH=1 DISABLE_BILL_SPARES_SCHEDULER=1`; never run `verify-gst-sales.js`; the new verify script keeps a crash journal like `verify-bill-spares.js` (cleans up an interrupted run at start; SIGINT/SIGTERM clean up and exit 130); test rows at Test Loc (id 4) or test locations it creates.
- Deploy: server before the app.

## Review Focus

1. A sale created in one month and paid off in the next counts once, in the month it was paid (unbilled) or on its `bill_date` (billed) — never in both, never in neither. Test in Task 1.
2. A partly refunded billed sale: the bill stays in the register as issued, the credit note is its own row on its processed day, and day-wise net = sales − refunds. Test in Task 1.
3. A paper bill whose money came from the close top-up: day-wise sales must not count that money twice (the top-up sale's cash went down by the same amount). Test in Task 1.
4. Old sales with no `bill_version` 2 must not vanish from the GST summary: they appear under `Old bills (no GST split)` with their totals, and every block's grand total equals the day-wise sales total for that GSTIN's shops. Test in Task 1 (totals agree) and Task 2 (sheet totals row).
5. A range with no sales (or a shop with none) gives empty sheets with a zero totals row, not a 500; the app shows "No bills in this range." Tests in Tasks 2 and 5.

---

### Task 1: Server — accounting figures, screen routes, lock copy

**Files:**
- Create: `server/utils/accounting.js`, `server/routes/accounting.js`, `server/scripts/verify-accounting.js`
- Modify: `server/server.js` (mount `/api/accounting`), `server/utils/bill-locks.js` (lock copy), `server/scripts/verify-bill-spares.js` (its expected lock copy)

**Interfaces:**
- Produces (`server/utils/accounting.js`):
  - `parseRange(query) -> { from, to, locationId } | { error }` — validates per Global Constraints; default = this shop-local month.
  - `countedSales(db, { from, to, locationId }) -> Array<{ id, location_id, gstin, day, billed, invoice_number, grand_total, taxable_total, cgst_total, sgst_total, bill_version, entry_mode, buyer_gstin, buyer_legal_name, customer_name, payments: [{ method, amount, outside_register, created_at }] }>` — every non-cancelled sale whose counted day (day rule) is in range. Candidate query: sales created on or before `to`'s end and (created on/after `from`'s start, or with a payment on/after `from`'s start); the day is then worked out in JS and filtered.
  - `refundsInRange(db, range) -> Array<{ id, sale_id, day, amount, method, credit_note_number, against_invoice, location_id }>`
  - `numbersInRange(db, range) -> Array<{ kind: 'bill'|'credit_note'|'spare', number, day, status, sale_id|null, spare_id|null, customer, gstin, total, location_id, shop }>` — bills (incl. paper bills), credit notes, spares (status `open` → "Empty spare", `used` → listed as its bill, `not_used` → "Not used"), in number order (series prefix, then number).
  - `summary(db, range) -> { range, shops, sales: { all, billed, unbilled } (each { count, total }), gst: GstBlock[], days: DayRow[], expenses: { by_day: [{ day, amount }], by_head: [{ head, amount }] }, ranges: [{ prefix, first, last, count, not_used }] }`
    - `GstBlock = { gstin|null, heading, shops: [name], b2b: [{ number, day, buyer_gstin, buyer_legal_name, taxable, cgst, sgst, total }], b2c: [{ rate, taxable, cgst, sgst, total }], old_bills: { count, total }, hsn: [{ hsn, qty, taxable, cgst, sgst }], credit_notes: { count, amount, taxable, cgst, sgst }, total }`
    - B2C = every counted GST sale (`bill_version = 2`) without a buyer GSTIN, billed or not, by rate from `sale_items`, plus delivery tax at `delivery_tax_rate` as its own rate row content; rows sum exactly to the stored sale totals (any paise remainder goes on the largest row). B2B uses the stored sale totals.
    - `DayRow = { day, count, cash, upi, other, refunds, net, outside_cash, outside_upi }` — methods from the counted sale's payments (write-offs excluded); `net = cash + upi + other − refunds`.
    - Expenses: `expense_date` in range, `SIGNED_AMOUNT`, head = `expense_items.name`, else `category`, else `Other`.
- Routes (`server/routes/accounting.js`, all `authenticate, authorize('owner')`):
  - `GET /api/accounting/summary?from&to&location_id` → `{ success, data: summary }`
  - `GET /api/accounting/numbers?from&to&location_id&q&kind` → `{ success, data: { rows } }` (`q` matches number, customer or GSTIN, case-insensitive; `kind` ∈ `bill|credit_note|spare|not_used`)

- [ ] **Step 1: Write failing checks in `verify-accounting.js`** (crash journal per Global Constraints). Set up at Test Loc with its own sales/payments/refunds/expenses, then assert:
  - `GET /accounting/summary` as counter 7778 → 403; bad range → 400 `Pick a range of a year or less.`
  - Review Focus 1: a sale created day A (month M) and fully paid day B (month M+1) is counted in M+1 only; a billed one counts on its `bill_date`.
  - Review Focus 2: billed sale ₹1000 with a processed ₹400 refund → register row issued, credit note row on the refund day, that day's `refunds` 400 and `net` consistent.
  - Review Focus 3: a paper bill taking ₹300 from a close top-up: day totals change by 0 for that session's cash.
  - Review Focus 4: an old sale (no `bill_version`) lands in `old_bills`; for each GST block, `total` equals the sum of that block's shops' day-row sales (cash+upi+other).
  - A paper bill (`entry_mode='spare'`) is in `numbers` as a bill; a Not used spare is listed `Not used`; an open spare `Empty spare`.
  - `outside_cash` on a paper bill's day equals its cash.
  - Shop with no GSTIN → block heading `No GSTIN — not in any return`.
  - `numbers?q=` finds by number and by GSTIN.
- [ ] **Step 2: Run** `sh <scratchpad>/acct-run.sh scripts/verify-accounting.js` (copy `spares-run.sh` with this worktree's path) → FAIL (route missing).
- [ ] **Step 3: Implement** `accounting.js` and the routes; mount in `server.js`; change `lockedMessage` copy; update the expected copy in `verify-bill-spares.js`.
- [ ] **Step 4: Run** `verify-accounting.js` → all pass; `verify-bill-spares.js` → 55/55.
- [ ] **Step 5: Commit** `feat(accounting): figures by one day rule, summary and numbers routes`

### Task 2: Server — the Excel workbook

**Files:**
- Create: `server/utils/accounting-xlsx.js`
- Modify: `server/package.json` (+ `exceljs`, latest 4.x, exact version pinned in the lockfile), `server/routes/accounting.js`, `server/scripts/verify-accounting.js`

**Interfaces:**
- Consumes: `summary`, `numbersInRange`, `refundsInRange`, `countedSales` from Task 1.
- Produces: `buildWorkbook(db, range) -> Promise<ExcelJS.Workbook>`; route `GET /api/accounting/export.xlsx?from&to&location_id` → `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `Content-Disposition: attachment; filename="<shop>-accounts-<from>-to-<to>.xlsx"`.

Sheets, in order and named exactly: `Bill register`, `GST summary`, `Credit notes`, `Spares`, `Day-wise sales`, `Day-wise expenses` — columns per spec §7.2 (+ `Shop` on Bill register, + `Kept outside register` on Day-wise sales). Every sheet: frozen header row, `₹#,##0.00` on money columns, a last row starting `Total` with the column sums (zero when empty). GST summary: one section per GST block with its heading, then B2B, B2C, Old bills, HSN, Document summary, Credit notes sub-tables.

- [ ] **Step 1: Failing checks** in `verify-accounting.js`: download as owner; load the buffer with `exceljs`; assert the six sheet names in order, header frozen (`views[0].state === 'frozen'`), `Total` row sums equal the summary route's figures for the same range, file name header matches; an empty range (a future month) returns a workbook whose Total rows are 0 (Review Focus 5); counter 7778 → 403.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: `npm install exceljs`** in `server/` of this worktree (real install, not a symlink into another worktree); implement `accounting-xlsx.js` and the route (stream with `workbook.xlsx.write(res)`).
- [ ] **Step 4: Run** → pass.
- [ ] **Step 5: Commit** `feat(accounting): Excel workbook for the accountant`

### Task 3: Server — bill views for the PDF

**Files:**
- Modify: `server/routes/accounting.js`, `server/scripts/verify-accounting.js`

**Interfaces:**
- Consumes: `buildInvoiceView`, `buildCreditNoteView` (`server/utils/invoice-view.js`), `numbersInRange`.
- Produces: `GET /api/accounting/bills?from&to&location_id&offset&limit` → `{ success, data: { items: [{ kind: 'bill'|'credit_note', number, view }], not_used: [{ number, day, note }], total, offset, limit } }`. Items in number order; `view` is exactly what `GET /sales/:id/invoice` returns for a bill (and the credit-note view for a credit note). `not_used` only on the first page (`offset = 0`).

- [ ] **Step 1: Failing checks:** item views deep-equal `GET /sales/:id/invoice` for the same sale; credit notes present after their bill in number order; `limit=1` pages (`total` stays the same, `offset` moves); `limit` above 500 is clamped to 500; Not used spares listed in `not_used`; counter → 403.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → pass.
- [ ] **Step 5: Commit** `feat(accounting): bill and credit note views for the bills PDF`

### Task 4: App — Accounting screen shell and the Spares tab

**Files:**
- Create: `app/src/screens/AccountingScreen.js`, `app/src/components/accounting/AccountingTopBar.js`, `app/src/components/accounting/SpareBillsPanel.js`, `app/src/utils/accountingRules.js`, `app/scripts/test-accounting-rules.js`
- Modify: `app/src/screens/SpareBillsScreen.js` (becomes a thin redirect), `app/src/navigation/MainNavigator.js`, `app/src/screens/ReportsHubScreen.js`, `app/src/screens/DashboardScreen.js`, `app/src/screens/NotificationCenterScreen.js`, `app/src/hooks/usePushNotifications.js`, `app/src/screens/SaleDetailScreen.js`, `app/src/services/api.js`

**Interfaces:**
- `accountingRules.js` (pure, tested): `monthRange(ym) -> { from, to }`, `rangeLabel({ from, to }) -> 'November 2026' | '3 Nov – 18 Nov 2026'`, `validRange({ from, to }) -> null | message` (same limits as the server), `excelFileName({ shopName, from, to })`.
- `AccountingTopBar` props: `{ range, onRange, locationId, onLocation, shops, onLock }` — month chips (‹ month ›) with "Any dates" opening two date fields; shop chips (All + active shops); "Lock month" button (only when the range is exactly one month).
- `SpareBillsPanel` props: `{ from, to, locationId, initialDay? }` — everything the PR 2 screen did below its own pickers (day list, action sheet, link sheet, paper bill, toast, older-spares hint), with month/shop now controlled by the parent. Lock month moves to the top bar (same server calls and two-step confirm).
- `AccountingScreen` route params: `{ tab?: 'bills'|'spares'|'summary', day?, locationId? }`. Opened without params it starts on Bills for this month; with `tab: 'spares'` and no day it keeps PR 2's start-on-oldest-empty-spare behaviour.
- `SpareBills` route stays registered and immediately `navigation.replace('Accounting', { tab: 'spares', ...params })`, so old notifications still work.
- Reports tile: key `Accounting`, label "Accounting", desc "Bills, spares and files for the accountant", owner only, keeps the empty-spare badge. Dashboard row, reminder and Sale Details' paper-bill line navigate to `Accounting` with `tab: 'spares'`.
- api: `getAccountingSummary(params)`, `getAccountingNumbers(params)`, `getAccountingBills(params)`, `accountingExportUrl(params)`.

- [ ] **Step 1: Failing test** `test-accounting-rules.js` (month range incl. February/leap year, label both shapes, 367-day range refused, file name slug).
- [ ] **Step 2: Run** `node app/scripts/test-accounting-rules.js` → FAIL. **Step 3: Implement** everything above. Bills and Summary tabs show a placeholder "Coming in the next step" only until Task 5 (same branch).
- [ ] **Step 4: Run** the test → pass; `node app/scripts/test-spare-rules.js` still passes; babel check on touched files.
- [ ] **Step 5: On-screen check** (web, 375 px, owner 7777, from a scratch copy of the app since `app/node_modules` is a symlink): Reports → Accounting → Spares shows PR 2's list; a reminder-style `SpareBills` navigation lands on the Spares tab; Lock month works from the top bar with its confirm. Clean up test data.
- [ ] **Step 6: Commit** `feat(app): Accounting screen with the Spares tab; Spare bills moves in`

### Task 5: App — Bills and Summary tabs

**Files:**
- Create: `app/src/components/accounting/BillsTab.js`, `app/src/components/accounting/SummaryTab.js`
- Modify: `app/src/screens/AccountingScreen.js`, `app/src/utils/accountingRules.js`, `app/scripts/test-accounting-rules.js`

**Interfaces:**
- Consumes: `getAccountingNumbers`, `getAccountingSummary`, `getSaleInvoice`, existing bill view/print (`printHelpers.js`) and the spare action sheet from `SpareBillsPanel`.
- `accountingRules.numberLabel(row) -> { title, status, tone }` (bill / paper bill / credit note / Empty spare / Not used), tested.
- Bills tab: search box (number, name or GSTIN), kind chips (All, Bills, Credit notes, Spares, Not used), list in number order; tap a bill → the existing bill view (Sale Details' View bill path); tap a spare → the spare action sheet. Empty: "No bills in this range." (Review Focus 5).
- Summary tab: cards for All / Billed / Unbilled sales; per GST block: taxable, CGST, SGST by rate (+ Old bills line); cash vs UPI by day (a simple list, newest first, with `Kept outside register` shown when not 0); expenses by head and by day; number ranges issued.

- [ ] **Step 1: Failing tests** for `numberLabel`. **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → pass; babel check.
- [ ] **Step 5: On-screen check** (web, 375 px, owner): search finds a bill by number and by GSTIN; tapping a bill opens it; tapping an empty spare opens its sheet; Summary totals equal the server summary. Clean up.
- [ ] **Step 6: Commit** `feat(app): Accounting Bills and Summary tabs`

### Task 6: App — the two downloads

**Files:**
- Create: `app/src/utils/accountingFiles.js`, `app/scripts/test-accounting-files.js`
- Modify: `app/src/screens/AccountingScreen.js` (a Downloads row under the top bar: "Excel for accountant" and "All bills as PDF"), `app/src/services/api.js`

**Interfaces:**
- `buildBillsPdfHtml({ items, notUsed, rangeLabel, shopName }) -> string` (pure, tested): a cover page (range, shop, count of bills and credit notes, and one line per Not used spare) then one item per page in the given order, bills via `buildInvoiceA4Html(view)`, credit notes via `buildCreditNoteHtml(view)`, each page wrapped so it breaks after (`page-break-after: always`, none after the last).
- `downloadExcel({ url, token, fileName })`: native — `FileSystem.downloadAsync(url, FileSystem.documentDirectory + fileName, { headers: { Authorization } })` then `Sharing.shareAsync(uri, { mimeType, dialogTitle: 'Excel for accountant' })`; web — `fetch` with the header → blob → object URL → `<a download>` click → revoke.
- `saveBillsPdf(...)`: fetch every page of `/accounting/bills` (500 each), build the HTML; native — `Print.printToFileAsync({ html })` → `Sharing.shareAsync`; web — open a window synchronously on the tap (the pattern in `CustomerDetailScreen.js`), write the HTML, call print, and show the copy `Pick 'Save as PDF' in the print window.`
- Both buttons use `useSubmitGuard`, show progress ("Making the file…"), and say what to do on failure ("Couldn't make the file. Check the internet and try again.").

- [ ] **Step 1: Failing tests** for `buildBillsPdfHtml` (page count = items + cover; page breaks between, not after the last; Not used lines on the cover; empty items → cover only with "No bills in this range.") and the file name.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → pass; all app test scripts; babel check.
- [ ] **Step 5: On-screen check** (web, owner): Excel downloads with the right file name and opens (load it with `exceljs` in node to confirm); "All bills as PDF" opens the print window with the cover and one bill per page — **never press Print**; close the window. Clean up.
- [ ] **Step 6: Commit** `feat(app): Excel and bills PDF downloads`

### Task 7: Notes and full regression

**Files:**
- Modify: `CLAUDE.md` (a "Continuation — accounting, PR 3" bullet after the PR 2 bullet; update the PR 2 bullet's "Spare bills screen" wording and the lock copy line)

- [ ] **Step 1:** Run every server suite through the preload wrapper, one at a time: `verify-accounting` (twice in a row), `verify-bill-spares`, `verify-bills-on-request`, `verify-order-flows`, `verify-quick-sale`, `verify-helpers`, `verify-helper-bags`, `verify-order-requests`, `verify-slip-and-open-requests`, `verify-staff-sales`, `verify-labels-scanner`, `verify-gst`, `verify-register-expenses` (known 14/15). Every app `test-*.js`.
- [ ] **Step 2:** Write the CLAUDE.md bullet: what it is; the one day rule; GST blocks per GSTIN; `exceljs`; routes; known gaps; tests; not checked (native app, real phone, printer, opening the file in real Excel/Sheets if not done); deploy (server before app).
- [ ] **Step 3: Commit** `docs: accounting notes`
