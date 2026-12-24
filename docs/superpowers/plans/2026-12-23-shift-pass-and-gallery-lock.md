# Shift pass + gallery lock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Counter staff, employees and florists can only use the app (sales, orders, gallery) at the shop — on an approved shop device, or on their own phone after scanning the rotating Start shift code while on shop Wi-Fi — and gallery files are never served clean to anyone but the owner.

**Architecture:** A gate in `authenticate` (next to the helper default-deny) checks a shop-device key header or a device-bound shift pass plus the request IP against addresses learned from the shop device. Gallery files under `/uploads/gallery/**` are refused by middleware before `express.static`; staff get short-lived signed links to watermarked + name-stamped copies, customers get token routes. App sends `X-Device-Id` / `X-Shop-Device` on every request and shows Off shift / Off Wi-Fi cards on `OFF_SHIFT` / `OFF_WIFI`.

**Tech Stack:** Express, pg via `server/config/database-async.js`, sharp, ffmpeg-static, qrcode (server), Expo React Native + React Navigation, jsqr scanner (existing `app/src/components/scan/`), new `expo-screen-capture`.

**Spec:** `docs/superpowers/specs/2026-12-23-shift-pass-and-gallery-lock-design.md` — read it whole, especially §5 (cases), §9 and §10, which override earlier sections.

## Global Constraints

- Schema additive only (`ensureCoreTables`/`ensureColumn` pattern in `server/config/database.js`); read the `db-migration-safety` skill before Task 1.
- New/touched server code uses the async layer (`database-async.js`), never the sync `getDb()` from `database.js`. Never put an apostrophe in a SQL `--` comment.
- Gated roles: exactly `counter_staff`, `employee`, `florist_staff`. Owner, manager, delivery_partner, helper, customer are never gated by the shift pass.
- Settings defaults: `shift_pass_required` `'0'`, `shift_wifi_check` `'1'`, `gallery_roles` `'manager,counter_staff,employee'`. These three are writable only by the owner and every change is audited.
- Code window 30 s; accept current and previous window; 6 digits. Pass ends at earliest of clock-out, location closing + 60 min (from `locations.operating_hours` JSON `{monday:{open,close}}`; midnight shop-local when no close that day), owner/manager end, logout on that device. Wi-Fi grace 3 minutes. Learned addresses count for 24 h; IPv4 exact, IPv6 /64. New address not seen in 7 days → owner notification.
- Signed gallery links expire in 10 minutes. `WM_OPACITY` 0.22 (was 0.13).
- Staff-facing copy is plain language and says what to do (staff-ux-checklist skill). Exact copy below is binding where quoted.
- Refusal JSON: `{ success:false, code:'OFF_SHIFT'|'OFF_WIFI', message }`, HTTP 403.
- Customer data never goes to an outside service. Don't print tokens/keys in logs (add the shop-device header to `server/utils/redact.js`).
- Every existing verify suite must stay green; run overlapping verify scripts one at a time.

## Review Focus

1. A gated person already logged in (old token, no device header from an old app build) — must get `OFF_SHIFT` when `shift_pass_required='1'`, and nothing changes while it is `'0'`. (Task 3 test.)
2. Shop device whose request IP changes mid-day — the new address is learned, old one still valid for 24 h, phones on either pass. (Task 2 test.)
3. Order line pictures stored as clean `/uploads/gallery/...` paths on old sales — must still show (watermarked) on Sale Details, slip and tracking after the block. (Task 5 test.)
4. Clock-out from home with no pass, and the geofence auto clock-out — must still work while `shift_pass_required='1'`. (Task 3 test.)
5. Socket `live:notification` and push for an order while the counter staff is off shift — not delivered; the notification row is still saved. (Task 4 test.)

---

### Task 1: Data, settings and pure rules

**Files:**
- Modify: `server/config/database.js` (tables + settings seeds)
- Create: `server/utils/shift-rules.js`
- Test: `server/scripts/test-shift-units.js`

