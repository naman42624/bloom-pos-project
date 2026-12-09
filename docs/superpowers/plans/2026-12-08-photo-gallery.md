# Photo Gallery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One shop gallery of design photos and videos. Staff upload, tag, search and show the designs, and share them on WhatsApp or as a no-price link page. A staff-only price guide is filled from real sale lines.

**Architecture:**
- **Server.** New tables are created in `server/config/database.js` (additive). Files sit on the server disk under `server/uploads/gallery/`. `sharp` makes the three photo sizes, the hash and the stamped share copy; the existing `ffmpeg-static` handles videos.
- **Routes.** One authenticated router lives at `/api/gallery` and one public router at `/api/gallery-public`. The public router has its own per-IP limiter and a field allowlist.
- **App.** Expo screens are reached from a Gallery button in the Dashboard header. The public page `/g/:token` is a web-only bypass in `App.js`, like `/p/:code`. "Use in an order" opens Quick Checkout's Phone & online mode.

**Tech Stack:** Express, `pg` through `database-async.js`, multer, `sharp` (new), `ffmpeg-static`, Expo / React Native Web, expo-image-picker, expo-sharing and expo-file-system.

**Spec:** `docs/superpowers/specs/2026-12-06-photo-gallery-design.md` (approved 2026-12-06, storage A).

## Global Constraints

- **Schema is additive only.** Every new table uses `CREATE TABLE IF NOT EXISTS`, and every new column uses `ensureColumn`. Nothing is dropped or renamed. Read the `db-migration-safety` skill before Task 1.
- **New code uses only the async layer** (`require('../config/database-async')`). Never use `getDb` from `database.js` in new code. Never put an apostrophe in a SQL comment (bindParams footgun).
- **No price reaches a customer.** `price_min`, `price_max`, `price_note`, Last sold and tags never appear in any `/api/gallery-public` answer, any shared image, Show customer mode or the `/g/` page. Every public object is built field by field, never by spreading a row.
- **File names under `server/uploads/gallery/`** are `crypto.randomBytes(16).toString('hex')` plus an extension. They never contain a code, id or price.
- **Roles.** These name lists are exported once from `server/utils/gallery-access.js` and are used everywhere:
  - `GALLERY_BROWSE = ['owner','manager','employee','counter_staff','florist_staff']`
  - `GALLERY_SELL = ['owner','manager','employee','counter_staff']` (Show customer, share, links, upload, price guide, use in an order)
  - `GALLERY_EDIT = ['owner','manager']` (tag, group, price guide edit, archive, near-duplicate choices, switch off any link)
  - Settings are owner-only.
  - Helpers get nothing: do not add any gallery route to `HELPER_ROUTES`.
- **Seeded types**, in this order: Tray `TR`, Balloon `BL`, Rose bouquet `BQ`, Car decoration `CR`, Jaimala `JM`, Other `OT`.
  - Codes are `PREFIX-N`, with N starting at 1 and never reused.
  - Changing a design's type keeps its code.
- **Tag groups:** `colour`, `flowers`, `occasion`, `size`, `other`. They are shown as Colour, Flowers, Occasion, Size, Other.
- **Settings keys** with seeds: `gallery_whatsapp_number` (`''`), `gallery_link_default_days` (`'30'`), `gallery_min_free_disk_mb` (`'2048'`).
- **Limits:**
  - photo upload at most 30 MB;
  - video at most 100 MB;
  - at most 200 designs per link;
  - link expiry is one of 7, 30, 90 days or never;
  - the public limiter allows 30 requests a minute per IP.
- **Photo sizes:** hq long edge 2560, display 1280, thumb 320, all JPEG. Never enlarge a smaller photo. Auto-rotate, strip all metadata, and keep EXIF DateTimeOriginal as `taken_at`.
- **Exact copy:**
  - Disk guard: `The shop server is almost full. Tell the owner.`
  - HEIC: `This photo is in iPhone format. Share it again from Photos as 'Most Compatible'.`
  - Video too big: `This video is over 100 MB. Trim it on the phone and try again.`
  - No WhatsApp number, owner: `Add the shop's WhatsApp number in Settings → Gallery first.`
  - No WhatsApp number, others: `Ask the owner to add the shop's WhatsApp number.`
  - Ended link page: `This link has ended. Message us on WhatsApp for the latest designs`
  - Ask price: button `Ask price for CODE`, message `Hi, what's the price for CODE?`
  - Upload summary: `✓ 46 added · ⟲ 2 already in gallery (skipped) · ✗ 1 failed — Retry`. Leave out any part whose count is 0.
- **Links** need `PUBLIC_APP_URL`. When `publicUrlMissingInProduction()` is true, refuse with 409 and plain copy, like labels.
- **Public page URLs** are `${PUBLIC_APP_URL}/g/<token>`. The token is `crypto.randomBytes(24).toString('base64url')`, 32 characters.
- **Screens** go through the `staff-ux-checklist` and `app-ui-quality` skills: big tap targets, one primary action, and plain error copy. On web, use `components/DialogHost` pop-ups and never `Alert.alert` with buttons.
- **Bench:**
  - DB `bloomcart_gallery`, a copy of dev `bloomcart`;
  - server on port 3032, Expo web on 8092;
  - verify scripts take `API_BASE_URL=http://localhost:3032/api`.
  - Never log in as user id 1. Use throwaway test logins from the bench copy.
- **Order lines** carry `gallery_design_id`.
  - It is stored only after the server finds the design.
  - A merged-away id is stored as the design it was merged into.
  - An unknown id is stored as NULL and never causes a 400.
- **Counted sales** use `customer-profile.js`'s rule: `s.status <> 'cancelled' AND s.undone_at IS NULL AND s.entry_mode IS DISTINCT FROM 'close_topup'`.

## Rulings made while planning (spec conflicts or calls the spec left open)

1. **"Use in an order" and "From gallery" go to Quick Checkout, not Log Order.** Log Order has been unreachable since 2026-11-07, when Quick Checkout's Phone & online mode replaced it. Use in an order opens Phone & online. The From gallery picker shows in both Counter order and Phone & online. It does not show in Quick sale.
2. **HEIC is refused with the spec's copy.** The prebuilt `sharp` libvips cannot decode HEVC-based HEIC. The native picker asks for compatible JPEG (`preferredAssetRepresentationMode: 'compatible'`).
3. **Near-duplicate test:** a 64-bit dHash (9×8 greyscale) with a Hamming distance of 6 or less, checked against every non-archived photo. Only photos are hashed; videos are not.
4. **Video metadata:** strip with `-map 0:v -map 0:a? -map_metadata -1 -c copy -movflags +faststart`. Dropping data streams also removes the Apple location track. The duration comes from ffmpeg's stderr `Duration:` line, because `ffmpeg-static` has no ffprobe. The poster is the frame at 1 s, or at 0 s for shorter clips, made into display and thumb sizes.
5. **Merge:**
   - The kept design is the one with the lowest `id`.
   - Media, tags (union), `is_best` (OR) and `share_count` (sum) move to it.
   - Empty price-guide fields are filled from the others.
   - Each merged design gets `merged_into_id = kept` and `archived_at = NOW()`. Any design already merged into a merged-away design is re-pointed to `kept`, so resolving is always one hop: `COALESCE(merged_into_id, id)`.
