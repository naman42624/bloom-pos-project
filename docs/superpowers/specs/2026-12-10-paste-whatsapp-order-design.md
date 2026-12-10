# Paste WhatsApp order + owner's order book — design

Date: 2026-12-10. Status: approved by the owner 2026-12-10.

## 1. Why

Most orders arrive as WhatsApp messages in loose, mixed Hindi/English formats. Today the owner retypes each one into Log Order, then forwards it to staff. That is slow and error-prone.

Many of these orders are also paid to the owner personally, not the shop:
- advances;
- vendor orders settled months later, sometimes in the next financial year.

There is no reliable way today to see which of those are still unpaid, or to give a vendor a statement.

## 2. Goals

1. **Paste the message, check it, create the order.** The app reads the pasted text and fills in Log Order. The owner fixes anything misread with a tap, not by retyping.
2. **The reader learns the shop's own words.** For example, "Location -" means Address. It improves without code changes.
3. **Payment follows only what the message says.** The order never gets cash-on-delivery or customer dues unless the message, or the person checking it, says so.
4. **An owner-only order book.** It shows orders paid, or still to be paid, to the owner directly. It is grouped by vendor or customer and works across years. It has statements and Mark paid.

## 3. Non-goals and anti-goals

**Non-goals for now:**
- Share-to-app from WhatsApp (step C, after the Android app ships).
- Reading text out of photos. A photo is attached to the order and its details are typed in.
- Sending anything to WhatsApp automatically.

**Anti-goals:** the feature is a failure if any of these happen, even if everything else works.
- **Customer data leaves the server.** No AI service and no outside API. Parsing happens on the phone or our own server only.
- **Staff learn about vendors.** Staff must not see a vendor name, a vendor's order number, the order book or statements, or anything that hints those exist.
- **Owner money reaches the register.** Money received by the owner must never touch the register or the cash count.
- **Normal Log Order changes.** Orders typed into Log Order by hand must behave exactly as they do today.

## 4. Approaches considered

**Who reads the message:**
- **Fixed rules plus learned words (picked).** Free and private. It is weaker on unlabeled lines, so a quick per-line relabel and learned words make up for it.
- **An outside AI service (rejected by the owner).** It would send customer data to a third party.
- **An AI model on our own server (rejected).** It would need a much bigger VPS, be slow, and be unreliable on Hinglish.

**Where the owner's money lives (my call):**
- **Chosen: build on the existing `sales` and `payments` tables.**
  - A payment received by the owner is a normal `payments` row with the existing `outside_register = 1`. That flag is already excluded from every register sum (`server/utils/register-close.js`) and is already used for hand bills paid to the owner.
  - The order book is a filtered, owner-only view of sales.
  - Why: one source of truth for "is this order paid", and staff screens show the right balance automatically.
- **Rejected: a separate owner ledger table.** It would duplicate amounts and drift from the real order.

**Entry (my call):** check the reading on a dedicated screen, then hand off to the existing Log Order pre-fill (`route.params.prefillRequest` / `prefillToken`, already used by Order Requests). This avoids a second order form.

## 5. The flow

### 5.1 Entry points
- **Log Order:** a "Paste WhatsApp order" button at the top. Every role that can use Log Order can use it.
- **Owner dashboard:** a "Paste WhatsApp order" tile.
- **Owner dashboard:** an "Order book" tile (section 7). It is the only door to the book.

### 5.2 Paste screen ("Paste WhatsApp order")
- **The box:** a large text box with a big **Paste** button that reads the clipboard. Long-press paste into the box also works.
- **Reading:** the text is read as soon as it arrives, with no extra "Read" tap.
- **Add photo:** optional. It attaches a reference photo, such as a photo-only pickup order, through the existing order attachment upload. The date and time are then typed on Log Order.
- **Line list:**
  - **What each line shows:** the original line plus a coloured label chip, such as When, Receiver, Phone, Address, Landmark, Card message, From, Item, Total, Advance, Collect on delivery, Payment pending, Customer name, Note or Ignore.
  - **Owner-only labels:** Vendor and Vendor order no. are offered only to the owner.
  - **Relabelling:** tapping a chip opens a short picker.
  - **Blocks:** a heading line such as "Message on card:", "Item", "Products-" or "Address" labels the lines below it until the next blank line or heading.