**Interfaces:**
- Produces (tables): `shop_devices(id, location_id, name, key_hash UNIQUE, approved_by, created_at, last_seen_at, last_ip, last_user_id, removed_at)`; `shop_network_addresses(id, location_id, address, family, first_seen_at, last_seen_at, seen_from_device_id, UNIQUE(location_id,address))`; `shift_passes(id, user_id, location_id, device_id TEXT, attendance_id, started_at, ends_at, ended_at, ended_reason, last_onsite_at)` with index on `(user_id, device_id) WHERE ended_at IS NULL`; `gallery_view_log(id, user_id, design_id, media_id, action, device_id, created_at)` with index `(design_id, created_at)`; `gallery_media.wm_video_path TEXT`, `gallery_media.wm_video_version TEXT`; settings rows above.
- Produces (`shift-rules.js`, pure, no DB):
  - `networkKey(ip: string) -> {address: string, family: 4|6} | null` — strips `::ffff:` IPv4-mapped prefix; IPv6 → first 4 hextets of the expanded address joined with `:` plus `::/64`.
  - `sameNetwork(ipA, ipB) -> boolean`
  - `shiftCode(secret: string, locationId: number, windowIndex: number) -> string` (6 digits, HMAC-SHA256 of `${locationId}:${windowIndex}`, zero-padded)
  - `codeWindow(nowMs: number) -> number` (`Math.floor(nowMs/30000)`)
  - `checkShiftCode(secret, locationId, code, nowMs) -> boolean` (current or previous window, constant-time compare)
  - `passEndsAt(operatingHoursJson: string|null, startedAt: Date, tz: string) -> Date` (close + 60 min that day, shop-local; midnight next day when no close; if close+60 is already past at start, midnight next day)
  - `withinGrace(lastOnsiteAt: Date|null, nowMs) -> boolean` (≤ 3 min)

- [ ] **Step 1: Write failing tests** in `test-shift-units.js` (plain node asserts, same style as `test-gallery-units.js`):
  - `networkKey('49.36.10.5')` → `{address:'49.36.10.5', family:4}`; `networkKey('::ffff:49.36.10.5')` same; `sameNetwork('2401:4900:1c3a:12ab:1::5','2401:4900:1c3a:12ab:ffff::9')` true; `sameNetwork('2401:4900:1c3a:12ab::1','2401:4900:1c3a:12ac::1')` false; `sameNetwork('49.36.10.5','49.36.10.6')` false; `networkKey('')` null.
  - `checkShiftCode(s,4,shiftCode(s,4,codeWindow(t)),t)` true; previous window true; two windows back false; other location false; `'12345'` false.
  - `passEndsAt('{"tuesday":{"open":"09:00","close":"21:00"}}', <Tue 10:00 Asia/Kolkata>, 'Asia/Kolkata')` → Tue 22:00 IST; with `null` hours → Wed 00:00 IST; started Tue 22:30 with close 21:00 → Wed 00:00 IST.
  - `withinGrace(now-170s)` true, `withinGrace(now-190s)` false, `withinGrace(null)` false.
- [ ] **Step 2:** `node server/scripts/test-shift-units.js` → fails (module missing).
- [ ] **Step 3:** Implement `shift-rules.js`; add tables/columns/settings in `database.js` (idempotent, additive). Code secret: env `SHIFT_CODE_SECRET`, falling back to a value derived from `JWT_SECRET` via HMAC (`'shift-code'` label) — never a per-process random value (multi-process mismatch, see CLAUDE.md `TRACKING_LINK_SECRET` note).
- [ ] **Step 4:** Test passes; boot the server against the bench DB twice (idempotent) and confirm tables exist.
- [ ] **Step 5: Commit** `feat(shift): tables, settings and shift rules`

### Task 2: Shop devices, address learning, Start shift code

**Files:**
- Create: `server/utils/shop-device.js`, `server/routes/shift.js`
- Modify: `server/middleware/auth.js` (recognise device), `server/server.js` (mount `/api/shift`), `server/utils/redact.js`
- Test: `server/scripts/verify-shift-pass.js` (new suite, uses `scripts/lib/verify-harness.js`; extend the harness `api()` with an optional `headers` arg without changing existing callers)

