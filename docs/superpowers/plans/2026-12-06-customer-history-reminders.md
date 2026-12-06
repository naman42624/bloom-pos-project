# Customer history from old slips + occasion reminders — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Old delivery slips (typed or imported from Excel) become linked customer history, never sales. On top of that history, and on new orders tagged with an occasion, sit a Reminders list, Insights and a richer customer profile.

**Architecture:**
- New additive tables `customer_slips`, `customer_slip_imports`, `customer_slip_mappings` and `customer_reminder_actions`, plus a few additive columns.
- Pure logic lives in small `server/utils/` modules, unit-tested with plain node: phone keys, name matching, occasions, date parsing, column guessing, the reminder engine and message filling.
- One new authenticated router, `/api/customer-history`, serves everything new.
- The existing `GET /api/customers` list gains optional extra params. `POST /api/sales` gains `occasion`.
- App side:
  - `CustomersScreen` gains four tabs for owner and manager;
  - `CustomerDetailScreen` gains history sections;
  - `LogOrderScreen` gains occasion chips and a "Saved as" note;
  - Quick Checkout gains the "Saved as" note only.

**Tech Stack:** Express, `pg` through `database-async.js`, `exceljs` (already a dependency, used by `server/utils/accounting-xlsx.js`), multer (already a dependency), Expo / React Native, React Navigation.

**Spec:** `docs/superpowers/specs/2026-12-06-customer-history-reminders-design.md`. Read it in full before Task 1; section numbers below refer to it.

## Global Constraints

- **Branch / worktree:** `feature/customer-history-reminders` at `.claude/worktrees/customer-history`, based on `origin/main` (59d1727). Commit the two spec files (`docs/superpowers/specs/2026-12-06-*.md`) together with this plan in the first commit.
- **Schema rules:**
  - additive only (`db-migration-safety` skill), in `server/config/database.js` `ensureCompatibilityColumns()`, using `ensureColumn` / `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`, idempotent on every boot;
  - never put an apostrophe in a SQL comment (CLAUDE.md, `bindParams` footgun);
  - check new columns with `information_schema`, not dev's live state alone.
- **New server code** uses `getDb` / `withTransaction` from `server/config/database-async.js`, never the sync layer.
- **Old slips never touch** `sales`, `payments`, `cash_registers`, `credit_payments` or `users.total_spent` / `credit_balance`, and no report outside this feature reads them.
- **Phone key:**
  - keep digits only;
  - if longer than 10 digits and starting with `91` or `0`, keep the last 10;
  - otherwise keep the digits as they are (empty means no phone).

  The SQL expression must give the same key (see Task 2).
- **A slip never links** to a user whose role is not `customer` (§4, staff phones).
- **Customers created from slips:**
  - `role='customer'`, phone = the phone key, name = the name on the slip, or `'Guest'` when there is none;
  - password = **one** `bcrypt.hashSync(random, 10)` per request or batch, reused for every customer it creates. Never hash once per row: 600 rows would take about 40 s.
- **Roles:**
  - hub endpoints use `authorize('owner','manager')`;
  - undo-batch and reminder settings use `authorize('owner')`;
  - profile history uses `authorize('owner','manager','employee','counter_staff','delivery_partner')`, the same as `GET /api/customers`;
  - helpers get nothing (default-denied, so do **not** add to `HELPER_ROUTES`).
- **What counts as an order by customer C (§8):**
  - slips with `sender_customer_id = C`;
  - sales with `COALESCE(sender_customer_id, customer_id) = C AND status <> 'cancelled' AND undone_at IS NULL AND entry_mode IS DISTINCT FROM 'close_topup'`.
- **All dates are shop-local:** use `server/utils/time.js` (`todayStr`, `getTimezone`) and never `new Date().toISOString().slice(0,10)`.
- **Copy:** plain words and no jargon. Every error says what to do next (staff-ux-checklist). Exact strings are given where the spec fixes them.
- **Settings keys and defaults:**
  - `reminder_lead_days` = `5`
  - `gone_quiet_months` = `6`
  - `reminder_template_sender`, `reminder_template_receiver`, `reminder_template_quiet` (defaults in Task 2)
  - `festival_dates` = `{}`
- **Import limits:** `.xlsx` or `.csv`, at most 5 MB and 10,000 data rows. Anything larger is refused with "This file is too big. Split it into smaller files of up to 10,000 rows and import each one."
- **Excel import UI is web only** in this pass. On native the Import tab shows "Importing a sheet works on a computer. Open the app in a web browser." This is a plan call: it avoids adding a native document-picker dependency and a new app build.
- **Tests:** server pure tests are plain-node scripts in `server/scripts/test-*.js`. Live checks go in `server/scripts/verify-customer-history.js`, built on `server/scripts/lib/verify-harness.js`. App pure tests are `app/scripts/test-*.js`, using the babel loader pattern of `app/scripts/test-quick-tag.js`.

## Review Focus

1. **A messy phone in an existing customer row**, e.g. a live customer stored as `+91 98765 43210`, then a slip with `09876543210`. They must match the same customer and no duplicate may be created. Test in Task 3.
2. **Feb 29 slips and year wrap.** A 29 Feb birthday must remind on 28 Feb in non-leap years. A 2 Jan occasion seen on 30 Dec must show with "in 3 days", not be missed. Test in Task 6.
3. **Excel cells that are real dates, Excel serial numbers, or text with a 2-digit year**, as produced by exceljs. `11/12/23` must follow the chosen day/month order, `45000` must parse as a serial, and `31/31/23` must be a row error, not a crash. Test in Task 2.
4. **Undo after the owner has worked with an imported customer**, e.g. a sale was made for them. Undo must keep that customer, still remove the batch's slips, and say so in its result. Test in Task 4.
5. **A counter_staff or helper token on hub endpoints** must get 403, and an old slip must never change `GET /api/reports/*` or register numbers. Test in Task 7.

---

### Task 1: Schema

**Files:**
- Modify: `server/config/database.js`, at the end of `ensureCompatibilityColumns()`, before `ensurePerformanceIndexes()`.
- Test: `server/scripts/verify-customer-history.js` (create; the first check only).

**Interfaces:**
- Produces these tables and columns, exactly as named. Every later task uses them.

