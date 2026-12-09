# Photo gallery for designs — design

Date: 2026-12-06 · Status: draft for owner approval
Mockups: `.superpowers/brainstorm/54562-1796554247/content/gallery.html`

This is part 2 of 2. Part 1 is `2026-12-06-customer-history-reminders-design.md`.

## 1. Why

The shop has about **5,000 photos and a few videos** of its work: trays, balloons, rose bouquets, car decorations, jaimalas. They are spread across several devices, so there is no single place to show customers. The owner wants:
- everything in one place;
- tagged and grouped;
- searchable and sortable;
- shown to customers in three ways: on the counter device, sent on WhatsApp, or as a link the customer browses.

Prices vary by customer and over time, so **customers never see a fixed price**. Each design has a **design code** (e.g. `TR-142`). The customer says "I want TR-142" and staff quote, helped by a **staff-only price guide**.

## 2. Goals

- Bulk upload from any phone or laptop, with duplicates caught across devices.
- Fast tagging in bulk; one design code per design, which may have several photos or videos.
- Browse by type, filter by tags, search, and sort by newest / best / most shared / most ordered.
- **Show customer** mode on the device, with no prices.
- Share selected designs to WhatsApp with the code stamped on each image.
- Shareable link pages with no prices and an **"Ask price for CODE"** WhatsApp button.
- A staff-only price guide: the usual range, a note, and the last sold prices.
- **Use in an order**: attach a design to a Log Order line, so "Last sold" builds up.
- Off-server backup of the photo files.

## 3. Non-goals and anti-goals

- **Non-goals:**
  - online ordering or checkout from the link page;
  - an "I want this" form into Order Requests (a possible later add-on, since Order Requests exists);
  - AI auto-tagging;
  - video transcoding or editing;
  - cloud object storage (approach B);
  - customer accounts.
- **Anti-goals:**
  - a price, price note or sold price ever reaching a customer (link page, shared image, Show customer mode, or a public API answer);
  - uploading everything creates duplicates;
  - a lost wifi connection half-saves a batch with no way to tell;
  - the photos are lost if the server dies;
  - the server disk fills up and takes the whole app down with it.

## 4. Constraints

- `CLAUDE.md`: additive schema only (`db-migration-safety`), the async `pg` layer, `staff-ux-checklist` and `app-ui-quality` for screens, and Expo web + native from one codebase.
- Files live on the server's disk under `server/uploads/gallery/`, like every other upload today.
- New public surfaces follow the existing pattern:
  - their own per-IP limiter (`trust proxy` is already set);
  - `PUBLIC_APP_URL` required to make a link (409 with plain copy otherwise, like labels and join links);
  - an Nginx SPA fallback for the page path (`VPS_DEPLOYMENT_GUIDE.md` §17).
- **Note:** `/uploads` is served as public static files today, so file names must be random and unguessable. No price data is ever put into a file.

## 5. Approaches considered (owner chose A)

| | Approach | Verdict |
|---|---|---|
| **A** | Own server disk, slimmed down. Keep a high-quality copy (long edge ~2560 px), a display copy (~1280 px) and a thumbnail (~320 px) of each photo, about 5 GB total for 5,000. Videos kept as uploaded, with a size cap and a poster frame. Nightly off-server backup of the folder. | **Chosen.** Same pattern as existing uploads, no new service on the critical path, cheap. Needs free disk checked (`df -h`), possibly a one-time server upgrade. |
| B | Cloud object storage (e.g. Cloudflare R2). | Not now. Keeps originals and scales, but adds an outside account and keys and a different upload path. Worth it at ~50,000 photos. |
| C | Google Photos / Drive albums. | Rejected. No codes, price guide, customer-safe view or Ask-price button, and weak tagging. |

## 6. Concepts

- **Type:** an owner-editable list, each with a code prefix. Seeded with Tray `TR`, Balloon `BL`, Rose bouquet `BQ`, Car decoration `CR`, Jaimala `JM`, Other `OT`. Every design has exactly one type.
- **Design:**
  - Has one code, made of the type prefix and a per-type running number, e.g. `TR-142`. Codes are never reused, even after archiving.
  - Has one or more media items (photos or videos), one of which is the cover.
  - Also carries: tags, ★ Best, an optional title, and the price guide.