**Interfaces:**
- Consumes: Task 1 tables and `networkKey`, `shiftCode`, `codeWindow`.
- Produces:
  - `identifyShopDevice(db, rawKey) -> {id, location_id, name} | null` (by SHA-256; ignores `removed_at`), cached in memory 60 s, cache cleared on remove.
  - `learnAddress(db, device, ip) -> Promise<void>` — upsert into `shop_network_addresses`; updates `shop_devices.last_seen_at/last_ip/last_user_id`; if address not seen for that location within 7 days, `notifyByRole({roles:['owner'], title:'Shop internet address changed', body:'Seen from <device name>. If this device is not at the shop, remove it in Settings → Shift pass.'})`. Throttle DB writes per (device, address) to once a minute.
  - `isShopAddress(db, locationId, ip) -> Promise<boolean>` (seen within 24 h, `sameNetwork`), cached 60 s per location.
  - `req.shopDevice` set in `authenticate` when header `X-Shop-Device` is valid (any role).
  - Routes (all under `authenticate`):
    - `POST /api/shift/shop-devices` (owner, manager) body `{location_id, name}` → `{ id, key }` (key = 32 random bytes base64url, returned once only).
    - `GET /api/shift/shop-devices` (owner, manager) → list with `last_seen_at`, `last_ip`, `location_id`, `name`; `GET /api/shift/addresses?location_id=` (owner) → learned addresses.
    - `DELETE /api/shift/shop-devices/:id` (owner, manager) → sets `removed_at`.
    - `GET /api/shift/ping` (any) → `{ok:true, shop_device: bool}`.
    - `GET /api/shift/code?location_id=` — allowed for a request from a shop device (its own location) or owner/manager (any location) → `{ code, qr_svg, seconds_left, location_id }`. QR payload `petal-shift:<location_id>:<code>`.
- [ ] **Step 1: Failing checks** in `verify-shift-pass.js`: manager creates device → key returned once, list never contains key/hash; request with key + `X-Forwarded-For: 49.36.10.5` records address; second request from `49.36.99.1` records a second address and creates one owner notification; repeat of first address creates none; removed device's key no longer identifies; `GET /shift/code` refused 403 for counter_staff without device, allowed with device key, allowed for manager; code from the route passes `checkShiftCode`.
- [ ] **Step 2:** run → fails.
- [ ] **Step 3:** Implement. Add `x-shop-device` to redaction.
- [ ] **Step 4:** run → passes.
- [ ] **Step 5: Commit** `feat(shift): approved shop devices, learned shop address, start shift code`

### Task 3: Shift pass and the gate

**Files:**
- Create: `server/utils/shift-gate.js`, `server/utils/shift-routes.js` (off-shift allowlist, same shape as `helper-routes.js`)
- Modify: `server/middleware/auth.js`, `server/routes/shift.js`, `server/routes/attendance.js` (clock-out ends passes), `server/routes/staff-management.js` (geofence clock-out ends passes), `server/routes/auth.js` (logout route if present, else `POST /api/shift/leave`)
- Test: `server/scripts/verify-shift-pass.js`

**Interfaces:**
- Consumes: Task 2 `req.shopDevice`, `isShopAddress`; Task 1 rules.
- Produces:
  - `GATED_ROLES = ['counter_staff','employee','florist_staff']`
  - `gateCheck(db, user, req) -> Promise<{ok:true, via:'not_gated'|'off'|'shop_device'|'pass', pass?} | {ok:false, code:'OFF_SHIFT'|'OFF_WIFI', message}>`; when allowed via pass on shop Wi-Fi, updates `last_onsite_at` (throttled once a minute).
  - `activePass(db, userId, deviceId) -> pass|null` (not ended and `ends_at > now`; lazily sets `ended_reason='closing'` when past).
  - `endPasses(db, {userId, deviceId?, reason}) -> Promise<number>`
  - `hasLiveSession(db, userId) -> Promise<boolean>` — not gated, or `shift_pass_required='0'`, or an active pass, or a shop device with `last_user_id = userId` seen in the last 15 min. (Used by Task 4.)
  - `isOffShiftAllowed(method, fullPath)` with entries: `GET /api/auth/me`, `POST /api/auth/logout` (if exists), `GET /api/shift/status`, `POST /api/shift/start`, `POST /api/shift/leave`, `GET /api/shift/ping`, `POST /api/attendance/clock-out`, own attendance reads (`GET /api/attendance/my…` — enumerate the actual routes the AttendanceScreen calls), `POST /api/staff/geofence-event`, own pay reads (enumerate routes `PayAccount`/my-pay screens call), `POST /api/notifications/register-token`, `POST /api/notifications/release-token`, `GET /api/settings/shop-info`.
  - Routes: `POST /api/shift/start` body `{location_id, code}` (gated roles, plus manager/owner get 400 "Managers and the owner don't need a shift pass."); `GET /api/shift/status` → `{required, wifi_check, state:'not_gated'|'shop_device'|'on'|'off_wifi'|'off', pass:{ends_at, location_id}|null, ended_reason}`; `POST /api/shift/leave`; `GET /api/shift/passes?location_id=` and `POST /api/shift/passes/:id/end` (owner, manager).