```
customer_slips(
  id SERIAL PK,
  sender_customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  receiver_customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  sender_name TEXT, sender_phone_raw TEXT, receiver_name TEXT, receiver_phone_raw TEXT,
  relation TEXT, address TEXT,
  occasion VARCHAR(40), occasion_label TEXT, occasion_guessed INTEGER DEFAULT 0, occasion_yearly INTEGER DEFAULT 0,
  slip_date DATE, year_unknown INTEGER DEFAULT 0,
  card_message TEXT, items_text TEXT, amount NUMERIC(12,2),
  note TEXT,
  dup_key TEXT,
  sender_clash INTEGER DEFAULT 0, receiver_clash INTEGER DEFAULT 0,
  review_status VARCHAR(20) DEFAULT 'ok',       -- ok | name_clash | unlinked
  import_batch_id INTEGER REFERENCES customer_slip_imports(id) ON DELETE SET NULL,
  created_address_id INTEGER,                   -- customer_addresses row this slip created, for undo
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)
  indexes: sender_customer_id, receiver_customer_id, slip_date, import_batch_id, dup_key, review_status

customer_slip_imports(
  id SERIAL PK, file_name TEXT, status VARCHAR(20) DEFAULT 'draft',  -- draft | done | undone
  rows_json JSONB, mapping_json JSONB, date_order VARCHAR(3),          -- 'dmy' | 'mdy'
  counts_json JSONB,
  created_customer_ids JSONB DEFAULT '[]', renamed_json JSONB DEFAULT '[]',   -- [{id, old_name}]
  shared_set_ids JSONB DEFAULT '[]',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, committed_at TIMESTAMP, undone_at TIMESTAMP)

customer_slip_mappings(header_key TEXT PRIMARY KEY, mapping_json JSONB NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)

customer_reminder_actions(
  id SERIAL PK, reminder_key TEXT NOT NULL, year INTEGER NOT NULL,
  action VARCHAR(20) NOT NULL,   -- messaged_sender | wished_receiver | ordered | skip | never | quiet_messaged | quiet_never
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)
  index: (reminder_key, year)

users.is_shared_phone INTEGER DEFAULT 0
sales.occasion VARCHAR(40), sales.occasion_label TEXT, sales.occasion_yearly INTEGER DEFAULT 0
index idx_users_phone_key ON users ((<PHONE_KEY_SQL of phone>)) WHERE role = 'customer'
settings rows (ON CONFLICT (key) DO NOTHING): the six keys in Global Constraints; template defaults from Task 2's DEFAULT_TEMPLATES
```

Create `customer_slip_imports` **before** `customer_slips`, because the slips table references it.

- [ ] **Step 1:** Read `.claude/skills/db-migration-safety/SKILL.md`. Run `psql -d bloomcart -c '\d users'` and note whether `users.phone` is UNIQUE. If it is, a later task's customer creation must treat a unique violation as a match, not an error.
- [ ] **Step 2:** Write the first check in `verify-customer-history.js`: "schema: new tables and columns exist". Query `information_schema.columns` for every column listed above and assert each one exists.
- [ ] **Step 3:** Run `node server/scripts/verify-customer-history.js` against the dev server on this worktree's port. Expected: FAIL, columns missing.
- [ ] **Step 4:** Add the DDL to `database.js`. The settings defaults come from `server/utils/reminder-messages.js` (Task 2), so seed them with a `require` of that module. To keep Task 1 independent, create the module now with just `DEFAULT_TEMPLATES` exported.
- [ ] **Step 5:** Restart the server, then restart it a second time to prove the DDL is idempotent. Run the check. Expected: PASS.
- [ ] **Step 6:** Commit (spec files and this plan are already committed): `feat(customers): tables for old slips, imports and reminders`.

---

### Task 2: Pure logic modules and their unit tests

**Files:**
- Create:
  - `server/utils/phone-key.js`
  - `server/utils/customer-names.js`
  - `server/utils/occasions.js`
  - `server/utils/slip-dates.js`
  - `server/utils/slip-columns.js`
  - `server/utils/reminder-messages.js` (extends the Task 1 stub)
- Test: `server/scripts/test-customer-history-units.js`

**Interfaces (Produces):**

```js
// phone-key.js
phoneKey(raw) -> string                        // '' when no digits
splitPhones(raw) -> { key: string, extra: string[] }   // "98.. / 97.." -> first key, rest raw in extra
PHONE_KEY_SQL(col) -> string                   // SQL expr equal to phoneKey for a column, e.g.
  // CASE WHEN length(d)>10 AND (d LIKE '91%' OR d LIKE '0%') THEN right(d,10) ELSE d END  with d = regexp_replace(col,'\D','','g')

// customer-names.js
cleanName(s) -> string        // trim, lower, collapse spaces, drop honorifics mr mrs ms miss dr shri smt and suffix ji, drop dots
sameName(a, b) -> boolean     // true if either is empty, equal after cleanName, or one is a word-prefix of the other ("rahul" vs "rahul sharma")

// occasions.js
OCCASIONS: Array<{ key, label, kind: 'yearly'|'festival'|'once', fixed?: 'MM-DD', chip?: true }>
  keys: birthday(yearly, chip) anniversary(yearly, chip) valentines(festival, fixed 02-14, chip)
        mothers_day(festival, chip; date = 2nd Sunday of May, computed) karwa_chauth(festival) rakhi(festival)
        diwali(festival) new_year(festival, fixed 01-01) sympathy(once, chip) get_well(once)
        congratulations(once) new_baby(once) other(yearly only when occasion_yearly=1, else once)
occasionByKey(key) -> entry | null
isYearly(key, yearlyFlag) -> boolean
festivalDate(key, year, festivalDates /* parsed settings JSON */) -> 'YYYY-MM-DD' | null
guessOccasion(text) -> key | null   // keywords: bday|birthday|b'day|janamdin -> birthday; anniv|anniversary -> anniversary;
                                    // valentine -> valentines; mother'?s day -> mothers_day; karwa -> karwa_chauth;
                                    // rakhi|raksha -> rakhi; diwali|deepawali -> diwali; new year -> new_year;
                                    // rip|condolence|sympathy|shraddhanjali -> sympathy; get well|speedy recovery -> get_well;
                                    // congrat -> congratulations; baby|newborn -> new_baby

// slip-dates.js
parseSlipDate(value, order /* 'dmy'|'mdy' */) -> { date: 'YYYY-MM-DD'|null, yearUnknown: boolean, error: string|null }
  // accepts JS Date (exceljs date cell; use its UTC parts), Excel serial number 20000..80000,
  // 'dd/mm/yy(yy)' with / - . separators (yy -> 20yy if <= current 2-digit year + 1, else 19yy),
  // '11 Dec 2023', 'Dec 11, 2023', '2023-12-11', '11 Dec' / '11/12' (no year -> yearUnknown true, date uses year 2000),
  // '' / null -> { date:null, yearUnknown:false, error:null }; impossible dates -> error 'Date not understood: "<raw>"'

// slip-columns.js
SLIP_FIELDS = ['sender_name','sender_phone','receiver_name','receiver_phone','address','relation',
               'occasion','date','card_message','items_text','amount','note']
headerKey(headers) -> string        // lowercased trimmed headers joined by '|'
guessMapping(headers) -> { [headerIndex]: field | 'skip' }   // by keyword; each field used at most once

// reminder-messages.js
DEFAULT_TEMPLATES = {
  sender:   'Hi {sender}, {receiver_part}{occasion} is coming up on {date}. Would you like us to prepare flowers again? – {shop}',
  receiver: 'Hi {receiver}, wishing you a very happy {occasion}! 🌸 – {shop}',
  quiet:    "Hi {sender}, it's been a while! We have fresh flowers and new designs this season. Reply here if you'd like to see some. – {shop}",
}
fillTemplate(template, vars) -> string
  // vars: sender, receiver, relation, occasion (label), date ('11 Dec'), shop.
  // {receiver_part} = "<relation or receiver>'s " when known, else ''.
  // Unknown or empty placeholders become ''; collapse double spaces and " ," ; trim.
```

