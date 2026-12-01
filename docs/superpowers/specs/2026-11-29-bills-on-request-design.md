# Bills on request, spare bills, and the accounting screen (design)

Date: 2026-11-29. Issue 2 of `docs/superpowers/logs/2026-11-28-handoff.md` §3.
Branch for PR 1: `feature/bills-on-request` (off `origin/main` fe5c44c).

## 1. Why

Today every sale takes a GST bill number the moment it is saved (`POST /sales`, `sales.js` ~2398; recurring orders, `recurring-orders.js` ~236). Most customers never ask for a bill. The numbers go to the accountant and into the GST return, so a number on every sale fills the series with bills nobody received, and test sales already sit in it.

What the owner wants, in their words:
- Bills only when a customer asks. Mostly businesses ask (expense in their returns) and people who need reimbursement.
- Bills are used for the GST return and handed to the accountant.
- A few (2-3) spare bills every day, so the series never breaks and missed or late sales and hand-written paper bills (including ones already written) can be put in. **They must sit on the day the payment was received**, not the day they were typed in.
- Spares can be edited and viewed, and the owner gets reminders while any are still empty.
- An accounting screen: see every bill and spare, download, analyse. For the accountant: the bill register in Excel, the GST return summary, PDFs of bills, bulk download, and day-wise sales and expense reports.
- "Don't overthink the legal perspective. Only the owner can see and edit these, so misuse is not possible."

## 2. Decided by the owner

- A filled spare counts as a **real sale on that day**. It looks like a normal sale (cash or UPI), not "Added later by owner".
- The money for a filled spare may have gone to the owner directly, or may already be in that day's register. Keep it flexible.
- A customer asking the next day for yesterday's bill happens.
- **Who can do what:** Generate bill on today's sale: counter staff and above (`owner`, `manager`, `employee`, `counter_staff`). Bills on earlier days, spares, edits and the accounting screen: **owner only**.
- Existing numbers (which include test sales): **start a fresh series** (option B). Old numbers stay on their sales untouched.
- Build as **three PRs, in order**: (1) bills on request, (2) spares, (3) accounting screen and downloads.
- Downloads: **approach A**. The server builds one Excel workbook (new dependency `exceljs`). The phone builds bill PDFs from the bill layout it already prints (`app/src/utils/invoiceHtml.js`, `expo-print`). "Download all bills" is one PDF, one bill per page.

- **A sale's bill day** (owner, 2026-11-29): the shop-local date the sale became **fully paid**, i.e. the date of the payment that brought what was paid up to the grand total. A sale that is unpaid, part paid or on credit uses the day it was **created**. If it is paid off later, its bill day moves to that day, as long as it has no number yet. Example: a pre-order booked Monday and paid and handed over Wednesday has bill day Wednesday, so the counter can bill it on Wednesday and the bill is dated Wednesday. Write-offs don't count as payment.
  - **The one date drives** the counter staff "today" check, which day's spare an older sale uses, the bill date, the financial year passed to `nextNumber`, and which month a lock covers.
  - **The bill day is set when the number is taken.** It is stored in an additive `sales.bill_date` (DATE), and the accountant's sheets use `bill_date` for billed sales. Unbilled sales are dated by the same rule when the summaries are worked out.

## 3. Goals, non-goals, anti-goals

**Goals:** only chosen sales get a number. The series has no gaps and runs in date order. Late and paper bills land on the right day. The owner can hand the accountant everything for a month in two files (one Excel, one PDF).

**Non-goals:** e-invoicing (IRN/QR), e-way bills, filing the return from the app, a Tally export, interstate (IGST) bills, editing a bill's figures after the month is locked, changing GST maths (`utils/gst.js`, `utils/sale-bill.js`).

**Anti-goals (a failure even if it "works"):**
- The GST summary counts only billed sales. Unbilled sales are still turnover, so a summary made only from bills would under-report. **The summary totals every sale. Bills are listed on top of that.**
- A filled spare changes a register that is already closed, or shows up in today's open register.
- Counter staff can see or touch spares, past-day bills or the accounting screen.
- A number is used up by a failed or refused action (the existing `withMoneyTx` rule).

## 4. Approaches (for the downloads)

