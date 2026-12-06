# Customer history from old slips, and occasion reminders — design

Date: 2026-12-06 · Status: draft for owner approval
Mockups: `.superpowers/brainstorm/54562-1796554247/content/customer-dashboards.html`, `add-old-slips.html`

This is part 1 of 2. Part 2, the photo gallery, gets its own design doc.

## 1. Why

The shop has years of paper delivery slips and a few Excel sheets. Each one records some of these: receiver name, receiver address, receiver phone, card message, sender name, sender phone, occasion and date. Any field may be missing. Today none of it is in the app.

The owner wants three things from that data:
- one customer database they can search;
- analysis: who the regulars are, which months are busy, who has stopped ordering;
- reminders that bring customers back, for example messaging the sender before the anniversary of last year's birthday order, and wishing the receiver too.

The old slips are **not sales**. They must never appear in money, register, staff-sales or dues figures.

## 2. Goals

- Enter old slips quickly by hand, and import them from `.xlsx`/`.csv`.
- Merge them into the **live** customer list, which is the `users` table with `role='customer'`, matched by phone. The people on old slips then come up at the counter, and old slips show on their profile.
- Handle the case of one phone number with several names, both on import and on new sales.
- A Reminders list for the sender and, where there's a phone, the receiver. Each reminder has a pre-written WhatsApp message and a way to record what happened.
- An Insights screen.
- Live orders start recording an occasion (optional chips on Log Order), so future orders also feed the reminders.

## 3. Non-goals and anti-goals

- **Non-goals:**
  - Automatic WhatsApp sending or the WhatsApp Business API. Messages open in WhatsApp and a person presses Send, as the dues reminders do today.
  - SMS or push notifications.
  - Marketing campaigns or bulk sending.
  - Editing the dead `customers` table.
- **Anti-goals:** the feature fails, even if it technically works, if any of these happens:
  - an old slip changes any sales, register, dues or staff figure;
  - an import silently renames a live customer;
  - an import silently merges two different people;
  - a bad import cannot be undone;
  - typing a stack of slips is slow.

## 4. Constraints

- `CLAUDE.md` applies, together with the `db-migration-safety` skill:
  - schema changes are additive only, in `database.js` with `ensureColumn` / `CREATE TABLE IF NOT EXISTS`;
  - use the async `pg` layer in new code;
  - follow the `staff-ux-checklist` skill for the Log Order change and the `app-ui-quality` skill for the screens.
- **Phone matching (builder-check call):** `normalizePhone` in `sales.js` only trims spaces, and slips will carry `+91 98…`, `098…`, `91-98…` and similar. So add a shared `phoneKey()`:
  - keep digits only;
  - if the result has more than 10 digits and starts with `91` or `0`, keep the last 10.

  Match a slip to a customer by `phoneKey(slip) = phoneKey(users.phone)`. New customers created from slips store the bare 10-digit form, which is what live sales store. Live checkout matching is **not** changed in this pass. Existing customers whose stored phones already differ only in format are listed for the owner in Needs review ("possible same person") and never merged automatically.
- **Staff phones (call):** a slip never links to a non-customer account. If a slip phone matches staff, the slip is stored unlinked with the note "number belongs to a staff account".
- Dates are shop-local.

## 5. Approaches considered

| | Approach | Verdict |
|---|---|---|
| **A** | Old slips in their own table, linked to sender/receiver customers. Reminders, timeline and insights read slips and sales side by side. | **Chosen by owner.** Keeps fake money out of every existing report, and makes undo-by-import possible. |
| B | Old slips stored as `sales` rows marked historical. | Rejected. Every report, register, staff-sales and dues query would have to exclude them, and one miss puts fake money in real figures. |
| C | Save only birthdays and anniversaries on the customer and drop the slips. | Rejected. Loses messages, receivers, addresses and history, so the profile timeline and insights couldn't exist. |

Also chosen by the owner: optional **occasion chips on Log Order**.

## 6. Identity rules (decided with owner)

1. **One normalised phone number = one customer.** This is the existing `users` row (`role='customer'`) or a new one, created the same way `resolveOrCreateCustomer` does today (random password, no login).
2. **Every slip keeps the names exactly as written.** A slip never overwrites the profile name.
3. **Main name and "Also called".**
   - The profile name is the main name.
   - Every other name seen on slips or sales for that number is listed as "Also called", with a count. The list is computed from slips and sales and is not stored.
   - The owner can switch the main name to any of them.
4. **Name clash.** When the name on an imported or typed slip differs from the main name, the slip goes to **Needs review** with three choices:
   - same person, keep the main name;
   - same person, rename to the slip's name;
   - shared/family phone.

   "Different" means different after trimming, lower-casing, collapsing spaces and dropping honorifics (Mr/Mrs/Ms/Dr/ji). The main name being a prefix of the slip's name, or the other way round, also counts as the same. So "Rahul" and "Rahul Sharma" don't create a clash.