- [ ] **Step 1: Write the failing tests** in `test-customer-history-units.js`, using `assert`, one `test(name, fn)` per line below, plus a summary count:
  - `phoneKey('+91 98765-43210') === '9876543210'`, `phoneKey('09876543210') === '9876543210'`, `phoneKey('0172 2345678') === '1722345678'`, `phoneKey('12345') === '12345'`, `phoneKey('abc') === ''`.
  - `splitPhones('9876543210 / 9123456789')` deep-equals `{ key: '9876543210', extra: ['9123456789'] }`.
  - **PHONE_KEY_SQL parity:** for each of the inputs above, `SELECT <PHONE_KEY_SQL('$1::text')>` returns the same as `phoneKey`. Run it through `database-async` `getDb()`, skipping the check if `DATABASE_URL` is unset.
  - `sameName('Mrs. Neha Sharma', 'neha sharma ji') === true`, `sameName('Rahul', 'Rahul Sharma') === true`, `sameName('Priya', 'Neha') === false`, `sameName('', 'Neha') === true`.
  - `guessOccasion('Happy Bday maa') === 'birthday'`, `guessOccasion('RIP uncle') === 'sympathy'`, `guessOccasion('love you') === null`.
  - `festivalDate('mothers_day', 2027, {}) === '2027-05-09'`, `festivalDate('valentines', 2027, {}) === '2027-02-14'`, `festivalDate('diwali', 2027, {}) === null`, `festivalDate('diwali', 2027, { '2027': { diwali: '2027-10-29' } }) === '2027-10-29'`.
  - `parseSlipDate('11/12/23', 'dmy').date === '2023-12-11'`, `parseSlipDate('11/12/23', 'mdy').date === '2023-11-12'`, `parseSlipDate(45000, 'dmy').date === '2023-03-15'`, `parseSlipDate(new Date(Date.UTC(2024, 1, 29)), 'dmy').date === '2024-02-29'`, `parseSlipDate('11 Dec', 'dmy')` deep-equals `{ date: '2000-12-11', yearUnknown: true, error: null }`, and `parseSlipDate('31/31/23', 'dmy').error` matches `/Date not understood/`.
  - `guessMapping(['Cust Name','Mob','To','Deliver at','Dt','Remarks','Rate'])` maps to `sender_name, sender_phone, receiver_name, address, date, card_message, amount`.
  - `fillTemplate(DEFAULT_TEMPLATES.sender, { sender: 'Neha', receiver: 'Kamla', relation: 'mother', occasion: 'birthday', date: '11 Dec', shop: 'Petal' }) === "Hi Neha, mother's birthday is coming up on 11 Dec. Would you like us to prepare flowers again? – Petal"`. The same call with no receiver or relation gives `"Hi Neha, birthday is coming up on 11 Dec. …"`.
- [ ] **Step 2:** `node server/scripts/test-customer-history-units.js`. Expected: FAIL (modules missing).
- [ ] **Step 3:** Implement the six modules with the signatures above. They are pure: no DB, no time zone reads. The current year comes in as a parameter where needed (`parseSlipDate` takes an optional third arg `nowYear`).
- [ ] **Step 4:** Run the tests. Expected: all PASS.
- [ ] **Step 5:** Commit: `feat(customers): phone key, names, occasions, slip dates, column guess, messages`.

---

### Task 3: Typed slips — save, link customers, edit, delete

**Files:**
- Create:
  - `server/utils/slip-linker.js`: links, creates customers, saves addresses, and computes the dup key.
  - `server/routes/customer-history.js`
- Modify: `server/server.js`. Mount `app.use('/api/customer-history', customerHistoryRoutes)` next to `/api/customers`, with no live-changes wiring. That's a plan call: nothing on screen needs a push.
- Test: `server/scripts/verify-customer-history.js`

**Interfaces:**
- Consumes: Task 2 modules.
- Produces:

```js
// slip-linker.js  (db = async db or tx; all async)
findCustomerByPhone(db, key) -> { id, name, role, is_shared_phone } | null   // matches ANY role, using PHONE_KEY_SQL;
                                                                            // caller treats non-customer as "staff"
resolveParty(db, { name, phoneRaw }, ctx) -> {
   customerId: number|null, clash: boolean, staff: boolean, created: boolean, extraPhones: string[] }
   // ctx = { passwordHash, createdIds: [] }  — creates role='customer' when no match; clash = !sameName(slipName, customer.name) && !is_shared_phone
dupKey(slip) -> string   // [phoneKey(sender) || cleanName(sender_name), cleanName(receiver_name), slip_date || '', cleanName(card_message)].join('|')
saveSlipAddress(db, { customerId, address, name }) -> createdAddressId | null   // same de-dup as sales.js saveCustomerAddress (LOWER(BTRIM)), label "<name> Address"
insertSlip(db, input, ctx) -> { id, review_status, sender_clash, receiver_clash, duplicate_of: id|null }
   // §6/§7 rules; address saved to receiver when receiver linked, else to sender when receiver name empty or sameName(sender, receiver)
   // review_status: 'unlinked' if sender has no customer (no phone or staff phone), else 'name_clash' if either clash, else 'ok'
   // staff phone -> party unlinked, note += 'Number belongs to a staff account.'
   // extra phones -> note += 'Other numbers: <list>'
```

**Routes** (all `authenticate` plus `authorize('owner','manager')`):
- `POST /api/customer-history/slips`
  - Body: the SLIP_FIELDS plus `occasion_yearly`, `occasion_label`, `year_unknown`, and `resolve: { sender?: 'keep'|'rename'|'shared', receiver?: … }`.
  - Response 201: `{ success, data: { id, review_status, duplicate_of } }`.
  - A `resolve` given for a party that clashes is applied immediately, through the same functions as Task 5. Typed slips decide inline (§9.5, plan call); with no `resolve` a clash stays in Needs review.
  - Validation (400, exact copy): at least one of sender name/phone or receiver name/phone, otherwise "Type at least a name or phone number for the sender or the receiver."; a bad date gives the parser's error text; `amount` must be a non-negative number, otherwise "Amount must be a number, like 1800."