- **Summary card:** shown above the lines.
  - **What it shows:** When; Pickup or Delivery; Receiver; Items with price; the payment plan in one sentence. For example: "₹350 left — paid at the counter or to you".
  - **Missing items:** in amber, for example "No phone found — tap a line or add it on the next screen".
- **Primary action:** **Fill order →** opens Log Order pre-filled, with channel WhatsApp. Nothing is saved until Save on Log Order.

**Tap count (owner, a message that reads correctly):**
1. Dashboard tile.
2. Paste.
3. Fill order.
4. Save.

That is 4 taps, plus choosing the customer when one is needed (section 6.4). The old way was typing every field. A wrong label adds 2 taps (chip, then choice).

### 5.3 Reading rules (built in)
All of these are case-insensitive and allow extra spaces, dashes, colons and emoji.

- **When:**
  - "abhi bhejna hai", "abhi", "urgent" or "asap" mean today, as soon as possible, and set Rush.
  - "tomorrow", "kal" and "for tomorrow" mean tomorrow.
  - Dates are read in forms like "10th December", "10th dec", "10 Dec" and "10/12". The date is the next one coming, never a past one.
  - Times are read in forms like "10AM", "10 am", "10:30 AM" and "9 AM". A time can be on the same line as the date or the next line.
  - **No date at all:** today, by 5 PM.
- **Pickup or delivery:**
  - "self pick", "pick up", "pickup" and "payment on pick up" mean Pickup.
  - Any address or landmark means Delivery.
  - Otherwise the default is Delivery, shown in amber.
- **Phone:** 10 digits after removing spaces, dashes and a leading +91 or 0. This works whether the phone is labelled ("Mobile :", "Receiver number-") or on its own line.
- **Unlabelled receiver block:**
  - **Which lines:** the lines between the When lines and the first labelled section.
  - **Name:** a short line with no digits is the receiver's name.
  - **Phone:** read by the phone rule.
  - **Address:** the remaining lines, joined with ", ".
  - **A first line with a comma** ("receiver_name, addrees"): the text before the first comma is the name and the rest is the address.
- **Card message:** "message", "message on card", "printed message card".
  - It takes the following block, keeping emoji.
  - "From", "Sender" and "-name" lines inside or right after it are added as the sign-off.
- **Items:** "item", "items", "products".
  - It takes the following block. Without a heading, it is the remaining lines that mention flowers, bunch, arrangement, roses, cake, chocolate, balloon or a price.
  - The whole item text becomes **one custom item**, worded as written. The owner can split it on Log Order.
- **Prices:**
  - **Total:** "Total 1000/-" sets the order total and wins over everything else.
  - **Line prices:** "@500/-", "500/-", "Rs 500" and "₹500" are line prices.
  - **Price codes:** an UPPERCASE word of 2-5 letters, using only A-I and O, where A=1 … I=9 and O=0 (FEO = 650, AOOO = 1000, FOO = 600).
    - **Where codes are read:** only on Item lines.
    - **How codes are shown:** the decoded value always appears beside the line, so a misread is visible.
    - **Quantity × code (owner ruling, 2026-12-10):** a code is a per-piece price when its part starts with a quantity. The item text is split on commas, "and", "&" and new lines, and each part that starts with a number is multiplied. "8 dairy milk BO" = 8 × 20 = 160, and "3 fruit n nut EE" = 3 × 55 = 165.
    - **A part starting with words is not multiplied:** in "Standing bunch of red and pink flowers with 5 Dairy milk FEO", the code is that part's price (650), even if a number appears inside it.
    - **With no Total:** the item price is the sum of every part's value. The summary shows the sum and each part's working ("8 × 20 = 160") in amber, so the owner can correct it.
