# Shift pass + gallery lock — design (2026-12-23)

Branch `feature/shift-pass-gallery-lock`, stacked on `fix/whatsapp-paste-v2` (PR #70, open).

## 1. Why

The owner's gallery holds exclusive designs. Staff can leak them today, and staff can see shop sales from anywhere:

- Every gallery file, including the clean full-quality original, is served by `express.static('/uploads')` with no login (`server/server.js`). A copied address works from anywhere, forever.
- Staff browse clean (unwatermarked) photos. The watermark is only on what customers see.
- Login (`/auth/login`, `/auth/staff-login`) and clock-in (`/attendance/clock-in`) never check where the person is. Clock-in stores GPS but the server never compares it with the shop. A counter staff member at home sees everything their role sees, including sales.

Owner's goal, in their words: stop leaks of exclusive images by staff — limit who can see them and when, with the watermark burned in at upload, so a screenshot or a photo taken with another phone is still marked. And counter staff must not be able to open sales figures from outside the shop.

**Honest limits (stated to the owner):** no app can stop a second phone photographing the screen; iPhone and web cannot block screenshots. The answer to those is deterrence and traceability: the viewer's name on every picture plus a log of who opened what.

## 2. Decisions the owner made

- Gallery viewing only while clocked in (and, per §4, holding a shift pass).
- The design in the previous message is approved: signed short-lived file links; role ticks in Settings (florists off by default); logo burned into stored pictures at upload, viewer name stamped for staff; clean original kept, owner-only; Android screenshot block; view log for the owner.
- Shop has Wi-Fi. Use the shift pass + shop Wi-Fi check.
- **Keep an approved shop device that stays in the shop and "works as it is"** — staff log in with code + PIN there exactly like today, no scan.
- Staff must be able to work from their own phones during rush.

## 3. Approaches considered

1. **Approved devices only** — rejected: blocks rush-time own phones; an approved personal phone still works from home.
2. **GPS geofence** — rejected as the main check: faked with a free app, desktops locate badly, browser asks every time.
3. **Shift pass: proof of presence at shift start (rotating code on the shop screen) + shop Wi-Fi during the shift + approved shop device(s) as the anchor** — chosen. Someone at home can neither see a 30-second code nor be on the shop's internet.

## 4. The design

### 4.1 Who it applies to ("gated roles")

`counter_staff`, `employee`, `florist_staff`. Not owner, not manager (own devices, trusted). Not `delivery_partner` (works outside; riders keep today's flow and have no sales/gallery access beyond today's). Not `helper` (already default-denied with their own expiry; unchanged). Not `customer`.

### 4.2 Approved shop device

- Owner or manager, logged in on the device, taps Settings → "This is a shop device" → picks the location. The device gets a random 32-byte key (SecureStore on native, localStorage on web); the server stores only its SHA-256 with `location_id`, a name ("Counter PC"), `approved_by`, `last_seen_at`, `last_ip`.
- Every request from that device carries the key in a header (`X-Shop-Device`).
- A gated-role person logged in on a shop device is **on shift by device**: no scan, no Wi-Fi check. Everything works as today.
- The shop device is how the server learns the shop's internet address: each request from it records its IP for that location (§4.4).
- The shop device shows the rotating **Start shift code** (§4.3) on the lock screen and as a dashboard tile.
- Owner/manager see the list of shop devices (name, location, last seen) and can remove one. Removing it makes the key worthless immediately.

### 4.3 Shift pass (staff's own phone)

- **Start shift:** the staff member opens the app on their phone, taps "Start shift", scans the code on the shop device (or a manager's/owner's phone — they can show the same code from their dashboard). Taps: open app → Start shift → scan = 2 taps + scan. A 6-digit number under the QR can be typed instead (no camera / camera broken / web without camera).
- The code is an HMAC of (location, 30-second window) with a server secret; the server accepts the current and previous window only. Each code is one-use per person per window is not needed — it proves "can see the shop screen right now".
- On a valid scan the server checks: the person is assigned to that location (same rule as clock-in, including the legacy "no assignments = allowed"); the phone is on the shop Wi-Fi (if the Wi-Fi check is on). Then it clocks them in (or, if already clocked in today and not out, keeps that record) and creates a **pass** bound to (user, phone's device id, location).
- **Device id:** a random id the app creates once per install and sends on every request (`X-Device-Id`). The pass works only from the phone that scanned.
- **Pass ends** at the earliest of: clock-out (any path), the location's closing time + 60 minutes (from `operating_hours`; midnight shop-local if none set), the owner/manager ending it from the staff list, the person logging out on that phone.

### 4.4 Shop Wi-Fi check (during the shift)

- "On shop Wi-Fi" = the request's IP (Express `req.ip`; `trust proxy` 1 is already set) matches an address seen from that location's shop device in the last 24 h. IPv4: exact match. IPv6: same /64 prefix (each phone gets its own IPv6 address on the same network).
- **Grace:** after the last on-Wi-Fi request, a pass keeps working for 3 minutes off Wi-Fi (phones hop to mobile data when Wi-Fi is weak).
- After that, the phone shows the **"Connect to shop Wi-Fi"** screen (§4.6) and every gated request is refused until it is back on the Wi-Fi; nothing else changes, the pass is not ended.
- Owner setting `shift_wifi_check` on/off (default on). Off = scan + time limits only. This is the escape hatch if the shop internet setup confuses the check (e.g. a second router, a provider that changes addresses per device).
- New learned address for a location that differs from all addresses in the last 7 days → in-app notification to owner ("Shop internet address changed to …, seen from Counter PC"). This catches a shop device taken home.

### 4.5 The server gate

In `authenticate` (same place helpers are default-denied): for a gated role, a request passes if **any** of:
1. it carries a valid shop-device key, or
2. it carries a device id with an active pass, and (Wi-Fi check off, or on shop Wi-Fi, or within grace).

Otherwise it is refused with 403 and a code `OFF_SHIFT` (no pass) or `OFF_WIFI` (pass but off Wi-Fi), except for a short **off-shift allowlist** (pattern: `server/utils/helper-routes.js`): `GET /auth/me`, login/logout, the shift routes (start, status), own attendance read, own pay read (staff-money "my" views), own notifications list is **not** allowed (notifications carry order details).

Owner setting `shift_pass_required` on/off (default **off** at deploy so nothing breaks before the shop device is approved; the owner turns it on from Settings after approving the counter PC — the Settings card walks through this). Owner-only, audited.

Push notifications: not sent to a gated-role person who has no active pass/shop-device session at that moment (order details otherwise show on a phone at home).

### 4.6 What the staff member sees

- **Off shift** (at home, or at the shop before scanning): a full-screen card "You're not on shift. Sales, orders and photos open at the shop. Tap Start shift and scan the code on the counter screen." Buttons: Start shift (primary), My attendance, My pay, Log out.
- **Off Wi-Fi** (pass active, grace over): "Connect to the shop Wi-Fi to keep working." Buttons: Try again (primary), My attendance, Log out. Small line: "Using a VPN or iCloud Private Relay? Turn it off." My attendance and Log out are there so that someone who went home without clocking out (case 8) is not stuck: they can still clock out.
- **Pass ended** at closing: same Off shift card with "Your shift ended at 10:00 PM."
- Any screen already open when the gate refuses switches to the right card (central API error handler, like the helper expiry handling).

### 4.7 Gallery protection

- **No public gallery files.** Requests to `/uploads/gallery/**` are refused by middleware placed before `express.static`. Staff/owner pictures come from `GET /api/gallery/file/:mediaId/:size?exp&sig` — a signed link (HMAC of media, size, user id, expiry; 10 minutes) because `<img>` cannot send the auth header. The gallery list/detail APIs return these signed links only to a request that passed the gate.
- Customer share links and `/slip/:token` keep working: their pages get watermarked pictures through their own token routes (never a bare `/uploads/gallery/...` path).
- **Watermark at upload:** on upload, the stored staff/customer copies (thumb, display) are made with the logo burned in; the clean full-quality original is moved to a private folder outside `uploads/` and is downloadable only by the owner (`GET /api/gallery/original/:mediaId`). Existing photos: the background backfill (already in PR #70) makes the watermarked copies; originals already in `uploads/gallery` become unreachable via the public-path block, so nothing needs to move for them.
- **Viewer stamp:** pictures served to staff, managers and florists also carry "<name> · <date>" in small repeated text, made on demand and cached per (media, size, user, day). Owner sees no stamp.
- **Who may browse:** owner Settings → "Who can see the gallery" role ticks (manager, counter staff, employee, florist), florist off by default. The existing role lists stay the maximum; ticks only narrow.
- **View log:** opening a design, sharing, downloading the original → one row (user, design, action, device id, time). Owner screen: gallery → "Who viewed" per design, and per person.
- **Android app:** screenshots and screen recording blocked on gallery screens (`expo-screen-capture`, new dependency → new native build). iPhone/web: on the native iPhone app, a screenshot is detected and logged; web cannot detect.

## 5. Real-world cases

| # | Situation | What happens |
|---|---|---|
| 1 | Counter staff already logged in at home (old 7-day session) when this deploys and the owner switches it on | Next request is refused `OFF_SHIFT`; app shows the Off shift card. Sales, orders, customers, register, gallery all refuse. They can see their own attendance and pay, or log out. |
| 2 | Counter staff logs in fresh at home | Login works (PIN/password unchanged); lands on Off shift card. |
| 3 | Same person arrives at the shop, phone joins shop Wi-Fi | Still Off shift until they scan. Tap Start shift → scan the counter screen → clocked in, everything opens, gallery included. |
| 4 | Arrives at shop but phone is on mobile data | Scan is refused: "Your phone isn't on the shop Wi-Fi. Join <shop> Wi-Fi and scan again." |
| 5 | Staff uses the counter PC (approved shop device) | Works exactly as today: code + PIN, no scan, no Wi-Fi check. Gallery needs them clocked in — if not, one tap "Clock in" on the counter PC (presence is proven by the device). |
| 6 | Rush: 4 counter staff on own phones | Each scans once at shift start (seconds each). Several can scan the same code. |
| 7 | Staff steps out for tea / delivery to a car | Phone leaves Wi-Fi; 3-minute grace, then Connect to shop Wi-Fi card; back inside it works again, no rescan. |
| 8 | Staff goes home without clocking out | Off Wi-Fi card from the moment they leave; pass ends at closing + 60 min. Attendance stays open as today (not changed). |
| 9 | Colleague at shop sends a photo of the code to someone at home | Code expires in 30–60 s, and the home phone isn't on shop Wi-Fi → refused. |
| 10 | Staff logged in on two phones | Only the phone that scanned has a pass. The other shows Off shift. |
| 11 | Shop internet provider changes the address | The shop device's next request records the new address; phones on Wi-Fi match it. If the shop device is off all morning, the first staff scan fails "Shop screen hasn't been on today — open the app on the counter PC first" (no fresh address). |
| 12 | Counter PC off / broken | Manager or owner shows the code from their phone. If nobody can, owner turns Wi-Fi check off or the shift pass off in Settings (audited). |
| 13 | Shop device's browser data cleared | Its key is gone; it behaves like any phone until owner/manager re-approves it (one tap). Old entry can be removed from the list. |
| 14 | Shop device taken home | Its new home address triggers the owner notification; owner removes the device. |
| 15 | Phone camera doesn't work | Type the 6-digit number under the QR. |
| 16 | Late closing, staff still working after closing + 60 min | Pass ends → Off shift card; scan again at the counter (one scan). |
| 17 | Rider | Not gated; unchanged. |
| 18 | Helper | Unchanged (own rules). |
| 19 | Manager / owner | Not gated. Manager's gallery pictures carry their name stamp; owner sees clean in-app and can download originals. |
| 20 | Customer opens a share link or slip | Unchanged: watermarked pictures through the token route. |
| 21 | Someone copies a gallery picture address | Signed link stops working after 10 minutes; bare `/uploads/gallery/...` paths are refused for everyone. |
| 22 | Staff screenshots / photographs gallery on their phone | Android app: screenshot blocked. Otherwise the picture carries the logo + their name and date; the view log shows they opened that design. |
| 23 | Two shop locations | Codes, passes and learned addresses are per location; a pass for Shop A doesn't count at Shop B. |
| 24 | Push notification about a new order while staff is at home | Not sent to them (no active pass). |
| 25 | VPN / iCloud Private Relay on staff phone at the shop | Address doesn't match → Off Wi-Fi card with the VPN hint. |

## 6. Data (additive only)

- `shop_devices` (id, location_id, name, key_hash unique, approved_by, created_at, last_seen_at, last_ip, removed_at).
- `shop_network_addresses` (location_id, address_or_prefix, family, first_seen_at, last_seen_at, seen_from_device_id).
- `shift_passes` (id, user_id, location_id, device_id, attendance_id, started_at, ends_at, ended_at, ended_reason, last_onsite_at).
- `gallery_view_log` (id, user_id, design_id, media_id null, action, device_id, created_at).
- Settings: `shift_pass_required` '0', `shift_wifi_check` '1', `gallery_roles` 'manager,counter_staff,employee'.
- Gallery originals: new column `gallery_media.private_hq_path` for uploads after this change.

## 7. Non-goals

- Changing attendance rules (late, auto clock-out), rider flows, helper flows.
- Protecting non-gallery uploads (product photos, voice notes, UPI QR) — still public paths; noted.
- Hiding sales totals from counter staff while on shift — unchanged role visibility.
- GPS checks.

## 8. Left to the builder

- The exact off-shift allowlist route strings (enumerate from `server/server.js` mounts).
- Caching so the gate adds at most one async query per request (in-memory cache of learned addresses and active passes, invalidated on change). The gate must use the async pg layer, not the sync one.
- The central app handler for `OFF_SHIFT` / `OFF_WIFI`.

## 9. Builder-check resolutions (my calls, marked for owner review)

These override anything above that says otherwise.

1. **"Burned in at upload" means no one but the owner ever receives a clean file — not that the clean file is destroyed.** Keep PR #70's model: clean files stay stored (inside `uploads/`, so `backup-uploads.sh` still backs them up and delete-for-good still works), but `/uploads/gallery/**` is blocked for everyone; staff, managers and customers only ever receive watermarked copies (`wm_*`), made at upload time and rebuilt by the existing backfill when the logo changes. No `private_hq_path` column, no file moves. The watermark on/off switch no longer applies to staff views (staff always get the watermark); it keeps its current meaning for customers. Owner gets clean files in-app and can download the original.
2. **Videos:** at upload (and by the background backfill for existing videos) ffmpeg (already bundled, `ffmpeg-static`) makes a logo-watermarked video copy. Staff and customers get only that copy, through signed/token routes. The viewer-name stamp is not put on videos (a per-person video encode is too heavy); the view log still records who opened it. If ffmpeg is missing or fails, staff and customers see the poster picture only, with "Video not available" — never the clean video. This closes the PR #70 video gap.
3. **Off-shift allowlist also includes:** clock-out (`POST /attendance/clock-out`, own record only) and the geofence event route (`/staff/geofence-event`), so leaving the shop and auto clock-out keep working. Auto clock-in still happens as today; it does not create a pass (a pass needs the scan or a shop device).
4. **Live socket messages** (`server/utils/live.js`, `live:notification`) are gated like push: not sent to a gated-role person with no active pass or shop-device session.
5. **Gallery needs an open clock-in for everyone except the owner** — managers too (owner asked "only while clocked in"), and this applies even while `shift_pass_required` is off. For gated roles it also needs a pass or a shop device once `shift_pass_required` is on. Owner: no clock-in needed, no name stamp, anywhere.
6. **IPv6 / IPv4 mismatch:** the shop device records the address of every request it makes; the app on a shop device additionally calls a tiny `GET /api/shift/ping` every 5 minutes so the address stays fresh. Deploy check (written into the deploy notes): if the API domain has an IPv6 (AAAA) record, either drop it or set `shift_wifi_check` off until both address families have been learned; the owner Settings card shows the learned addresses so this is visible. A phone refused by the Wi-Fi check sees "Ask the manager to check Settings → Shift pass" after two failed tries.
7. **Signed links** (10 min) work from anywhere once issued; accepted (case 21). They are only issued to a request that passed the gate.
8. **Order-line pictures that point into `uploads/gallery/`:** the builder checks the bench (copy of production) for `sale_items.image_url LIKE '%/uploads/gallery/%'` and any other column pointing there. Any such picture is served through a signed watermarked route to staff and riders, and through the slip/track token routes to customers; the block must not leave a broken picture on an existing order.

## 10. Owner's additions after review (2026-12-23)

1. **Watermark stronger.** The tiled watermark is too faint (`WM_OPACITY = 0.13` in `server/utils/gallery-media.js`). Raise it to **0.22** for every watermarked copy (staff and customer), and the viewer-name stamp to a matching strength. Changing it bumps the watermark version so the existing background backfill rebuilds all copies. Check on a light photo and a dark photo that the design is still clearly visible under it.
2. **Managers do not need to clock in to view the gallery.** This replaces §9 item 5: the clock-in requirement applies only to the gated roles (counter staff, employee, florist). Managers and the owner can view without clocking in. Managers still get their name stamp and their views are logged.
