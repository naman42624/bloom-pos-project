# WhatsApp paste v2 and gallery watermark — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- A pasted WhatsApp order is read correctly (sender, card message, time words, midnight, past dates, more phrases) and fills Quick Checkout's Phone & online form.
- Every gallery picture a customer sees carries a faint diagonal watermark: the owner's uploaded logo, or the shop name.

**Architecture:**
- **Reader:** stays the pure, rules-only module `app/src/utils/pasteOrder.js`. A new pure mapper `pasteToCheckout(fields, { isOwner })` turns its fields into Quick Checkout state.
- **Quick Checkout:** gains a `prefillPaste` effect, modelled on its existing `prefillRequest` effect, plus the owner-only paste extras from Log Order, built by one pure helper `pasteSaleExtras()`.
- **Watermarks:** `sharp` makes watermarked copies on the server, versioned by a hash of the watermark settings, in their own `gallery/wm/` folder. Public and customer-facing routes only ever return those copies.

**Tech Stack:**
- Expo / React Native (web + native), React Navigation.
- Express + `pg` async layer (`database-async.js`).
- `sharp`, which is already a dependency.
- Plain-node test scripts: `app/scripts/test-*.js` (babel-loaded) and `server/scripts/verify-*.js` (a live server plus the database).

**Spec:** `docs/superpowers/specs/2026-12-11-whatsapp-paste-v2-and-gallery-watermark-design.md`

## Global Constraints

- **No AI and no outside service for customer data.** The reader is rules-only and runs on the device.
- **Schema is additive only** (`db-migration-safety` skill):
  - new columns through `ensureColumn` in `server/config/database.js`;
  - new settings seeded through the existing settings seed list.
  - Never `DROP` or `RENAME`.
- **PR #69 money rules are unchanged:**
  - `owner_advance` stays owner money (`outside_register = 1`, `OWNER-ADVANCE`).
  - Vendor fields and owner payments are visible to the owner only.
  - A non-owner's pasted advance goes into the note only.
- **A typed (not pasted) Quick Checkout order sends a byte-identical `POST /sales` body to today's.**
- **Copy is plain language** (`staff-ux-checklist`, `app-ui-quality`). These exact strings are fixed by the spec:
  - `"This date has already passed — check it"`
  - `"Midnight — night of <D Mon>"`
  - `"Paid in full — taken by owner?"`
  - `"Advance ₹X — taken by owner?"`
- **Time words, all meaning "by" this time:**

  | Word | By |
  |---|---|
  | morning / subah | 12:00 |
  | afternoon / dopahar | 16:00 |
  | evening / shaam | 20:00 |
  | night / raat | 22:00 |

  - A range gives its later time.
  - Midnight on date D gives D−1 at 23:59 and sets rush. Midnight with no date means tonight at 23:59.
- **Past dates:** a date up to 31 days back keeps this year and adds the past-date warning. An older date rolls to next year.
- **Watermark look:** the logo or shop name, tiled diagonally at about −30°, at about 12–15% opacity, each tile about ¼ of the photo's short edge. On share copies the code stamp is drawn on top of the watermark.
- **Watermarked copies:**
  - Made for the thumbnail and display size of photos, and for video posters.
  - Never made for the video file itself.
  - Staff in-app browsing keeps the clean files.
- **The public API never returns a clean file path, even with the watermark switched off.** When it is off, it returns plain re-encoded copies from `gallery/wm/`.
- **New settings, changed by the owner only:**
  - `gallery_watermark_logo`: a relative path, `''` when there is no logo;
  - `gallery_watermark_on`: `'1'` or `'0'`, default `'1'`.
- **Deploy:** server before the app.
- **No apostrophes in SQL `--` comments** (the `bindParams` footgun).
- **Never log in as user id 1.** Never print tokens or passwords.

## Review Focus

1. **A pasted delivery with no sender phone.** Most WhatsApp messages have none. Quick Checkout today refuses a delivery without a sender name and phone, so every pasted order would dead-end. Expected: a pasted order needs only what Log Order needed (an item, and an address for a delivery). Sender and receiver name/phone are optional while the order came from a paste. **Test in Task 3** (`pasteValidation`).
2. **The owner edits item prices after "Paid in full".** Expected: the owner advance sent equals the final grand total at Place Order, not the total that was pasted. **Test in Task 3** (`pasteSaleExtras` with `paidInFull`).
3. **A second paste while Quick Checkout already holds a half-typed order.** Expected: the same draft-first behaviour as `prefillRequest` (`handleNewSale`). Nothing from the earlier order leaks in: `sourceOrderRequestId`, the customer, the photo, the vendor and the rush flag are all reset. **Test in Task 4** (on screen, plus the reset list asserted in the report).
4. **The watermark settings change while copies are cached.** Expected: the next public or link request serves copies at the new version, and the old files are deleted from disk. **Test in Task 6.**
5. **A link page whose photo's watermarked copy fails to build** (missing file, sharp error). Expected: that design is left out of the public answer. The clean URL is never returned. **Test in Task 6.**