5. **Shared phone.** An additive `users.is_shared_phone` flag. A number with the flag never raises a clash and never gets renamed. Each slip's own name stays on the slip, and reminders use the slip's name.
6. **New sale with an existing number but a different name.** The sale goes through unchanged, as today. The name joins "Also called" automatically, because the list is computed. Log Order and Quick Checkout show a small "Saved as ___" line under the name field when the typed name differs from the matched customer's name. It never blocks the sale.
7. **No phone.** The slip is stored **unlinked**, with no customer. It can still be searched by name, address and message. Possible matches are suggested from the same receiver or sender name plus the same address text, and the owner links one with a single tap. Linking re-runs rule 4.
8. **Bad phone numbers:**
   - Several numbers in one cell: use the first and keep the rest in the slip's note.
   - Landline or short numbers: stored as typed, and they still match exactly.
   - Unparseable text: treated as no phone, with the raw text kept on the slip.

## 7. Addresses

These follow today's rule in `POST /sales` (`saveCustomerAddress`):
- the delivery address is saved to the **receiver's** customer when the receiver has a phone;
- it is saved to the sender's when the sender is also the receiver.

Every slip also keeps its own address text. The sender's profile shows **Sent to**, built from their slips and sales: each receiver with name, relation, phone if any, address and count. That list covers receivers who have no phone. A receiver's profile shows **Received from**.

## 8. Reminders (decided with owner)

