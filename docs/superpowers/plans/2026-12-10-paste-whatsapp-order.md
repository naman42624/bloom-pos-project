# Paste WhatsApp Order + Owner Order Book Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Paste a WhatsApp order message, check its reading line by line, and open Log Order already filled in. Payment follows only what the message says, and the owner gets a private book of orders paid to them, with statements and Mark paid.

**Architecture:**
- **Parsing:** a pure JS parser in the app (`app/src/utils/pasteOrder.js`). Nothing is sent anywhere. Learned words come from a new server table.
- **Money:** reuses `sales` and `payments`. Owner money is a `payments` row with the existing `outside_register = 1`. A new `sales.balance_open` flag means "no COD, no customer dues".
- **Owner-only:** vendors, vendor order numbers, pickup claims and the book are owner-only, stripped server-side by one helper.

**Tech Stack:** Express + pg (async layer `server/config/database-async.js`), Expo / React Native Web, React Navigation stacks in `app/src/navigation/MainNavigator.js`.

**Spec:** `docs/superpowers/specs/2026-12-10-paste-whatsapp-order-design.md` (approved 2026-12-10).

## Global Constraints

**Privacy:**
- No outside service and no AI. The message text never leaves the phone except as the order fields that are saved.
- Owner only: vendor, `vendor_id`, `vendor_order_ref`, the vendors list, the order book, statements and `owner_paid_claim_*`.
  - These are never in a non-owner response, including order lists, details, audit logs and print data.
  - All of their routes are `authorize('owner')`.
- Managers lose the Vendor field (server and app).

**Money:**
- Owner money never touches `cash_registers` or register sums. It is always `payments.outside_register = 1, received_by = <owner id>`.
- A `balance_open = 1` sale never gets `deliveries.cod_amount > 0` and never changes `users.credit_balance`, on any path.
- Typed (non-pasted) Log Order orders behave exactly as today. The balance choice defaults to today's result.

**Schema and code:**
- Schema changes are additive only (`ensureColumn` / `CREATE TABLE IF NOT EXISTS` in `server/config/database.js`). Never put an apostrophe in a SQL `--` comment.
- New server code uses the async DB layer.

**Copy and UI:** plain words with no jargon, tap targets ≥ 44 px, and errors that say what to do next.

**Labels:** the chip names, exactly as shown to users:
- When
- Receiver
- Phone
- Address
- Landmark
- Card message
- From
- Item
- Total
- Advance
- Collect on delivery
- Payment pending
- Pay at pickup
- Customer
- Vendor (owner only)
- Their order no. (owner only)
- Note
- Pickup
- Ignore

**Balance choice:** labels, exactly:
- "Counter or owner"
- "Rider collects on delivery"
- "Add to customer's dues"
- The section title is "Rest of the payment".

**Price codes:** A=1 B=2 C=3 D=4 E=5 F=6 G=7 H=8 I=9 O=0.
- **Where codes are read:** an UPPERCASE token of 2-5 letters from that set, on Item lines only.
- **Quantity:** a part starting with a number multiplies its code or `@price` by that number.
- **Total:** "Total N/-" wins over everything else.

**Timing defaults:**
- No date in the message: today, time 17:00, marked guessed.
- A date with no year: the next one coming, never a past one.
- Shop time zone from settings (default `Asia/Kolkata`).

**Testing:**
- Never use or log in as user id 1.
- Never print test credentials or tokens.

## Review Focus

1. **A normal word read as a price code** (for example "OK", "HI", "BE" in a note, or "ACE" in an address) must not set a price. Test in Task 1.
2. **Owner money on an existing money path that reduces dues or COD:**
   - The covered paths are pickup payment, `POST /:id/payments`, Edit Sale, cancel, refund and delivery deliver.
   - A `balance_open` sale must leave `credit_balance` unchanged.
   - Test in Task 4.
3. **Vendor data leaking to a manager:**
   - The covered surfaces are sale list, sale detail, audit log, pickup list, delivery detail and `/sales` search.
   - Test in Task 5.
4. **A late-night paste:** "tomorrow" at 23:30 shop time must use the shop date, not UTC. Test in Task 1.
5. **Pickup handed over with "Customer says they paid the owner"** on an order that is not `balance_open` must be refused. Test in Task 6.

## File Structure

**App:**
- `app/src/utils/pasteOrder.js` (new): pure parser.
  - Readers: price code, phone, when.
  - Line labelling and fields.
  - `pasteToForm`.
- `app/src/utils/ownerBook.js` (new): pure statement HTML and text builders, plus financial-year range.
- `app/scripts/fixtures/paste-orders.js` (new): the 12 owner example messages, with dummy data.
- `app/scripts/test-paste-order.js` and `app/scripts/test-owner-book.js` (new).
- `app/src/screens/PasteOrderScreen.js` (new): paste box, line chips, summary, Fill order.
- `app/src/screens/PasteWordsScreen.js` (new): the learned-words list in Settings.
- `app/src/screens/OwnerBookScreen.js` (new): tabs, groups, Mark paid, statement.
- `app/src/screens/LogOrderScreen.js` (modify):
  - paste pre-fill;
  - Rest of the payment;
  - owner advance;
  - vendor picker and their order no.;
  - customer required for dues.
- `app/src/screens/SaleDetailScreen.js` and `app/src/screens/PickupOrdersScreen.js` (modify): the "Customer says they paid the owner" button.
- `app/src/screens/DashboardScreen.js` (modify): owner tiles.
- `app/src/screens/SettingsScreen.js` (modify): the "WhatsApp order words" row.
- `app/src/navigation/MainNavigator.js` (modify): register the screens.
- `app/src/services/api.js` (modify): new calls.

