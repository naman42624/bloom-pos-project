# Stock by variant — design (sub-project 8, part 1)

Date: 2026-12-30. Status: draft, waiting for the owner's approval.
Background: owner decisions of 2026-12-26 (inventory is not kept in the app yet; skip-stock and skip-assignment are deliberate; nothing may depend on stock being right) and the stock/purchasing issues in `docs/audit/2026-12-22-flow-analysis/REGISTER.md`.

## 1. Why

The owner cannot see what is in the shop. Teddies come in designs, colours and sizes; wrapping sheets come in many designs; flowers come in colours and qualities; vases in kinds. Today a material has a name and one number, so "Red Roses" and "Color Rose" are separate materials with colour in the name, and nothing knows a brown medium teddy from a white small one.

The owner wants, at any moment: everything in stock and how many, per design/colour/quality/size; what is running low; and for flowers, what was bought versus used versus thrown away.

## 2. Goals, non-goals, anti-goals

Goals
- Every stock item can have variants (colour, design, quality, size), each with its own count, low level, pack size, cost and selling price.
- Things sold as they are (teddies, vases, chocolates) come off stock automatically when sold at the counter, by scanning their label or picking them.
- Loose things (flowers, sheets, ribbon) are kept right by counting. Any item, sold-as-is ones too, can be counted at any time as a backup.
- A quick "Stock arrived" screen: count and price paid, optional selling price.
- Thrown-away stock is recorded on its own, so the report shows bought / sold / used / thrown away.
- Purchase orders stay, work with variants, and get their known bugs fixed (§6.7).