- Start rules: requires `X-Device-Id` (8–64 chars `[A-Za-z0-9_-]`) else 400 "Update the app, then try again."; code invalid → 400 "That code has changed. Scan the code on the counter screen again."; not assigned → 403 same message as clock-in; Wi-Fi check on and not shop address → 403 `OFF_WIFI` "Your phone isn't on the shop Wi-Fi. Join the shop Wi-Fi and scan again."; no address learned in 24 h for the location → 409 "The counter screen hasn't been on today. Open the app on the counter computer first."; then reuse the existing open attendance record for today or clock in through the same code path as `POST /attendance/clock-in` (extract the insert into a shared function; method `'shift_scan'`), end any other active pass of this user, insert pass with `ends_at = passEndsAt(...)`.
- Gate placement: after the helper check in `authenticate`; only when `shift_pass_required='1'` (setting cached 30 s) and role gated and route not allowlisted. Messages: `OFF_SHIFT` "You're not on shift. Sales, orders and photos open at the shop. Tap Start shift and scan the code on the counter screen."; `OFF_WIFI` "Connect to the shop Wi-Fi to keep working."
- [ ] **Step 1: Failing checks:** with required `'0'` a counter_staff with no headers reads `/api/sales` fine; set `'1'` → same call 403 `OFF_SHIFT`; `/api/auth/me` and clock-out still 200; start with wrong code 400; start from `X-Forwarded-For` not learned → `OFF_WIFI`; start with valid code from learned address → 200, attendance open, `/api/sales` 200 with same device id; other device id → `OFF_SHIFT`; same device from other IP within grace → 200 (set `last_onsite_at` to now-60s), at now-200s → `OFF_WIFI`; `shift_wifi_check='0'` → 200 from any IP; clock-out → pass ended, next call `OFF_SHIFT`; shop-device key → 200 without pass; manager never gated; pass with `ends_at` in the past → `OFF_SHIFT` and status shows `ended_reason:'closing'`; geofence exit event works off shift; owner-only write of the three settings (manager gets 403 via `PUT /api/settings`).
- [ ] **Step 2:** run → fails. **Step 3:** implement. **Step 4:** run → passes; then run `verify-identity-roles.js`, `verify-helpers.js`, `verify-attendance-payroll.js`, `verify-shift-work.js` → all green.
- [ ] **Step 5: Commit** `feat(shift): shift pass and the off-shift gate`

### Task 4: No order details to off-shift staff (push + socket)

**Files:**
- Modify: `server/routes/notifications.js` (`createNotification`: filter `ids` for `safeEmit` and `pushToUsers` through `hasLiveSession`; rows still inserted for everyone), `server/utils/live.js` (`socketUserFor`: a gated user with no live session joins no rooms when required `'1'`; `recheckSockets` called from shift start/end/leave/clock-out so a socket gets its rooms after Start shift)
- Test: `server/scripts/verify-shift-pass.js`, plus `verify-alerts.js` and `verify-live.js` stay green

**Interfaces:** Consumes `hasLiveSession(db, userId)` from Task 3.

- [ ] **Step 1: Failing checks:** with required `'1'`, a notification to an off-shift counter_staff saves a row but the user's socket receives no `live:notification` and `pushToUsers` is called without that id (stub via a test hook env `PUSH_DRY_RUN` if one exists, else assert on the push log table used by `verify-alerts.js`); after Start shift the next notification arrives.
- [ ] **Steps 2–4** as usual. **Step 5: Commit** `feat(shift): keep order alerts off phones that are off shift`

### Task 5: Gallery files locked — signed links, customer token routes, line pictures