- **What makes a reminder:** a slip, or a sale with `occasion` set, that has a date and a *yearly* occasion: Birthday, Anniversary, or Other marked yearly.
  - Identity: sender + receiver (customer id, or normalised name when there's no receiver phone) + occasion + day/month.
  - Repeats across years collapse into one reminder, shown as "sent roses on 11 Dec 2024 and 2023".
  - The slip date is assumed to be close to the occasion.
- **Festival occasions** (Valentine's, Mother's Day, Karwa Chauth, Rakhi, Diwali, New Year):
  - a reminder per customer who ordered for that festival, shown before that festival's date this year;
  - the date comes from an owner-editable festival-date list in Settings, because Karwa Chauth, Rakhi and Diwali move every year;
  - fixed-date festivals are seeded.
- **One-off occasions** (Sympathy, Get well, Congratulations, New baby, Other not yearly) make no reminder.
- **Lead time:** a reminder shows from 5 days before. That is an owner setting, default 5.
- **Who to message:**
  - **sender** (primary, green button), with a pre-written message;
  - **receiver**, shown as "Wish ___" only when the receiver has a phone.
  - Both open `wa.me` with the text pre-filled.
  - The two message templates are owner-editable in Settings, using placeholders such as `{sender}`, `{receiver}`, `{occasion}`, `{date}` and `{relation}`.
- **Actions per reminder per year:** Messaged sender, Wished receiver, Ordered, Skip this year, Never remind. These are stored with who and when.
  - A card leaves the list once Ordered, Skip or Never is set, or once both sender and receiver are done.
  - "Ordered" can be set by hand. It is also set automatically when that sender places a sale within the lead-time window.
- **What counts as an order by a customer (call):**
  - every old slip where they are the sender;
  - every sale that is not cancelled or undone where they are `sender_customer_id`, or `customer_id` when `sender_customer_id` is NULL.

  Close top-ups, and quick sales with no customer, never count. The same rule feeds Ordered auto-detection, Gone quiet, the stats and Sent to.
- **Gone quiet:** customers with at least 2 orders (slips + sales) whose last order is more than N months ago (owner setting, default 6). Sorted by number of orders, with a WhatsApp button using its own template.

## 9. Screens

The owner and managers reach these from one **Customers** tile on the Hub. **(Call.)** The "Customers" tab *is* the existing `CustomersScreen`, extended with the new search, filters and Needs review. It is not a second list, so dues, Collect, New Customer and credit records all stay. Counter staff keep their existing path to the same screen, without the other three tabs. Its tabs are Reminders · Customers · Insights · Add slips. See the mockups.

1. **Reminders**
   - Groups: Today / This week / Later this month.
   - Filter chips: 7 days, 30 days, Gone quiet.
2. **Customers**
   - One search box covering name, any "also called" name, phone, address and card message.
   - Filters: occasion, month, last order (active / gone quiet / never in app), and Needs review.
   - Sorts: most orders, last order, name.
   - Unlinked slips appear as their own rows.
3. **Profile**
   - This extends the existing `CustomerDetailScreen`, not a new screen.
   - Header: main name, "Also called", and the shared-phone flag.
   - Stats: orders (slips + sales), spent (sales plus any slip amounts, labelled), and last order.
   - Sections: Occasions to remember, Sent to / Received from, and one History timeline with "Old slip" / "App order" labels.
   - Counter staff, who already reach this screen, see the same profile (old slips included, so they help at the counter) but not the hub.
4. **Insights**
   - totals (people, came back = 2+ orders, gone quiet);
   - occasions by month;
   - occasion mix;
   - best customers;
   - reminder results (messaged → ordered within 14 days, last 90 days).
5. **Add slips → Type a slip**
   - Order of fields: sender phone (live match), sender name, receiver name, receiver phone (live match), address, relation chips, occasion chips, date (with **Year unknown** and **No date**), card message, item/amount (optional free text plus an optional number).
   - **Save & next** keeps the date and occasion and clears the rest.
   - Shows a running count for today.
   - A duplicate warning appears for the same sender + receiver + date.
6. **Add slips → Import Excel**
   - Upload, then **match columns**:
     - auto-guessed, with sample values;
     - saved per header set, so the same layout is remembered;
     - any column can be skipped.
   - Choose **day-first / month-first** for ambiguous dates. Excel serial dates and real date cells are read as-is.
   - A missing occasion is guessed from keywords in the message (bday, birthday, anniversary, valentine, rip, condolence…) and marked "guessed".
   - **Check rows** shows the counts. Nothing is saved before **Import**:
     - ready
     - matches existing customer
     - name clash (needs review)
     - no phone (unlinked)
     - already imported (skipped)
     - unreadable (listed with row number and reason)
   - **Import** saves everything except clashes, which wait in Needs review.

## 10. Import safety and undo

- Every slip carries `import_batch_id`, NULL for typed slips. A batch records file name, row counts, who imported it, the column mapping, and every customer it **created** or **renamed** (with the old name).
- **Undo batch** is available for 30 days, owner only. It:
  - deletes the batch's slips;
  - restores renamed names;
  - deletes customers the batch created, but only if they have no sales, no other slips, no credits and no addresses added outside the batch;
  - leaves everything else in place and says so.
- **Duplicate detection:** a row is "already imported" when a slip already exists with the same normalised sender phone (or sender name when there's no phone), receiver name, date and message.
- **Review actions belong to their batch (call).** Resolving a clash records the slip's `import_batch_id` on the rename or link. So do linking an unlinked slip and creating a customer while reviewing. Undo reverses all of it. Typed slips have no batch, so their renames are ordinary edits.
- Maximum file size: 5 MB / 10,000 rows. Larger files are refused with a plain message ("Split the file into smaller parts").

## 11. Data (additive only)

- `customer_slips`:
  - links: `sender_customer_id`, `receiver_customer_id` (nullable FK to users);
  - the names as written: `sender_name`, `sender_phone_raw`, `receiver_name`, `receiver_phone_raw`;
  - `relation`, `address`;
  - occasion fields: `occasion` (key), `occasion_guessed`, `occasion_yearly`;
  - date fields: `slip_date` (DATE, nullable), `year_unknown`;
  - `card_message`, `items_text`, `amount` (nullable, never summed into sales);
  - `note`, `import_batch_id`, `review_status` (`ok` / `name_clash` / `unlinked`), `created_by`, `created_at`;
  - indexes on both customer ids, `slip_date`, `import_batch_id`, and a trigram or ILIKE-friendly approach for search (builder's call).
- `customer_slip_imports`: batch metadata, mapping JSON, created/renamed customer list, `undone_at`.
- `customer_reminder_actions`: `reminder_key`, `year`, `action`, `target` (sender / receiver), `user_id`, `created_at`.
- `users.is_shared_phone INTEGER DEFAULT 0`.
- `sales.occasion VARCHAR(40)` (nullable), also used by reminders.
- Settings keys:
  - `reminder_lead_days` (5)
  - `gone_quiet_months` (6)
  - `reminder_template_sender`
  - `reminder_template_receiver`
  - `reminder_template_quiet`
  - `festival_dates` (JSON per year)
- The existing `users.birthday/anniversary` and the `upcoming-dates` route stay. Reminders should include them too, since they are dates the owner typed on purpose. The `special_dates` table's FK points at the dead `customers` table, so the builder must check it before reading from it.

## 12. Log Order occasion chips

- An optional row of chips on Log Order: Birthday · Anniversary · Valentine's · Mother's Day · Sympathy · **More…** **(Call.)** "More…" opens the same full occasion list the slip form uses, including the festivals. "Other" gets an "Every year" switch, so new orders can create every kind of reminder that slips can.
- No default. The last choice is **not** remembered, because that would mislabel orders.
- Not required, and adds no extra tap when skipped.
- Saved to `sales.occasion`.
- The approved order-request prefill leaves it empty.
- Quick Checkout is unchanged in this pass.

## 13. Permissions

- **Hub (all four tabs), add/import, review, undo-batch, settings:**
  - owner and manager;
  - undo-batch and settings are owner only.
- **Profile sections:** readable by every role that can already open `CustomerDetailScreen`.
- **Card messages:** shown on the profile to those same roles (judged useful at the counter).

## 14. Left to the builder

- search implementation;
- exact Insights chart forms (follow the `dataviz` skill);
- Excel library choice (a maintained one with no open advisories, server-side parse);
- keyword list for occasion guessing;
- the honorific list;
- pagination sizes;
- how the "Ordered" auto-detection runs (on read is fine).