- **Stars:** one or more `*` on an item or the message sets Rush.
- **Payment phrases:**
  - **Advance:** "adv", "advance" + amount.
  - **Collect on delivery:** "payment on delivery" or "cod" + amount.
  - **Payment pending:** "payment pending" + an optional name + an amount. The name pre-fills the customer search.
  - **Collect at pickup:** "payment on pick up" + amount. This is the balance the counter collects; it is noted and checked against the balance.
- **Customer name:** a "Customer name" line, or a plain first line followed by "Delivery at …", is a customer hint only. It is never the receiver.
- **Notes:** any other line after the items goes to the order note. Examples are "Ready krke photo bhej dena pehle", "FR box se nikal ke lagani hai" and "With card of Mr X".

### 5.4 Learned words (step B)
- **Saving a word:** when the owner or a manager relabels a line that starts with a word or short phrase, the app offers "Always read *Location* as Address?". The same works for whole phrases such as "Self Pick" (meaning pickup) or "Abhi bhejna hai" (meaning ASAP).
- **Where words are stored:** on the server, in an additive table `paste_order_words (id, phrase, meaning, created_by, created_at)`.
- **Precedence:** learned words win over built-in words.
- **Editing:** Settings has a "WhatsApp order words" list for the owner and managers to add, edit or delete words. Built-in words show as fixed.
- **Staff relabels:** these apply to that message only, so one mistaken tap can't change the reading for everyone.
- **Vendor names** are matched from the owner-only vendor list, never from this table, so staff can't see them.

## 6. Payment on these orders

### 6.1 The balance choice
Log Order gets a new **"Rest of the payment"** choice, shown when the order isn't paid in full:

| Choice | Meaning | COD for rider | Customer dues | Register |
|---|---|---|---|---|
| **Counter or owner** (new) | Whoever is paid closes it | No | No | Only cash taken at the counter |
| **Rider collects on delivery** | Today's behaviour for delivery | Yes, the balance | As today | Rider's cash, as today |
| **Add to customer's dues** | Credit (`is_credit_sale`) | No | Yes | No |

- **Pasted orders** take the choice from the message:
  - "COD/Payment on delivery" means Rider collects. If the written amount differs from the balance, an amber warning shows.
  - "Payment pending" means Add to dues.
  - Otherwise, **Counter or owner**.
  - The owner can still change it.
- **Typed orders** default to exactly what Log Order does today, so the counter flow is unchanged.
- **Unpaid with nothing written:** the owner picks **Add to customer's dues**, which needs a confirmed customer (6.4).
- **Data:** additive `sales.balance_open INTEGER DEFAULT 0`. When it is 1, `POST /sales` skips the COD amount and skips adding to customer dues, and the balance is simply due.

### 6.2 Advance received by the owner
- **Owner pasting:** the advance is recorded as a payment with `outside_register = 1`, `received_by` = owner, and method UPI by default (Cash or UPI chip).
- **Effect:** it never needs or touches the register.
- **Server rule:** only the owner may create an `outside_register` payment through this path.
- **Someone else pasting:** the advance goes into the order note ("Advance ₹100 — taken by owner?") and the order is flagged for the owner's book to confirm.

### 6.3 At pickup or delivery for "Counter or owner" orders
- **Delivery:** the rider is not asked to collect, and the delivery completes as paid-elsewhere.
- **Pickup with a balance still due** shows two buttons:
  - **Collect ₹X:** the normal payment, with cash going to the register.
  - **Customer says they paid the owner:** hands the order over without money. It stamps additive `sales.owner_paid_claim_at` / `owner_paid_claim_by`, and the order appears in the owner's book under **Check**.
- **Already marked paid by the owner:** no balance shows and nothing is asked.
- **Server rule:** the pickup-completion guard must allow handover with a balance due only for `balance_open = 1` orders, and only via that claim.

### 6.4 Confirming the customer
- **Add to dues** cannot be saved without a picked customer. The card shows the name, phone and current dues.
- A name from the message pre-fills the search.
- **Several matches** are shown as a list to pick from.
- **No match:** "Add new customer" is offered with the name pre-filled.
- **Other plans:** the customer is not required, as today.

## 7. Owner's order book (owner only)