- `GET /api/customer-history/slips/:id`
- `PUT /api/customer-history/slips/:id`: the same body. It re-runs linking and **never deletes** customers.
- `DELETE /api/customer-history/slips/:id`: deletes the slip only.
- `GET /api/customer-history/slips/check-duplicate?…`: the same fields. Returns `{ duplicate_of: id|null }`, for the form's warning.

Steps:
- [ ] **Step 1: Write failing checks** in `verify-customer-history.js`, using the harness's owner login. Create test customers with phones prefixed `98999` and delete everything in a `finally` block.
  - A slip with sender `+91 98999 00001` / "Neha" and receiver `9899900002` / "Kamla" plus an address. Assert it creates two customers with phones `9899900001` and `9899900002`, the receiver gets one `customer_addresses` row, and `review_status` is `'ok'`.
  - A live customer created through `POST /customers` with phone `+91 98999 00003` / "Priya". Then a slip with sender `098999 00003` / "Neha". Assert it links to Priya's id (**Review Focus 1**), no new user exists, and `review_status` is `'name_clash'`.
  - The same as above with `resolve: { sender: 'rename' }`: the user's name becomes "Neha".
  - A slip whose sender phone belongs to a test counter_staff user. Assert `sender_customer_id` is null, `review_status` is `'unlinked'`, and the note contains "staff account".
  - A slip with no phones, receiver "Pinky": `review_status` is `'unlinked'`, and no user is created.
  - Posting the first slip again: `duplicate_of` equals the first id. The slip is still saved, because typed slips only warn.
  - A counter_staff token on `POST /slips` gets 403.
  - The sales count and `SUM(grand_total)` for the test customers are unchanged (0).
- [ ] **Step 2:** Run. Expected: the new checks FAIL with 404.
- [ ] **Step 3:** Implement `slip-linker.js` and the routes. Each POST/PUT runs in one `withTransaction`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(customers): save old slips and link them to customers`.

---

### Task 4: Excel / CSV import, column memory, batch undo

**Files:**
- Create: `server/utils/slip-import.js`
- Modify: `server/routes/customer-history.js`
- Test: `verify-customer-history.js`

**Interfaces:**
- Consumes: Tasks 2–3 (`insertSlip`, `resolveParty`, `dupKey`, `guessMapping`, `headerKey`, `parseSlipDate`, `guessOccasion`).
- Produces:

```js
readSheet(buffer, fileName) -> { headers: string[], rows: any[][] }   // exceljs; .xlsx first worksheet or .csv; first non-empty row = headers;
                                                                     // drops fully empty rows; throws {status:400, message} for other types or > 10,000 rows
classifyRows(db, rows, mapping, dateOrder) -> { counts: {ready, existing, clash, no_phone, duplicate, bad}, rows: [{ index, status, reason?, slip }] }
   // read-only; status in ready|existing|clash|no_phone|duplicate|bad; 'existing' = links to an existing customer without clash;
   // duplicate = dupKey already in customer_slips OR earlier in the same file
commitImport(tx, importId, userId) -> counts            // inserts all non-bad, non-duplicate rows via insertSlip with import_batch_id;
                                                        // records created_customer_ids / created_address_id; clashes stay review_status='name_clash'
undoImport(tx, importId) -> { slips_removed, customers_removed, customers_kept: [{id, name, reason}], names_restored }
```

**Routes:**
- `POST /api/customer-history/imports`, owner/manager, multipart field `file`, multer memory storage, `limits.fileSize` 5 MB.
  - Response: `{ data: { import_id, file_name, headers, sample_rows (first 5), mapping } }`.
  - `mapping` is the saved one for `headerKey(headers)` if it exists, otherwise `guessMapping`.
  - Saves a `draft` row with `rows_json`.
- `POST /api/customer-history/imports/:id/check`.
  - Body: `{ mapping, date_order: 'dmy'|'mdy' }`.
  - Response: `{ data: { counts, bad_rows: [{ row_number, reason }] (row_number = sheet row, header = 1), occasion_guessed_count } }`.
  - Saves the mapping and date order onto the draft and upserts `customer_slip_mappings`.
- `POST /api/customer-history/imports/:id/commit`.
  - Allowed only from `draft`, otherwise 409 "This import was already saved. Open Past imports to see it."
  - Sets `done` and `committed_at`, and clears `rows_json` to NULL.
- `GET /api/customer-history/imports`: past imports (id, file, counts, who, when, status, `can_undo` = done and committed within 30 days).
- `POST /api/customer-history/imports/:id/undo`: **owner only**. 409 when outside 30 days or not `done`.
  - It removes the batch's slips and the addresses those slips created.
  - It restores `renamed_json` names and clears the flags in `shared_set_ids`.
  - It deletes created customers that have no sales (any of `customer_id`, `sender_customer_id`, `receiver_customer_id`), no `credit_payments`, no slips outside the batch, no addresses other than the ones the batch created, and `credit_balance = 0`.
  - Every other created customer is kept and listed, with reason "has an order", "has other slips" or "has dues".
- **Plan call:** renames and shared flags made while resolving this batch's clashes (Task 5) append to the batch's `renamed_json` / `shared_set_ids`, so undo restores them (§10).

Steps:
- [ ] **Step 1: Write failing checks.** Build an `.xlsx` in memory with exceljs, with headers `Cust Name, Mob, To, Deliver at, Dt, Remarks`. Use these rows:
  - (a) a clean new person;
  - (b) a row whose phone matches the Task 3 Priya-style customer with a different name;
  - (c) no phones;
  - (d) a copy of (a);
  - (e) date `31/31/23`;
  - (f) a real Date cell;
  - (g) an Excel serial `45000`.

  Upload it with `FormData` and `Blob` (Node 18+ fetch). Then assert:
  - **check** gives counts `ready 3, clash 1, no_phone 1, duplicate 1, bad 1`, the bad row has `row_number 6` and a reason containing "Date not understood", and the mapping is the guessed one;
  - **commit** saves 5 slips with `import_batch_id`;
  - a second commit gets 409;
  - a re-upload of the same file guesses the **saved** mapping, and its check counts every row as duplicate except the bad one;
  - **Review Focus 4:** create a sale for customer (a) through `POST /sales` (test location 4, unpaid pickup). Undo then returns `customers_kept` containing (a) with reason "has an order", removes all 5 slips, and deletes the other created customers;
  - undo with a manager token gets 403;
  - a 10,001-row CSV gets 400 with the exact too-big copy.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS. Clean up the test sale with the harness's existing sale-cleanup pattern.
- [ ] **Step 5:** Commit: `feat(customers): import old slips from Excel, with undo`.

---

### Task 5: Needs review — clashes, unlinked slips, possible same person, main name, shared phone

**Files:**
- Modify: `server/routes/customer-history.js`, `server/utils/slip-linker.js`
- Test: `verify-customer-history.js`

**Interfaces:**
- Produces:

```js
// slip-linker.js
resolveClash(tx, slipId, party /* 'sender'|'receiver' */, choice /* 'keep'|'rename'|'shared' */, userId) -> slip
   // rename: users.name = slip's name for that party; shared: users.is_shared_phone = 1; clears <party>_clash; recomputes review_status;
   // appends {id, old_name} / id to the slip's batch renamed_json / shared_set_ids when import_batch_id is set