---

### Task 1: Reader — sender, card, time words, midnight, past dates, placeholders

**Files:**
- Modify: `app/src/utils/pasteOrder.js`:
  - `readWhen` (~105);
  - `WHEN_FILLER` (~94);
  - `fieldsFromLines` (~344-448);
  - `labelByContent` / `labelReceiverBlock` (~280-310).
- Test: `app/scripts/test-paste-order.js`, using fixtures in `app/scripts/fixtures/paste-orders.js` (the owner's 12 samples E1–E12, in order).

**Interfaces:**
- Produces new and changed `fields` keys:
  - `senderName: string` (`''` when none);
  - `senderPhone: string|null`;
  - `cardMessage` (no longer contains `"From: …"`);
  - `midnight: boolean`;
  - `datePassed: boolean`.
- Produces a new warning string: `'This date has already passed — check it'`.
- Unchanged keys: `date` (`YYYY-MM-DD`), `time` (`HH:MM` or `null` when asap), `timeGuessed`, `asap`, `rush`.

- [ ] **Step 1: Write the failing tests** (tz is the file's `Asia/Kolkata`; `NOW` = 2026-12-09 10:00 IST)

```js
const P = (t, extra = {}) => p.parseOrderMessage(t, { ...tz, words: [], isOwner: true, vendors: [], ...extra }).fields;
test('sender lines fill sender, not card', () => {
  const f2 = P(fixtures[1]); eq(f2.senderName, 'sender name'); eq(f2.cardMessage, '');
  const f4 = P(fixtures[3]); eq(f4.senderName, 'sender name 1 🫶🏻, sender name 2 🫶🏻'); eq(f4.cardMessage, 'Happy birthday');
  const f8 = P(fixtures[7]); eq(f8.senderName, 'Sender name'); eq(f8.cardMessage, 'Happy anniversary mom and dad.');
  const f11 = P(fixtures[10]); eq(f11.senderName, 'Abcdddd'); eq(f11.cardMessage, 'Happy birthday');
  eq(P('From - Ravi 9876500001\nItem bunch').senderPhone, '9876500001');
});
test('time-of-day words mean "by"', () => {
  for (const [t, time] of [['Time - morning', '12:00'], ['subah', '12:00'], ['tomorrow afternoon', '16:00'], ['evening', '20:00'],
    ['shaam', '20:00'], ['raat', '22:00'], ['night', '22:00'], ['evening 6-7', '19:00'], ['between 4 to 5 pm', '17:00'],
    ['10-11 am', '11:00'], ['before 12', '12:00'], ['till 5', '17:00'], ['kal shaam 6 baje', '18:00']]) {
    const f = P(t); eq(f.time, time, t); eq(f.timeGuessed, false, t);
  }
  eq(P('kal shaam 6 baje').date, '2026-12-10'); eq(P('tomorrow afternoon').date, '2026-12-10');
});
test('midnight is 23:59 the night before, rush', () => {
  const f = P('12th midnight'); m(f, { date: '2026-12-11', time: '23:59', midnight: true, rush: true });
  m(P('Midnight delivery'), { date: '2026-12-09', time: '23:59', midnight: true });
  m(P('raat 12 baje'), { date: '2026-12-09', time: '23:59' });
  eq(P('Midnight delivery').receiverName, ''); eq(P('evening 6-7').address, '');
});
test('a recent past date stays this year and warns', () => {
  const r = p.parseOrderMessage('Date - 5th December', { ...tz, words: [], isOwner: true, vendors: [] });
  eq(r.fields.date, '2026-12-05'); eq(r.fields.datePassed, true); ok(r.warnings.includes('This date has already passed — check it'));
  eq(P('Date - 1st October').date, '2027-10-01');
});
test('placeholder headings give no value', () => {
  const f = P(fixtures[0]); eq(f.receiverName, ''); eq(f.address, '');
  eq(P(fixtures[6]).customerHint, '');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js`
Expected: the five new tests FAIL. The 25 existing tests pass.

- [ ] **Step 3: Implement in `app/src/utils/pasteOrder.js`**

- **Sender:** "From" and "Sender" values go to `senderName`, joined with `', '`, with any phone moved to `senderPhone`. The `card.push('From: …')` line goes.
- **Unlabelled sender lines:** a line starting with `-` that follows a `from` or `card` block and holds no item word or price is labelled `from`.
- **`readWhen` time words:**
  - the time-of-day words (§4.2 of the spec), on their own or after a date word;
  - `before|till|tak N` and ranges `N-M` / `N to M` with an optional am/pm, which give the later time; without am/pm, a range gives pm when the later number is 1–8;
  - midnight phrases: `midnight`, `12 baje raat`, `raat 12`.
- **Midnight result:** `{ date: D−1, time: '23:59', midnight: true }`, with rush set by `fieldsFromLines`.
- **When-words win:** a line that `readWhen` can read is labelled `when` before the receiver/address guesses run.
- **Past dates:** a date ≤ 31 days in the past keeps this year and sets `datePassed`.
- **Placeholders:** a heading line whose remaining text equals its heading phrase (e.g. "Receiver name", "Address", "Customer name") keeps its label, but its value is `''`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js`
Expected: all tests PASS. Update existing assertions only where the spec changes them (card no longer holds "From:"), and say which in the report.

- [ ] **Step 5: Commit**

```bash
git add app/src/utils/pasteOrder.js app/scripts/test-paste-order.js
git commit -m "fix(paste-order): read sender, time-of-day words, midnight and recent past dates"
```

### Task 2: Reader — phrase table, occasion, paid in full, notes, clean item names, priced item lines

**Files:**
- Modify: `app/src/utils/pasteOrder.js`:
  - `HEADINGS` (~152);
  - `ITEM_WORDS` (~172);
  - `itemParts` (~46);
  - `fieldsFromLines`;
  - `LABELS` / `LABEL_NAMES`.
- Test: `app/scripts/test-paste-order.js`

**Interfaces:**
- Consumes: Task 1's `fields`.
- Produces:
  - new label `'paid'` in `LABELS`, with `LABEL_NAMES.paid = 'Paid in full'`;
  - new label `'occasion'`, with `LABEL_NAMES.occasion = 'Occasion'`;
  - `fields.paidInFull: boolean`;
  - `fields.occasion: string|null`, an `OCCASIONS` key from `app/src/utils/occasions.js`;
  - `fields.items: Array<{ name: string, quantity: number, price: number|null }>`.
- `fields.items` rules:
  - Each item has its price code / `@500/-` / trailing `/-` amount removed from its name.
  - It is one entry per part when every part has a value. Otherwise it is one entry, named with the joined, cleaned text, at `price` (or `null`).
  - The old `itemText` / `itemParts` stay for the check card.

- [ ] **Step 1: Write the failing tests**

```js
test('built-in phrase table', () => {
  for (const [line, label] of [['turant', 'when'], ['jaldi bhejo', 'when'], ['parso', 'when'], ['tonight', 'when'],
    ['khud le jayenge', 'pickup'], ['takeaway', 'pickup'], ['msg - hbd', 'card'], ['likhna hai - love you', 'card'],
    ['regards - Amit', 'from'], ['bhejne wala - Amit', 'from'], ['opp city mall', 'landmark'], ['pata - 12 MG road', 'address'],
    ['cash on delivery 700', 'cod'], ['delivery pe payment 700', 'cod'], ['udhaar', 'pending'], ['baad mein dega', 'pending'],
    ['baaki 300', 'pickup_pay'], ['payment done', 'paid'], ['gpay done', 'paid'], ['full paid', 'paid'],
    ['call before', 'note'], ['surprise hai', 'note'], ['ring mat karna', 'note'], ['booking amount 200', 'advance']]) {
    eq(p.labelLines(line, { ...tz, words: [], isOwner: true, vendors: [] })[0].label, label, line);
  }
});
test('occasion words fill occasion', () => {
  eq(P('Message - Happy bday').occasion, 'birthday'); eq(P('anniversary flowers\nItem bunch').occasion, 'anniversary');
  eq(P('get well soon').occasion, 'get_well'); eq(P('condolence wreath').occasion, 'sympathy');
  eq(P('Item bunch').occasion, null);
});
test('paid in full', () => { eq(P('Total 900\npayment done').paidInFull, true); eq(P('Total 900').paidInFull, false); });
test('item names lose price codes and amounts', () => {
  deq(P(fixtures[0]).items, [{ name: 'Standing bunch of red and pink flowers with 5 Dairy milk', quantity: 1, price: 650 }]);
  deq(P(fixtures[4]).items, [{ name: 'Bunch', quantity: 1, price: 500 }]);
  deq(P(fixtures[9]).items, [{ name: 'Standing bunch', quantity: 1, price: 600 }]);
});
test('every part priced -> one line each', () => {
  deq(P('Item - 3 fruit n nut EE, 8 dairy milk BO').items,
    [{ name: 'fruit n nut', quantity: 3, price: 55 }, { name: 'dairy milk', quantity: 8, price: 20 }]);
  eq(P(fixtures[6]).items.length, 1); eq(P(fixtures[6]).items[0].price, 1000);
});
test('learned words still win over built-in', () => {
  eq(p.labelLines('turant', { ...tz, words: [{ phrase: 'turant', label: 'note' }], isOwner: true, vendors: [] })[0].label, 'note');
});
```

- [ ] **Step 2: Run to verify fail**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js`
Expected: the 6 new tests FAIL.

- [ ] **Step 3: Implement**

- **`HEADINGS`:** extend with every phrase in spec §4.3, and add `['paid', [...]]` and `['occasion', [...]]`.
- **Occasion:** detected from any line's words, card lines included, through a `word → OCCASIONS key` map. The plan does not import `occasions.js`, so `pasteOrder.js` stays dependency-free; the keys are copied: `birthday`, `anniversary`, `valentines`, `mothers_day`, `sympathy`, `get_well`, `congratulations`, `new_baby`.
- **Occasion phrases with no matching key** become `null`: father's day, wedding/shaadi, engagement/sagai, house warming/griha pravesh.
- **Note phrases** (§4.3 Note row) are whole-line `note` labels.
- **Name cleaning:** a regex pass removing a price-code token, `@\s*\d+\/-?` and a trailing `\d+\/-`.
- **`LABEL_NAMES`** entries are added for both new labels, so the label picker shows them.

- [ ] **Step 4: Run to verify pass**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add app/src/utils/pasteOrder.js app/scripts/test-paste-order.js
git commit -m "feat(paste-order): more WhatsApp phrases, occasion, paid in full, clean item names"
```

### Task 3: Quick Checkout — paste extras (Counter or owner, owner advance, paid in full, vendor, rush) and paste validation

**Files:**
- Create: `app/src/utils/pasteCheckout.js`, holding the pure helpers below. Tested at `app/scripts/test-paste-checkout.js`.
- Modify: `app/src/screens/QuickCheckoutScreen.js`:
  - the Payment Mode chips (~2828);
  - the place-order validation (~1470-1500);
  - the `saleData` build (~1655-1690).
- Port the UI from `app/src/screens/LogOrderScreen.js`:
  - the advance box and its Cash/UPI chips;
  - the vendor picker and "Their order no." (~930-1010);
  - the non-owner advance note.
  - Extract them into `app/src/components/paste/OwnerPasteFields.js`, used by both screens.

**Interfaces:**
- Produces, in `app/src/utils/pasteCheckout.js`:
  - `pasteSaleExtras({ pasted: boolean, paymentMode: string, isOwner: boolean, advance: { amount: number, method: 'cash'|'upi' }|null, paidInFull: boolean, grandTotal: number, vendorId: number|null, vendorRef: string, rush: boolean }) -> object`. Returns `{}` when `pasted` is false and `rush` is false and `paymentMode !== 'open'`. Otherwise it returns the subset of:
    - `{ balance_open: true }` when `paymentMode === 'open'`;
    - `{ priority: 'rush' }`;
    - `{ owner_advance: { amount, method } }` (owner only; `amount = grandTotal` when `paidInFull`);
    - `{ vendor_id }` and `{ vendor_order_ref }` (owner only).
  - `pasteValidation({ pasted: boolean, needsDelivery: boolean, address: string, itemCount: number }) -> string[]`, returning plain-copy errors. Only `'Delivery address is required.'` and `'Add at least one item.'` apply when pasted.
- Produces, in `QuickCheckoutScreen`:
  - a new payment mode key `'open'`, labelled `"Counter or owner"`, shown only when `checkoutMode === 'online'` and `orderType !== 'walk_in'`. It sends `payments: []` plus `balance_open: true` through `pasteSaleExtras`;
  - state `pasted: boolean` (set by Task 4, false by default);
  - state `rush: boolean`, with a "Rush" chip shown in online mode.
- Owner-only fields:
  - **For the owner:** the advance box (with a "Paid in full to me" switch), the vendor picker and "Their order no.", shown in online mode when `paymentMode` is `'open'`, `'later'` or `'credit'`.
  - **For non-owners:** never shown and never sent.

- [ ] **Step 1: Write the failing test `app/scripts/test-paste-checkout.js`** (same babel loader as `test-paste-order.js`)

```js
test('typed order sends nothing extra', () => {
  deq(x.pasteSaleExtras({ pasted: false, paymentMode: 'pay_now', isOwner: true, advance: null, paidInFull: false, grandTotal: 900, vendorId: null, vendorRef: '', rush: false }), {});
  deq(x.pasteSaleExtras({ pasted: false, paymentMode: 'later', isOwner: false, advance: null, paidInFull: false, grandTotal: 900, vendorId: 3, vendorRef: 'V1', rush: false }), {});
});
test('open + owner advance + vendor + rush', () => {
  deq(x.pasteSaleExtras({ pasted: true, paymentMode: 'open', isOwner: true, advance: { amount: 200, method: 'upi' }, paidInFull: false, grandTotal: 900, vendorId: 3, vendorRef: 'V1', rush: true }),
    { balance_open: true, priority: 'rush', owner_advance: { amount: 200, method: 'upi' }, vendor_id: 3, vendor_order_ref: 'V1' });
});
test('paid in full uses the final total', () => {
  eq(x.pasteSaleExtras({ pasted: true, paymentMode: 'open', isOwner: true, advance: { amount: 500, method: 'upi' }, paidInFull: true, grandTotal: 1250, vendorId: null, vendorRef: '', rush: false }).owner_advance.amount, 1250);
});
test('non-owner never sends owner fields', () => {
  deq(x.pasteSaleExtras({ pasted: true, paymentMode: 'open', isOwner: false, advance: { amount: 200, method: 'upi' }, paidInFull: true, grandTotal: 900, vendorId: 3, vendorRef: 'V1', rush: false }), { balance_open: true });
});
test('pasted delivery needs only address and an item', () => {
  deq(x.pasteValidation({ pasted: true, needsDelivery: true, address: 'MG road', itemCount: 1 }), []);
  deq(x.pasteValidation({ pasted: true, needsDelivery: true, address: '', itemCount: 0 }), ['Delivery address is required.', 'Add at least one item.']);
});
```

- [ ] **Step 2: Run to verify fail**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-checkout.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

- Write `pasteCheckout.js`.
- Extract `OwnerPasteFields`, then re-wire Log Order onto it with no behaviour change.
- In `QuickCheckoutScreen`:
  - spread `...pasteSaleExtras({...})` last into `saleData`;
  - when `pasted`, replace the sender/receiver name/phone checks with `pasteValidation`. Keep `credit` needing a sender phone and keep every other check.
  - The "Counter or owner" hint copy: `"Not paid yet. The counter or the owner takes ₹X — no rider collection and no dues."`
- **Rush:** QC sends no `priority` today; the server default is `'normal'`. So `rush: false` must add nothing.

- [ ] **Step 4: Run to verify pass, and check the build**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-checkout.js && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js && NODE_PATH="$PWD/node_modules" node scripts/test-owner-book.js`
Expected: all PASS. Then babel-check each touched screen or component:
`node -e "require('@babel/core').transformFileSync(f,{presets:['babel-preset-expo']})"` for each touched file, with no error.

- [ ] **Step 5: Commit**

```bash
git add app/src/utils/pasteCheckout.js app/scripts/test-paste-checkout.js app/src/components/paste/OwnerPasteFields.js app/src/screens/QuickCheckoutScreen.js app/src/screens/LogOrderScreen.js
git commit -m "feat(quick-checkout): Counter or owner, owner advance, vendor and rush for pasted orders"
```

### Task 4: Paste fills Quick Checkout

**Files:**
- Modify:
  - `app/src/utils/pasteOrder.js` (add `pasteToCheckout`; keep `pasteToForm` for Log Order);
  - `app/src/screens/PasteOrderScreen.js` (`goToLogOrder` ~154 becomes `goToCheckout`);
  - `app/src/screens/QuickCheckoutScreen.js` (new `prefillPaste` effect beside the `prefillRequest` effect ~1262; add `'prefillPaste'` to `FORCE_ONLINE_PARAMS` ~50).
- Test: `app/scripts/test-paste-order.js`; `server/scripts/verify-paste-order.js` (one new check).

**Interfaces:**
- Consumes:
  - Task 1/2 `fields` (`senderName`, `senderPhone`, `cardMessage`, `occasion`, `paidInFull`, `items`, `midnight`, `datePassed`);
  - Task 3's `pasted`, `rush`, the `'open'` mode and the owner fields.
- Produces `pasteToCheckout(fields, { isOwner: boolean }) -> { channel: 'whatsapp', orderType: 'delivery'|'pickup', scheduledDate, scheduledTime: string|null, rush, senderName, senderPhone, receiverName, receiverPhone, address, cardMessage, occasion: string|null, items: [{ name, quantity, price }], notes: string, paymentMode: 'open'|'later'|'credit', advance: { amount, method: 'upi' }|null, paidInFull: boolean, vendorId, vendorRef }`.
- Mapping rules:
  - `plan 'cod'` on a delivery gives `'later'`; `plan 'cod'` on a pickup gives `'open'`; `'dues'` gives `'credit'`; `'open'` gives `'open'`.
  - When `fields.senderName` is empty, `senderName = customerHint`.
  - `notes` collects `fields.notes`, plus `'Any time before 5 PM'` when `timeGuessed`, plus `'Midnight — night of <D Mon>'` when `midnight`.
  - **Non-owner:**
    - `advance` and `paidInFull` are dropped, and `'Advance ₹X — taken by owner?'` or `'Paid in full — taken by owner?'` is added to `notes`;
    - `vendorId` is `null` and `vendorRef` is `''`.
- Navigation: PasteOrder → `navigation.navigate('POS', { screen: 'QuickCheckout', params: { prefillPaste, prefillPasteToken: Date.now() }, pop: true })`, the same call Order Requests uses.

- [ ] **Step 1: Write the failing tests**

```js
test('pasteToCheckout: E11 owner', () => {
  const v = p.pasteToCheckout(P(fixtures[10]), { isOwner: true });
  m(v, { channel: 'whatsapp', orderType: 'delivery', scheduledDate: '2026-12-10', scheduledTime: '09:00', senderName: 'Abcdddd',
    receiverName: 'Mrs Sarika', cardMessage: 'Happy birthday', occasion: 'birthday', paymentMode: 'credit', rush: true });
});
test('pasteToCheckout: E9 pickup with advance, staff', () => {
  const v = p.pasteToCheckout(P(fixtures[8]), { isOwner: false });
  m(v, { orderType: 'pickup', paymentMode: 'open', advance: null, vendorId: null });
  ok(v.notes.includes('Advance ₹100 — taken by owner?'));
});
test('pasteToCheckout: cod on pickup -> open; cod delivery -> later', () => {
  eq(p.pasteToCheckout(P('Self pick\nItem bunch\nCOD 500'), { isOwner: true }).paymentMode, 'open');
  eq(p.pasteToCheckout(P(fixtures[4]), { isOwner: true }).paymentMode, 'later');
});
test('pasteToCheckout: midnight note', () => {
  ok(p.pasteToCheckout(P('12th midnight\nItem bunch'), { isOwner: true }).notes.includes('Midnight — night of 11 Dec'));
});
```

Add to `server/scripts/verify-paste-order.js` one check: **"Quick Checkout pasted body saves sender, card message, rush, open balance and owner advance"**.
- It POSTs a `POST /api/sales` body shaped like Quick Checkout's:
  - `order_type: 'delivery'`, `channel: 'whatsapp'`;
  - `sender_name`, `sender_message`, `receiver_name`, `receiver_phone`, `delivery_address`;
  - `priority: 'rush'`, `balance_open: true`;
  - `owner_advance: { amount: 200, method: 'upi' }`, `payments: []`.
- It asserts:
  - the `sales` row has `sender_message`, `priority = 'rush'` and `balance_open = 1`;
  - one `payments` row with `outside_register = 1` and reference `'OWNER-ADVANCE'`;
  - no register write (`cash_registers.expected_cash` unchanged).

- [ ] **Step 2: Run to verify fail**

Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js`
Expected: the 4 new tests FAIL (`pasteToCheckout` is not a function). The server check needs the bench server and may already pass. Say so in the report.

- [ ] **Step 3: Implement**

- **`pasteToCheckout`:** as specified above.
- **The `prefillPaste` effect:**
  - Copies the `prefillRequest` effect's shape: token ref, `setParams` clear, online mode, the `handleNewSale` draft-first step.
  - Resets `sourceOrderRequestId`, the customer, the vendor, rush and the advance.
  - Sets `pasted = true`, `channelFromRequestRef.current = true`, the order type, date and time, and the payment mode.
  - **Sender** goes into the Customer / Sender fields (`customerName`, `customerPhone`, with `useCustomerAsSender` true).
  - **Receiver:** `senderSameAsReceiver = false`, then the receiver fields, `customerAddress`, `senderMessage = cardMessage`.
  - **Pickup:** the card message goes to the notes as `'Card message: …'`, as the request effect does.
  - **Occasion:** `{ occasion, occasion_label: '', occasion_yearly: false }` or `NO_OCCASION`.
  - **Items:** `{ ...blankLine(), name, quantity: String(q), price: price == null ? '' : String(price) }`.
  - **Photo:** `photoUri` becomes the first item's `image_url`, which the existing upload-on-place handles. Check that it is uploaded on Place Order as well as on draft save. If not, upload it there the same way.
  - **Owner fields:** advance, paid in full, vendor id and vendor ref.
- **`pasted` reset:** `pasted` goes back to false in `resetForm` and after a successful place.
- **Entry points:** the dashboard tile, the Orders hub row, the Inbox link and Log Order's Paste button still open `PasteOrder`; only its exit changes.

- [ ] **Step 4: Run to verify pass**

Run:
- `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-paste-order.js && NODE_PATH="$PWD/node_modules" node scripts/test-paste-checkout.js`
- `cd server && node scripts/verify-paste-order.js`, against the bench server on :3033 with `test-env.sh` sourced.

Expected: all PASS.

Then check on the bench web build (Expo on :8093, started without `CI=1`):
- paste all 12 samples, then Fill order, then check the Quick Checkout fields, then Place Order, as the bench owner and as manager 8117;
- one sample at 375 px width;
- a second paste over a half-typed order (Review Focus 3).

Record each sample's result in the report.

- [ ] **Step 5: Commit**

```bash
git add app/src/utils/pasteOrder.js app/scripts/test-paste-order.js app/src/screens/PasteOrderScreen.js app/src/screens/QuickCheckoutScreen.js server/scripts/verify-paste-order.js
git commit -m "feat(paste-order): Fill order opens Quick Checkout with sender, card message, occasion and items"
```

### Task 5: Watermark core — settings, logo upload, watermarked copies

**Files:**
- Modify: `server/utils/gallery-media.js` (new functions; `newTarget` gains an optional sub-folder).
- Modify: `server/config/database.js`:
  - `ensureColumn('gallery_media','wm_thumb_path','TEXT')`, `wm_display_path TEXT`, `wm_version TEXT`, `share_wm_version TEXT`;
  - seed settings `gallery_watermark_logo` `''` and `gallery_watermark_on` `'1'` beside `gallery_whatsapp_number` (~1923).
- Modify: `server/routes/gallery.js`:
  - `POST /api/gallery/watermark-logo` (owner; multer single `logo`; PNG/JPG ≤ 5 MB);
  - `DELETE /api/gallery/watermark-logo` (owner);
  - `GET /api/gallery/watermark-preview` (owner).
- Modify: `server/routes/settings.js`: `PUT` accepts `gallery_watermark_on` only as `'0'`/`'1'`; it is owner-only already.
- Test: `server/scripts/test-gallery-units.js` and `server/scripts/verify-gallery.js`.

**Interfaces:**
- Produces, in `gallery-media.js`:
  - `watermarkSettings(db) -> Promise<{ on: boolean, logoRel: string, shopName: string }>`;
  - `watermarkVersion(s) -> string`: the first 12 hex characters of sha1 of `` `${s.on?1:0}|${s.logoRel}|${s.shopName}|v1` ``;
  - `makeWatermarked(srcRel: string, s) -> Promise<string>`: writes a new JPEG under `gallery/wm/` with the same width and height as the source and returns its relative path. With `s.on` false it is a plain re-encode;
  - `ensureMediaWatermarks(db, mediaRow, s) -> Promise<{ wm_thumb_path, wm_display_path }|null>`:
    - builds or rebuilds when `wm_version !== watermarkVersion(s)`, from `thumb_path` and `display_path`, or from `poster_path` for videos;
    - stores the new paths and version with `UPDATE … WHERE id = ? AND wm_version IS DISTINCT FROM ?` (the loser of a race deletes its files);
    - deletes old files;
    - returns `null` when the source is missing or `sharp` throws, and never throws.
- Logo storage:
  - processed with sharp to at most 600 px on the long edge, kept as PNG with alpha, under `gallery/wm/` with a random name;
  - the old logo file is deleted on replace or remove.
- Text fallback: the shop name, drawn white with a dark outline, through an SVG `<pattern>` rotated −30°, opacity 0.13, each tile about ¼ of the short edge.
- Preview response: `{ success: true, url }`, a watermarked copy of the newest photo, or of a generated 800×600 grey sample when the gallery is empty. It is not cached.

- [ ] **Step 1: Write the failing tests**

In `test-gallery-units.js`:
- `makeWatermarked keeps size and changes pixels`: make a 640×480 solid image. The result has the same metadata width and height, and its raw buffer differs from the source.
- `watermarkVersion changes with logo, switch and shop name`: there are three distinct values, and identical input gives the same value.
- `off means plain copy`: with `on: false` the output size matches the source. The file lives under `wm/`.

In `verify-gallery.js`:
- `owner uploads, previews and removes a watermark logo`:
  - POST a small PNG gives 200, and the setting is a `wm/…png` path that exists on disk;
  - preview gives 200 with a url;
  - DELETE gives 200, the setting is `''` and the file is gone.
- `manager and counter staff cannot change the watermark`: logo POST/DELETE gives 403, and `PUT /settings {gallery_watermark_on:'0'}` as manager gives 403.
- `watermark switch accepts only 0 or 1`: `'yes'` gives 400.
- `a PDF or 6 MB file is refused with plain copy`: 400. The message names PNG or JPG and 5 MB.

- [ ] **Step 2: Run to verify fail**

Run: `cd server && node scripts/test-gallery-units.js`, then `node scripts/verify-gallery.js` against the bench server.
Expected: the new checks FAIL.

- [ ] **Step 3: Implement** the functions, columns, settings and routes listed above. Restart the bench server so `ensureColumn` runs.

- [ ] **Step 4: Run to verify pass**

Same commands. Expected: all PASS, including every earlier gallery check.

- [ ] **Step 5: Commit**

```bash
git add server/utils/gallery-media.js server/config/database.js server/routes/gallery.js server/routes/settings.js server/scripts/test-gallery-units.js server/scripts/verify-gallery.js
git commit -m "feat(gallery): watermark settings, logo upload and watermarked copies"
```

### Task 6: Serve only watermarked copies to customers

**Files:**
- Modify: `server/routes/gallery-public.js` (`mediaOut` and the design loop).
- Modify: `server/routes/gallery.js`:
  - `POST /share` (~825);
  - `MEDIA_PATHS` (~269), which gains `wm_thumb_path` and `wm_display_path`;
  - the upload route (~136), which makes copies best-effort after the response data is built;
  - a new `POST /api/gallery/customer-view` (roles: `GALLERY_SELL`).
- Test: `server/scripts/verify-gallery.js`.

**Interfaces:**
- Consumes: Task 5's `watermarkSettings`, `watermarkVersion`, `ensureMediaWatermarks` and `makeWatermarked`.
- Produces `POST /api/gallery/customer-view { design_ids: number[] (≤ 60) } -> { success, designs: [{ id, code, media: [{ kind, thumb_url, display_url, poster_url, video_url }] }] }`:
  - `thumb_url` and `display_url` are watermarked URLs; `poster_url` is the watermarked display copy of the poster; `video_url` is unchanged;
  - media whose copy fails are dropped, and a design with no media left is dropped.
- Public `GET /api/gallery-public/:token`:
  - same shape as today;
  - `thumb_url` and `display_url` from `wm_*` only; `poster_url` from `wm_display_path` for videos;
  - a design whose cover copy fails is left out.
- `POST /share`: the share copy is display → watermark → code stamp. `share_path` is rebuilt when `share_wm_version !== watermarkVersion(s)`, and the old file is deleted.
- Copies are built with at most 4 at once per request.

- [ ] **Step 1: Write the failing tests** (in `verify-gallery.js`)

- `public link returns no clean path`: for a link with 2 designs, no `thumb_url` / `display_url` / `poster_url` in the answer equals any `thumb_path` / `display_path` / `poster_path` / `hq_path` URL of those media in the DB, and every one contains `/wm/`.
- `public watermarked file matches size and differs`: fetch `display_url` and the clean display file from disk. Their width and height are equal and their bytes differ.
- `logo change rebuilds copies and deletes old ones`: record the paths, upload a new logo, then fetch the link again. The paths are new, and the old files no longer exist on disk.
- `switch off still serves wm/ copies`: `PUT gallery_watermark_on '0'`, fetch the link: the URLs contain `/wm/` and none equals a clean path.
- `broken source drops the design, never a clean URL`: point one design cover's `display_path` at a missing file (restore it after). That design's code is absent from the public answer.
- `share copy is watermarked and restamped after change`: `POST /share` returns a path; change the logo; share again and the path is different.
- `customer-view as counter staff gives watermarked urls`.
- `deleting media removes its wm files`.

- [ ] **Step 2: Run to verify fail**

Run: `cd server && node scripts/verify-gallery.js`
Expected: the new checks FAIL.

- [ ] **Step 3: Implement** the route changes above. The public route reads `watermarkSettings` once per request.

- [ ] **Step 4: Run to verify pass**

Run: `cd server && node scripts/verify-gallery.js && node scripts/test-gallery-units.js`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add server/routes/gallery-public.js server/routes/gallery.js server/scripts/verify-gallery.js
git commit -m "feat(gallery): customers only ever get watermarked pictures"
```

### Task 7: App — watermark settings and Show customer; docs

**Files:**
- Modify: `app/src/screens/GallerySettingsScreen.js`: a new "Watermark" section, owner only:
  - an on/off switch, saved with `api.updateSettings({ gallery_watermark_on })`;
  - "Upload logo" / "Change logo" / "Remove";
  - a preview image from `api.galleryWatermarkPreview()`;
  - hint copy `"No logo? Your shop name is used."`
- Modify: `app/src/screens/GalleryShowScreen.js`: on open, call `api.galleryCustomerView(designIds)` and show only those URLs. While it loads, show a spinner. On failure, show `"Couldn't load the pictures. Check the internet and try again."` with a Try again button, and never the clean files.
- Modify: `app/src/services/api.js`: add `galleryUploadWatermarkLogo(uri)`, `galleryRemoveWatermarkLogo()`, `galleryWatermarkPreview()` and `galleryCustomerView(designIds)`.
- Modify docs:
  - `CLAUDE.md`: add a roadmap continuation entry, with test counts and what was not checked;
  - `VPS_DEPLOYMENT_GUIDE.md` §12: the photo backup may exclude `gallery/wm/`, which can be rebuilt.

**Interfaces:**
- Consumes the Task 5/6 routes.

- [ ] **Step 1: Write the failing check.** `app/scripts/test-gallery-show.js` loads `GalleryShowScreen.js` through babel. It asserts the source has no reference to `display_url` / `thumb_url` taken from route params, only from the `galleryCustomerView` result (a string check on the transformed code, matching the existing app script style).
- [ ] **Step 2: Run to verify fail.** Run: `cd app && NODE_PATH="$PWD/node_modules" node scripts/test-gallery-show.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the screens, api functions and docs.
- [ ] **Step 4: Verify.**
  - The script passes.
  - Every touched file is babel-checked clean.
  - On the bench web build: the owner uploads a logo, the preview shows it, the link page shows watermarked pictures, and Show customer shows watermarked pictures. A counter-staff login sees no Watermark section.
  - Record what was seen in the report.
- [ ] **Step 5: Commit**

```bash
git add app/src/screens/GallerySettingsScreen.js app/src/screens/GalleryShowScreen.js app/src/services/api.js app/scripts/test-gallery-show.js CLAUDE.md VPS_DEPLOYMENT_GUIDE.md
git commit -m "feat(gallery): watermark logo setting and watermarked Show customer"
```