- **A (picked):** the server builds the Excel file; the phone builds the PDFs from the existing bill layout. One new server library. Works on web too: a combined bill HTML goes to `printToFileAsync` on native, and to the browser's print-to-PDF on web.
- **B (rejected):** server-side PDFs and a ZIP of separate files. This needs headless Chromium on the server (~300 MB, fragile on the VPS) and a second copy of the bill layout.
- **C (rejected):** CSV files only. One sheet per file and no formatting, so the accountant gets six files.

## 5. PR 1: bills on request

### 5.1 Server
- `POST /sales` and the recurring-order insert stop calling `nextInvoiceNumber` (sale-creation paths already pass through `POST /sales`: quick sale, helper sale, close top-up). **Exception:** a sale created with a `buyer_gstin` (Quick Checkout already collects it) gets its number at creation, as today. Giving a GSTIN means the customer wants a bill.
- **New route** `POST /api/sales/:id/bill`. Body: optional `buyer_name`, `buyer_legal_name`, `buyer_gstin`, `buyer_address`.
  - Roles: `owner`, `manager`, `employee`, `counter_staff`. For anyone except the owner, the sale's bill day (§2) must be **today**. Otherwise 403: "Only the owner can make a bill for an earlier day."
  - The sale must not be cancelled or undone (409 "This sale was cancelled, so it can't get a bill.").
  - **Idempotent.** If the sale already has a number, answer 200 with that number and save nothing new (except buyer details if the sale had none). Two taps never use two numbers.
  - The GSTIN must match the 15-character GSTIN shape. The check digit uses the rule already used at checkout, if there is one; otherwise shape only. Bad copy: "That GSTIN doesn't look right. Check it with the customer, or leave it blank."
  - Runs in `withMoneyTx`, locks the sale row, takes the number with `nextNumber(db, locationId, 'invoice', when)`, and sets `invoice_number`, `invoice_fy`, the buyer fields and an additive `sales.billed_at` (UTC ISO) and `sales.billed_by`. It is audited (`audit_logs`, action `bill_generated`).
  - **Bill date.** For today's sale, the bill date is today. For an earlier-day sale (owner only), the number comes from **that day's spare** (PR 2). Until PR 2 ships, or when that day has no empty spare left, the owner gets the next number today, the bill date is today, and the bill prints "For sale on <date>". My call: GST allows a bill made after the sale, and it keeps the series in date order.