**Files:**
- Create: `server/utils/gallery-signed.js`, `server/routes/gallery-files.js`
- Modify: `server/server.js` (middleware before `express.static` refusing `/uploads/gallery/**` with 404; mount files router), `server/utils/gallery-query.js` (`url()` → signed URLs per viewer), `server/routes/gallery.js` (customer-view, share), `server/routes/gallery-public.js` (token routes), `server/routes/slip-public.js`, the sale-detail / production / delivery responses that return `sale_items.image_url`
- Test: `server/scripts/verify-gallery.js` (update expectations), `server/scripts/verify-gallery-lock.js` (new)

**Interfaces:**
- Produces:
  - `signFile({mediaId, size, userId, expMs}) -> string` and `verifyFileSig(query, nowMs) -> {mediaId,size,userId}|null` — HMAC secret derived from `JWT_SECRET` (label `'gallery-file'`); `size` ∈ `thumb|display|video|original`.
  - `fileUrlFor(user, media, size) -> string` → `/api/gallery/file/<mediaId>/<size>?u=<userId>&e=<exp>&s=<sig>` (expires 10 min).
  - `GET /api/gallery/file/:mediaId/:size` — no auth header (img tags); verifies sig; `original` only when the signing user is owner; serves owner → clean file; others → stamped copy from Task 6 (until Task 6 lands, the `wm_*` copy). `Cache-Control: private, max-age=600`.
  - `GET /api/gallery-public/:token/file/:mediaId/:size` — serves the `wm_*` copy (and `wm_video_path` for video, Task 7) only when the media belongs to a design on that live link; same rate limiter as the public page.
  - `lineImageUrl(user, imageUrl) -> string` — if `imageUrl` points into `uploads/gallery/`, map to the media row (same matching as `slip-public.js` line 81–90) and return `fileUrlFor(user, media, 'display')`; else unchanged. Slip and track pages use their token routes for the watermarked copy.
- [ ] **Step 1: Failing checks:** `GET /uploads/gallery/<any clean path>` → 404 (no auth, with auth); `GET /uploads/gallery/wm/<path>` → 404; design detail as counter_staff returns only `/api/gallery/file/` URLs that load 200 and expire (sign with exp in the past → 403); tampered sig → 403; `size=original` signed for a manager → 403, for owner → 200 with the clean bytes' sha equal to `hq_path` file; public link page JSON has only `/api/gallery-public/<token>/file/` URLs and they load, a media id from another design → 404; a sale whose `sale_items.image_url` is `/uploads/gallery/<clean display>` shows a signed URL in `GET /api/sales/:id` that loads, and the slip page still shows a picture.
- [ ] **Step 2:** check the bench DB: `SELECT count(*) FROM sale_items WHERE image_url LIKE '%/uploads/gallery/%'` and any other column with `uploads/gallery` (grep routes for `image_url`); record the counts in the report.
- [ ] **Steps 3–4:** implement; `verify-gallery.js`, `verify-slip-and-open-requests.js`, `verify-order-flows.js`, `verify-delivery-tracking.js` green.
- [ ] **Step 5: Commit** `feat(gallery): no public gallery files; signed and token links only`

### Task 6: Stronger watermark, viewer stamp, who may see, clock-in rule, view log

**Files:**
- Modify: `server/utils/gallery-media.js` (`WM_OPACITY = 0.22`; include opacity in `watermarkVersion` so backfill rebuilds; new `stampedCopy(media, size, user, dateStr) -> relPath` cached at `gallery/wm/stamp/<userId>/<YYYY-MM-DD>/<mediaId>-<size>.jpg`, removed by a daily cleanup of folders older than today), `server/routes/gallery-files.js`, `server/utils/gallery-access.js`, `server/routes/gallery.js`
- Test: `server/scripts/verify-gallery-lock.js`, `server/scripts/test-gallery-units.js`