linkSlip(tx, slipId, customerId) -> slip      // sets sender_customer_id; re-runs clash rule; 400 if customer is not role customer
suggestLinks(db, slip) -> [{ customer_id, name, phone, why }]   // same cleanName(sender_name or receiver_name) on a customer, or same LOWER(BTRIM(address))
                                                                 // as one of a customer's addresses; max 3
alsoCalled(db, customerId) -> [{ name, count }]   // distinct names (by cleanName, shown in first-seen spelling) from slips (as sender/receiver)
                                                  // and sales (customer_name/sender_name where they are customer/sender; receiver_name where receiver), minus main name
```

**Routes** (owner/manager):
- `GET /api/customer-history/review`: returns `{ clashes: [...slip + customer name per party], unlinked: [...slip + suggestions], possible_same: [{ key, customers: [{id,name,phone}] }] }`.
  - `possible_same` lists role-customer users grouped by phone key, with count > 1. It is information only, with no merge action (§4 call).
  - Each list is capped at 200, oldest first.
- `POST /api/customer-history/slips/:id/resolve`: body `{ party, choice }`.
- `POST /api/customer-history/slips/:id/link`: body `{ customer_id }`.
- `PUT /api/customer-history/customer/:id/main-name`: body `{ name }`. The name must be the current name or one of `alsoCalled`, otherwise 400 "Pick one of the names shown."
- `PUT /api/customer-history/customer/:id/shared-phone`: body `{ shared: boolean }`.

Steps:
- [ ] **Step 1: Write failing checks.**
  - The Task 4 clash row appears in `review.clashes`. Resolve it with `rename`. The user's name changes, the slip becomes `ok`, and **undo of that batch** restores the old name.
  - The no-phone slip whose address equals a test customer's address shows that customer in `suggestions`. Link it, and the slip's `sender_customer_id` is set.
  - Two customers stored as `9899900009` and `+91 9899900009` appear together in `possible_same`. Create them directly with SQL in the test, because `POST /customers` may reject the duplicate.
  - `main-name` with a name not in the list gets 400 with the exact copy.
  - With `shared-phone` set to true, a new slip with a different name on that phone has `review_status` `'ok'`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(customers): review name clashes and slips without a phone`.

---

### Task 6: Reminder engine, actions, gone quiet, reminder settings

**Files:**
- Create: `server/utils/reminders.js`, with a pure core plus a DB loader.
- Modify:
  - `server/routes/customer-history.js`
  - `server/routes/settings.js`: validation for the new keys inside the existing `PUT /` normalisers
- Test: `server/scripts/test-customer-history-units.js` (pure), `verify-customer-history.js` (live).

**Interfaces:**
- Produces:

```js
// reminders.js — pure
reminderKey(e) -> string    // `${senderKey}|${receiverKey}|${occasion}|${mmdd or 'fest'}`; senderKey 'c:<id>' or 'n:<cleanName>'; receiverKey likewise or '-'
nextOccurrence(mmdd, today /* 'YYYY-MM-DD' */) -> 'YYYY-MM-DD'   // this year if >= today else next year; 02-29 -> 02-28 in non-leap years
buildReminders(events, { today, windowDays, leadDays, festivalDates, actions, ordersBySender }) -> {
   items: [{ key, year, date, days_away, occasion, occasion_label, sender: {customer_id, name, phone}, receiver: {customer_id, name, phone, relation},
             times: ['2024-12-11', ...], last_amount, done: { messaged_sender, wished_receiver } }],
   missing_festivals: ['diwali', ...] }
   // events: [{ sender_customer_id, sender_name, sender_phone, receiver_customer_id, receiver_name, receiver_phone, relation,
   //            occasion, occasion_label, occasion_yearly, date: 'YYYY-MM-DD', year_unknown, amount }]
   // yearly -> group by key, date = nextOccurrence(MM-DD of date); festival -> date = festivalDate(occasion, year of today or next) (missing -> into missing_festivals);
   // once -> skipped; no sender phone AND no receiver phone -> skipped;
   // shown when 0 <= days_away <= max(windowDays, leadDays);
   // hidden when actions for (key, year) include ordered|skip, or any year 'never', or (messaged_sender AND (wished_receiver OR no receiver phone));
   // auto-ordered: ordersBySender[senderCustomerId] has a date in [date - leadDays, date] -> hidden
   // sorted by date then sender name
// reminders.js — DB
loadReminderEvents(db) -> events          // slips with slip_date + sales with occasion (date = COALESCE(scheduled_date, created_at::date), order rule from Global Constraints)
                                          // + users(role customer) birthday/anniversary (sender = receiver = that customer)
loadSettings(db) -> { leadDays, quietMonths, templates, festivalDates, shopName }
goneQuiet(db, { today, months }) -> [{ customer_id, name, phone, orders, last_order }]   // orders >= 2 and last_order < today - months;
   // excludes customers with quiet_never, or quiet_messaged in the last 30 days (plan call); sorted orders desc; cap 200
```

**Routes** (owner/manager):
- `GET /api/customer-history/reminders?days=7|30`: returns `{ items, missing_festivals, templates, shop_name }`.
- `POST /api/customer-history/reminders/action`: body `{ reminder_key, year, action }`. The action must be one of the seven values, otherwise 400.
- `GET /api/customer-history/quiet`
- `POST /api/customer-history/quiet/:customerId/action`: body `{ action: 'quiet_messaged'|'quiet_never' }`. The key is `quiet|c:<id>`, with the current year.

**Settings validation** (`PUT /api/settings`):
- `reminder_lead_days`: a whole number from 1 to 30, otherwise "Remind how many days before: type a whole number from 1 to 30."
- `gone_quiet_months`: 1 to 36, otherwise "Gone quiet after (months): type a whole number from 1 to 36."
- Templates: 1–500 characters, otherwise "Type the message, up to 500 letters."
- `festival_dates`: valid JSON of `{ "YYYY": { key: "YYYY-MM-DD" } }`, with known festival keys only, otherwise "Pick a date for each festival."