6. **Newest** sorts by `COALESCE(cover.taken_at, d.created_at)`, so old photos imported now keep their real date. **Best first** sorts by `is_best DESC` and then the same date.
7. **To tag** means a design that is not archived and has no tags.
8. **Tag filter** uses AND: a design must have every selected tag.
9. **Make link** from a filter: the client sends `filter` with the same parameters as the list. The server snapshots up to 200 matches. When there are more, it answers 400 `That's more than 200 designs. Pick fewer, or filter more.`
10. **Native share** sends one design at a time through `expo-sharing`, showing "Share 2 of 3", because there is no native multi-file share. **Web** sends every file in one `navigator.share({ files })`. When files can't be shared, it downloads them.
11. **A link where every design is archived** shows the ended page.
12. **Gallery entry:** a "Gallery" button in the Dashboard header (`HeaderActions`), shown only to `GALLERY_BROWSE` roles. Gallery screens are registered in `DashboardStack`. Gallery settings are a row in the owner's Settings screen.
13. **The stamp font** is SVG `<text>` with `font-family="DejaVu Sans, Arial, sans-serif"`. The deploy guide adds `apt install fonts-dejavu-core`.
14. **Backup:**
    - `server/scripts/backup-uploads.sh` runs `rclone sync server/uploads "$RCLONE_REMOTE" --exclude ".backup-ok"`.
    - When the sync succeeds, it writes the ISO time to `server/uploads/.backup-ok`. `express.static` ignores dotfiles, so this file is not public.
    - `GET /api/gallery/backup-status` is owner-only and returns `{ last_ok: iso|null }`.
15. **Last sold** shows each sale line's date and `unit_price` × quantity, as "2 × ₹1,200" when the quantity is over 1.

## Review Focus

1. **Florists and the public get no price data.** A florist's design detail, the public link JSON and the stamped image must carry no price fields. This is tested in Tasks 4 and 7.
2. **Two phones upload the same file at once.** One upload adds it and the other answers `duplicate`. Neither gets a 500 and no files are left orphaned. This is tested in Task 3, where the unique `sha256` violation is caught.
3. **A processing failure part-way through** (a corrupt JPEG, or ffmpeg failing) leaves no DB row and no file under `uploads/gallery`. This is tested in Task 3.
4. **Merged codes keep working.** Searching for or opening a merged-away code, a link that holds it, and a sale line that points at it all land on the kept design. This is tested in Tasks 5, 7 and 8.
5. **Limit errors have plain copy.** Low disk space and an oversize video both answer with the exact copy, not a multer message. This is tested in Task 3.

---

### Task 1: Schema, seeds and access lists

**Files:**
- Modify: `server/config/database.js` (`ensureCoreTables`, beside the customer_history tables; the settings seeds beside the other `ON CONFLICT (key) DO NOTHING` lines)
- Create: `server/utils/gallery-access.js`
- Create: `server/scripts/verify-gallery.js` (the suite every later server task adds to)

**Interfaces:**
- Produces:
  - the tables from spec §12;
  - `gallery_media.share_path TEXT` (nullable; the stamped share copy, added beyond the spec);
  - `sale_items.gallery_design_id INTEGER` (nullable, indexed);
  - `GALLERY_BROWSE`, `GALLERY_SELL` and `GALLERY_EDIT` from `gallery-access.js`;
  - `canSeePrice(role) -> boolean`, true for `GALLERY_SELL`.

- [ ] **Step 1: Write the failing checks** in `verify-gallery.js`, using `lib/verify-harness`:
  - `schema: gallery tables and sale_items.gallery_design_id exist`. Query `information_schema.columns` for `gallery_types.next_number`, `gallery_designs.merged_into_id`, `gallery_media.sha256`, `gallery_media.share_path`, `gallery_links.token` and `sale_items.gallery_design_id`.
  - `schema: six types seeded in order`. `SELECT code_prefix FROM gallery_types ORDER BY sort_order` deep-equals `['TR','BL','BQ','CR','JM','OT']`.
  - `schema: settings seeded`. `gallery_link_default_days='30'` and `gallery_min_free_disk_mb='2048'`.
  - `schema: sha256 and code are unique`. Inserting a second design with the same code throws a unique violation.
- [ ] **Step 2: Run it and confirm it fails.** Run `cd server && API_BASE_URL=http://localhost:3032/api node scripts/verify-gallery.js`. Expected: FAIL on missing tables.
- [ ] **Step 3: Add the tables.**
  - Use the spec §12 columns.
  - Add `UNIQUE` on `gallery_types.code_prefix`, `gallery_designs.code`, `gallery_media.sha256` and `gallery_links.token`.
  - Add the unique index `(tag_group, LOWER(name))` on `gallery_tags`.
  - Indexes:
    - `gallery_designs(type_id)`
    - `gallery_designs(merged_into_id)`
    - `gallery_media(design_id)`
    - `gallery_design_tags(tag_id)`
    - `gallery_link_designs(link_id)`
    - `sale_items(gallery_design_id)`
  - Seed the types with `INSERT … ON CONFLICT (code_prefix) DO NOTHING`, `next_number` 1.
  - Do not use foreign keys to `users`. Match the existing tables, which keep `created_by` as plain INTEGER. Foreign keys between gallery tables are fine.
- [ ] **Step 4: Restart the bench server and run the suite.** Expected: 4/4. Also run `verify-order-flows.js` and expect 64/64.
- [ ] **Step 5: Commit.** Message: `feat(gallery): tables, seeds and role lists`.

### Task 2: Media processing helpers

**Files:**
- Modify: `server/package.json` (add `sharp`; pin the latest version whose prebuilt binaries support Node 18+ on linux-x64 and darwin-arm64)
- Create: `server/utils/gallery-media.js`
- Create: `server/scripts/test-gallery-units.js` (plain node, no server needed)

**Interfaces:**
- Produces, all in `gallery-media.js`:
  - `GALLERY_DIR` (absolute `server/uploads/gallery`) and `randomName(ext) -> string`.
  - `sha256File(path) -> Promise<string>`.
  - `dHash(input: Buffer|string) -> Promise<string>`, which returns 16 hex characters.
  - `hamming(hexA, hexB) -> number`.
  - `processPhoto(tmpPath) -> Promise<{ hq_path, display_path, thumb_path, width, height, bytes, taken_at: Date|null, phash }>`. The paths are relative to `server/uploads`, e.g. `gallery/ab12….jpg`. It throws `GalleryMediaError(code: 'HEIC'|'BAD_IMAGE')`.
  - `processVideo(tmpPath, ext) -> Promise<{ video_path, poster_path, thumb_path, width, height, bytes, duration_seconds }>`. It throws `GalleryMediaError('BAD_VIDEO')`.
  - `makeShareCopy(displayPath, code) -> Promise<string>`, which returns a new relative path.
  - `freeDiskMb(dir) -> Promise<number>`, using `fs.promises.statfs`.
  - `removeFiles(relPaths[])`: best effort, never throws.
  - Both process functions delete every file they wrote before rethrowing. Neither deletes `tmpPath`, which belongs to the caller.