**Server:**
- `server/config/database.js` (modify): the new columns and tables.
- `server/utils/owner-only.js` (new): `stripOwnerOnly(obj)` and `OWNER_ONLY_SALE_FIELDS`.
- `server/utils/open-balance.js` (new): `affectsDues(sale)` and `allowsCod(sale)`.
- `server/routes/vendors.js`, `server/routes/paste-words.js` and `server/routes/owner-book.js` (new), mounted in `server/server.js`.
- `server/routes/sales.js`, `server/routes/deliveries.js` and `server/utils/sale-reversal.js` (modify).
- `server/scripts/verify-paste-order.js` and `server/scripts/verify-owner-book.js` (new).

---

## Step 1: Paste and pay

### Task 1: Readers — price codes, phone, when

**Files:**
- Create: `app/src/utils/pasteOrder.js`, `app/scripts/test-paste-order.js`
- Test: `app/scripts/test-paste-order.js` (same babel-require pattern as `app/scripts/test-gallery.js`)

**Interfaces:**
- **Produces:**
  - `decodePriceCode(token: string) -> number|null`
  - `readPhone(text: string) -> string|null`. Returns the last 10 digits after stripping spaces, dashes, a leading `+91`, `91` or `0`. Returns null unless exactly 10 digits remain.
  - `readMoney(text: string) -> number|null` for `500/-`, `@500/-`, `Rs 500`, `₹500` and `500`.
  - `itemParts(text: string) -> Array<{text, qty: number|null, unit: number|null, value: number|null}>`
    - `unit` comes from a code or `@`/`/-` price.
    - `value` is `qty × unit` when the part starts with a number; otherwise it is `unit`.
  - `readWhen(text: string, { now: Date, timeZone: string }) -> {date?: 'YYYY-MM-DD', time?: 'HH:MM', asap?: true}|null`

- [ ] **Step 1: Write the failing tests**

```js
const p = require('../src/utils/pasteOrder');
const NOW = new Date('2026-12-09T04:30:00Z'); // 10:00 Asia/Kolkata
const tz = { now: NOW, timeZone: 'Asia/Kolkata' };
eq(p.decodePriceCode('FEO'), 650); eq(p.decodePriceCode('AOOO'), 1000); eq(p.decodePriceCode('FOO'), 600);
eq(p.decodePriceCode('EE'), 55); eq(p.decodePriceCode('BO'), 20);
eq(p.decodePriceCode('Feo'), null); eq(p.decodePriceCode('OK'), null); eq(p.decodePriceCode('A'), null); eq(p.decodePriceCode('ABCDEF'), null);
eq(p.readPhone('+91 98765 43210'), '9876543210'); eq(p.readPhone('09876543210'), '9876543210');
eq(p.readPhone('99999999999'), null); // 11 digits that are not 0/91-prefixed
eq(p.readMoney('Bunch @500/-'), 500); eq(p.readMoney('Total 1000/-'), 1000); eq(p.readMoney('₹ 450'), 450);
deq(p.itemParts('One sided bunch of 1 dairy milk silk, 3 fruit n nut EE, 8 dairy milk BO,  5 red roses').map(x => x.value), [null, 165, 160, null]);
deq(p.itemParts('Standing bunch of red and pink flowers with 5 Dairy milk FEO*').map(x => x.value), [650]);
deq(p.itemParts('4 gajre gypso and pink carnations petals @450/-').map(x => x.value), [1800]);
eq(p.itemParts('BE happy, call HI ACE').every(x => x.value === null), true); // Review Focus 1: mixed case / non-code words
deq(p.readWhen('Abhi bhejna hai', tz), { asap: true, date: '2026-12-09' });
deq(p.readWhen('Date - 10th December', tz), { date: '2026-12-10' });
deq(p.readWhen('Date - 10th dec 10 am', tz), { date: '2026-12-10', time: '10:00' });
deq(p.readWhen('11th December', tz), { date: '2026-12-11' }); deq(p.readWhen('10:30 AM', tz), { time: '10:30' });
deq(p.readWhen('For tomorrow', tz), { date: '2026-12-10' }); deq(p.readWhen('Tomorrow 10 AM', tz), { date: '2026-12-10', time: '10:00' });
deq(p.readWhen('10th Dec', { now: new Date('2026-12-11T04:30:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2027-12-10' }); // past rolls a year
deq(p.readWhen('tomorrow', { now: new Date('2026-12-09T18:00:00Z'), timeZone: 'Asia/Kolkata' }), { date: '2026-12-11' }); // 23:30 IST, Review Focus 4
eq(p.readWhen('Happy birthday', tz), null);
```

- [ ] **Step 2: Run** `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the readers in `app/src/utils/pasteOrder.js`.**
  - Use `Intl.DateTimeFormat` with `timeZone` for the shop date. Never use the device's local date.
  - Splitting parts: commas, ` and `, `&` and new lines. A quantity is a leading integer.
- [ ] **Step 4: Run again.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(paste-order): price code, phone and date readers`.

### Task 2: Message → labelled lines → fields → Log Order form

**Files:**
- Modify: `app/src/utils/pasteOrder.js`
- Create: `app/scripts/fixtures/paste-orders.js`
- Modify: `app/scripts/test-paste-order.js`

**Interfaces:**
- **Consumes:** Task 1 readers.
- **Produces:**
  - `labelLines(text, ctx) -> Line[]`
    - `Line = {text, label, source: 'built-in'|'learned'|'manual'}`
    - `label` is one of: `when receiver phone address landmark card from item total advance cod pending pickup_pay customer vendor vendor_ref note pickup ignore` (blank lines get `ignore`).
  - `fieldsFromLines(lines, ctx) -> {fields, warnings: string[]}`
  - `parseOrderMessage(text, ctx) -> {lines, fields, warnings}`
  - `pasteToForm(fields) -> LogOrderPrefill`
  - `headWord(line: string) -> string|null`: the label-like phrase before `:`, `-` or end of a short line, used by the "Always read X as Y?" offer.
  - **ctx** = `{now, timeZone, words: Array<{phrase, meaning}>, isOwner: boolean, vendors: Array<{id, name}>}`
  - **fields** = `{asap, date, time, timeGuessed, fulfilment: 'delivery'|'pickup', fulfilmentGuessed, receiverName, receiverPhone, address, cardMessage, itemText, itemParts, price, priceSource: 'total'|'parts'|null, rush, advance, plan: 'open'|'cod'|'dues', codAmount, pendingAmount, pickupPayAmount, customerHint, vendorId, vendorRef, notes: string[]}`
  - **LogOrderPrefill** = `{channel: 'whatsapp', fulfilment, receiverName, receiverPhone, deliveryAddress, scheduledDate, scheduledTime, priority: 'rush'|'normal', note, items: [{product_id: null, product_name, quantity: 1, unit_price}], balancePlan, codAmount, ownerAdvance: {amount, method: 'upi'}|null, customerHint, vendorId, vendorRef}`