- **The fresh series.** `nextNumber` gains a series choice (`series: 'bill'`), so new numbers go to their own counter key (`bill:` in place of `invoice:`) and start at 0001. Its callers pass `when` (the bill date), so the financial year is right. Old numbers like `INV1/2627/0007` stay on their sales.
  - **New prefix, per shop** (it can't be shared: two shops would print the same number). An additive `locations.bill_prefix` holds it. When it is blank, the default is `B` + the shop id + the first letters of the old prefix, cut to 5 (e.g. `B1INV`, `B10IN`). The shop id goes first so that cutting to 5 never merges two shops.
  - **Refused prefixes.** A prefix is refused (400, plain copy) if it equals any prefix already used by an old or new number at any shop. `cleanPrefix` cuts to 5 characters, so the check runs on the cut value.
  - **Changing it.** The owner sets it in Settings → Bill, and only while that shop's new series has issued nothing this financial year. My call: a mid-year change would make the accountant's range look broken.
  - In `all` mode, the global `bill_prefix` setting (seeded `''`, default `B` + the old global prefix, cut to 5) is used instead.
  - **Credit notes** keep their own series but also start fresh: a `credit_bill:` key, with the prefix built by the same rule from the credit note prefix (`B` + shop id + `CN`, cut to 5, in shop mode). My call: the same rule, so old and new numbers never collide. They are issued only when the refunded sale has a number, as today.
- **A billed sale is fixed** (my call). Once a sale has a number:
  - Edit Sale (`PUT /sales/:id`) still allows a change of payment method, but refuses any change to items, prices, discount or delivery charge: 409 "This sale has a bill, so its items can't change. Refund it instead." A refund issues a credit note as today.
  - `PUT /sales/:id/cancel` and quick-sale Undo on a billed sale are refused with the same copy, unless the whole amount is already refunded (then the bill stands with its credit note).
  - The owner's buyer-detail edits (§6.5) are allowed.
- **Sales without the GST split** (`bill_version` not 2, i.e. older sales) can be billed by the owner. They print as `BILL` with the number, and the workbook groups them under "Old bills (no GST split)". At a shop with no GSTIN, Generate bill is hidden (copy for the owner: "Add the shop GSTIN in Settings → Bill first").
- **`GET /sales/:id/invoice`** (`utils/invoice-view.js`): a sale with no `invoice_number` gets `kind: 'receipt'`, title `RECEIPT`, and no GST rate table. It never says "Tax invoice" without a number. This is server-side, so an old app still prints the right title.
- **`GET /sales/:id`** and the list add `has_bill` (boolean) and `billed_at`. These are additive.

### 5.2 App
- **Sale Details:** if the sale has no number, show a **"Generate bill"** button next to Print. If it has one, show "Bill no. X" and "Print bill" / "Share bill".
- **Generate bill sheet:** customer name (pre-filled from the sale), business name, GSTIN, address. All are optional and collapsed under "Add business details" (most bills are for individuals). One primary button, "Make bill". After that, "Print" and "Share as PDF" (WhatsApp through the share sheet; on web, download). Copy under the button: "This gives the sale a bill number. It can't be undone."
- **Quick sale roll** line menu and **Quick Checkout** success banner: add "Generate bill" next to the existing "Print bill". Print without a bill prints the receipt.
- Counter staff see Generate bill only on today's sales. On older sales the button is hidden, with the line "Ask the owner for a bill on an earlier day".

### 5.3 Tests and checks
`verify-bills-on-request.js` covers:
- a sale has no number;
- Generate gives one;
- a second tap returns the same number;
- counter staff on yesterday's sale get 403;
- a cancelled sale gets 409;
- a GSTIN at checkout still gets a number at creation;
- the receipt view has no number;
- the series starts at 0001 with the new prefix;
- a credit note appears only for a billed sale.

Plus the order-flows, quick-sale, helpers and recurring suites. **Never run `verify-gst-sales.js`** (standing rule). Its own expectations of a number on every sale will be out of date, so note that in its header instead of running it.

## 6. PR 2: spare bills

### 6.1 Data
An additive table `bill_spares`:
- `id`, `location_id`, `series_key`, `fy`, `invoice_number` (unique);
- `for_date` (DATE, shop-local);
- `status` (`open` | `used` | `not_used`);
- `sale_id` (nullable);
- `created_at`, `filled_by`, `filled_at`, `note`.

Setting `bill_spares_per_day`, seeded `'3'` (owner, 0-10; 0 = off).

### 6.2 When spares are made
- A shop day **counts** if that shop had at least one sale (any kind), or a register session that opened that day.
- When a day ends, that day's spares take the **next N numbers in the series**, right after its last bill and before the next day's first bill, so the series stays in date order.
- **How:**
  - `nextNumber` first checks for earlier counting days at that shop with no spares yet, and reserves theirs before it gives out a new number.
  - A scheduler runs once a day after 00:30 shop time and does the same. Copy the shape of `utils/pay-reminders.js`: an async layer, errors logged and swallowed, and it doesn't run twice.
  - Both run inside `withMoneyTx` with the counter row locked, so two shops or two taps can't interleave.
- A day before the release has no spares (no backfill).
- **The series key** is the same series the shop's bills use (shop or all, per `invoice_series_mode`). In `all` mode, every counting shop gets its own N spares from the shared series.

### 6.3 Using a spare (owner only), for an open spare on day D
1. **Link to a sale of day D.** Pick from that day's unbilled sales at that shop, newest first, with search. The sale gets the spare's number, `billed_at`, and that day as the bill date. This is also what "Generate bill" on an earlier-day sale does automatically (it uses day D's first open spare).
2. **Type in a hand bill.** Enter the customer and optional business/GSTIN, item lines (pick a product or type a name, quantity, price, GST rate from the product or `gst_default_rate`), payment Cash or UPI, and **"Where is the money?"**:
   - **"With the owner"** (default). The money never went through a register.
   - **"Already in that day's register"**. The cash was counted at that day's close.
   - **"Part of the ₹X booked at close"** (shown only when day D has a `close_topup` sale at that shop with an amount left). The hand bill's amount comes off that top-up sale, so nothing is counted twice.

   This creates a real sale through the shared sale maths (`utils/sale-bill.js`, same GST lines as any sale). It uses `created_at`, `scheduled_date` and payment `created_at` on day D (noon shop time, or a time the owner types), `entry_mode = 'spare'`, the owner as creator, and no production task or stock change. My call: stock for a past paper bill can't be re-counted honestly. The spare becomes `used`.
3. **Mark "Not used"** with an optional reason. The number stays in the series as cancelled and shows in the accountant's document summary.

### 6.4 Register safety (hard rule)
A filled spare never changes what any register shows, closed or open, now or when a closed session is re-worked out (`scripts/reconcile-registers.js` re-runs `computeRegisterClose` up to `closed_at` and compares it with the saved totals).
- **"With the owner"** and **"Already in that day's register"**: the hand-bill payments get additive `payments.outside_register = 1`. Every register sum leaves them out. Already-in-register cash was counted at that close (it was the over the register showed), so counting it again would double it.
- **"Part of the ₹X booked at close"**: an amount **moves** between two sales, with no new money. The top-up sale's `grand_total` and its cash payment go down by the hand-bill amount Y. The hand bill's cash payment of Y is **counted in the register** (not `outside_register`), with a time inside that closed session. The session's cash total stays the same to the paisa, so reconcile still matches. If the top-up reaches ₹0, it stays as a ₹0 sale and is not deleted. Do both changes in one `withMoneyTx` with the top-up row locked.
- **Every query that needs the exclusion**:
  - `utils/register-close.js`: `computeRegisterClose`, the close preview, and `computeShutTimePayments` (it sums UPI and card taken while the register was shut, so a backdated UPI payment would land there);
  - `GET /register/history` subqueries (`sales.js` ~1003);
  - `GET /register/status`;
  - `scripts/reconcile-registers.js`;
  - the inferred expenses / pickup overwrite in `deliveries.js`, if they sum payments by time.

  The plan must list each one with a test showing a backdated spare payment changes none of them.
### 6.5 Editing
- The owner can edit a hand-bill sale (customer, business, GSTIN, lines, method, money place) and the buyer details of any bill, until that month is locked.
- **A link can be undone** (the number goes back to `open`), but only for a sale that was linked. A hand-bill sale can be marked Not used instead: the sale is cancelled through `utils/sale-reversal.js`, outside the register, and the number becomes `not_used`.
- Every change is audited.

### 6.6 Reminders
- **Each morning (after 9:00 shop time):** if any open spare is older than today, one notification goes to active owners: "3 spare bills from 27 Nov are still empty. Fill them or mark them Not used." It names the oldest day and the total count, and is sent at most once a day.
- A badge on the Accounting tile shows the count of open spares older than today.
- My call: a spare from the day that just ended is not nagged about until the next morning.

### 6.7 Lock month
- The owner can lock a month (`bill_locks`: `location_id` or all, `month` YYYY-MM, `locked_by`, `locked_at`).
- Locking asks: "N spare bills in <month> are still empty. They will be marked Not used." If the owner says Yes, they are marked Not used.
- **After locking,** these are refused (409 "<Month> is locked. Unlock it in Accounting to change it."):
  - generating a bill on a sale of that month;
  - filling, editing or undoing spares;
  - buyer edits;
  - credit notes dated in it. A refund still works: it gets a credit note dated today, which is normal.
- The owner can unlock, and both lock and unlock are audited.

### 6.8 Changes after PR 1 (owner approved 2026-11-29)
PR 1 shipped with a final-review fix round (`CLAUDE.md`, bills on request). These six points update §6 to match it:
1. **Owner bills an earlier day:** the bill takes that day's first open spare, with bill date = that day (no "For sale on" line, since the dates match). If that day has no open spare (a day before PR 2 went live, or all used), the PR 1 behaviour stays: a new number dated today with "For sale on <day>".
2. **Taking back a hand bill whose money came from the close top-up:** marking it Not used (or editing its money place) puts the amount back onto the top-up sale and its cash payment, so that session still matches to the paisa.
3. **A filled spare is a real bill** (`billed_at` set), so PR 1's lock applies to it (no Edit Sale item change, cancel or undo until all paid is refunded). The owner's own routes here (edit hand bill, take back a link, Not used) are the only way to change it. Edit Sale refuses a hand-bill sale (`entry_mode = 'spare'`) outright, since its payment method change would credit the open register.
4. **Where spares live until PR 3:** an owner-only "Spare bills" screen (Reports hub tile, and a dashboard row while any spare older than today is empty). The morning reminder opens it. Lock month lives there too. PR 3 moves it into Accounting; until then the lock copy says "Unlock it in Spare bills".
5. **Register safety, confirmed list:** the only queries that add up payments into a register are `computeRegisterClose` (close, close preview, `GET /register/status`, `scripts/reconcile-registers.js`) and `computeShutTimePayments`. `GET /register/history` reads the saved totals; helper bags only count `held_by` cash. Each gets a test that a backdated spare payment changes nothing. Sales reports keep counting a spare on its own day (a real sale).
6. **Branch:** `feature/bill-spares`, built on `feature/bills-on-request` (PR #56). Its PR base is decided when #56 lands.

My calls while planning (correct me if wrong): a hand bill links no customer account (name and phone only, no dues or total spent); a hand bill is never rounded off (it must equal the money on the paper bill); its sale number is made like any sale's; spares reserved for a day before 1 April use the earlier financial year; reservation is tracked per shop and day in `bill_spare_days`, so a day is never reserved twice even with 0 spares that day; the first day with spares is the day the server first runs PR 2 (setting `bill_spares_from`, set once).

## 7. PR 3: accounting screen and downloads (owner only)

### 7.1 Screen
- **Reached from:** Reports hub → "Accounting" (owner only), plus a dashboard tile with the spare badge.
- **Top:** a month picker (default this month), a shop picker (All or one), and a Lock month button.
- **Tabs:**
  - **Bills:** every number in the range, in number order: bills, credit notes, open/used/Not used spares. Search by number, name or GSTIN, and filter by kind. Tapping a bill opens it (view, print, share). Tapping a spare opens the spare sheet.
  - **Spares:** open ones first, grouped by day.
  - **Summary:** totals for the month:
    - all sales, billed sales, unbilled sales;
    - taxable value, CGST and SGST by rate;
    - cash vs UPI by day;
    - expenses by day and by head;
    - the number ranges issued.
- **Downloads:**
  - **"Excel for accountant"**: the workbook (§7.2), shared or downloaded as a file.
  - **"All bills as PDF"**: every bill and credit note in the range, one per page in number order. Not-used spares appear as one line each on a cover page.
  - **"Any date range"**: the picker allows any from/to, not only months.

### 7.2 The Excel workbook
`GET /api/accounting/export.xlsx?from&to&location_id`, owner only, built with `exceljs`. One sheet each:
1. **Bill register:** number, date, customer, business, GSTIN, taxable, CGST, SGST, total, payment method, status (issued / cancelled spare / credit note against X).
2. **GST summary:**
   - **B2B** (bills with a GSTIN): invoice-wise.
   - **B2C:** all other sales, billed or not, as rate-wise taxable value and tax.
   - **HSN summary** from `sale_items.hsn_code`: quantity, taxable, CGST, SGST.
   - **Document summary:** first and last number per series, total, cancelled count.
   - **Credit notes.**

   All amounts come from the saved sale figures (no recalculation). Sales with no `bill_version` 2 lines are grouped under "Old bills (no GST split)" with their totals, so nothing disappears.
3. **Credit notes:** number, date, against bill, amount, tax.
4. **Spares:** number, day, status, linked sale, note.
5. **Day-wise sales:** date, number of sales, cash, UPI, other, refunds, net. It counts every sale, billed or not, cancelled excluded.
6. **Day-wise expenses:** from the expense book (`utils/expense-book.js`): date, head, description, amount, paid by.

Every sheet has frozen headers, ₹ number format and a totals row. File name: `<shop>-accounts-<from>-to-<to>.xlsx`.

### 7.3 Bill PDFs
- `GET /api/accounting/bills?from&to&location_id` returns the invoice views (the same shape as `GET /sales/:id/invoice`) for every bill and credit note in the range, capped at 500 per request (the app pages if there are more).
- The app joins the A4 layouts (`buildInvoiceA4Html`) with page breaks.
- **Native:** `printToFileAsync` → share sheet.
- **Web:** open in a new tab and print to PDF. Copy: "Pick 'Save as PDF' in the print window."

### 7.4 Changes after PR 2 (owner approved 2026-11-30)
PR 2 shipped as #57 (`feature/bill-spares`). These seven points update §7 to match it:
1. **Spare bills moves into Accounting.** The Spare bills screen becomes Accounting's Spares tab; Lock month moves to Accounting's top bar. The Reports tile becomes "Accounting" (owner only, keeps the empty-spare badge). The dashboard row, the morning reminder and Sale Details' paper-bill line open Accounting on the Spares tab (the old `SpareBills` route still works and lands there). Lock copy becomes "<Month> is locked. Unlock it in Accounting to change it." How spares work does not change.
2. **Paper bills are bills.** A filled spare (linked or typed in) is listed in the Bills tab, the bill register and the PDF like any bill. A spare marked Not used is a cancelled number (register status "Not used", and one line each on the PDF cover page). Open spares are listed as "Empty spare".
3. **One day rule everywhere.** A billed sale counts on its `bill_date`. An unbilled sale counts on its bill day (`billDayFromRows`: the day it became fully paid, else the day it was made). Day-wise sales, cash/UPI by day and the GST summary all use it, so their totals agree. Cancelled sales are left out. A refund counts on the day it was processed.
4. **Paper-bill money outside the register.** Day-wise sales gets a column "Kept outside register" (payments with `outside_register = 1`, by method), so the accountant can match cash against register closes.
5. **Grouped by GSTIN.** The GST summary (and the Summary tab's tax lines) is worked out per GSTIN. With "All shops", each GSTIN gets its own block; sales at a shop with no GSTIN go in a block headed "No GSTIN — not in any return". The bill register lists every shop, with a Shop column.
6. **Downloads.** Excel: on a phone, the file is saved and the share sheet opens; on web it is saved to Downloads. Bills PDF: built on the phone from `buildInvoiceA4Html` (bills) and `buildCreditNoteHtml` (credit notes), one per page in number order; on web it opens the print window with "Pick 'Save as PDF' in the print window." New server dependency: `exceljs` (approved in §2).
7. **Branch:** `feature/bill-accounting`, built on `feature/bill-spares` (#57). Its PR base is decided when #57 lands.

## 8. Constraints
- **Additive schema only.** New columns `sales.billed_at`, `billed_by`, `bill_date`, `buyer_address`; `locations.bill_prefix`; `payments.outside_register`; tables `bill_spares`, `bill_locks`; settings `bill_prefix`, `bill_spares_per_day`. All are seeded `ON CONFLICT DO NOTHING`, with no apostrophes in SQL comments. Read `db-migration-safety` first.
- **Async DB layer only** for new code; numbers inside `withMoneyTx`.
- **Times:** sale and payment times are as stored today (`nowLocal()` UTC ISO). Day D for spares is the shop-local date (`utils/time.js` `todayStr`).
- **Deploy the server before the app.** An old app is safe: it never sees a number it didn't ask for, and its Print shows RECEIPT from the server view. Only Generate bill needs the new app.
- **Test logins only** (E2E Owner 7777, Manager 8117, Counter 7778, Florist 8447, Rider 13855). Never touch registers 83/4383/7235. Use `DISABLE_PUSH=1`. Never run `verify-gst-sales.js`. Clean up test data only when the user says testing is done.
- Staff-facing screens go through `staff-ux-checklist` and `app-ui-quality`.

## 9. Left to the builder
- Exact sheet layouts (`app-ui-quality`).
- The workbook's column widths.
- The page size for `/accounting/bills`.
- How the scheduler avoids running twice.
- Confirm the §6.4 list of register queries is complete (grep every `FROM payments` sum). Each one gets a test.
- Whether hand-bill lines reuse the Log Order item picker or a smaller one.