**Interfaces:**
- Produces:
  - `galleryAllowed(db, user, req) -> Promise<{ok:true}|{ok:false,status,message}>`: owner always; role must be in `GALLERY_BROWSE` and (role is owner/manager or listed in `gallery_roles`); gated roles need an open attendance record today ("Clock in to see the gallery.") — with `shift_pass_required='1'` the Task 3 gate already holds them. Applied to every `GALLERY_BROWSE`/`GALLERY_SELL` route and to file serving (re-checked at serve time for the user in the sig).
  - Stamp text `<name> · <D Mon YYYY>`, white with dark outline, repeated diagonally at the same strength as the logo tile; owner never stamped; manager stamped.
  - `logView(db, {userId, designId, mediaId, action, deviceId})`, actions `open|share|show_customer|original`; one `open` row per (user, design) per 10 minutes.
  - `GET /api/gallery/views?design_id=` and `GET /api/gallery/views?user_id=` (owner) → newest first, 200 max, with name, design code, action, time.
  - `PUT /api/settings` accepts `gallery_roles` from owner only (comma list ⊆ `manager,counter_staff,employee,florist_staff`).
- [ ] **Step 1: Failing checks:** watermark version changes after the opacity edit; counter_staff not clocked in → 403 "Clock in to see the gallery."; clocked in → 200; manager not clocked in → 200; florist with default roles → 403 "The owner hasn't turned on the gallery for your role."; stamped bytes differ per user and equal for two calls the same day; owner file has no stamp (sha equals the clean file); view log has one `open` row after two opens within 10 min; manager calling `/views` → 403. Unit: opacity 0.22 in the SVG layer.
- [ ] **Steps 2–4**, plus look at one stamped light photo and one dark photo by eye (save to the scratchpad and Read them) and say in the report that the design is still clearly visible.
- [ ] **Step 5: Commit** `feat(gallery): stronger watermark, viewer stamp, role switches, view log`

### Task 7: Watermarked videos

**Files:**
- Modify: `server/utils/gallery-media.js` (`makeWatermarkedVideo(srcRel, s) -> relPath` with ffmpeg `overlay` of the same tile PNG at 0.22; called after upload and by `backfillWatermarks`, one video at a time; sets `wm_video_path`, `wm_video_version`), `server/routes/gallery-files.js`, `server/routes/gallery-public.js`, `server/routes/gallery.js` (`/share` video item uses the wm copy)
- Test: `server/scripts/verify-gallery-lock.js`

**Interfaces:** `size='video'` serves `wm_video_path` to everyone but the owner (owner → clean). No `wm_video_path` → 404 and the APIs return `video_url: null` with `video_unavailable: true`; the app shows the poster with "Video not available".

- [ ] **Step 1: Failing checks** (use the tiny generated test video the existing verify-gallery uses): after upload `wm_video_path` set and file differs from clean; staff signed video URL serves the wm file; public link serves wm; when ffmpeg is forced off (env `GALLERY_NO_FFMPEG=1` test hook) the API answers `video_unavailable:true` and never the clean path.
- [ ] **Steps 2–5.** Commit `feat(gallery): videos get the watermark too`

### Task 8: App — device headers, Off shift / Off Wi-Fi, Start shift

**Files:**
- Create: `app/src/utils/deviceIdentity.js`, `app/src/screens/StartShiftScreen.js`, `app/src/components/ShiftGateCard.js`, `app/src/utils/shiftGate.js`
- Modify: `app/src/services/api.js` (every fetch, including the FormData uploads at the ~6 direct `fetch` sites, gets `deviceHeaders()`), `app/src/context/AuthContext.js` (holds `shiftState`; on `OFF_SHIFT`/`OFF_WIFI` from any request, set state → navigator shows card), `app/src/navigation/*` (register StartShift; card overlay like the lock overlay in `RootNavigator.js`)
- Test: `app/scripts/test-shift-gate.js`; `app/scripts/babel-check.js` on changed files

