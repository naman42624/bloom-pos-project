# WhatsApp paste v2 and gallery watermark — design

Date: 2026-12-11. Follows `2026-12-10-paste-whatsapp-order-design.md` (PR #69, merged) and `2026-12-06-photo-gallery-design.md`.

## 1. Why

**Part 1.** The owner tried PR #69 at the counter and found that pasted orders lose details:
- the card message and the sender ("From") end up in a note or are lost;
- prices come in wrong or at ₹0 and can't be fixed on Log Order;
- dates, times and addresses are wrong ("morning" ignored, midnight not read, a past date jumps a year).

The root cause is that paste fills **Log Order**. Log Order is an older form with no card message, sender or sender address boxes and no item price editing, and nothing else in the app opens it. Staff take phone and online orders in **Quick Checkout → Phone & online**, which has all of those fields. Order Requests already fill that form (`prefillRequest`).

**Part 2.** Gallery photos reach customers through shared images, the public link page and Show customer. Today only the design code is stamped on shared images, and the link page serves the clean photo files, so anyone can save and reuse them. The owner wants a watermark on everything customers see, to prevent plagiarism.

## 2. Decisions (owner, 2026-12-11)
- A pasted order fills **Quick Checkout's Phone & online mode**, not Log Order.
- The watermark is a **faint diagonal pattern repeated across the whole photo**.
- It appears on **everything customers see**: shared images, the link page (thumbnails and full size) and Show customer. Staff browsing inside the app see clean photos, and the originals on the server stay clean.
- The owner can **upload a watermark logo**. Without one, the shop name is used as text.
- The reader learns **more common WhatsApp phrases** (§4.3).
- Problems the owner reported: card message lost, sender lost, price or item wrong, date/time/address wrong ("morning was time but not counted, it means before 12 noon, and midnight is also time").

## 3. Anti-goals
- Owner money reaching the register, or vendor/owner details reaching staff. Every rule from PR #69 stays.
- Typed (not pasted) Quick Checkout orders changing in any way.
- Customer data sent to any outside service. The reader stays rules-only, on the device and server.
- A watermark that can be removed by opening a URL found in the link page. The public API never returns a clean file.

## 4. Part 1 — WhatsApp paste v2

### 4.1 Hand-off to Quick Checkout
- **Fill order** opens Quick Checkout in Phone & online mode with a new `prefillPaste` param (plus a token), the same way `prefillRequest` works. It fills:
  - channel WhatsApp;
  - order type: delivery, or pickup;
  - date and time;
  - sender name, phone and address, from "From" / "Sender";
  - receiver name and phone;
  - delivery address (with the landmark);
  - card message → "Message / Card Text";
  - occasion, when one is read;
  - items as editable lines;
  - notes → order notes;
  - rush;
  - payment plan;
  - the owner's advance and vendor;
  - the photo, as a reference attachment.
- **The paste screen stays as it is** (check card plus labelled lines). Only the target changes. Every entry point (dashboard tile, Orders tab row, Inbox link, Log Order's top button) opens it.
- **Ported into Quick Checkout from PR #69's Log Order**, shown only in Phone & online mode, with the same rules and copy:
  - "Rest of the payment": Counter or owner / Rider collects on delivery / Add to customer's dues. Typed orders start with nothing picked and send today's exact body.
  - "Advance you received" (owner only, Cash/UPI, outside the register, `owner_advance`).
  - Vendor picker and "Their order no." (owner only).
  - The dues block: pick or add the customer first.
  - The non-owner advance note: "Advance ₹X — taken by owner?".
- **Log Order** keeps its PR #69 pre-fill so nothing breaks, but no paste path opens it any more.

### 4.2 Reader fixes (from the 12 sample messages and the owner's report)
- **Sender.** "From - X", "From" plus the next line, "Sender: X", and "-X 🫶" lines become the sender name. A phone on a sender line becomes the sender phone. These no longer go into the card message. Several senders join with ", ".
- **Time words.** All mean "by" this time:

  | Word | By |
  |---|---|
  | morning, subah | 12:00 |
  | afternoon, dopahar | 16:00 |
  | evening, shaam | 20:00 |
  | night, raat | 22:00 |

  - "before 12" and "till 5" (with am/pm when given) give that time.
  - Ranges ("6-7", "4 to 5 pm", "10-11 am") give the later time.
  - Midnight: see the next point.
  - These words work on their own line or after a date ("kal shaam 6 baje" → tomorrow 18:00; "tomorrow afternoon").
- **Midnight. (Call, flagged for the owner.)** "Midnight", "12 baje raat" or "raat 12" on a date D means a delivery at **23:59 on the night before D**, and the order is marked rush. So "12th midnight" is 11 Dec, 23:59. With no date it means tonight, 23:59. The check card says "Midnight — night of 11 Dec" so the owner can change it.
- **Past dates.** A date up to 31 days in the past keeps this year and shows the warning "This date has already passed — check it". Older dates roll to next year, as before.
- **Item names.** Price codes (A–I/O words read as a price), "@500/-" and trailing "/-" amounts are removed from the item name. The amount stays in the price. This keeps the owner's private codes off slips and bills.
- **Several priced items.** When a comma or line list has a price on every part, each part becomes its own line with its own quantity and unit price. Otherwise it stays one line at the total, as today.
- **Placeholder lines.** A heading with no value ("Receiver name", "Address", "Customer name" with nothing after) is a placeholder. It is labelled with its heading but never used as a value.
- **"Midnight delivery" and "evening 6-7"** are no longer read as a name or an address. When-words win over the receiver/address guesses.

### 4.3 More built-in phrases
Matching ignores case. Owner-taught words still win over built-in ones.

| Meaning | Phrases |
|---|---|
| ASAP / rush | abhi, abhi bhejna, turant, jaldi, urgent, asap, immediately, right now, fast, jitna jaldi ho sake |
| When | aaj, today, kal, tomorrow, parso, day after tomorrow, tonight, aaj raat; weekday names (next occurrence); time words from §4.2 |
| Pickup | self pick, self pickup, pick up, pickup, khud le jayenge, shop se le lenge, collect, takeaway |
| Receiver | receiver, recipient, deliver to, to, for, name, naam, rcvr |
| Phone | mob, mobile, ph, phone, contact, cont, no., number, whatsapp |
| Address | address, add, addr, location, loc, pata, deliver at, delivery at |
| Landmark | landmark, near, opp, opposite, behind, nearby |
| Card message | message, msg, card, card message, message on card, note on card, likhna hai, wish, wishes |
| Sender | from, sender, regards, by, bhejne wala |
| Advance | adv, advance, advance paid, booking amount, token |
| Paid in full | paid, full paid, payment done, paid online, gpay done, paytm done, phonepe done, upi done |
| COD | cod, cash on delivery, payment on delivery, pay on delivery, delivery pe payment, collect cash |
| Credit / pending | payment pending, pending, udhaar, baad mein dega, later payment, credit |
| Balance at pickup | payment on pick up, balance, baaki, remaining |
| Occasion | birthday/bday/hbd, anniversary, valentine, mother's day, father's day, wedding/shaadi, engagement/sagai, get well, congratulations/congrats, sympathy/condolence/funeral/shraddhanjali, new born/baby, house warming/griha pravesh |
| Note | note, instructions, ready krke photo bhej dena, photo bhejna, call before, call karke, surprise, don't call, ring mat karna |

- **Paid in full.** When the owner pastes, this records the order total as the owner's advance (owner money, outside the register). When staff paste, it goes into the note as "Paid in full — taken by owner?", following ruling 9 of the earlier run.
- **Occasion** fills Quick Checkout's occasion chip. Unknown occasions are left empty.
- **Notes** like "call before" and "surprise" go into the order notes.

### 4.4 Tests
- `app/scripts/test-paste-order.js` gets the owner's 12 samples re-checked field by field (sender, card message, time, item names), every time phrase above, the midnight and past-date rules, and the phrase table.
- A pure `pasteToCheckout(fields)` mapping is tested directly.
- A typed Quick Checkout order sends the same body as before; this is a permanent test, not a scratch script.
- On screen: all 12 samples through paste and Quick Checkout to Save, as owner and as manager, plus 375 px.

## 5. Part 2 — Gallery watermark

### 5.1 Settings
- Gallery Settings (owner only) gets:
  - **"Watermark logo"**: upload a PNG/JPG, see a preview, Remove;
  - a **"Watermark"** on/off switch, on by default.
- The logo is stored like other uploads, with a random file name. New setting keys: `gallery_watermark_logo`, `gallery_watermark_on`.
- With no logo, the shop name (`shop_name` setting) is drawn as text.

### 5.2 How it looks
- The logo, or the shop name, is tiled diagonally (about −30°) across the whole photo at about 12–15% opacity. Tiles are sized to about a quarter of the photo's short edge.
- On shared images the design code stays in the bottom-right corner, as today, drawn above the watermark.

### 5.3 Where
- **Watermarked copies** are made on the server for each photo (thumbnail and display size) with `sharp`, and cached on disk under random names. They are made lazily on first request, or in a backfill.
- **Rebuilds:** changing the logo, the switch or the shop name bumps a watermark version. Copies with an old version are rebuilt on next use, and the old files are deleted.
- **Public link page API** (`/api/gallery-public/:token`) returns **only** watermarked thumbnail and display URLs. It never returns a clean file path.
- **Show customer** (staff app) uses the watermarked copies.
- **Share copies:** display, then watermark, then code stamp.
- **Video:** not watermarked in this round. The poster frame on the link page is watermarked. The video file itself is shared as today, with the code in the share text. This is a known gap, named here.
- **Staff browsing** inside the app keeps the clean thumbnail and display files.
- **Deleting a photo** also deletes its watermarked copies. Backup can skip them, because they can be rebuilt.

### 5.4 Tests
- `verify-gallery.js` and unit tests check:
  - the public API returns no clean path;
  - the watermarked file differs from the clean one and is the same size;
  - a logo change rebuilds the copies;
  - turning the switch off serves plain copies (still not the originals' paths);
  - a non-owner can't change the logo.
- On screen: the link page and Show customer.

## 6. Left to the builder
- Exact tile spacing, font and opacity, within §5.2.
- Whether the copies are made lazily or in a one-off backfill.
- How to share the "Rest of the payment" UI between Log Order and Quick Checkout: a shared component is preferred.