Non-goals (this part)
- Supplier payments and dues (UX-021): a project of its own.
- Transfers between shops by variant (UX-061): single shop today; transfers keep moving item totals.
- The made-to-order double-deduction bugs UX-002 / UX-003 / UX-024 / UX-025: the flow-analysis production batch.
- Refund restock (UX-065).
- Quick-sale buttons for a variant (the owner's tiles stay products or amounts; a later add-on).
- Recipes by variant.

Anti-goals (a failure even if it works)
- Stock ever blocking a sale, an order, a florist task or a handover. A wrong or missing count never stops anything; it shows a mark, never an error.
- Counter staff seeing cost or margin.
- Any step that needs florists to log what they used.
- Losing or rewriting a single existing material, stock row or history row.

## 3. Constraints

- Live production data: additive schema only (new tables, new columns); read `db-migration-safety` before the migration; backup first.
- Staff are first-time users: run `staff-ux-checklist`; count taps.
- Cost is owner-only (PR #73): new cost fields go into `COST_KEYS`; managers see them only with `manager_sees_cost`.
- Stock is optional (owner, 2026-12-26): nothing may depend on it.
- Deploy server before the app.

## 4. Approaches

1. **Variants under materials, sold through products.** Reuses everything, but every sellable variant is set up twice (as a variant and as a product option) and the two must be linked.
2. **A new stock section replacing materials.** Clean, but purchase orders, recipes and history would be rebuilt or duplicated, and two stock systems would live side by side.
3. **Variants under materials, sold directly.** Same base as 1, but checkout sells a variant itself. `POST /sales` already sells a material directly (`sale_items.material_id`, stock deducted, `material_transactions` row), so this extends a working path.

**Picked: 3** (owner, 2026-12-30): one stock system, the least setup per item, and it reuses purchase orders and history.

## 5. What the owner decided (2026-12-26 to 2026-12-30)

- Sold-as-is items come off automatically; flowers and sheets by count; counting available for every item as a backup.
- Owner, manager and counter staff can record arrivals, with the count and the price paid; selling price optional.
- Quick "Stock arrived" screen; purchase orders stay and get better.
- Buy in packs, count in pieces; the pack size can be changed on an arrival line.
- Thrown-away stock recorded separately.
- Variants sellable directly at checkout.

## 6. Design

### 6.1 Data (all additive)

- `material_variants`: `id, material_id, label` (what staff see: "Brown · Medium"), `colour, design, quality, size` (optional text, for filters and the report), `pack_label` ("bunch"), `pack_size` (pieces per pack, default 1), `low_at` (pieces; null = no low mark), `selling_price` (per piece, nullable), `avg_cost` (per piece, owner-only), `label_code` (unique, for stickers), `sort_order, is_active, created_by, created_at, updated_at`.
- `material_variant_stock`: `variant_id, location_id, quantity` (pieces; **may go below 0**), `last_counted_at, last_counted_by`.
- `material_transactions` gains `variant_id`, `qty_before`, `qty_after`, `price_paid` (per piece, owner-only), `reason`. New `type` values: `arrived`, `sold`, `counted`, `thrown_away` (the existing `purchase`, `usage`, `wastage`, `adjustment`, `transfer_*` rows stay as they are).
- `sale_items.material_variant_id` and `sale_items.stock_taken` (pieces actually taken, so Undo / Cancel give back exactly that — the UX-023 fix, for variant lines).
- `purchase_order_items.variant_id`, plus per-receipt rows `purchase_receipts` (`item_id, quantity_pieces, price_paid, quality, received_by, received_at`).
- `materials.sold_as_is` (0/1): decides where the item shows first (checkout picker and labels vs. the count list). Any variant with a selling price can be sold either way.

**One truth.** The variant count is the stock. `material_stock.quantity` stays, kept equal to the sum of the item's variants at that shop, written in the same transaction, so recipes, old screens and reports keep working.

**Migration.** Every existing material gets one variant called "Standard", with its `material_stock` rows copied into `material_variant_stock`. Nothing is dropped or renamed. Existing materials keep working exactly as now until someone adds a second variant.

### 6.2 Units and cost

- Pieces everywhere inside the app. A pack is only for typing ("5 bunches of 20" = 100 pieces).
- Price paid is typed per pack and stored per piece. `avg_cost` is a moving average weighted by pieces (old count at old cost + new pieces at new price). A count or a throw-away never changes `avg_cost`.
- Typing a selling price on an arrival sets the variant's `selling_price` from then on; blank keeps it.

### 6.3 Screens

1. **Stock** (owner, manager, counter; florist read-only, no prices): one list grouped by item, each variant with its count, a "Low" mark at or under `low_at`, "Count needed" when below 0, search, a "Running low" filter. Tapping a variant shows its history.
2. **Stock arrived** (owner, manager, counter): pick item → variant (search, recent first), packs, pack size (pre-filled), price paid per pack, optional selling price, optional supplier → Save. Several lines per arrival. Target: 5 taps for a repeat line.
3. **Count** (owner, manager, counter): pick an item (or "Running low"), type the shelf number for each variant, Save. The app shows the difference and records a `counted` row with before/after. Blank = not counted. A difference of more than a set amount tells the owner (replaces the add-only "Adjust", UX-022, and the broken reconcile, UX-060; every change has a person and a reason, UX-064).
4. **Threw away** (owner, manager, counter, florist): item → variant → how many → optional reason (wilted / broken / other) → Save.
5. **Item and variants** (owner, manager): name, category, sold as-is or loose, variants with their fields; add a variant in one line.

### 6.4 Selling a variant

- Quick Checkout, Full order: an "Add from stock" button opens a search over sold-as-is variants with a selling price (count shown). Scanning a variant label adds it the same way (the existing scanner, `POST /products/scan` extended to variant codes). Scanning the same label again adds 1, like products today.
- The line is a `material_id` + `material_variant_id` line at the variant's selling price. On save, the variant count goes down by the quantity, even below 0; `stock_taken` records it.
- Never refused for stock. If the count goes below 0, the line saves and the Stock screen shows "Count needed".
- Undo (quick sale), Cancel and Edit Sale removing the line give back `stock_taken` through `sale-reversal.js`.
- Helpers sell by scanning only: variant codes go into the helper scan whitelist (`helper-sale.js` rebuilds the line from the server price).

### 6.5 Labels and the price page

- A variant gets an 8-letter `label_code` on first print, from the same alphabet as products; the scanner looks in products first, then variants.
- Label sheets (stickers / bucket cards / price card) accept variants. The public `/p/:code` page shows the variant ("Teddy · Brown · Medium"), price and "Available / Ask at the counter" — never a count or cost.

### 6.6 Report (owner; manager sees counts and amounts, cost only with `manager_sees_cost`)

Per variant, per period: start count, arrived, sold, thrown away, used (= start + arrived − sold − thrown away − end, from the counts that bound the period; "not counted" when there is no count), end count, and for the owner, price paid and value at cost. A "Running low" list.

### 6.7 Purchase orders: kept, made better

- PO lines can name a variant (optional; the item's "Standard" variant otherwise).
- Receive keeps a receipt row per delivery with its own count, price and quality, instead of overwriting the line (UX-017).
- Receive has a price field (UX-018), same visibility rule as arrivals.
- Packs and pieces as in §6.2 (UX-019).
- Over-delivery is added, not capped (UX-020); a short delivery can be closed (UX-059).
- Pickers get a search and show the count (UX-062).
- PO numbers from a sequence, not COUNT+1 (UX-063).
- Receive and its stock write are one transaction (UX-026).

### 6.8 Recipes and florist tasks

Unchanged in what they do. They still take stock from the item; for an item with more than one variant, they take it from its first variant (the one used in bouquets by default, set on the item). Counts can go below 0 there too; the next count puts it right. No florist step is added.

## 7. Calls made by me (Claude) — please check

1. Counts may go below 0 and show "Count needed", instead of stopping at 0 (stopping at 0 caused UX-023).
2. Florists can see counts (no prices) and record thrown-away stock, but not arrivals or counts.
3. Recipes take from the item's first variant (§6.8).
4. A count difference above a threshold (default: 5 pieces or 20%, owner-settable) tells the owner.
5. Every existing material becomes a one-variant item called "Standard".
6. GST on a variant line uses the item's own HSN and rate when set, else the shop's custom-item default from Bill and GST (same rule as custom items today).
7. Arrivals, counts and thrown-away stock are recorded at the device's shop, like Quick Checkout.

## 8. Left to the builder

Screen layout within `app-ui-quality` and `staff-ux-checklist`; route names; how the scanner disambiguates codes; the plan's task split (suggested: data + migration; arrivals/count/throw-away; checkout + labels; PO fixes; report).

## 9. Open question for the owner

- Who may create a new item or variant (a new teddy design)? Owner and manager only, or counter staff too? (This is also open question 3 from the flow analysis: "Should counter staff keep creating products?")