**Rules:**
- **Labels:** built-in heading words, case-insensitive, with `:`/`-` optional:
  - when: `date`, `time`
  - receiver: `receiver`, `receiver name`, `name`
  - phone: `phone`, `mobile`, `number`, `receiver number`, `receiver phn. no.`, `contact`
  - address: `address`, `receiver address`, `location`, `delivery at`
  - landmark: `landmark`
  - card: `message`, `message on card`, `printed message card`, `card`
  - from: `from`, `sender`
  - item: `item`, `items`, `products`, `product`
  - total: `total`
  - advance: `adv`, `advance`
  - cod: `cod`, `payment on delivery`
  - pending: `payment pending`, `note payment pending`
  - pickup_pay: `payment on pick up`, `payment on pickup`
  - customer: `customer`, `customer name`
  - pickup: `self pick`, `self pickup`, `pickup`, `pick up`
- **Precedence:** learned words win over built-in words. Vendor matching uses `ctx.vendors` names and only when `ctx.isOwner`.
- **Blocks:** a heading line with nothing after it labels the following lines until a blank line or the next heading. A heading with text after it labels that line only.
- **Inside an item block:**
  - The first line is always `item`.
  - Later lines are `item` only if they contain a price or one of the item words: `bunch arrangement bouquet rose roses lily lilly orchid carnation gerbera flower flowers cake chocolate chocolates dairy milk ferrero kitkat balloon balloons foil box basket vase paper wrapping wrap ribbon tag gajra gajre petals kg dry fruit teddy`.
  - Anything else in the block is a `note`.
- **Unlabelled lines:**
  - **When:** a `readWhen` hit.
  - **Phone:** a `readPhone` hit.
  - **Asterisks:** a line ending in `*`/`**` with an item word is an item and sets rush.
  - **Item:** an item-word line outside a card block is an item.
  - **Receiver and address:**
    - The first remaining short line with no digits (≤ 4 words), before the first phone, is the receiver.
    - The remaining lines before the phone are the address.
    - A first line with a comma splits into name (before the comma) and address (after it).
  - **Notes:** everything after the items is a note.
- **Customer hint:** a `customer` label, or the line before a `Delivery at …` line, sets `customerHint`, never `receiverName`.
- **"Payment pending … N":** the name between "pending" and the amount becomes `customerHint`.
- **Plan:**
  - `cod` if a cod line has an amount.
  - Otherwise `dues` if a pending line exists.
  - Otherwise `open`.
  - Warn `Collect on delivery ₹X but the order is ₹Y` when X ≠ price − advance.
- **Amount on the next line:** a `pickup_pay` line with no amount takes the amount on the next line.
- **Fulfilment:**
  - `pickup` if a pickup or pickup_pay line exists.
  - Otherwise `delivery` if an address or landmark line exists.
  - Otherwise `delivery` with `fulfilmentGuessed: true`.
- **Price:** the Total line if present. Otherwise the sum of non-null part values over all item lines. Otherwise null.
- **No date:** `date` = today and `time` = `17:00`, with `timeGuessed: true`. When `asap`, `time` is null and `rush` is true.
- **Address:** the address lines joined with `, `, then the landmark appended as `, Landmark: X`.
- **Card message:** the card lines plus the from lines (`From: X`), joined with `\n`, keeping emoji.
- **pasteToForm:**
  - `note` = notes joined with `\n`.
  - When `timeGuessed`, add the line `Any time before 5 PM`.
  - When `cardMessage` is set, add `Card message: …`. This is the same "Card message:" prefix Log Order already uses for requests.
  - `items` is one custom item: `itemText` at `price ?? 0`.
- **Warnings:**
  - `No phone found` (delivery only).
  - `No item found`.
  - `No price found — add it on the next screen`.
  - `Phone looks wrong: <digits>` when a line has 11 or more digits that fail `readPhone`.

- [ ] **Step 1: Add the 12 owner examples** to `app/scripts/fixtures/paste-orders.js`.
  - Copy them from the spec conversation, with dummy names and `98765432xx` phones.
  - E5 keeps an 11-digit phone, and E12 keeps `+91 9876543210`.
- [ ] **Step 2: Write the failing tests.** These are the key assertions per fixture (NOW as in Task 1).