- **Upload starts as one design per media item.** "Same design" merges the selected designs into one: it keeps the oldest code and archives the others. The merged-away codes stay **resolvable**, so searching or opening `TR-140` after it was merged into `TR-142` lands on `TR-142`, and old WhatsApp chats still work.
- **Changing a design's type** keeps its code. The code is an identifier, not a category. **(Call.)** This avoids breaking codes customers already have.
- **Tags** are in groups: Colour, Flowers, Occasion, Size, Other. The owner/manager can add tags. A design can have many tags.
- **Price guide (staff only):** `price_min`, `price_max`, a note, and **Last sold**. Last sold lists the most recent 5 sale lines linked to the design (date and line price), from sales that are not cancelled or undone.

## 7. Screens (see mockups)

1. **Gallery (staff)**
   - Layout: type chips, then tag filter chips (Colour, Occasion, ★ Best, To tag (n)), then a search box. Search covers code (including merged codes), title and tag names.
   - Sort: Best first (default), Newest, Most shared, Most ordered.
   - The grid shows thumbnails with code badges. Icons mark ★ best, ▶ video and n📷 for several photos.
   - Tap opens the design. Long-press, or a visible "Select" button for web, starts multi-select.
   - Selection actions:
     - Share
     - Make link
     - Show customer
     - Tag (owner/manager)
     - Same design (owner/manager)
     - Archive (owner/manager)
2. **Design detail**
   - A swipeable viewer for photos and videos.
   - Tag chips (editable by owner/manager).
   - The price guide card.
   - Actions: Show customer, Share, Make link, **Use in an order**.
3. **Upload & tag**
   - Steps: pick the type ("Not sure" is allowed and goes to Other), then pick files (many at once), then the per-file progress.
   - The upload summary reads "✓ 46 added · ⟲ 2 already in gallery (skipped) · ✗ 1 failed — Retry".
   - New designs land in **To tag**: select some, tap the tag chips, Apply. "Same design" groups the selected photos.
4. **Show customer mode**
   - Full screen with large photos and swipe navigation, showing codes only.
   - No price guide, no tags editor, no staff actions.
   - Exit is a clear "Done" button.
5. **Customer link page**, public at `/g/:token`:
   - shop name (from the existing `shop_name` setting), link title, a grid of designs with codes, and a tap-to-enlarge swipe viewer;
   - an **"Ask price for CODE"** button per design that opens `wa.me/<shop WhatsApp>?text=Hi, what's the price for CODE?`;
   - no prices, notes, tags or staff data.
   - When a link is expired, switched off or unknown, the page says "This link has ended. Message us on WhatsApp for the latest designs", with the WhatsApp button.
6. **Links list (staff):** title, number of designs, views, created by and expiry, with Copy, WhatsApp-share and Switch off.
7. **Settings (owner):**
   - the type list (name, prefix, order);
   - the tag list;
   - the shop WhatsApp number for Ask price (**call:** a new setting, `gallery_whatsapp_number`). There is no existing shop-phone setting to fall back on, so until it's set, Make link refuses with "Add the shop's WhatsApp number in Settings → Gallery first." (owner) or "Ask the owner to add the shop's WhatsApp number." (others);
   - the default link expiry (30 days).

## 8. Uploading and processing

- **Formats:** JPEG, PNG, WebP and HEIC photos; MP4 and MOV videos.
- **HEIC:** iPhone browsers usually hand over a JPEG already, and the native picker can be told to. If a HEIC still arrives, the server converts it or refuses it with plain copy ("This photo is in iPhone format. Share it again from Photos as 'Most Compatible'"). The builder picks, after checking what the chosen image library can decode.
- **Per photo:** make the hq, display and thumb copies. Also:
  - auto-rotate from EXIF;
  - **strip all EXIF, including GPS location**, because these images go to customers;
  - keep the EXIF taken-date in the DB;
  - delete the raw upload after processing.
- **Per video:**
  - cap at 100 MB (**call**), keep the file as uploaded, and make a poster frame with the existing `ffmpeg-static` (already used by `server/utils/audio-convert.js`);
  - record the duration;
  - **strip location and other metadata** with an ffmpeg stream-copy remux (no re-encode). iPhone videos carry GPS data and they reach customers. (Builder-check call.)