**Which orders are in it** — any order with any of these:
- a vendor;
- an advance received by the owner;
- `balance_open = 1`;
- a pickup claim.

**Screen:**
- **Tabs:** Not paid · Check · Paid.
- **Grouping:** by vendor, then direct customers.
- **Totals:** each group shows its total due.
- **Filters:** date range, financial year (April-March, default current) and search.
- **Each row:** date, our order no., the vendor's order no., items in short, total, received by owner, received by shop, and left.

**Mark paid:**
- **Where:** on one order, or from select mode on a vendor group.
- **What it records:** one `outside_register` payment per order for what's left, `received_by` = owner. The date defaults to today and can be changed.
- **Confirm:** "Mark 7 orders paid, ₹12,400?"
- **Undo:** possible from the order, which deletes that owner payment only.

**Check tab:** the order has a pickup claim and is still not paid.
- **Confirm paid** records the payment.
- **Not paid** clears the claim, and the balance stays due.

**Statement:**
- **Scope:** pick a vendor or customer and a date range.
- **Content:** a list of orders (date, their no., items, amount, paid, left) with totals.
- **Output:** **Print / Save PDF** through the existing print path, plus **Copy summary** as WhatsApp-ready text.

**Vendors:**
- **Storage:** an additive owner-only table `vendors (id, name, phone, note, is_active)`, plus additive `sales.vendor_id` and `sales.vendor_order_ref`.
- **Old orders:** the existing `sales.vendor_name` text stays, and old orders with only a name are grouped by name.
- **Log Order:** the Vendor field becomes a picker from this list ("+ New vendor" inline), plus "Their order no.". **Owner only:** managers no longer see the Vendor field. That is a deliberate change.

## 8. Visibility rules (server-enforced)
- **Owner only, server-side:** vendor, vendor_id, vendor_order_ref, the vendors list, the order book, statements and pickup claims.
  - **Responses:** these are stripped from every non-owner response, including order lists, details, audit logs and print data. This is the same pattern as today's `vendor_name` stripping.
  - **Routes:** all of them `authorize('owner')`.
- **What staff see:** a balance due or Paid, as today. A payment received by the owner shows to staff as "Paid", with no "owner" or "vendor" wording.
- **Helpers:** helpers get none of the new routes (`HELPER_ROUTES` unchanged).

## 9. Data changes (all additive)
- **New `sales` columns:**
  - `balance_open INTEGER DEFAULT 0`
  - `vendor_id INTEGER REFERENCES vendors(id)`
  - `vendor_order_ref VARCHAR(80)`
  - `owner_paid_claim_at TIMESTAMP`
  - `owner_paid_claim_by INTEGER REFERENCES users(id)`
- **New tables:** `vendors` and `paste_order_words`.
- **Existing columns reused:** `payments.outside_register` and `payments.received_by`.

## 10. Build steps
1. **Paste and pay:**
   - the paste screen, reading rules and learned words;
   - the balance choice, owner advance, vendor picker and vendor order no.;
   - the pickup "paid the owner" button;
   - the dashboard tile.
2. **Order book:** the book, Mark paid, the Check tab and statements.

## 11. Review focus (what would bite in real use)
1. **A price code misread from a normal word** (for example "BE", "HI", "ACE"). Only Item lines are read, the decoded value is shown, and only uppercase counts.
2. **A date in the past** ("10th Dec" read on 11 Dec) must roll to next year, and "tomorrow" late at night uses shop-local time.
3. **Owner money touching the register.** Every new payment path needs a register-sum test.
4. **A non-owner response leaking vendor data,** including lists, details, audit logs and print data.
5. **Pasting the same message twice** creates two orders. *My call:* warn ("An order for this phone and date was made 3 min ago — open it?") but allow it, matching the existing duplicate-approve stance.

## 12. Left to the builder
- Whether parsing code lives in `app/src/utils/` (my preference: a pure JS module with unit tests) or is shared with the server.
- Exact chip colours and picker layout (per the app-ui-quality skill).
- How the pickup claim plugs into the existing pickup screens (Sale Details inline action and the pickup list).