```js
const r = (k) => p.parseOrderMessage(F[k], { ...tz, words: [], isOwner: true, vendors: [] }).fields;
// E1 asap delivery, code price, star rush
m(r('e1'), { asap: true, date: '2026-12-09', rush: true, price: 650, plan: 'open', fulfilment: 'delivery' });
// E2 labelled, landmark appended, card has From
m(r('e2'), { date: '2026-12-10', time: '10:00', fulfilment: 'delivery' }); ok(r('e2').address.includes('Landmark:')); ok(r('e2').cardMessage.includes('From:'));
// E3 unlabelled item found by keyword, Address heading block
m(r('e3'), { date: '2026-12-10', time: '10:00', cardMessage: 'Happy Anniversary' }); ok(r('e3').itemText.startsWith('6 Red roses'));
// E4 no date => today 17:00 guessed; photo-first line is a note; ** rush
m(r('e4'), { date: '2026-12-09', time: '17:00', timeGuessed: true, rush: true }); ok(r('e4').notes.some(n => /photo/i.test(n)));
// E5 COD and bad phone
m(r('e5'), { plan: 'cod', codAmount: 500, price: 500, receiverPhone: null }); ok(p.parseOrderMessage(F.e5, ctx).warnings.some(w => w.startsWith('Phone looks wrong')));
// E6 phone on next line, Location label = address, product block joined
m(r('e6'), { receiverPhone: '9876543206', address: 'pims hospital' }); ok(r('e6').itemText.includes('16 Ferrero'));
// E7 customer hint, Delivery at, Total wins over codes
m(r('e7'), { customerHint: 'Customer name', price: 1000, priceSource: 'total', address: 'abcd bakery' });
// E8 comma split
m(r('e8'), { receiverName: 'receiver_name', address: 'addrees', receiverPhone: '9876543208' });
// E9 pickup, total + advance, open plan
m(r('e9'), { fulfilment: 'pickup', date: '2026-12-11', time: '10:30', price: 450, advance: 100, plan: 'open' });
// E10 FOO *
m(r('e10'), { price: 600, rush: true, asap: true });
// E11 tomorrow 9 AM, AOOO **, pending dues with customer hint, "With card of" is a note
m(r('e11'), { date: '2026-12-10', time: '09:00', price: 1000, rush: true, plan: 'dues', pendingAmount: 1000, customerHint: 'Mr Abcdddd', receiverName: 'Mrs Sarika' });
// E12 qty x @price, advance, pay at pickup on next line
m(r('e12'), { fulfilment: 'pickup', price: 1800, advance: 500, pickupPayAmount: 1300, receiverPhone: '9876543210', plan: 'open' });
// learned word beats built-in; vendor only for owner
const lw = p.parseOrderMessage('Venue - Hotel Blue\n9876543211\nBunch FOO', { ...tz, words: [{ phrase: 'venue', meaning: 'address' }], isOwner: true, vendors: [] });
eq(lw.fields.address, 'Hotel Blue');
const v = { ...tz, words: [], vendors: [{ id: 3, name: 'Rose Point' }] };
eq(p.parseOrderMessage('Rose Point\nBunch FOO', { ...v, isOwner: true }).fields.vendorId, 3);
eq(p.parseOrderMessage('Rose Point\nBunch FOO', { ...v, isOwner: false }).fields.vendorId, null);
// relabel recompute
const L = p.labelLines(F.e8, ctx); L[0].label = 'note'; L[0].source = 'manual'; eq(p.fieldsFromLines(L, ctx).fields.receiverName, '');
// form mapping
const f = p.pasteToForm(r('e9'));
m(f, { channel: 'whatsapp', fulfilment: 'pickup', scheduledDate: '2026-12-11', scheduledTime: '10:30', balancePlan: 'open' });
deq(f.ownerAdvance, { amount: 100, method: 'upi' }); eq(f.items[0].unit_price, 450);
ok(p.pasteToForm(r('e4')).note.includes('Any time before 5 PM'));
eq(p.headWord('Location - pims hospital'), 'location');
```

- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement** `labelLines`, `fieldsFromLines`, `parseOrderMessage`, `pasteToForm` and `headWord` per the rules above.
- [ ] **Step 5: Run.** Expected: all Task 1 and Task 2 tests pass.
- [ ] **Step 6: Commit** `feat(paste-order): read a WhatsApp message into order fields`.

### Task 3: Server data, vendors, words, and `POST /sales` open balance + owner advance

**Files:**
- Modify: `server/config/database.js`, `server/routes/sales.js` (create route, ~2079-2900), `server/server.js`
- Create: `server/routes/vendors.js`, `server/routes/paste-words.js`, `server/utils/open-balance.js`, `server/scripts/verify-paste-order.js`

**Interfaces:**
- **Produces:**
  - **Schema:**
    - `sales.balance_open INTEGER DEFAULT 0`
    - `sales.vendor_id INTEGER REFERENCES vendors(id) ON DELETE SET NULL`
    - `sales.vendor_order_ref VARCHAR(80)`
    - `sales.owner_paid_claim_at TIMESTAMP`
    - `sales.owner_paid_claim_by INTEGER REFERENCES users(id) ON DELETE SET NULL`
    - table `vendors(id SERIAL PK, name VARCHAR(150) NOT NULL, phone VARCHAR(20), note TEXT, is_active INTEGER DEFAULT 1, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)` with a unique index on `LOWER(BTRIM(name))`
    - table `paste_order_words(id SERIAL PK, phrase VARCHAR(60) NOT NULL, meaning VARCHAR(20) NOT NULL, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)` with a unique index on `LOWER(phrase)`
  - **Helpers in `server/utils/open-balance.js`:**
    - `affectsDues(sale) -> boolean`, true unless `Number(sale.balance_open) === 1`
    - `allowsCod(sale) -> boolean`, false if `is_credit_sale` or `balance_open`
  - **Vendor routes** (all `authorize('owner')`):
    - `GET /api/vendors` returns `[{id, name, phone, note, is_active}]`
    - `POST /api/vendors {name, phone?, note?}`. A duplicate name gets 409 "A vendor with that name already exists."
    - `PUT /api/vendors/:id`
  - **Word routes:**
    - `GET /api/paste-words`: `authorize('owner','manager','employee','counter_staff')`
    - `POST /api/paste-words {phrase, meaning}`, `PUT /api/paste-words/:id` and `DELETE /api/paste-words/:id`: `authorize('owner','manager')`
    - `meaning` must be one of the Task 2 label keys except `vendor` and `vendor_ref`.
    - The phrase is trimmed, lower-cased and 1-60 characters long.
  - **`POST /api/sales` accepts:**
    - `balance_open: boolean`
    - `owner_advance: {amount: number, method: 'cash'|'upi'}`, owner only, otherwise 403 "Only the owner can record money they received."
    - `vendor_id`, `vendor_order_ref`, owner only (silently ignored for others, like `vendor_name` today)
  - **`vendor_name`:** from now on, accepted from the owner only. This is the spec §7 change: managers lose it.