- **Duplicates:**
  - SHA-256 of the uploaded bytes catches exact copies, which are skipped and reported as "already in gallery".
  - A perceptual hash catches near-copies (e.g. a WhatsApp-recompressed copy). These are **added** but flagged "Looks like TR-142", with Keep both / Remove this one. **(Call.)** Near-matches can be wrong, so they are never auto-skipped.
- **Reliability:**
  - Each file is its own request. The client uploads a few at a time, shows per-file status and offers **Retry failed**.
  - A file is either fully processed and recorded, or not recorded at all. Partial files are cleaned up.
- **Getting the existing ~5,000 in (call):** through the same Upload screen, no server-side import script. Each phone uploads its own photos. The laptop web version accepts a few hundred at a time, so a folder can be done in a handful of sittings. Exact duplicates across devices are skipped, so uploading too much is harmless. Nginx needs `client_max_body_size` ≥ 110 MB on the gallery upload route; add this to `VPS_DEPLOYMENT_GUIDE.md` §17.
- **Disk guard:** before accepting an upload, the server refuses with plain copy when free disk is below a threshold (**call:** 2 GB): "The shop server is almost full. Tell the owner." A full disk would break sales too, so this check protects the rest of the app.

## 9. Sharing

- **WhatsApp / share sheet:**
  - The selected designs' cover images go out as **share copies**: the display copy with the code stamped in a corner (rendered on the server and cached).
  - Videos are shared as files with the code in the share text.
  - On web, use the Web Share API with files; if it's unsupported (desktop), fall back to downloading the images. On native, use the platform share.
  - Each share adds to that design's `share_count`.
- **Make link:**
  - Pick the designs, or "all ★ Best in Car decoration", which **snapshots** the current matches (**call**: a link never changes under a customer).
  - Give it a title (pre-filled from the type or filter) and an expiry (30 days default; 7, 30, 90 days or never).
  - Creates a random token. Copy or WhatsApp-share the URL.
  - **Archived designs drop out** of links automatically.
- **Public API:**
  - `GET /api/gallery-public/:token` returns only: shop name, link title, the WhatsApp number, and per design its code plus display/thumb/poster URLs and video URLs.
  - It has its own limiter of 30/min per IP (**call**, same as the others) and counts views.
  - It is built from an explicit field allowlist, like the helper product list.

## 10. Use in an order

- "Use in an order" on a design opens **Log Order** with a new line pre-filled: the design code in the item name ("Tray TR-142"), price empty so staff type the quote.
- An additive `sale_items.gallery_design_id` records the link.
- Log Order also gets a small "From gallery" picker beside custom items, so a design can be attached while taking an order.
- Last sold and Most ordered read `sale_items.gallery_design_id` joined to sales that are not cancelled or undone.
- **Log Order only in this pass (call).** Design orders are usually logged orders, not quick counter sales. Add "From gallery" to Quick Checkout later if Last sold stays thin.
- **Merged designs:** sale lines and link entries that point at a merged-away design count for, and show, the design it was merged into.
- No stock or product is created for a design. It stays a custom line, as today.

## 11. Permissions

| Action | Owner | Manager | Counter staff / employee | Florist | Rider / helper / customer |
|---|---|---|---|---|---|
| Browse, Show customer, Share, Make link | ✓ | ✓ | ✓ | browse only | ✗ |
| See the price guide | ✓ | ✓ | ✓ (**call**: they quote at the counter) | ✗ | ✗ |
| Upload | ✓ | ✓ | ✓ (**call**: lands in To tag) | ✗ | ✗ |
| Tag, group, edit price guide | ✓ | ✓ | ✗ | ✗ | ✗ |
| Archive, switch off any link | ✓ | ✓ | own links only | ✗ | ✗ |
| Settings (types, tags, WhatsApp number) | ✓ | ✗ | ✗ | ✗ | ✗ |

Helpers are default-denied (`HELPER_ROUTES`), so they get nothing unless it is added there.

## 12. Data (additive only)