- [ ] **Step 1: Write the failing unit tests** in `test-gallery-units.js`. Build fixtures with `sharp` (a gradient with noise) and `ffmpeg-static` (`-f lavfi -i testsrc=duration=2:size=640x360 -metadata location=+12.3456+076.5432/`).
  - `hamming('ffffffffffffffff','0000000000000000') === 64`, and `hamming(x, x) === 0`.
  - The dHash of a picture and of the same picture re-encoded as JPEG quality 40 is at most 6 apart. A different picture is more than 6 apart.
  - `processPhoto` on a 4000×3000 JPEG written with `withExif({ IFD0:{ Orientation:'6' }, IFD3:{ GPSLatitudeRef:'N', GPSLatitude:'12/1 0/1 0/1' }, IFD2:{ DateTimeOriginal:'2024:05:01 10:00:00' } })` gives:
    - hq long edge 2560, display long edge 1280, thumb long edge 320;
    - width and height swapped (it was rotated);
    - `sharp(hq).metadata()` with no `exif` and no `orientation`;
    - `taken_at` as an ISO time starting `2024-05-01`.
  - A 300×200 photo is not enlarged: hq is 300×200.
  - A HEIC file (ftyp `heic` header bytes) rejects with code `HEIC`. A text file renamed `.jpg` rejects with `BAD_IMAGE`, and leaves no new file in `GALLERY_DIR`.
  - `processVideo` on the fixture gives:
    - `duration_seconds` between 1.5 and 2.5;
    - a poster and thumb that exist;
    - a `video_path` whose `ffmpeg -i` stderr has no `location`.
  - `makeShareCopy(display, 'TR-142')` writes a JPEG the same size as display, whose bottom-right 200×60 area differs from the source.
  - `freeDiskMb(os.tmpdir()) > 0`.
- [ ] **Step 2: Run it and confirm it fails.** Run `node server/scripts/test-gallery-units.js`. Expected: FAIL, `Cannot find module '../utils/gallery-media'`.
- [ ] **Step 3: Implement `gallery-media.js`.**
  - Use `sharp(...).rotate()` to auto-rotate. Sharp drops metadata unless `withMetadata` is called.
  - Read `DateTimeOriginal` from the input's `metadata().exif`. Parse the `YYYY:MM:DD HH:MM:SS` ASCII found in the buffer, since there is no new dependency.
  - Detect HEIC from the `ftyp` brand (`heic`, `heix`, `mif1`, `hevc`) before calling sharp.
  - The stamp is an SVG overlay: a rounded dark box holding the code in white bold text, about 4% of the image height.
- [ ] **Step 4: Run it and confirm it passes.** Expected: every test passes.
- [ ] **Step 5: Commit.** Message: `feat(gallery): photo, video, hash and stamp helpers`.

### Task 3: Upload route

**Files:**
- Create: `server/routes/gallery.js` (the router, mounted at `/api/gallery`, `authenticate` on every route)
- Modify: `server/server.js` (mount after `customer-history`)
- Test: `server/scripts/verify-gallery.js`