**Interfaces:**
- `getDeviceId() -> Promise<string>` (random 24 chars, SecureStore native / AsyncStorage web, created once); `getShopDeviceKey()/setShopDeviceKey(k)/clearShopDeviceKey()`; `deviceHeaders() -> Promise<{ 'X-Device-Id', 'X-Shop-Device'? }>`.
- `shiftCardFor(error) -> 'off_shift'|'off_wifi'|null` (pure; from `{status:403, code}`); `parseShiftQr(text) -> {locationId, code}|null` (`petal-shift:<id>:<6 digits>`).
- Card copy exactly as spec §4.6. Off shift card: primary "Start shift", then "My attendance", "My pay", "Log out". Off Wi-Fi card: "Try again" (calls `GET /shift/status`), small line "Using a VPN or iCloud Private Relay? Turn it off."; after 2 failed tries add "Ask the manager to check Settings → Shift pass."
- Start shift: camera scan using the existing `ProductScanner` decode path (jsqr / BarcodeDetector) with its own handler, plus "Type the code" field (6 digits). Location: the phone's active location, or the one in the QR. Tap count: open app (card shown) → Start shift → scan = 2 taps + scan.
- On logout: `POST /shift/leave` before clearing the token.
- [ ] **Step 1: Failing unit tests** for `shiftCardFor`, `parseShiftQr` (valid, wrong prefix, 5 digits, extra text) and that `deviceHeaders()` omits `X-Shop-Device` when no key.
- [ ] **Steps 2–4**, then on-screen check (web build against the bench, throwaway counter_staff login, never owner id 1): with required `'1'`, card appears; Start shift by typing the code from `/shift/code` (fetched as manager) with `X-Forwarded-For` impossible in a browser → run this check with `shift_wifi_check='0'`, and cover the Wi-Fi refusal by the server suite only. Also check at 375 px width.
- [ ] **Step 5: Commit** `feat(app): start shift, off-shift and off-wifi screens`

### Task 9: App — shop device setup, code display, owner settings, gallery screens

**Files:**
- Create: `app/src/screens/ShiftPassSettingsScreen.js`, `app/src/components/ShiftCodeTile.js`, `app/src/screens/GalleryViewsScreen.js`
- Modify: `app/src/screens/SettingsScreen.js` (entry "Shift pass", owner + manager; owner-only switches inside), `app/src/screens/LockScreen.js` and the counter dashboard (show `ShiftCodeTile` when this device has a shop key; refresh every 5 s from `GET /shift/code`; `GET /shift/ping` every 5 min), `app/src/screens/GallerySettingsScreen.js` (role ticks, owner), `app/src/screens/GalleryDesignScreen.js` / `GalleryScreen.js` / `GalleryShowScreen.js` (use API URLs as given — no `getMediaUrl` rewriting of signed URLs; re-fetch on 403 of an image; "Who viewed" link for owner; owner "Download original"; poster + "Video not available"), `app/package.json` (`expo-screen-capture`, Expo-58-compatible version via `npx expo install`)
- Test: `app/scripts/test-shift-gate.js` additions; babel-check

**Interfaces:**
- Shift pass settings screen: "This is a shop device" (owner/manager; picks location + name; stores key via `setShopDeviceKey`); list of shop devices with Remove; owner switches "Shift pass required" and "Check shop Wi-Fi" with the learned addresses list underneath; "On shift now" list with End shift (owner/manager). Turning "Shift pass required" on when no shop device exists for the active location shows: "Approve the counter computer as a shop device first, or staff can't start a shift." and does not switch.
- Screenshot block: `usePreventScreenCapture()` on the three gallery screens on Android native only; on iOS native `addScreenshotListener` → `POST /api/gallery/views` action `screenshot` with the open design (add `screenshot` to Task 6's actions in this task's server touch).
- [ ] **Steps 1–4** with on-screen checks: approve a device as a throwaway manager, tile shows a code that changes; counter staff on that browser logs in with PIN and works with no scan; owner screens checked as the bench owner account 192219 (never id 1); staff gallery images show the name stamp; owner sees "Who viewed".
- [ ] **Step 5: Commit** `feat(app): shop device, start shift code, shift pass settings, gallery protections`

### Task 10: Docs and full regression

**Files:** `CLAUDE.md` (new roadmap continuation entry: what, gate rules, allowlist file to update when adding an off-shift route, deploy order, deploy notes), `VPS_DEPLOYMENT_GUIDE.md` (`SHIFT_CODE_SECRET`, AAAA record note, `/uploads/gallery` now refused, Nginx must not serve `/uploads/gallery` directly if it serves `/uploads` itself — check the guide), `server/scripts/backup-uploads.sh` (exclude `gallery/wm/stamp/**`).

- [ ] Run every `server/scripts/verify-*.js` one at a time against a fresh server on the bench, and every `app/scripts/test-*.js`; record counts in the report.
- [ ] Commit `docs: shift pass and gallery lock`.