**Rules:**
- **When `balance_open`:**
  - The delivery insert uses `cod_amount = 0, cod_status` = the same status today's code uses for a zero COD.
  - The dues update after creation is skipped.
  - Use `allowsCod` / `affectsDues`, not inline checks.
- **Owner advance:**
  - Inserted inside the same creation transaction as `payments(sale_id, method, amount, received_by = req.user.id, outside_register = 1, reference_number = 'OWNER-ADVANCE')`.
  - It counts in `totalPaid` for `payment_status`.
  - It never touches the register, never requires an open register, and is never in the register-guard check.
  - Amount: > 0 and ≤ grand total, otherwise 400 "Advance can't be more than the order total."
- **`balance_open` with `is_credit_sale`:** 400 "Pick one: Counter or owner, or Add to customer's dues."

- [ ] **Step 1: Write `server/scripts/verify-paste-order.js`** (pattern: `server/scripts/verify-gallery.js` with `lib/verify-harness`). It makes its own throwaway counter_staff and manager users and cleans up after itself. Checks:
  - **Owner open-balance delivery:** created with `balance_open: true`, total 1000, `owner_advance` 300 upi.
    - The delivery `cod_amount` is 0.
    - The customer's `credit_balance` is unchanged.
    - One payment with `outside_register = 1` and `received_by` = owner.
    - The open register's `expected_cash`, `total_upi_sales` and `total_sales` are unchanged, compared before and after.
    - `payment_status = 'partial'`.
  - **Same order without `balance_open`:** COD = 700 and dues +700, which is today's behaviour, unchanged.
  - **Manager limits:** a manager sending `owner_advance` gets 403. A manager sending `vendor_name`/`vendor_id` saves NULL for both.
  - **Advance too big:** `owner_advance` 1200 on a 1000 order gets 400.
  - **Both flags:** `balance_open` + `is_credit_sale` gets 400.
  - **Vendors:** the owner can create, list and update. A manager gets 403 on all three. A duplicate name in a different case gets 409.
  - **Words:** a counter_staff GET is 200 and POST is 403. A manager POST is 201. `meaning: 'vendor'` gets 400. A duplicate phrase gets 409.
- [ ] **Step 2: Run against the bench server.** From `server/`:
  ```
  source ../.superpowers/sdd/2026-12-10-paste-whatsapp-order/test-env.sh && node scripts/verify-paste-order.js
  ```
  Expected: FAIL.
- [ ] **Step 3: Implement** the schema, helpers, routes and `POST /sales` changes.
- [ ] **Step 4: Run again.** Expected: all pass. Also run `verify-order-flows.js` and `verify-quick-sale.js`: no regressions.
- [ ] **Step 5: Commit** `feat(paste-order): open balance, owner advance, vendors and words on the server`.

### Task 4: Guard every dues and COD path for open-balance orders

**Files:**
- Modify: `server/routes/sales.js`, `server/routes/deliveries.js`, `server/utils/sale-reversal.js`
- Test: `server/scripts/verify-paste-order.js`

**Interfaces:**
- **Consumes:** `affectsDues`, `allowsCod` (Task 3).

**Sites:** every `users.credit_balance` or `deliveries.cod_amount` write that relates to a sale.
- **Credit balance writes** (lines as of `aa3aabf`):
  - `sales.js`: 1535, 1621, 2999, 3020, 3616, 3620, 3956, 4160
  - `deliveries.js`: 856, 1092, 1731
  - `sale-reversal.js`: 31
- **COD writes:**
  - `sales.js`: 1540, 1637, 3026, 3684
  - `deliveries.js`: 1045
- **What to do at each site:** read `balance_open` with the sale row it already selects. Skip the dues change when `!affectsDues(sale)`, and use `allowsCod(sale)` where the code now tests `is_credit_sale` for COD.
- **Leave alone:** `customers.js` credit routes (dues paid without an order) and `recurring-orders.js`.

- [ ] **Step 1: Add checks to `verify-paste-order.js`.** Each runs on a `balance_open` order with a customer, asserting the customer's `credit_balance` is the same before and after:
  - pickup payment via `PUT /deliveries/pickup/:id/picked-up` with a 200 cash payment (the register cash rises by 200, as today);
  - `POST /sales/:id/payments` 100 upi;
  - Edit Sale changing the total;
  - `PUT /sales/:id/cancel` after a refund of all payments;
  - a delivery order assigned and delivered with no COD: deliver succeeds and `cod_status` is not left `pending`.
- [ ] **Step 2: Run.** Expected: the new checks FAIL (dues go negative or COD appears).
- [ ] **Step 3: Apply the guards** at every listed site. Keep `GREATEST(0, …)` where it exists.
- [ ] **Step 4: Run** `verify-paste-order.js`, `verify-order-flows.js`, `verify-register-expenses.js`, `verify-quick-sale.js` and `verify-customer-history.js`. Expected: all pass.
- [ ] **Step 5: Commit** `fix(paste-order): open-balance orders never change customer dues or COD`.

### Task 5: Owner-only fields stripped everywhere

**Files:**
- Create: `server/utils/owner-only.js`
- Modify: `server/routes/sales.js` (every `delete …vendor_name` site: 347, 1230, 1254-1255, 1656, 2002, 2889, 3399, 3494, 3739), plus any other route that returns sale rows to non-owners (`deliveries.js` lists and detail, pickup list, order-requests approve response — grep `SELECT s.*` / `SELECT * FROM sales`)
- Test: `server/scripts/verify-paste-order.js`

**Interfaces:**
- **Produces:**
  - `OWNER_ONLY_SALE_FIELDS = ['vendor_name', 'vendor_id', 'vendor_order_ref', 'owner_paid_claim_at', 'owner_paid_claim_by']`
  - `stripOwnerOnly(obj, role) -> obj`. Mutates and returns. No-op for `role === 'owner'`. Also walks `previous_state`/`new_state` of audit rows.
  - `stripOwnerPayments(payments, role)`: for non-owners, removes `received_by` and `received_by_name` from payments with `outside_register = 1`.