**Interfaces:**
- Consumes: Task 2's helpers and Task 1's role lists.
- Produces: `POST /api/gallery/upload`.
  - Access: `authorize(...GALLERY_SELL)`.
  - Input: multipart field `file`, with optional `type_id` (empty means Other) and `taken_at` (the client's ISO file date, used only when EXIF has none).
  - Answer 201, a new design: `{ status:'added', design:{ id, code }, near_duplicate:{ design_id, code }|null }`.
  - Answer 200, already in the gallery: `{ status:'duplicate', design:{ id, code } }`, where `code` is the resolved kept code.
  - Errors:
    - 400 HEIC copy or `That file isn't a photo or video we can use.`
    - 413 video copy, or `This photo is over 30 MB.`
    - 507 disk copy
- Also produces `allocateCode(tx, typeId) -> Promise<string>` in `server/utils/gallery-codes.js`. It runs `UPDATE gallery_types SET next_number = next_number + 1 WHERE id = ? RETURNING code_prefix, next_number - 1 AS n` and returns `${prefix}-${n}`.

- [ ] **Step 1: Write the failing checks** in `verify-gallery.js`. Add a local `upload(token, buffer, filename, mime, fields)` helper that uses `FormData` and `Blob` with Node's fetch.
  - `upload: a photo becomes a new design TR-n in To tag`. Status 201. `code` matches `/^TR-\d+$/`. Files exist on disk under `server/uploads/gallery`.
  - `upload: the same bytes again is a duplicate with the same code`, and no new row.
  - `upload: two parallel uploads of new identical bytes give one added and one duplicate`. Neither is a 500. The file count in `GALLERY_DIR` grows only by one design's files.
  - `upload: a recompressed copy is added and flagged as a near duplicate of the first`.
  - `upload: a corrupt jpg answers 400 and leaves no new file or row`. Compare the directory listing before and after.
  - `upload: an empty type goes to Other (OT-n)`.
  - `upload: disk guard`. Set `gallery_min_free_disk_mb` to `99999999`, expect 507 with the exact copy, then restore it.
  - `upload: a 101 MB .mp4 answers 413 with the video copy`.
  - `upload: florist, rider and helper get 403`. Create throwaway users through the harness pattern in `verify-customer-history.js`.
  - `upload: a video gets poster, duration and kind video`.
- [ ] **Step 2: Run it and confirm it fails** with a 404 on the route.
- [ ] **Step 3: Implement the route.**
  - multer `diskStorage` into `GALLERY_DIR/tmp`, with a random file name and a 110 MB `fileSize` limit. Map multer's `LIMIT_FILE_SIZE` to the 413 video copy.
  - Check the photo's own 30 MB cap after the upload. The extension and MIME allowlist is jpg, jpeg, png, webp, heic, heif, mp4 and mov.
  - Order of work:
    1. Check free disk **before** multer runs: a middleware reads `gallery_min_free_disk_mb`.
    2. Hash the file. If the sha256 is already known, return the duplicate.
    3. Process the file.
    4. In `withTransaction`: allocate the code, insert the design and media, set `cover_media_id`, and compute the near duplicate. The near-duplicate check needs an `SELECT id, design_id, phash FROM gallery_media m JOIN gallery_designs d … WHERE d.archived_at IS NULL AND m.kind='photo'`, done in JS.
    5. On a unique violation (`23505`) on sha256, remove the written files and return the duplicate.
    6. Always unlink the tmp file in `finally`.
- [ ] **Step 4: Run it and confirm it passes.** Expected: all checks pass.
- [ ] **Step 5: Commit.** Message: `feat(gallery): upload with duplicate check, disk guard and clean failure`.

### Task 4: Browse and detail

**Files:**
- Modify: `server/routes/gallery.js`
- Create: `server/utils/gallery-query.js` (the list SQL builder and serializers)
- Test: `verify-gallery.js`

**Interfaces:**
- Produces `GET /api/gallery/designs` for `GALLERY_BROWSE`.
  - Query parameters:
    - `type_id`
    - `tag_ids` (comma list, AND)
    - `best=1`
    - `to_tag=1`
    - `q`
    - `sort=best|newest|shared|ordered` (default `best`)
    - `page` (from 1)
    - `limit` (default 60, max 120)
  - Answer: `{ data:[{ id, code, title, type_id, is_best, cover:{ kind, thumb_url, display_url }, media_count, has_video }], total, to_tag_count }`.
  - Archived and merged designs never appear.
- Produces `GET /api/gallery/designs/:idOrCode` for `GALLERY_BROWSE`.
  - It resolves a merged id or code to the kept design and adds `resolved_from: 'TR-140'` when it did.
  - It answers `{ id, code, title, type:{id,name}, is_best, tags:[{id,tag_group,name}], media:[{ id, kind, display_url, thumb_url, hq_url, video_url, poster_url, near_duplicate:{ media_id, design_id, code }|null }], share_count, merged_codes:[...] }`.
  - For `canSeePrice(role)` only, it also returns `price:{ min, max, note, last_sold:[{ date, unit_price, quantity }] }`. Last sold is filled in Task 8; until then it is an empty array.
  - An unknown design answers 404 `We couldn't find that design.`
- URLs are `/uploads/<relpath>`. The app prefixes them with the API origin the way product images do.

- [ ] **Step 1: Write the failing checks.**
  - `browse: sort=newest uses taken_at`. Upload two photos with EXIF dates 2023 and 2025. The 2025 one comes first.
  - `browse: tag filter is AND; to_tag lists untagged only; to_tag_count matches`. Tag the fixtures by inserting rows directly.
  - `browse: q finds by code, title, tag name and a merged-away code`. Set up the merge with a direct `UPDATE … SET merged_into_id, archived_at`.
  - `detail: TR-140 resolves to the kept design with resolved_from`.
  - `detail: florist gets no price key at all; counter staff gets price`. Assert `!('price' in body.data)` for the florist.
  - `browse: page 2 with limit 1 returns the second item and the same total`.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement.** Build the SQL with parameters, never by concatenating user input. Do the search with `ILIKE` on code, title, tag name and `EXISTS (merged child code)`. Do "Most ordered" with a subquery over `sale_items` that resolves `COALESCE(gd.merged_into_id, gd.id)`, joined to sales under the counted-sales rule.
- [ ] **Step 4: Run it and confirm it passes.**
- [ ] **Step 5: Commit.** Message: `feat(gallery): browse, search, sort and design detail`.

### Task 5: Editing, merging, types, tags and settings

**Files:**
- Modify: `server/routes/gallery.js`, `server/routes/settings.js` (validate `gallery_whatsapp_number` and `gallery_link_default_days` in `PUT /`)
- Create: `server/utils/gallery-phone.js`
- Test: `verify-gallery.js` and `test-gallery-units.js`

**Interfaces:**
- Produces, all `GALLERY_EDIT` unless noted:
  - `POST /api/gallery/designs/bulk` with `{ design_ids[], add_tag_ids[], remove_tag_ids[], is_best?, type_id?, archive? }`. It answers `{ updated }`.
  - `PUT /api/gallery/designs/:id` with `{ title?, type_id?, is_best?, price_min?, price_max?, price_note? }`.
    - Price values are null or a number of at least 0.
    - When `min > max` it answers 400 `The lowest price can't be more than the highest.`
    - The note is at most 300 characters.
  - `POST /api/gallery/designs/merge` with `{ design_ids[] (≥2) }`. It answers `{ kept:{ id, code }, merged_codes[] }` and follows Ruling 5.
  - `POST /api/gallery/media/:id/keep` clears `near_duplicate_of`.
  - `DELETE /api/gallery/media/:id` removes the media and its files. When that design has no media left, it archives the design.
  - `PUT /api/gallery/designs/:id/cover` with `{ media_id }`.
  - `GET /api/gallery/types` and `GET /api/gallery/tags` (`GALLERY_BROWSE`).
  - `POST`/`PUT /api/gallery/types` (owner). The prefix is 2–4 capital letters and unique. Prefixes can be added but never changed once any design uses them; changing one then answers 400 `This prefix is already on designs, so it can't change.`
  - `POST /api/gallery/tags` (`GALLERY_EDIT`) with `{ tag_group, name }`. A duplicate in the same group, ignoring case, returns the existing tag.
  - `PUT /api/gallery/tags/:id` (owner, rename) and `DELETE /api/gallery/tags/:id` (owner; removes the tag from designs).
- Produces `normalizeWhatsapp(input) -> string|null` in `gallery-phone.js`:
  - drop non-digits;
  - 10 digits gets `91` in front;
  - 11–15 digits are kept;
  - anything else is null.
- Settings `PUT /`:
  - an unusable WhatsApp number answers 400 `Type the shop's WhatsApp number with 10 digits, or with the country code.`;
  - `gallery_link_default_days` must be one of `7`, `30`, `90` or `0` (never).

- [ ] **Step 1: Write the failing checks.**
  - Units:
    - `normalizeWhatsapp('98765 43210') === '919876543210'`
    - `normalizeWhatsapp('+44 7700 900123') === '447700900123'`
    - `normalizeWhatsapp('123') === null`
  - Verify:
    - `bulk: add and remove tags on 3 designs; counter staff gets 403`.
    - `merge: keeps the lowest id, moves media and tags, sums share_count, fills an empty price, archives the others with merged_into_id`.
    - `merge: merging the kept design later re-points the earlier merged design (one hop)`.
    - `edit: min > max refused with copy`.
    - `media: delete the only photo archives the design; files gone from disk`.
    - `types: duplicate prefix refused; prefix change refused once used`.
    - `settings: bad WhatsApp number refused, good one stored normalized`.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement.** Merge runs in one `withTransaction` and locks the design rows (`SELECT … FOR UPDATE`) in id order.
- [ ] **Step 4: Run it and confirm it passes.**
- [ ] **Step 5: Commit.** Message: `feat(gallery): tagging, merge, price guide, types, tags and WhatsApp setting`.

### Task 6: Sharing

**Files:**
- Modify: `server/routes/gallery.js`
- Test: `verify-gallery.js`

**Interfaces:**
- Produces `POST /api/gallery/share` for `GALLERY_SELL`, with `{ design_ids[] (1–30) }`.
  - It answers `{ data:[{ design_id, code, kind:'photo'|'video', url, filename, mime, text }] }`.
  - For a photo design, `url` is the stamped share copy of the cover. It is made once with `makeShareCopy`, cached in `gallery_media.share_path`, and reused.
  - For a video cover, it is the video file. `text` is the code.
  - `filename` is `<CODE>.jpg` or `<CODE>.mp4`.
  - It adds 1 to `share_count` per design.
  - Merged ids resolve. Archived designs are skipped.

- [ ] **Step 1: Write the failing checks.**
  - `share: photo gets a stamped copy, cached on second call (same url)`.
  - `share: share_count +1 per call`.
  - `share: florist 403`.
  - `share: stamped copy has no EXIF`.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it and confirm it passes.**
- [ ] **Step 5: Commit.** Message: `feat(gallery): share copies with the code stamped`.

### Task 7: Links and the public API

**Files:**
- Modify: `server/routes/gallery.js`
- Create: `server/routes/gallery-public.js`
- Modify: `server/server.js`
- Test: `verify-gallery.js`. Put the public checks last and wait 65 s before them, like `verify-labels-scanner.js` does.

**Interfaces:**
- Produces `POST /api/gallery/links` for `GALLERY_SELL`, with `{ title (1–80), expires_days: 7|30|90|0, design_ids[] }` or `{ title, expires_days, filter:{ …list params } }`.
  - It answers 201 `{ id, token, url, expires_at }`.
  - When the WhatsApp number is empty, it answers 409 with the role-specific copy.
  - When `publicUrlMissingInProduction()`, it answers 409 `Links can't be made until the shop's web address is set. Tell the owner.`
- Produces `GET /api/gallery/links` for `GALLERY_SELL`.
  - It answers `{ data:[{ id, title, design_count, view_count, created_by_name, created_at, expires_at, disabled_at, url, can_switch_off }] }`, newest first.
- Produces `POST /api/gallery/links/:id/off`.
  - `GALLERY_EDIT` can switch off any link; others only their own. Anyone else gets 403 `Only the person who made this link, or the owner, can switch it off.`
- Produces `GET /api/gallery-public/:token`, with no login.
  - It has its own limiter of 30 per 60 s, a copy of the `price-public.js` shape.
  - The token must match `/^[A-Za-z0-9_-]{32}$/`, otherwise it is treated as ended.
  - A live link answers 200 `{ success:true, data:{ shop_name, title, whatsapp, designs:[{ code, kind, thumb_url, display_url, poster_url, video_url, media:[{ kind, thumb_url, display_url, poster_url, video_url }] }] } }`.
  - An expired, switched-off, unknown or all-archived link answers 410 `{ success:false, ended:true, shop_name, whatsapp }`.
  - Designs are resolved through merges, dropped when archived, and de-duplicated, in the order the link stored them.
  - It counts a view (`view_count + 1`) only on a 200.
  - A catch-all answers 500 with plain copy and never with internal details.

- [ ] **Step 1: Write the failing checks.**
  - `links: make from ids; url ends /g/<32 chars>`.
  - `links: refused with owner copy when no WhatsApp number`.
  - `links: filter snapshot; >200 refused with copy`. Use `limit` and the server cap: lower the cap through an env override, `GALLERY_LINK_MAX` (default 200), for the test.
  - `links: counter staff cannot switch off another person's link; owner can`.
  - `public: answer keys are exactly the allowlist`. Walk the JSON recursively and assert that no key matches `/price|note|tag|sold|cost|share_count|created_by|id$/`.
  - `public: merged design in a link shows the kept code; archived one dropped; all archived → 410 ended`.
  - `public: expired and switched-off → 410 with whatsapp; view_count unchanged`.
  - `public: 31st call in a minute → 429`.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it and confirm it passes.**
- [ ] **Step 5: Commit.** Message: `feat(gallery): customer links and the public link API`.

### Task 8: Order lines, Last sold and Most ordered

**Files:**
- Modify: `server/routes/sales.js`, the `POST /` item insert (around line 2597, the `INSERT INTO sale_items` with 19 columns)
- Create: `server/utils/gallery-sale.js`
- Modify: `server/routes/gallery.js` (fill `price.last_sold`)
- Test: `verify-gallery.js`, with `verify-order-flows.js` re-run

**Interfaces:**
- Produces `resolveGalleryDesignId(db, rawId) -> Promise<number|null>`. It returns the resolved kept id, or null for anything unknown or invalid.
- `POST /api/sales` accepts `items[].gallery_design_id`. After each line is inserted, it runs `UPDATE sale_items SET gallery_design_id = ? WHERE id = ?`. That leaves the 19-column insert untouched, and it only happens when the value isn't null.
- `last_sold`: the most recent 5 lines under the counted-sales rule, as `{ date: sales.created_at, unit_price, quantity }`, resolved through merges.

- [ ] **Step 1: Write the failing checks.**
  - `orders: a sale line with gallery_design_id stores it; an unknown id stores NULL and the sale still saves (201)`.
  - `orders: a merged-away id is stored as the kept id`.
  - `orders: last_sold shows the 5 newest, skips a cancelled sale and an undone quick sale`.
  - `orders: sort=ordered puts the design with 2 counted lines above one with 1`.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `verify-gallery.js`, `verify-order-flows.js` (64/64) and `verify-quick-sale.js`. Expected: all pass.
- [ ] **Step 5: Commit.** Message: `feat(gallery): link order lines to designs; Last sold and Most ordered`.

### Task 9: Backup of uploads, and the deploy guide

**Files:**
- Create: `server/scripts/backup-uploads.sh` (executable)
- Modify: `server/routes/gallery.js` (`GET /api/gallery/backup-status`, owner)
- Modify: `VPS_DEPLOYMENT_GUIDE.md`. Edit §12.2 to add the uploads backup, a restore and a cron line. Edit §17 to add:
  - `/g/` SPA fallback;
  - `location /api/gallery/upload { client_max_body_size 110m; proxy_read_timeout 180s; … }`;
  - `apt install fonts-dejavu-core`;
  - `df -h` with about 10 GB free;
  - `npm install` pulling `sharp`'s linux-x64 binary.
- Test: `verify-gallery.js`

**Interfaces:**
- `backup-uploads.sh`:
  - Without `RCLONE_REMOTE` it exits 1 with a message. With it, it runs Ruling 14.
  - It writes `.backup-ok` only when rclone exits 0.
  - `UPLOADS_DIR` defaults to the script's `../uploads`.
- `GET /api/gallery/backup-status`, owner only, answers `{ last_ok: string|null }`.

- [ ] **Step 1: Write the failing checks.**
  - `backup: script refuses without RCLONE_REMOTE`. Run it via `child_process` and expect exit 1.
  - `backup: with RCLONE_REMOTE=/tmp/<scratch> and a stub rclone on PATH, it writes .backup-ok`. The stub is a shell script that runs `cp -R` and exits 0.
  - `backup: status returns the stamp to the owner, 403 for manager`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement it and write the guide sections.**
- [ ] **Step 4: Run them and confirm they pass.**
- [ ] **Step 5: Commit.** Message: `feat(gallery): nightly uploads backup, status, deploy guide`.

### Task 10: App gallery grid, design detail and entry point

**Files:**
- Modify: `app/src/services/api.js` (`gallery*` methods for every route above)
- Create: `app/src/utils/gallery.js` (pure helpers)
- Create: `app/scripts/test-gallery.js`
- Create: `app/src/screens/GalleryScreen.js`, `app/src/screens/GalleryDesignScreen.js`
- Modify: `app/src/navigation/MainNavigator.js` (register `Gallery` and `GalleryDesign` in `DashboardStack`; add a Gallery button to `HeaderActions` for `GALLERY_BROWSE` roles)

**Interfaces:**
- Produces, in `utils/gallery.js`:
  - `GALLERY_ROLES` (the same three lists as the server);
  - `mediaUrl(rel)`;
  - `askPriceUrl(whatsapp, code)`, which returns `https://wa.me/<digits>?text=<encoded "Hi, what's the price for CODE?">`;
  - `uploadSummary({ added, duplicate, failed })`, which returns the exact summary copy, leaving out parts that are zero;
  - `formatPriceGuide({ min, max })`, which returns `₹1,200 – ₹1,800`, `From ₹1,200`, `Up to ₹1,800` or `''`;
  - `toggleSelection(set, id) -> Set`.
- API methods:
  - `galleryDesigns(params)`
  - `galleryDesign(idOrCode)`
  - `galleryUpload(file, fields, onProgress?)`
  - `galleryBulk(body)`
  - `galleryUpdate(id, body)`
  - `galleryMerge(ids)`
  - `galleryKeepMedia(id)`
  - `galleryDeleteMedia(id)`
  - `gallerySetCover(id, mediaId)`
  - `galleryTypes()` and `galleryTags()`
  - `galleryCreateTag(body)`
  - `gallerySaveType(body)`
  - `galleryShare(ids)`
  - `galleryCreateLink(body)`
  - `galleryLinks()`
  - `gallerySwitchOffLink(id)`
  - `galleryBackupStatus()`
  - `galleryPublic(token)`, which sends no auth header

- [ ] **Step 1: Write the failing unit tests** in `app/scripts/test-gallery.js`, in the style of `test-quick-tag.js`:
  - the `askPriceUrl` encoding, with an apostrophe and a space;
  - `uploadSummary({added:46,duplicate:2,failed:1})` equals the exact spec string, and `({added:3})` equals `✓ 3 added`;
  - all four `formatPriceGuide` cases;
  - `toggleSelection` adds and removes.
- [ ] **Step 2: Run it and confirm it fails.** Run `node app/scripts/test-gallery.js`.
- [ ] **Step 3: Implement the helpers, the API methods and the screens.**
  - **Grid:** the layout from spec §7.1.
    - Type chips, tag chips (one row per group, scrollable), ★ Best and a `To tag (n)` chip (`GALLERY_EDIT` only), a search box (debounced 300 ms), and a sort picker.
    - A `FlatList` with `numColumns` from the width (3 on a phone, 5 at 800 px or more) and `onEndReached` paging.
    - Code badge, ★, ▶ and n📷 icons.
    - Long-press or a visible "Select" button enters select mode. Its action bar lists only the actions the role may use; Tasks 11–12 wire them.
  - **Detail:**
    - a swipeable horizontal paged `FlatList` (video through `expo-video`, or HTML `<video controls>` on web; use whichever the app already ships, and check `app/package.json`);
    - tag chips;
    - a price card, only when `price` is present;
    - the action buttons;
    - the near-duplicate banner `Looks like TR-142` with Keep both / Remove this one (`GALLERY_EDIT`);
    - `resolved_from` shown as `TR-140 is now part of TR-142`.
- [ ] **Step 4: Run** the unit test and `node app/scripts/babel-check.js`. Then check on screen at :8092 as counter staff and as florist (no price card). The verified routes are the same as Tasks 4–5.
- [ ] **Step 5: Commit.** Message: `feat(gallery-app): gallery grid, design detail and entry button`.

### Task 11: Upload, To tag, bulk tagging and Same design

**Files:**
- Create: `app/src/screens/GalleryUploadScreen.js`
- Create: `app/src/utils/uploadQueue.js`
- Modify: `GalleryScreen.js` (wire Tag / Same design / Archive, and an Upload button in the header for `GALLERY_SELL`)
- Modify: `MainNavigator.js`
- Test: `app/scripts/test-gallery.js`

**Interfaces:**
- Produces `runUploadQueue(files, uploadOne, { concurrency = 3, onChange }) -> Promise<{ added, duplicate, failed, results[] }>`.
  - `uploadOne(file)` resolves with `'added'` or `'duplicate'`, or rejects.
  - `onChange` gets each file's status: `waiting`, `uploading`, `added`, `duplicate` or `failed`.
  - `retryFailed(results, uploadOne, opts)` re-runs only the failed files.

- [ ] **Step 1: Write the failing tests.**
  - `runUploadQueue` never runs more than 3 at once (count with a fake `uploadOne` that has delays).
  - The counts add up.
  - `retryFailed` re-runs only the failed files.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
  - **Upload screen:** pick the type with chips. "Not sure" sends an empty type. Then pick files with `expo-image-picker` (`allowsMultipleSelection:true`, `selectionLimit:0`, `mediaTypes:['images','videos']`, `preferredAssetRepresentationMode:'compatible'`). Show the per-file list with status icons, then the summary with a Retry button when anything failed, and a "Tag them now" button that opens Gallery filtered to To tag.
  - On web the asset's `file` is sent. On native, `{ uri, name, type }` is sent.
  - **Tag sheet** (`GALLERY_EDIT`): tag chips grouped by tag group, plus "+ New tag" for each group, and Apply. It calls `galleryBulk` with `add_tag_ids`.
  - **Same design:** confirm `Put these 3 photos together as one design? It keeps code TR-12.`, then `galleryMerge`.
  - **Archive:** confirm, then `galleryBulk({ archive:true })`.
- [ ] **Step 4: Run** the unit tests and babel-check. On screen, upload 3 photos, one of them a duplicate, as counter staff, then tag and merge them as a manager.
- [ ] **Step 5: Commit.** Message: `feat(gallery-app): upload with retry, To tag and Same design`.

### Task 12: Show customer, Share, Make link and Links list

**Files:**
- Create: `app/src/screens/GalleryShowScreen.js` (full-screen, `presentation: 'fullScreenModal'`)
- Create: `app/src/screens/GalleryLinksScreen.js`
- Create: `app/src/utils/galleryShare.js`
- Modify: `GalleryScreen.js`, `GalleryDesignScreen.js`, `MainNavigator.js`

**Interfaces:**
- Produces `shareDesigns(items, { platform, nav, fetchFile, share }) -> Promise<{ shared, downloaded }>`. It follows Ruling 10. The platform functions are injected, so the branching can be unit-tested.

- [ ] **Step 1: Write the failing tests.**
  - On web with `navigator.canShare({files})` true, there is one share call with every file.
  - When it is false, each file is downloaded.
  - On native, there is one share call per item.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
  - **Show customer:** a black background, a large swipe viewer with the code in big text, and a "Done" button at the top right. It is fed only codes and media URLs, never the detail object, so no price can reach it.
  - **Make link sheet:**
    - The title is pre-filled from the type and filter.
    - Expiry chips are 7, 30, 90 and Never, defaulting to the setting.
    - Create. The result shows the URL with Copy and a WhatsApp share (`https://wa.me/?text=<url>`).
    - Show the 409 copies as they come.
  - **Links list:** the spec §7.6 columns, with Copy, WhatsApp and Switch off (the last only when `can_switch_off`).
- [ ] **Step 4: Run** the tests and babel-check. On screen: Show customer has no price, and Make link is refused before the WhatsApp number is set and works after.
- [ ] **Step 5: Commit.** Message: `feat(gallery-app): Show customer, share, links`.

### Task 13: Public link page `/g/:token`

**Files:**
- Create: `app/src/screens/GalleryLinkPageScreen.js`
- Modify: `app/App.js` (add `getGalleryToken()` with `/^\/+g\/([A-Za-z0-9_-]{32})\/?$/`, checked before the tracking routes)
- Test: `app/scripts/test-gallery.js`

**Interfaces:**
- Consumes `api.galleryPublic(token)` and `askPriceUrl`.

- [ ] **Step 1: Write the failing test.** `getGalleryToken` is pure and exported from `app/src/utils/gallery.js` as `galleryTokenFromPath(path)`. Test that a valid 32-character token matches, a 31-character token doesn't, and `/g/<token>/` with a trailing slash matches.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement the page.**
  - Shop name, title, and a grid with codes.
  - Tap to open the swipe viewer.
  - Each design has a green `Ask price for CODE` button.
  - A 410 shows the ended copy with a WhatsApp button (`https://wa.me/<number>` when one is set).
  - A 429 shows `Too many visits — try again in a minute.`
  - A network failure shows `Couldn't load — check your internet and pull down to try again.`
  - No login and no AuthProvider.
- [ ] **Step 4: Run** the test and babel-check. On screen at `http://localhost:8092/g/<token>`, at 375 px through the same-origin iframe recipe:
  - the grid works and Ask price opens wa.me with the code;
  - an expired link shows the ended copy;
  - DevTools shows no price in the network answer.
- [ ] **Step 5: Commit.** Message: `feat(gallery-app): public customer link page`.

### Task 14: Use in an order and the From gallery picker

**Files:**
- Create: `app/src/components/GalleryPickerSheet.js` (search plus grid, single pick, `GALLERY_SELL` only)
- Modify: `app/src/screens/QuickCheckoutScreen.js`:
  - the `newOnlineOrder` effect (around line 1250) accepts `route.params.prefillDesign = { id, code, type_name }`;
  - the `cartItems` builder (around line 1584) sends `gallery_design_id: item.gallery_design_id || null`;
  - a "From gallery" button beside the custom-item add, in the `full` and `online` modes only.
- Modify: `GalleryDesignScreen.js` (Use in an order runs `navigation.navigate('POS', { screen:'QuickCheckout', params:{ newOnlineOrder: Date.now(), prefillDesign }, pop:true })`; hidden for roles without the POS tab)
- Create: `app/src/utils/galleryLine.js`
- Test: `app/scripts/test-gallery.js`

**Interfaces:**
- Produces `galleryLine(blankLine, { id, code, type_name }) -> line`. It returns `{ ...blankLine(), name: \`${type_name} ${code}\`, price: '', gallery_design_id: id }`.

- [ ] **Step 1: Write the failing tests.**
  - `galleryLine` gives the name `Tray TR-142`, an empty price and the id.
  - A line from a saved draft keeps `gallery_design_id`. Round-trip it through the same `items.map(({ pendingAttachments, ...rest }) => rest)` shape.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
  - With `prefillDesign`, the effect runs its existing clear/reset path, then sets `items` to `[galleryLine(...)]`. The order request path stays as it is.
  - The picker appends `galleryLine(...)` to `items`.
  - The existing price validation already asks staff to type the quote.
- [ ] **Step 4: Run** the tests and babel-check. Then on screen:
  - Gallery → design → Use in an order opens Phone & online with the line `Tray TR-n` and an empty price.
  - Type a price and place the order (pickup, pay later).
  - The design's Last sold shows the line.
  - Then delete the test sale.
  - Run `verify-order-flows.js` and expect 64/64.
- [ ] **Step 5: Commit.** Message: `feat(gallery-app): use a design in an order`.

### Task 15: Owner gallery settings, and project docs

**Files:**
- Create: `app/src/screens/GallerySettingsScreen.js`
- Modify: `app/src/screens/SettingsScreen.js` (an owner-only "Gallery" row) and `MainNavigator.js` (register it in each stack that already holds `Settings`)
- Modify: `CLAUDE.md` (a roadmap continuation entry in the style of the others, with the deploy notes)

**Interfaces:** Consumes `galleryTypes`, `gallerySaveType`, `galleryTags`, `galleryCreateTag`, the tag rename and delete calls, `PUT /api/settings`, and `galleryBackupStatus`.

- [ ] **Step 1: Build the screen.**
  - **Types list:** name, prefix and order. Use up/down buttons, not drag. Add a type. Disable the prefix field once a type has designs.
  - **Tags by group:** rename, delete with a confirm, add.
  - **Shop WhatsApp number**, with the server's 400 copy shown inline.
  - **Default link expiry** chips.
  - **The backup line:** `Photos last backed up: 7 Dec, 2:10 am`, or `Photos have never been backed up. See the deploy guide §12.2.` in red.
- [ ] **Step 2: Check on screen as the owner.** Use the bench copy's throwaway owner, never user id 1. Save a number, make a link, rename a tag and see it on a design.
- [ ] **Step 3: Write the CLAUDE.md entry.** Cover:
  - what was built;
  - the rulings above;
  - deploy:
    - server before the app;
    - `PUBLIC_APP_URL` set;
    - the Nginx `/g/` fallback and the upload `client_max_body_size 110m`;
    - `fonts-dejavu-core`;
    - the backup cron;
    - `df -h`.
- [ ] **Step 4: Run every suite:**
  - `verify-gallery.js`
  - `test-gallery-units.js`
  - `verify-order-flows.js`
  - `verify-quick-sale.js`
  - `verify-customer-history.js`
  - `verify-labels-scanner.js`
  - `app/scripts/test-gallery.js`
  - `babel-check.js`
  
  Expected: every one passes.
- [ ] **Step 5: Commit.** Message: `feat(gallery-app): owner gallery settings; docs`.

---

## Addendum — Task 16: Delete for good (spec §15)

**Files:**
- Modify: `server/config/database.js`. Add `ensureColumn('gallery_designs', 'deleted_at', 'TIMESTAMP')` next to the other gallery patches.
- Modify: `server/utils/gallery-query.js`. `LIVE` and `ARCHIVED` both add `AND d.deleted_at IS NULL`. `resolveDesign` returns null when the hit, or the design it was merged into, has `deleted_at`, even with `allowArchived`.
- Modify: `server/utils/gallery-media.js`. Add `noteDeletedFiles(n: number): void`: it adds `n` to the integer in `<uploads>/.backup-allow-deletes`; a missing file or a file that is not a number counts as 0. Add `galleryDiskUsage(): Promise<{bytes:number, files:number}>`: it walks `<uploads>/gallery`, skipping `tmp/`. Export both.
- Modify: `server/routes/gallery.js`:
  - **`DELETE /media/:id`.** Keep `authorize(...GALLERY_EDIT)`.
    - Inside the transaction, refuse a non-owner when the photo's `near_duplicate_of IS NULL`: 403 `Only the owner can delete photos for good.`
    - When the deleted photo was the design's last one, also set `deleted_at = NOW()`, and remove the design's `gallery_link_designs` and `gallery_design_tags` rows.
    - Response: `{ deleted:true, design_archived, design_deleted, bytes_freed }`. `bytes_freed` is the summed size of the removed files, measured before unlink.
    - Call `noteDeletedFiles(count of files actually removed)`.
  - **New `POST /designs/delete-forever`, `authorize('owner')`.**
    - Body: `{ design_ids }`. Use `idList(..., BULK_MAX)`; an empty or bad list gets 400 `Pick between 1 and 500 designs.`
    - In one `withTransaction`, lock the rows with `FOR UPDATE`.
    - Every id must exist, have `archived_at IS NOT NULL`, `merged_into_id IS NULL` and `deleted_at IS NULL`. Otherwise answer 400 `Only archived designs can be deleted for good. Archive them first.` and change nothing.
    - Clear `near_duplicate_of` on media pointing at the doomed media, then delete the doomed media rows.
    - Delete the designs' `gallery_link_designs` and `gallery_design_tags` rows.
    - Set `deleted_at = NOW(), cover_media_id = NULL, updated_at = NOW()`.
    - After commit: `removeFiles`, then `noteDeletedFiles`. Answer `{ deleted: n, files_removed, bytes_freed }`.
    - `sale_items` is never touched.
  - **`POST /designs/:id/unarchive`.** A deleted design answers 404 `NOT_FOUND`.
  - **`GET /backup-status`.** Add `gallery_bytes` from `galleryDiskUsage()`; on any fs error it is `null`.
- Modify: `server/scripts/backup-uploads.sh`.
  - Read N from `$UPLOADS_DIR/.backup-allow-deletes`: the digits only, default 0.
  - Use `--max-delete $((1000 + N))`, and also `--exclude ".backup-allow-deletes"`.
  - After a successful sync, rewrite the file as `max(0, current − N)`, re-read at that moment, so deletes made during the sync are kept.
  - The empty-source guard stays.
- Modify: `VPS_DEPLOYMENT_GUIDE.md`, the backup section. Add one paragraph on the allow-deletes count.
- Modify: `app/src/services/api.js`. Add `galleryDeleteForever(ids)` for `POST /gallery/designs/delete-forever`.
- Modify: `app/src/utils/gallery.js`, adding these exports:
  - `formatBytes(n)`:
    - `null` or not a number gives `''`;
    - under 1 MB gives `"0.4 MB"`, one decimal;
    - under 1 GB gives `"120 MB"`, rounded;
    - otherwise `"3.2 GB"`, one decimal.
  - `deletePhotoConfirm(code, isLast)`:
    - when `isLast`: `{ title: 'Delete this photo for good?', message: \`This is the last photo of ${code}, so ${code} is deleted too. It cannot be undone.\` }`;
    - otherwise the message is `'It will be removed from the shop server. It cannot be undone.'`
  - `deleteForeverConfirm(n, code)`:
    - title `Delete ${code} for good?` when n is 1, else `Delete ${n} designs for good?`;
    - message `All photos and videos are removed from the shop server. Past orders keep the code. It cannot be undone.`
  - `freedCopy(n, bytes)`: `Deleted ${n} design(s). Freed ${formatBytes(bytes)}.` When bytes is unknown or 0, drop the "Freed" part. Use "design" for 1, "designs" otherwise.
- Modify: `app/src/screens/GalleryDesignScreen.js`:
  - For the owner only, a "Delete photo" control (trash icon, label text, ≥44 px) for the photo currently shown. Confirm uses `deletePhotoConfirm` with `confirmLabel: 'Delete for good'` and `destructive: true`.
  - After success: `markGalleryDirty()`. If `design_deleted`, `navigation.goBack()`, otherwise reload.
  - On an archived design, owner only, a "Delete for good" button under Bring back. It uses `deleteForeverConfirm(1, code)`, then `api.galleryDeleteForever([id])`, then `markGalleryDirty()`, an alert with `freedCopy`, then go back.
  - Keep the existing near-duplicate "Remove this one" as it is.
- Modify: `app/src/screens/GalleryScreen.js`. In the Archived filter (`archived` true) and only for the owner, select mode offers one action, `{ key: 'forever', label: 'Delete for good', icon: 'trash-outline' }`. It confirms with `deleteForeverConfirm(n, firstCode)`, calls `galleryDeleteForever(ids)`, shows `freedCopy` and runs `afterAction()`. Update the comment that says there are no bulk actions there.
- Modify: `app/src/screens/GallerySettingsScreen.js`. Under the backup line, when `gallery_bytes` is a number: `Gallery photos use ${formatBytes(bytes)} on the server.`
- Tests:
  - `server/scripts/verify-gallery.js`, new checks:
    - owner delete-forever on an archived design removes its files from disk; that design gets 404 for the owner; it is not in `archived=1`; a merged-away code pointing at it gets 404; its sale_items row is unchanged; the public link no longer lists it;
    - delete-forever on a live design gets 400 and nothing changes;
    - a manager calling delete-forever gets 403;
    - a manager calling `DELETE /media` on an unflagged photo gets 403;
    - owner `DELETE` of a design's only photo gives `design_deleted: true` and then 404;
    - `.backup-allow-deletes` grows by the number of files removed;
    - `backup-status` has a numeric `gallery_bytes`;
    - unarchive of a deleted design gets 404.
  - `app/scripts/test-gallery.js`: `formatBytes` (0.4 MB, 120 MB, 3.2 GB, null), and each copy function's exact strings.
- Commit as `feat(gallery): delete for good (owner only) to free server space`.