- `gallery_types`: id, name, code_prefix (unique), next_number, sort_order, is_active.
- `gallery_designs`:
  - id, type_id, code (unique), title;
  - cover_media_id, is_best;
  - price guide: price_min, price_max, price_note;
  - counters: share_count;
  - lifecycle: merged_into_id (nullable, for resolving merged codes), archived_at;
  - created_by, created_at, updated_at.
- `gallery_media`:
  - id, design_id, kind (`photo` / `video`), sort_order;
  - file paths: hq_path, display_path, thumb_path, poster_path, video_path;
  - file details: sha256 (unique), phash, width, height, bytes, duration_seconds;
  - taken_at, uploaded_by, created_at;
  - near_duplicate_of (nullable).
- `gallery_tags`: id, tag_group, name, unique (tag_group, lower(name)).
- `gallery_design_tags`: design_id, tag_id, primary key on both.
- `gallery_links`: id, token (unique, random), title, created_by, expires_at, disabled_at, view_count, created_at.
- `gallery_link_designs`: link_id, design_id, sort_order.
- `sale_items.gallery_design_id`: INTEGER, nullable.
- Settings keys:
  - `gallery_whatsapp_number`
  - `gallery_link_default_days` (30)
  - `gallery_min_free_disk_mb` (2048)

## 13. Backup (part of this work, not optional)

Today's backup (`VPS_DEPLOYMENT_GUIDE.md` §12.2) only dumps the database, and **no uploaded file is backed up**. Add:
- a nightly off-server sync of `server/uploads/` (all of it, not only the gallery) to a cheap object store such as Backblaze B2, using `rclone` or `restic`, with a documented restore;
- a deploy-guide section;
- a quick "last backup" check the owner can see. **Call:** a line on the owner's Settings screen reading a timestamp file the backup script writes.

Before building: the owner runs `df -h` on the server to confirm there is ~10 GB free (photos + videos + headroom).

## 14. Left to the builder

- Image library choice (e.g. `sharp`). Check its HEIC support and the platform binaries on the VPS.
- The perceptual-hash method and threshold.
- Thumbnail formats and quality settings.
- The upload concurrency (2–3).
- Viewer and grid components (virtualised for 5,000 items).
- Search implementation.
- Stamp styling.
- Pagination.
- Exact Settings layout.
- Build order. Suggested: (1) storage, upload, browse, tag and backup; (2) Show customer, share and links; (3) Use in an order and Last sold.

## 15. Addendum (2026-12-09): delete for good, to free server space

Approved by the owner 2026-12-09 ("owner only, go ahead"). Archive hides a design but keeps its files, so the disk only ever grows.

**Approaches considered.**
- (a) Delete photos and designs outright: rows and files. Rejected, because `sale_items.gallery_design_id` and Last sold point at the design, and a reused code would confuse old orders.
- (b) **Chosen:** remove the files and the media rows, and keep the design row as a hidden tombstone (`deleted_at`). The code is never reused, and past orders still read "Tray TR-38".
- (c) An automatic clean-up of old archived designs. Not now: deleting without someone choosing is the wrong default for this shop.

**What the owner gets.**
- **Delete photo:** on a design's page, for the photo on screen. The confirm says it cannot be undone. If it is the design's last photo, the design is deleted for good too.
- **Delete for good:** on an archived design's page, next to Bring back. In the Archived filter, select mode offers "Delete for good" for many designs at once. All their photos and videos leave the disk. Their tags and link entries are removed. The design is gone from every list, page, link and search.
- **Space used:** Settings → Gallery shows how much space gallery photos take up, and the delete reports how much it freed.

**Who.** Owner only, checked on the server. The one exception: a manager keeps "Remove this one" on a photo flagged as a near-copy (§ duplicate handling). That photo is a fresh duplicate, and the spec already gave it to editors. **Call.**

**Backup.** The nightly sync refuses to delete more than 1000 remote files, so one big cleanup would stop every later backup. The server counts the files it deleted on purpose in `uploads/.backup-allow-deletes`. The script allows 1000 plus that count, and takes the count off after a good run. A wiped or empty folder is still refused. **Call.**

Schema: additive only, `gallery_designs.deleted_at TIMESTAMP`.
