# Faster slip typing — design (short)

Approved by the owner 2026-12-26 ("yes proceed" to the proposed design).

## Intent
Customers → Add slips → **Type a slip** (`app/src/components/customers/SlipForm.js`) is used to type stacks of old paper slips so customer history and reminders are complete. Typing is slow: the address is always blank, the date is typed by hand, and nothing the shop already knows is offered back. Goal: fewer keystrokes per slip with the same save rules.

## Goals
1. **Address suggestions**
   - When the receiver phone matches a customer (or, with no receiver phone, the sender), their saved addresses show as tap-to-fill buttons above the Address box, newest first, at most 4.
   - While typing in Address (3+ characters), up to 5 matching addresses from the shop's records show under the box; a tap fills it.
2. **Sender match does more**
   - A matched name fills the empty name box by itself (still editable; a typed name is never overwritten).
   - If the sender has an earlier slip, a "Same as last time: <receiver> (<relation>), <short address>" button fills receiver name, receiver phone, relation and address in one tap.
3. **Date**
   - Keep the typed box (same formats as today).
   - Add a calendar button: browser date picker on web, the native date dialog on phones.
   - Add "− 1 day" / "+ 1 day" buttons that move the date in the box.
   - "Year unknown" and "No date" stay as they are.
4. **Typing flow**
   - Enter / Next moves to the next box.
   - Items and Card message offer the shop's most common recent entries as tap buttons (at most 5 each).
   - A "Swap sender ↔ receiver" link swaps the two phones and names (and their match state).

## Non-goals / anti-goals
- No change to how a slip is saved, the duplicate check, name-clash review, or what "Save & next slip" carries over (date and occasion).
- No change to the Excel import.
- No schema change. A wrong or surprising auto-fill must never overwrite something already typed.

## Constraints
- Slip routes are owner/manager only (`server/routes/customer-history.js` `router.use(authorize('owner', 'manager'))`). The new reads live behind the same guard.
- Addresses come from `customer_addresses` (slips and orders both save there) and `customer_slips.address`.
- Use the async pg layer. Additive response fields only (`phone-match` gains fields; old app keeps working).
- Staff UX: big targets, plain words. Suggestions are optional taps, never required.

## Approaches
- **A (chosen): server-backed suggestions.** Extend `GET /customer-history/phone-match` with `addresses` and `last_slip`, and add `GET /customer-history/address-suggest?q=` and `GET /customer-history/slip-recents`. Suggestions are useful from the first slip, because they include imported and order data.
- B: device-only memory (AsyncStorage of what this device typed). No server work, but empty on a new device and blind to the history already imported. Rejected.
- C: one combined "slip context" call per keystroke. Fewer routes, but the typeahead would be tied to phone matching. Rejected.

## Left to the builder
Exact layout of the chips, the debounce timing for typeahead (about 250 ms), and how long address chip text gets before it is cut (one line, with the full text on tap-fill).