Steps:
- [ ] **Step 1: Write failing pure tests**, appended to `test-customer-history-units.js`:
  - **Review Focus 2:** `nextOccurrence('02-29', '2027-02-01') === '2027-02-28'`. A birthday event dated `2025-01-02` with today `2026-12-30` gives `days_away 3` and date `'2027-01-02'`.
  - Two slips Neha→Kamla birthday 11 Dec in 2023 and 2024 collapse to one item with `times.length === 2`.
  - A `sympathy` event gives no item.
  - A `diwali` event with no festival date gives no item and lists `missing_festivals: ['diwali']`.
  - `messaged_sender` alone hides an item only when the receiver has no phone.
  - `never` from an earlier year hides it.
  - An order by the sender 3 days before the date hides it (auto-ordered).
  - Lead 5 and window 7: an item 6 days away shows. Lead 5 and window 0: it does not.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement the pure core. Run. Expected: PASS.
- [ ] **Step 4: Write failing live checks:**
  - A slip with today's MM-DD minus one year shows in `GET /reminders?days=7` with `days_away 0`. Posting `skip` removes it.
  - A customer with 2 slips dated 2 years ago appears in `/quiet`. After `quiet_messaged` they don't.
  - `PUT /settings { reminder_lead_days: '0' }` gets 400 with the exact copy.