- [ ] **Step 1: Add the leak check.**
  - Make a sale as owner with a vendor, a vendor ref, an owner advance and a claim set directly in the DB.
  - Then, as a manager and as counter_staff, fetch `GET /sales`, `GET /sales?search=<receiver phone>`, `GET /sales/:id`, `GET /sales/:id/audit-logs` (whatever the existing audit route is), `GET /deliveries` and `GET /deliveries/:id` (make it a delivery), and the pickup list route.
  - Assert that `JSON.stringify(body)` contains none of: the vendor name, the vendor ref, `vendor_id`, `owner_paid_claim`.
  - Assert the owner sees all of them on `GET /sales/:id`.
- [ ] **Step 2: Run.** Expected: FAIL on the new fields.
- [ ] **Step 3: Replace** each `delete x.vendor_name` with `stripOwnerOnly(x, req.user.role)`, and add it to the other routes found. Apply `stripOwnerPayments` where payments are returned.
- [ ] **Step 4: Run.** Expected: pass, plus `verify-order-flows.js` green.
- [ ] **Step 5: Commit** `fix(paste-order): vendor and owner fields are owner only in every response`.

### Task 6: "Customer says they paid the owner" at pickup

**Files:**
- Modify: `server/routes/deliveries.js` (`PUT /pickup/:saleId/picked-up`, ~1630), `server/routes/sales.js` (`PUT /:id/status` completed guard, ~3345), `server/utils/order-stage.js` (only if the pickup `nextAction` needs `balance_open` to avoid a dead end), `app/src/screens/SaleDetailScreen.js` (pickup pay modal), `app/src/screens/PickupOrdersScreen.js` (pay modal), `app/src/services/api.js`
- Test: `server/scripts/verify-paste-order.js`