- [ ] **Step 5:** Implement the DB part and the routes. Run. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(customers): occasion reminders and gone-quiet list`.

---

### Task 7: Profile history, deeper customer search and filters, Insights

**Files:**
- Modify:
  - `server/routes/customer-history.js`
  - `server/routes/customers.js`: `GET /` gets optional params only. The existing behaviour with no new params must stay byte-for-byte the same.
- Test: `verify-customer-history.js`

**Interfaces:**
- `GET /api/customer-history/customer/:id`: roles from Global Constraints. Returns `{ data: { also_called, is_shared_phone, stats: { orders, slips, sales, spent_sales, slip_amounts, last_order }, occasions: [{ occasion, occasion_label, receiver_name, relation, mmdd, yearly, times }], sent_to: [{ customer_id|null, name, relation, phone, address, count }], received_from: [{ customer_id, name, count }], slips: [slip rows, newest first, max 100] } }`.
  - `sent_to` groups slips and sales where they are the sender, by receiver customer id or else cleanName.
  - The order count follows the Global Constraints rule.
- `GET /api/customers` extra optional params, which apply only when present:
  - `deep=1`: the `search` term also matches ids from `customer_slips` (`sender_name`/`receiver_name`/`address`/`card_message` ILIKE, mapped to `sender_customer_id`/`receiver_customer_id`);
  - `occasion=<key>`: customers with a slip or sale of that occasion as sender;
  - `month=1..12`: such a slip or sale in that month;
  - `last_order=active|quiet|app_never`, using `gone_quiet_months`;
  - `needs_review=1`: customers on a clash slip.

  Add the filters as `AND id IN (subquery)` on the `registered` part only. The existing `unregistered` CTE rows are dropped from the result when any of these filters is set.
- `GET /api/customer-history/unlinked?search=`: unlinked slips (no `sender_customer_id`) matching the search across the name/address/message fields. Owner/manager, max 50.
- `GET /api/customer-history/insights`: owner/manager. Returns `{ totals: { people, came_back /* orders>=2 */, quiet }, by_month: [12 counts of occasion events by month], occasion_mix: [{ occasion, count }], best: [{ customer_id, name, orders, spent_sales }] (10), reminder_results: { messaged, ordered_within_14_days } (last 90 days) }`.

Steps:
- [ ] **Step 1: Write failing checks.**
  - The profile of the Task 3 sender shows `stats.slips 1`, a `sent_to` entry with receiver "Kamla" and the address, and an `occasions` entry with `mmdd` from the slip.
  - `GET /customers?search=<unique card-message word>&deep=1` returns that sender. The same request without `deep` does not.
  - `GET /customers` with no new params returns the same `total` as before the change. Capture it before the code change in this same run, by computing it in SQL as the route does.
  - `insights.totals.people` is ≥ 1.
  - **Review Focus 5:**
    - a counter_staff token gets 403 on `/insights`, `/reminders` and `/imports`, and 200 on `/customer/:id`;
    - a test helper token gets 403 on `/customer/:id` (create the helper through the existing `verify-helpers.js` helper-creation call pattern);
    - `GET /api/reports/sales?date_from=<today>&date_to=<today>` totals are identical before and after inserting 3 slips.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the full `verify-customer-history.js` and the existing `verify-order-flows.js`, which covers customers. Expected: all PASS.
- [ ] **Step 5:** Commit: `feat(customers): profile history, deeper search, insights`.

---

### Task 8: Occasion on orders, plus the "Saved as" note

**Files:**
- Modify:
  - `server/routes/sales.js`, `POST /` (around line 2137 destructure and the sales INSERT near 2545)
  - `app/src/screens/LogOrderScreen.js`
  - `app/src/screens/QuickCheckoutScreen.js` (Saved-as note only)
  - `app/src/services/api.js`: the API methods for every new route, listed under Interfaces
- Create:
  - `app/src/utils/occasions.js`, mirroring the server's keys, labels and kinds; the app needs no `guessOccasion`
  - `app/src/utils/customerNames.js`, mirroring `cleanName`/`sameName`
  - `app/src/components/OccasionPicker.js`
  - `app/src/components/SavedAsNote.js`
- Test: `app/scripts/test-customer-history.js`, `verify-customer-history.js`

**Interfaces:**
- `POST /api/sales` accepts `occasion` (a known key, else stored NULL), `occasion_label` (≤ 60 chars, kept only when the occasion is `other`) and `occasion_yearly` (1 only when the occasion is `other` and truthy).
  - Write them with a single `UPDATE sales SET occasion=?, occasion_label=?, occasion_yearly=? WHERE id=?` right after the INSERT, on the same `db`/transaction handle. Do **not** touch the 54-placeholder INSERT.
  - The helper sale body rebuild (`server/utils/helper-sale.js`) drops these fields. That's fine.
- `OccasionPicker({ value: { occasion, occasion_label, occasion_yearly }, onChange })`:
  - one row of chips: Birthday · Anniversary · Valentine's · Mother's Day · Sympathy · More…;
  - tapping the selected chip again clears it;
  - "More…" opens a modal with every `OCCASIONS` entry;
  - Other shows a label input and an "Every year" switch;
  - there is no default and the last choice is not remembered.
- `SavedAsNote({ savedName, typedName })`: renders `Saved as <savedName>` in muted small text when `savedName` is set and `!sameName(savedName, typedName)`, otherwise nothing.
- `api.js` methods, all returning the parsed JSON:
  - Slips: `createSlip(body)`, `updateSlip(id, body)`, `deleteSlip(id)`, `checkSlipDuplicate(params)`.
  - Imports: `uploadSlipImport(file /* web File */)` (FormData, mirroring `uploadGenericImage`), `checkSlipImport(id, body)`, `commitSlipImport(id)`, `listSlipImports()`, `undoSlipImport(id)`.
  - Review: `getSlipReview()`, `resolveSlip(id, party, choice)`, `linkSlip(id, customerId)`, `setCustomerMainName(id, name)`, `setCustomerSharedPhone(id, shared)`.
  - Reminders: `getReminders(days)`, `reminderAction(key, year, action)`, `getQuietCustomers()`, `quietAction(customerId, action)`.
  - Customers: `getCustomerHistory(id)`, `getUnlinkedSlips(search)`, `getCustomerInsights()`.

Steps:
- [ ] **Step 1: Write failing app tests** in `test-customer-history.js` (babel loader):
  - **Parity:** the app's `OCCASIONS` keys and kinds equal the server's `occasions.js`, loaded with a plain `require` of `../../server/utils/occasions.js`.
  - `sameName` parity on the 4 cases from Task 2.
  - `savedAsText('Priya Kapoor', 'Neha') === 'Saved as Priya Kapoor'` and `savedAsText('Rahul Sharma', 'rahul') === null`. Export `savedAsText` from `customerNames.js` and use it in `SavedAsNote`.
- [ ] **Step 2:** `node app/scripts/test-customer-history.js`. Expected: FAIL.
- [ ] **Step 3:** Implement the utils and components.
- [ ] **Step 4: Write a failing live check.** `POST /sales` with `occasion: 'birthday'` stores it. `occasion: 'bogus'` stores NULL. The sale then appears as an event in `/reminders` when its date is within the window: use `scheduled_date` = today + 2.
- [ ] **Step 5:** Implement the server change.
- [ ] **Step 6: Wire the screens.**
  - **LogOrderScreen:** put `OccasionPicker` under the delivery/receiver block, under the label "Occasion (optional)", and add its fields to `payload`.
  - Show `SavedAsNote` under the customer-name input in both screens. `savedName` is the name from the customer suggestion or lookup the staff picked; keep it in a new state `matchedCustomerName`, set where `customerId` is set and cleared where it is cleared.
  - Run `node app/scripts/babel-check.js`.
- [ ] **Step 7:** Run the app tests, the live checks and `verify-order-flows.js`. Expected: PASS.
- [ ] **Step 8:** Run the `staff-ux-checklist` skill on the Log Order change. In particular, skipping the occasion must add zero taps. Fix anything it finds.
- [ ] **Step 9:** Commit: `feat(orders): optional occasion on Log Order; show the saved name for a known number`.

---

### Task 9: Customers hub tabs, Reminders tab, reminder settings screen

**Files:**
- Modify:
  - `app/src/screens/CustomersScreen.js`: owner/manager get a tab bar
  - `app/src/screens/SettingsScreen.js`: an owner-only row "Customer reminders"
  - `app/src/navigation/MainNavigator.js`: register `ReminderSettings` in `MoreStack` and `CustomersStack`
- Create:
  - `app/src/components/customers/HubTabs.js`
  - `app/src/components/customers/RemindersTab.js`
  - `app/src/screens/ReminderSettingsScreen.js`
  - `app/src/utils/reminderMessages.js`: mirrors `fillTemplate` and the `DEFAULT_TEMPLATES` copy
- Test: `app/scripts/test-customer-history.js`

**Interfaces:**
- `HubTabs({ tab, onChange })` has tabs `reminders | customers | insights | add`, labelled Reminders · Customers · Insights · Add slips.
  - `CustomersScreen` shows it only for owner/manager. The default tab is **customers**, so existing users land where they always did (plan call).
  - The rest of the screen renders as today when the tab is `customers`.
  - A route param `tab` selects a tab.
- **RemindersTab:**
  - Chips: Next 7 days (default) · 30 days · Gone quiet.
  - Group headers: Today / This week / Later.
  - Card: occasion emoji and label, receiver and date, a "<sender> sent … on <dates> · usually ₹X" line, and buttons:
    - **WhatsApp <sender>**, primary green, only with a sender phone;
    - **Wish <receiver>**, only with a receiver phone;
    - **Done ▾**, giving Ordered / Skip this year / Never remind.
  - Tapping WhatsApp opens `waLink(phone, fillTemplate(...))` from `app/src/utils/contact.js`, then posts `messaged_sender` or `wished_receiver`.
  - The Gone quiet list has a WhatsApp button (template `quiet`) and "Don't remind".
  - `missing_festivals` shows a banner: "Add this year's date for Diwali in Settings → Customer reminders to see its reminders." An owner gets a button to that screen.
  - Empty state: "No reminders in the next 7 days." Errors use `friendlyError`.
- **ReminderSettingsScreen** (owner):
  - remind days before;
  - gone quiet months;
  - three template text boxes, each with a live preview using sample names, and "Reset to default";
  - festival dates for this year and next, as date pickers for Karwa Chauth, Rakhi and Diwali (the others are fixed or computed and shown read-only).
  - Saves through the existing `PUT /settings`.

Steps:
- [ ] **Step 1:** Add a failing app test: the app's `fillTemplate` gives exactly the two server strings from Task 2, and the app's `DEFAULT_TEMPLATES` deep-equals the server's.
- [ ] **Step 2:** Implement. Run the test and `babel-check`. Expected: PASS.
- [ ] **Step 3: On-screen check** (desktop web, then 375 px with the same-origin iframe trick from memory `local-test-bench-and-phone-width`), as owner on the local bench:
  - tabs switch;
  - a reminder card from a seeded slip opens a `wa.me` link with the filled text (read it from `window.open`, stubbed);
  - Done → Skip removes it;
  - the settings save.

  Run the `app-ui-quality` and `staff-ux-checklist` skills on both screens and fix what they find.
- [ ] **Step 4:** Commit: `feat(customers): hub tabs, reminders and reminder settings`.

---

### Task 10: Add slips tab — typing, Excel import, past imports, Needs review

**Files:**
- Create:
  - `app/src/components/customers/AddSlipsTab.js`: segmented "Type a slip | Import Excel | Past imports"
  - `app/src/components/customers/SlipForm.js`
  - `app/src/components/customers/ImportSlips.js`
  - `app/src/components/customers/NeedsReview.js`
  - `app/src/utils/slipForm.js`: pure: `slipFormProblem(fields)`, `carryOver(fields)`
- Modify: `CustomersScreen.js` (the customers tab gets a "Needs review (n)" chip that opens `NeedsReview`)
- Test: `app/scripts/test-customer-history.js`

**Interfaces:**
- `slipFormProblem(f)` returns copy or null, matching the server's rule from Task 3 and its exact text.
- `carryOver(f)` returns `{ occasion, occasion_label, occasion_yearly, slip_date, year_unknown, no_date }`. Everything else clears after "Save & next" (§9.5).
- **SlipForm**, field order per §9.5:
  - Sender phone: on 10 digits, `api.lookupCustomer` shows "✓ <name> · <n> orders — tap to fill name". The same happens for the receiver phone.
  - The `SavedAsNote` appears, and when the names differ, three small choices: Keep "<saved>" (default) · Rename to "<typed>" · Shared phone. These are sent as `resolve`.
  - Relation chips: Mother, Father, Wife, Husband, Friend, Sister, Brother, + free text.
  - `OccasionPicker` (from Task 8), extended: when the slip form passes `fullList`, all occasions show as chips.
  - A date input, with chips "Year unknown" and "No date".
  - Card message, items text and amount.
  - Before saving it calls `checkSlipDuplicate` and shows "This looks like a slip you already added (11 Dec 2025, Neha → Kamla). Save anyway?" with Save anyway / Cancel.
  - A "Added today: N" counter.
  - The primary button is "Save & next slip".
- **ImportSlips** (web; native shows the Global Constraints copy):
  1. Choose file (`<input type=file accept=".xlsx,.csv">`).
  2. The column table, each with a picker over SLIP_FIELDS + Skip, sample values and the day-first/month-first chips. The day-first chip is default; that's a plan call for India.
  3. Check rows: the counts table, the bad rows list, and "Import N now · review M later".
  4. The result, with a link to Needs review.
- **Past imports:** a list with counts and an Undo button (owner, `can_undo`), behind a confirm dialog. The dialog must be web-safe: use the shared `app/src/utils/alert.js`, not `Alert.alert` with buttons. Then a result summary that lists kept customers and their reasons.
- **NeedsReview:** three sections.
  - **Name clashes:** a card like the mockup, with three buttons.
  - **Slips without a phone:** suggestions with Link, or "Search a customer" using the existing search.
  - **Possibly the same person:** two profiles side by side, open-only.

Steps:
- [ ] **Step 1:** Add failing tests for `slipFormProblem` (an empty form gets the exact copy, a sender name alone is ok) and `carryOver`.
- [ ] **Step 2:** Implement. Run the tests and `babel-check`. Expected: PASS.
- [ ] **Step 3: On-screen check** (web, owner, local bench), then 375 px:
  - type 3 slips with Save & next, checking that date and occasion carry over;
  - import a 7-row sheet like Task 4's and confirm the counts;
  - resolve a clash;
  - link an unlinked slip;
  - undo the import.

  Run the `app-ui-quality` and `staff-ux-checklist` skills and fix what they find.
- [ ] **Step 4:** Commit: `feat(customers): add old slips by hand or from Excel, and review them`.

---

### Task 11: Profile sections, list filters, Insights tab

**Files:**
- Create:
  - `app/src/components/customers/CustomerHistorySections.js`
  - `app/src/components/customers/InsightsTab.js`
  - `app/src/utils/customerTimeline.js`: pure: `mergeTimeline(orders, slips)`
- Modify:
  - `app/src/screens/CustomerDetailScreen.js`
  - `app/src/screens/CustomersScreen.js` (filters)
- Test: `app/scripts/test-customer-history.js`

**Interfaces:**
- `mergeTimeline(orders, slips)` returns rows `{ kind: 'order'|'slip', date, ... }`, newest first. A slip with `year_unknown` sorts by its MM-DD in year 2000, after every dated row, and is labelled "Year unknown".
- **CustomerHistorySections**, inserted into `CustomerDetailScreen` after the existing header/stats:
  - "Also called" with counts. Owner/manager get "Change main name", a picker over those names, and a "Shared or family phone" switch.
  - Occasions to remember.
  - **Sent to** and **Received from**: tap opens that customer.
  - **History**: the merged timeline, with "Old slip" and "App order" tags. Order rows keep today's tap-to-SaleDetail. Slip rows open the SlipForm in edit mode for owner/manager and are read-only otherwise.
  - Stats use `stats.orders` and keep the existing spent figure. Slip amounts appear as a separate muted line, "₹X on old slips (not sales)".
- **CustomersScreen** (owner/manager):
  - "Search name, phone, address or card message…" sends `deep=1`;
  - filter chips: Occasion ▾ · Month ▾ · Last order ▾ · Needs review (n);
  - when a search is typed, a section "Slips without a phone" from `getUnlinkedSlips`;
  - a sort picker (Most orders / Last order / Name), using the existing `sort` param where it exists. Most orders needs `sort=orders_desc`: add it to `GET /customers` as part of this task, ordering by the Global Constraints order count.
  - Counter staff see today's screen unchanged.
- **InsightsTab:** stat tiles, a 12-month bar row, the occasion mix, best customers (tap opens) and reminder results. Read the `dataviz` skill before building the bars.

Steps:
- [ ] **Step 1:** Add failing tests for `mergeTimeline` covering ordering, year-unknown placement and a mixed list.
- [ ] **Step 2:** Implement. Run the tests and `babel-check`. Expected: PASS.
- [ ] **Step 3: On-screen check** as owner and as counter staff, web and 375 px:
  - the profile sections appear with seeded data;
  - counter staff see history but no main-name controls and no hub tabs;
  - a deep search on a card-message word finds the customer;
  - the filters narrow the list;
  - Insights renders.

  Run the `app-ui-quality` skill.
- [ ] **Step 4:** Commit: `feat(customers): history on the profile, filters and insights`.

---

### Task 12: Final regression, docs, cleanup

**Files:**
- Modify:
  - `CLAUDE.md`: a roadmap entry under sub-project 7 (Customer CRM), in the style of the existing continuation notes, covering what was built, the tests, what wasn't checked, and the deploy note
  - `VPS_DEPLOYMENT_GUIDE.md`: Nginx `client_max_body_size` ≥ 6m for `/api/customer-history/imports`, only if the current Nginx limit is lower
- Test: every suite

Steps:
- [ ] **Step 1:** Run every server suite:
  - `test-customer-history-units.js`, `verify-customer-history.js`, `verify-order-flows.js`, `verify-register-expenses.js`;
  - `verify-order-requests.js`, `verify-slip-and-open-requests.js`, `verify-quick-sale.js`, `verify-staff-sales.js`;
  - `verify-helpers.js` (with a 65 s wait before label checks where noted), `verify-helper-bags.js`.

  Then every app `scripts/test-*.js` and `babel-check.js`. Export `TRACKING_LINK_SECRET` for both processes, per CLAUDE.md. Expected: all green. Record the counts.
- [ ] **Step 2:** Confirm no new code uses the sync DB layer: `git diff origin/main --stat` and `grep -n "require('../config/database')" server/routes/customer-history.js server/utils/slip-*.js server/utils/reminders.js` should return nothing.
- [ ] **Step 3:** Remove test users and slips left on the dev DB (the `98999` phones), and close any test register.
- [ ] **Step 4:** Update `CLAUDE.md` and the deploy guide. Commit: `docs: customer history and reminders shipped`.
- [ ] **Step 5:** Hand off with `superpowers:finishing-a-development-branch`.