**Interfaces:**
- **Produces:** `PUT /deliveries/pickup/:saleId/picked-up` accepts `{ owner_paid_claim: true }`.
  - **When allowed:** only when the sale has `balance_open = 1` and a balance due.
  - **What it does:** completes the pickup with no payment and sets `owner_paid_claim_at = now` and `owner_paid_claim_by = req.user.id`.
  - **Otherwise:** 400 "This order has to be paid at the counter. Collect the money first."
  - **The `sales.js` completed guard** also lets a `balance_open` sale with `owner_paid_claim_at` set complete.
  - **Sale fields:** `GET /sales/:id` keeps `balance_open` visible to all staff (it isn't owner-only). `owner_paid_claim_*` stays stripped.
- **Produces (app):** `api.markPickedUp(saleId, { owner_paid_claim: true })`.

- [ ] **Step 1: Add the checks.**
  - **Claim allowed:** a `balance_open` pickup with ₹350 due is completed by counter_staff with the claim. Afterwards `pickup_status = 'picked_up'` and the claim columns are set. Credit balance and register are unchanged.
  - **Claim refused (Review Focus 5):** the same claim on a non-`balance_open` order gets 400 and the order is still not picked up.
  - **Paid in full:** a `balance_open` order paid in full is picked up with no body (as today).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Server.** Implement the claim and the guard changes.
- [ ] **Step 4: App.** In both pay modals, when `sale.balance_open` and due > 0:
  - Show a secondary button under the primary **Collect ₹X**, labelled **Customer says they paid the owner**.
  - It calls the claim and shows "Handed over. The owner will check the payment."
  - Never show it when nothing is due.
- [ ] **Step 5: Run** the server checks, plus `node scripts/babel-check.js` in app. Expected: pass.
- [ ] **Step 6: Commit** `feat(paste-order): pickup hand-over when the customer paid the owner`.

### Task 7: Paste screen, entry points and words settings

**Files:**
- Create: `app/src/screens/PasteOrderScreen.js`, `app/src/screens/PasteWordsScreen.js`
- Modify: `app/src/navigation/MainNavigator.js`, `app/src/screens/LogOrderScreen.js` (button only), `app/src/screens/DashboardScreen.js`, `app/src/screens/SettingsScreen.js`, `app/src/services/api.js`

**Interfaces:**
- **Consumes:** `parseOrderMessage`, `fieldsFromLines`, `pasteToForm` and `headWord` (Task 2); the vendor and word routes (Task 3).
- **Produces:**
  - Routes `PasteOrder` in `OrdersStack` and `EmployeeOrdersStack`, and `PasteWords` in `MoreStack`.
  - **PasteOrder hand-off:** navigates to `LogOrder` with `{ prefillPaste: LogOrderPrefill, prefillToken: Date.now() }`.
  - **API calls:** `getVendors`, `createVendor`, `updateVendor`, `getPasteWords`, `addPasteWord`, `updatePasteWord` and `deletePasteWord` in `api.js`.

**Screen** (spec §5.2):
- **Text box and Paste:** a big text box and a primary **Paste** button.
  - On web, Paste uses `navigator.clipboard.readText`. On native, it uses `expo-clipboard` if it's already a dependency; otherwise the button focuses the box and shows "Long-press the box and tap Paste".
  - The text is read on change, debounced 300 ms.
- **Summary card:** When; Pickup/Delivery; Receiver; Item + price (with working such as "8 × 20 = 160" when parts were summed); and the plan sentence:
  - Open: "₹X left — paid at the counter or to you"
  - COD: "Rider collects ₹X"
  - Dues: "₹X added to the customer's dues"
  - Warnings show in amber.
- **Line list:** each line with its chip. Tapping a chip opens a picker of the Global Constraints labels, with owner-only labels only for the owner. Changes recompute through `fieldsFromLines`.
  - **Learned-word offer:** after a manual relabel by the owner or a manager, when `headWord(line)` is non-null, show an inline prompt "Always read *<word>* as <Label>?" with **Yes** / **No**. Yes calls `addPasteWord`.
- **Add photo:** a secondary button. It keeps the picked image URI and passes it as `prefillPaste.photoUri`. Log Order adds it to `pendingAttachments` like its own photo button.
- **Fill order:** the primary button.
  - **Duplicate check first:** call `getSales({ search: receiverPhone, limit: 5 })`. If any result was created in the last 10 minutes with the same scheduled date, show the inline amber "An order for this phone and date was made N min ago." with **Open it** / **Make another**.
- **Entry points:**
  - **Log Order:** a top button "Paste WhatsApp order" for all its roles.
  - **Owner dashboard (`isOwner`):** a tile "Paste WhatsApp order" that navigates to `navigation.navigate('Orders', { screen: 'PasteOrder', initial: false })`.
  - **Settings (owner and manager):** a row "WhatsApp order words" that opens `PasteWords`. It lists learned words (phrase → Label) with edit and delete, an add form (phrase + label picker), and the built-in words shown read-only.

- [ ] **Step 1: Build the screens and wiring** described above.
- [ ] **Step 2: Run** `cd app && node scripts/babel-check.js` and `test-paste-order.js`. Expected: pass.
- [ ] **Step 3: Commit** `feat(paste-order): paste screen, dashboard tile and order words settings`.

### Task 8: Log Order — paste pre-fill, Rest of the payment, owner advance, vendor

**Files:**
- Modify: `app/src/screens/LogOrderScreen.js`, `app/src/services/api.js`
- Create: a pure helper in `app/src/utils/pasteOrder.js`: `balanceChoiceDefault({ pasted, fulfilment }) -> 'open'|'cod'|'dues'|'today'`
- Test: `app/scripts/test-paste-order.js`

**Interfaces:**
- **Consumes:** `LogOrderPrefill` (Task 2), the `POST /sales` fields (Task 3), `getVendors` / `createVendor` (Task 7).

**Rules:**
- **Pre-fill:**
  - A `prefillPaste` + `prefillToken` effect sets each Log Order field from the prefill, following the existing `prefillRequest` effect.
  - Channel is WhatsApp, not saved as the remembered channel (the same `channelFromRequestRef` trick).
  - `customerHint` pre-fills the customer search box text without picking anyone.
  - Clear the params after applying.
- **"Rest of the payment"** shows when payment mode is not "Paid in full". It has three chips with the exact labels.
  - **"Rider collects on delivery"** shows only for delivery.
  - **Pasted orders** default to the prefill's `balancePlan`.
  - **Typed orders** default to `'today'`. That shows no chip selected and sends neither `balance_open` nor `is_credit_sale`, so the body is identical to today's.
  - **The body sends:**
    - `balance_open: true` for Counter or owner;
    - `is_credit_sale: true` for Add to customer's dues;
    - nothing extra for Rider collects.
- **Add to customer's dues:**
  - Save is refused until a customer is picked: "Pick the customer who owes this. Search by phone or name above." The customer search box scrolls into view.
  - The picked-customer line shows their phone and "Owes ₹N".
- **Owner advance (owner only):**
  - A row "Advance you received" with amount and Cash/UPI chips, pre-filled from the prefill. It is sent as `owner_advance`.
  - **For non-owners,** a prefill advance is appended to the note as `Advance ₹N — taken by owner?` and not sent.
  - The existing "Paid / Partial" payment section stays for shop money.
- **Vendor (owner only):** replaces the free-text Vendor box with:
  - a vendor picker from `getVendors` (chips plus a search box, and "+ New vendor" inline, which calls `createVendor`);
  - a "Their order no." text box.
  - Send `vendor_id` and `vendor_order_ref`. Also send `vendor_name` set to the vendor's name, for old reports.
  - The Vendor box is hidden for managers.

- [ ] **Step 1: Add unit tests for `balanceChoiceDefault`.**
  - pasted + open gives `'open'`.
  - pasted + cod + pickup gives `'open'`, because COD makes no sense for a pickup.
  - typed gives `'today'`.
- [ ] **Step 2: Run.** Expected: FAIL. Then implement the helper and the screen changes.
- [ ] **Step 3: Run** `test-paste-order.js` and `babel-check.js`. Expected: pass.
- [ ] **Step 4: Commit** `feat(paste-order): Log Order fills from a pasted message, with owner payment choices`.

## Step 2: Order book

### Task 9: Owner book server

**Files:**
- Create: `server/routes/owner-book.js` (mount at `/api/owner-book`), `server/scripts/verify-owner-book.js`
- Modify: `server/server.js`

**Interfaces** (all `authorize('owner')`):
- **`GET /api/owner-book?tab=unpaid|check|paid&from=YYYY-MM-DD&to=YYYY-MM-DD&q=`** returns `{groups: [{key, vendor_id|null, name, kind: 'vendor'|'customer', due, orders: [{id, invoice_number, created_at, scheduled_date, vendor_order_ref, items_short, grand_total, owner_received, shop_received, left, claim_at}]}], totals: {due, count}}`.
  - **Which sales are in the book:** not cancelled, and any of: `vendor_id IS NOT NULL`, `vendor_name IS NOT NULL`, `balance_open = 1`, an `outside_register` payment received by an owner, or `owner_paid_claim_at IS NOT NULL`.
  - **Tabs:**
    - `unpaid`: left > 0 and no claim.
    - `check`: claim set and left > 0.
    - `paid`: left ≤ 0.
  - **Grouping:** by `vendor_id`, then lower(`vendor_name`), then the customer. Vendor groups come first, sorted by name.
  - **`items_short`:** the first 60 characters of the item names joined with ", ".
  - **Date filter:** on `created_at` shop-local date. `from`/`to` default to the current financial year (1 April to 31 March).
- **`POST /api/owner-book/mark-paid {sale_ids: number[], paid_on?: 'YYYY-MM-DD'}`:**
  - In one transaction, for each sale with left > 0, insert a payment `(method 'upi', amount = left, outside_register = 1, received_by = owner, reference_number = 'OWNER-BOOK', created_at = paid_on at 12:00 shop time or now)`.
  - Set `payment_status = 'paid'` and clear the claim.
  - If `affectsDues(sale)`, reduce `credit_balance` by the amount with `GREATEST(0, …)`.
  - If a pending delivery has `cod_amount > 0`, set it to 0.
  - Returns `{ marked, amount }`. Max 500 ids. Unknown or cancelled ids are skipped and counted in `skipped`.
- **`DELETE /api/owner-book/payments/:paymentId`:** only for `reference_number = 'OWNER-BOOK'` payments. It reverses the above: recompute `payment_status`, re-add dues if `affectsDues`, and restore the COD if the delivery is still pending and `allowsCod`.
- **`POST /api/owner-book/:saleId/claim {action: 'confirm'|'reject'}`:**
  - `confirm` = mark-paid for that sale.
  - `reject` clears the claim, so the balance stays due.
- **`GET /api/owner-book/statement?vendor_id=|vendor_name=|customer_id=&from&to`** returns `{party: {name, kind}, from, to, rows: [{date, invoice_number, vendor_order_ref, items_short, total, paid, left}], totals: {total, paid, left}}`.
  - `paid` = all payments on the sale. `left` = total − paid.

- [ ] **Step 1: Write `verify-owner-book.js`** (same pattern as Task 3, with throwaway users and cleanup). Checks:
  - **Book contents:** the book lists a vendor order and an open-balance customer order in the right groups and tabs.
  - **Manager:** gets 403 on every route.
  - **Mark paid on two orders:**
    - Payments are `outside_register = 1`.
    - The register is unchanged.
    - Both orders move to the paid tab.
    - Customer dues are unchanged for `balance_open` and reduced for a normal credit order.
  - **Undo:** restores left and payment_status.
  - **Claims:** confirm marks paid; reject clears the claim and the order goes back to unpaid.
  - **Statement:** totals equal the sum of rows, and the date range excludes an order made outside it.
  - **Financial-year default:** an order dated 2026-03-31 is excluded and 2026-04-01 is included. Pass `from`/`to` explicitly for the test, plus one call with no dates asserting the returned range is `2026-04-01`..`2027-03-31` when run in Dec 2026.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** this suite, `verify-paste-order.js` and `verify-order-flows.js`. Expected: pass.
- [ ] **Step 5: Commit** `feat(owner-book): owner-only order book, mark paid and statements on the server`.

### Task 10: Owner book screen, statement print and copy, and docs

**Files:**
- Create: `app/src/screens/OwnerBookScreen.js`, `app/src/utils/ownerBook.js`, `app/scripts/test-owner-book.js`
- Modify: `app/src/navigation/MainNavigator.js` (`OwnerBook` in `MoreStack`), `app/src/screens/DashboardScreen.js` (owner tile "Order book" → `navigation.navigate('More', { screen: 'OwnerBook', initial: false })`), `app/src/services/api.js`, `VPS_DEPLOYMENT_GUIDE.md` (no new Nginx paths; note the deploy order), `CLAUDE.md` (roadmap entry)

**Interfaces:**
- **Produces:**
  - `financialYear(dateStr) -> {from, to}`
  - `statementHtml(statement, shopName) -> string`, HTML-escaped
  - `statementText(statement) -> string`. Lines like `10 Dec · #INV-12 (their 556) · Bunch… · ₹1,000 · left ₹1,000`, ending `Total ₹X · Paid ₹Y · Left ₹Z`.
  - `formatRupees(n) -> string` (Indian grouping).

- [ ] **Step 1: Write the failing tests in `test-owner-book.js`.**
  - `financialYear('2026-12-10')` gives `{from: '2026-04-01', to: '2027-03-31'}`, and `financialYear('2027-02-01')` gives the same.
  - `formatRupees(125000)` gives `'₹1,25,000'`.
  - `statementText` ends with the totals line.
  - `statementHtml` escapes `<b>` in an item.
- [ ] **Step 2: Run** `NODE_PATH="$PWD/node_modules" node scripts/test-owner-book.js`. Expected: FAIL. Then implement `ownerBook.js`.
- [ ] **Step 3: Build the screen.**
  - **Layout:** tabs Not paid · Check · Paid with counts; a financial-year chip row (this year, last year, custom range); a search box.
  - **Groups:** collapsible, each with a total due.
  - **Order rows:** tap a row to open `SaleDetail`.
  - **Select mode:** **Mark paid** confirms "Mark N orders paid, ₹X?", with a date chip that defaults to today.
  - **Check tab:** each row shows **Confirm paid** / **Not paid**.
  - **Statement** on a group: **Print / Save PDF** via `printHtml(statementHtml(...))`, and **Copy summary** via the clipboard with a "Copied" toast.
  - **Order detail (owner only):** shows each `OWNER-BOOK` payment with **Undo**.
- [ ] **Step 4: Run** `test-owner-book.js` and `babel-check.js`. Expected: pass.
- [ ] **Step 5: Update the docs.**
  - **`CLAUDE.md`:** add a roadmap continuation entry with what was built, the owner-only rules, `balance_open`, and the deploy note "server before app".
  - **`VPS_DEPLOYMENT_GUIDE.md`:** add one line (no new public paths).
- [ ] **Step 6: Commit** `feat(owner-book): order book screen with statements and mark paid`.

---

## After all tasks

- **On-screen pass** on the bench (desktop and 375 px), using throwaway owner, manager and counter-staff logins:
  - paste each of the 12 fixtures and fix a label;
  - teach a word;
  - Fill order, then Save, for an open, a COD, a dues, an advance and a vendor order;
  - pick up with the claim;
  - in the book: Mark paid, Undo, a statement print and copy;
  - as manager, confirm there's no vendor field, no book and no tile.
- **Full regression:** every `verify-*.js` touched above, plus app tests.
