# Rider km readings: new place + rider photo readings — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move km readings off the Expenses screen. Riders add their own readings with a required meter photo. When the owner switches it on, a rider cannot clock in or out without them.

**Architecture:** On the server, the reading insert in `server/routes/rider-km.js` is pulled into one shared function, used by the counter route (`/readings`, which now also takes an optional photo) and a new rider route (`/mine/readings`, photo required). One new util, `server/utils/rider-km-guard.js`, works out the rider's session state. That state drives both a new `GET /mine/status` and the clock-in/clock-out block in `attendance.js`, which only applies when the `rider_km_required` setting is `'1'`. In the app, a new `RiderMeterSheet` goes on the rider's Attendance screen. A new `RiderKmListScreen` is reached from the counter dashboard and the owner/manager Attendance hub. The rider lines come off `ShoppingMoneyCard`.

**Tech Stack:** Express + async pg layer (`database-async.js`), multer (already a dependency), Expo/React Native, `expo-image-picker` (already used).

**Spec:** `docs/superpowers/specs/2026-11-28-rider-km-place-design.md`

## Global Constraints

- Schema is additive only: one new column, `rider_km_readings.photo_url TEXT`, placed next to the `rider_km_*` tables in `database.js` (not at the end; this keeps clashes with PRs #50–#54 small). No apostrophes in `--` SQL comments.
- New setting `rider_km_required`, seeded `'0'` with the description `Riders must add a bike meter reading to clock in and out`. Only `'0'` or `'1'` is accepted.
- New code uses the async DB layer only. In `attendance.js` the clock handlers become `async`, and only the guard call uses `getAsyncDb()`. The rest of the handler is left as it is.
- The block applies only when `req.user.role === 'delivery_partner'` and the clock-in/out is for themself (no `user_id` override). Owner/manager/counter clock-ins for someone else, geofence auto clock-in, `missed-clock-in` and `staff-management.js` attendance edits are never blocked.
- A rider's reading time is always the server's now. A rider cannot edit or remove readings.
- Rider readings are `arrive`/`leave` only (no `typed`) and must carry a photo (JPEG/PNG/WebP, ≤5 MB, stored in `uploads/rider-km/`, URL `/uploads/rider-km/<file>`).
- Copy (exact):
  - `KM_ARRIVE_NEEDED` at clock-in: "Add your bike meter reading first. Tap Clock In again to take the photo."
  - `KM_ARRIVE_NEEDED` at clock-out: "Your Arriving bike meter reading is missing. Tap Add km reading at the top, or ask the counter to add it."
  - `KM_LEAVE_NEEDED`: "Add your Going home bike meter reading first. Tap Clock Out again to take the photo."
  - Missing photo: "Take a photo of the bike meter."
  - Camera fails: "The camera did not open. Ask the counter to add your reading."
  - Auto clock-in banner: "Add your bike meter reading" + button "Add km reading".
- Dialogs are `showAlert`/`showConfirm` only (no `Alert.alert` with buttons). Use `useSubmitGuard` on every Save.
- In `api.js` and `MainNavigator.js`, put additions next to the existing rider-km lines.
- Dev setup: copy `server/.env` from the main checkout. Run the API with `DISABLE_PUSH=1 PORT=3002 node server.js`. Clone `app/node_modules` with `cp -cR` (never a symlink). Test users only (Owner 7777, Manager 8117, Counter 7778, Rider 13855; verify scripts make their own `VerifyRKP` users). Never touch registers 83/4383/7235.

## Review Focus

1. **Split day:** a rider clocks in, out, and in again on the same day. The second clock-in needs a new Arriving reading, so the one from the morning must not count. (Task 2 test.)
2. **Counter-added reading with no photo:** this unblocks the rider, and the rider is not asked for the reading again. (Task 2 test.)
3. **The "is that big number right" 409 on a rider reading:** the uploaded file must be deleted, and a resend with `confirm_big=1` plus the photo saves exactly one reading. (Task 1 test.)
4. **Setting off:** with `rider_km_required='0'`, clock-in and clock-out work exactly as before, even with no readings. This is the old-app safety. (Task 2 test.)
5. **Retry after a dropped clock-out:** the Going home reading is saved but the clock-out request failed. A second Clock Out must not ask for another photo and must succeed. (Task 2 test via status `has_leave`; Task 4 sheet skip.)

---

### Task 1: Server — photo column, setting, shared insert, rider reading route, status

**Files:**
- Modify: `server/config/database.js` (after the `rider_km_readings` CREATE: `ensureColumn('rider_km_readings','photo_url','TEXT')` in the file's existing style; setting seed next to the other `INSERT INTO settings ... ON CONFLICT DO NOTHING`)
- Modify: `server/routes/settings.js` (PUT: normalize `rider_km_required` → `'0'|'1'`, else 400 "Pick on or off.")
- Modify: `server/routes/rider-km.js`
- Create: `server/utils/rider-km-guard.js`
- Create: `server/scripts/verify-rider-km-place.js` (same harness shape as `verify-rider-km.js`: local-DB refusal, `DISABLE_PUSH` check, JWT per user id, cleanup of only its own rows, and uploaded files)

**Interfaces:**
- Produces: `addReading(tx, { riderId, locationId, kind, meter, typedKm, readAt, note, createdBy, actorRole, photoUrl, confirmBig }) -> { reading, today_work_km, duplicate }`. This is the exact body of today's `withMoneyTx` callback in `POST /readings`, moved, plus `photo_url` in the INSERT.
- Produces: `outReading(r)` now includes `photo_url` (string or null).
- Produces: `riderKmState(db, userId) -> { required: boolean, clockedIn: boolean, hasArrive: boolean, hasLeave: boolean, arrive: reading|null }` in `rider-km-guard.js`:
  - `required` = setting `rider_km_required === '1'`.
  - `bound` = the later of today 00:00 shop-local and the rider's latest non-null `attendance.clock_out`. Convert with `parseServerDate` → `fmtLocal`, since attendance times are UTC ISO strings and `read_at` is shop-local.
  - `arrive` = the latest non-removed `kind='arrive'` reading with `read_at > bound`.
  - `hasLeave` = a non-removed `kind='leave'` reading exists with `read_at > arrive.read_at`.
  - `clockedIn` = an open attendance row today.
- Produces: `GET /api/rider-km/mine/status` (`delivery_partner` only) → `{ required, clocked_in, has_arrive, has_leave, last_reading }`.
- Produces: `POST /api/rider-km/mine/readings`:
  - Multipart, `delivery_partner` only (403 `MSG.riderOnly` otherwise). Fields: `photo` (required), `kind` (`arrive|leave`), `meter`, `location_id`, optional `confirm_big`.
  - Reading time is the server's now (`fmtLocal(new Date())`). `createdBy` = the rider. Must pass `isRider(db, riderId, locationId)`.
  - Errors are the same as `/readings` (`METER_DOWN`, `CONFIRM_BIG`, `SETTLED_RANGE`), plus 400 for a missing photo.
  - On any error, delete the uploaded file.
- Produces: `POST /api/rider-km/readings` accepts multipart too, with an optional `photo` (multer `upload.single('photo')` before `forGivers`; a JSON body still works).
- Produces: each `GET /api/rider-km/riders` row gains `today_arrive` and `today_leave`: the latest non-removed reading of that kind dated today, as `{ meter, read_at }`, or null.

- [ ] **Step 1: Write failing checks** in `verify-rider-km-place.js`:
  - `mine/readings without photo → 400 "Take a photo of the bike meter."`
  - `mine/readings as counter → 403`
  - `rider arrive with photo → 201, photo_url starts "/uploads/rider-km/", created_by = rider, read_at within 2 min of now`
  - `client read_at is ignored` (send `read_at` two days ago → stored read_at is today)
  - `kind typed → 400`
  - `CONFIRM_BIG → 409, no new file left in uploads/rider-km; resend with confirm_big=1 → exactly one new reading`
  - `/readings (counter) JSON still works; with multipart photo → photo_url set`
  - `GET /riders row has today_arrive.meter = the reading just added`
  - `GET /mine/status: has_arrive true after arrive, has_leave false; after leave → has_leave true`
  - `settings PUT rider_km_required 'yes' → 400; '1' → saved`
- [ ] **Step 2:** Run `DISABLE_PUSH=1 API_BASE_URL=http://localhost:3002/api node server/scripts/verify-rider-km-place.js`. Expected: these checks FAIL (404 / missing fields).
- [ ] **Step 3:** Implement the schema line, the setting, `addReading`, the multer config (copy `deliveries.js`'s `diskStorage`/limits/fileFilter, dir `uploads/rider-km`, filename prefix `km_`), the two routes, the `/riders` fields and `riderKmState`.
- [ ] **Step 4:** Re-run. Expected: all PASS. Run `verify-rider-km.js`. Expected: as before (no regression from the extraction).
- [ ] **Step 5:** Commit `feat(rider-km): rider meter-photo readings, status, photo on counter readings`.

### Task 2: Server — clock-in/out block and auto clock-in notice

**Files:**
- Modify: `server/routes/attendance.js` (`/clock-in`, `/clock-out` only)
- Modify: `server/routes/staff-management.js` (`/geofence-event` auto clock-in notification text only)
- Test: `server/scripts/verify-rider-km-place.js`

**Interfaces:**
- Consumes: `riderKmState(db, userId)` from Task 1.
- Produces: `riderKmBlock(db, userId, action: 'clock_in'|'clock_out') -> null | { code, message }` in `rider-km-guard.js`:
  - Returns null when `!required`.
  - `clock_in`: blocked with `KM_ARRIVE_NEEDED` (clock-in copy) unless `hasArrive`.
  - `clock_out`: `KM_ARRIVE_NEEDED` (clock-out copy) unless `hasArrive`; then `KM_LEAVE_NEEDED` unless `hasLeave`.
  - The routes answer 409 `{ success:false, code, message }`, checked after the existing validation and before any write.
- Produces: when the auto clock-in user is a `delivery_partner` and `required`, the auto clock-in notification body ends with ` Add your bike meter reading now.`

- [ ] **Step 1: Write failing checks.** Each one opens and closes only its own attendance rows for a `VerifyRKP` rider; it saves and puts back `rider_km_required`.
  - `required=0: clock-in and clock-out with no readings → 201/200`
  - `required=1: clock-in with no reading → 409 KM_ARRIVE_NEEDED`
  - `arrive then clock-in → 201`
  - `clock-out without leave → 409 KM_LEAVE_NEEDED`
  - `leave then clock-out → 200`
  - `split day: second clock-in without a new arrive → 409; after a new arrive → 201`
  - `counter adds arrive (no photo) → rider clock-in 201`
  - `counter clocks the rider in with user_id → not blocked`
  - `auto clock-in (geofence row with no open session) then rider clock-out with no arrive → 409 KM_ARRIVE_NEEDED clock-out copy`
  - `GET /mine/status after a saved leave and a failed clock-out → has_leave true`

  For the geofence check, insert the attendance row the way the geofence route does (`clock_in_method='auto_geofence'`), since Test Loc has no coordinates.
- [ ] **Step 2:** Run. Expected: the block checks FAIL (201 instead of 409).
- [ ] **Step 3:** Implement `riderKmBlock`. Make the two handlers `async`, call the guard only for `delivery_partner` acting on self, and add the notification suffix.
- [ ] **Step 4:** Re-run. Expected: PASS. Also run `verify-attendance-payroll.js`. Expected: unchanged.
- [ ] **Step 5:** Commit `feat(attendance): riders add km readings to clock in and out when switched on`.

### Task 3: App — pure helpers and API calls

**Files:**
- Modify: `app/src/utils/riderKm.js`
- Modify: `app/src/services/api.js` (next to `getMyRiderKm`)
- Test: `app/scripts/test-rider-km.js`

**Interfaces:**
- Produces: `api.getMyKmStatus()`; `api.addMyKmReading(formData)` (FormData, `headers: {}` like `uploadDeliveryProof`); `api.addRiderKmReading(body)` stays JSON.
- Produces: `meterStepFor(status, action: 'clock_in'|'clock_out') -> null | { kind: 'arrive'|'leave', blocked?: string }`:
  - Returns null when `!status || !status.required`.
  - `clock_in` → `{ kind: 'arrive' }` unless `has_arrive`.
  - `clock_out` → `{ blocked: <clock-out KM_ARRIVE_NEEDED copy> }` if `!has_arrive`; `{ kind: 'leave' }` if `!has_leave`; else null.
- Produces: `showKmBanner(status) -> boolean` = `required && clocked_in && !has_arrive`.
- Produces: `riderTodayLine(r) -> string`:
  - `"Arrived 12,340 · 9:12 am"` / `"Not arrived yet"`, then `" · Going home 12,402"` / `" · Going home: not yet"` when arrived.
  - Numbers are en-IN. The time uses the existing `clockText`.

- [ ] **Step 1:** Write tests: each `meterStepFor` branch (6, including `required:false`), `showKmBanner` (3), and `riderTodayLine` (none / arrived only / both).
- [ ] **Step 2:** Run `node app/scripts/test-rider-km.js`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: all PASS.
- [ ] **Step 5:** Commit `feat(app): rider km step helpers and API calls`.

### Task 4: App — rider meter sheet on the Attendance screen

**Files:**
- Create: `app/src/components/attendance/RiderMeterSheet.js`
- Modify: `app/src/screens/AttendanceScreen.js`

**Interfaces:**
- Consumes: Task 3 helpers and API calls.
- Produces: `<RiderMeterSheet visible kind locationId onSaved(reading) onClose />`:
  - A modal titled "Bike meter: Arriving" or "Bike meter: Going home".
  - A big "Take photo" button (`ImagePicker.launchCameraAsync`, quality 0.6). After a photo is taken, it shows a thumbnail with "Take again".
  - A numeric meter box (`keyboardType="number-pad"`) and one primary "Save" button, disabled until there is a photo and a number.
  - On `CONFIRM_BIG`: `showConfirm` with the server's message, then resend with `confirm_big=1`.
  - Other errors show the server's message (`raw_message` when `friendlyMessage` replaced it).
  - A camera permission refusal or error shows the camera-fails copy.
  - Builds FormData the same way `DeliveryActionsPanel` does on web and native.
  - Wire `onTouchStart={bumpActivity}` on its content (idle-lock gap).

**AttendanceScreen, only when `user.role === 'delivery_partner'`:**
- Fetch `getMyKmStatus()` in `fetchData`. A failure leaves the status null, which means no gating.
- Clock In: `meterStepFor(status,'clock_in')`. If it returns a kind, open the sheet; `onSaved` → `api.clockIn(...)` → refresh.
- Clock Out:
  - `blocked` → `showAlert` with that copy.
  - A kind → open the sheet, and `onSaved` clocks out. Saving the sheet is the confirmation, so no extra "Are you sure".
  - null → today's confirm flow.
- On a clock 409 with code `KM_*`: refetch the status and open the matching sheet. This handles a stale status.
- The banner shows when `showKmBanner(status)`, with an "Add km reading" button that opens the sheet with `kind:'arrive'`.
- An "Add km reading" link under the clock buttons, always shown to a rider, opens the sheet with `suggestKind(status.last_reading, today)` and lets the rider flip between Arriving and Going home.

- [ ] **Step 1:** Build the sheet and the wiring.
- [ ] **Step 2:** Run `node app/scripts/babel-check.js` (or the project's equivalent per file). Expected: clean.
- [ ] **Step 3: On-screen check (web, 375 px iframe, test rider 13855 JWT, `rider_km_required='1'`):**
  - Clock In → sheet → file-picker photo + meter → clocked in.
  - Clock Out → Going home sheet → clocked out.
  - With an auto clock-in row inserted, the banner shows, and Clock Out gives the "missing" message.
  - Put the setting back afterwards and close any attendance rows the check made.
- [ ] **Step 4:** Run `staff-ux-checklist` and `app-ui-quality` against the sheet; fix what they flag.
- [ ] **Step 5:** Commit `feat(app): riders take the bike meter photo at clock in and out`.

### Task 5: App — Rider km list, entry points, Expenses card, photo view, owner switch

**Files:**
- Create: `app/src/screens/RiderKmListScreen.js`
- Modify: `app/src/navigation/MainNavigator.js`: register `RiderKmList` (title "Rider km") in every stack that registers `RiderKm`, on the line after it.
- Modify: `app/src/screens/DashboardScreen.js`: a "Rider km" row in the counter/employee shortcut rows next to "Collect dues", same style.
- Modify: `app/src/screens/AttendanceHubScreen.js`: a "Rider km" tile for owner/manager.
- Modify: `app/src/components/expenses/ShoppingMoneyCard.js`: remove the rider lines, the `getKmRiders` call and `RIDER_KM_SCREEN`. Keep everything else, and fix the empty-state condition that used `riders.length`.
- Modify: `app/src/screens/RiderKmScreen.js`: a reading with `photo_url` shows a camera icon button ("See meter photo"), which opens a modal `Image` of `getApiOrigin() + photo_url`.
- Modify: `app/src/screens/SettingsScreen.js`: owner-only switch "Riders must add bike meter readings to clock in and out", next to the helper cash mode block. It saves `{ rider_km_required: '1'|'0' }` and excludes the key from the generic list (same as `helper_cash_mode`).

**Interfaces:**
- Consumes: `/riders` `today_arrive`/`today_leave` (Task 1), `riderTodayLine` (Task 3).
- Produces: `RiderKmListScreen` route params `{ locationId? }` (defaults to the active location):
  - One row per rider: name, `riderTodayLine(r)`, chevron. Tapping it opens `navigation.navigate('RiderKm', { userId, name })`.
  - Pull to refresh.
  - Empty state: "No riders at this shop."

- [ ] **Step 1:** Build these.
- [ ] **Step 2:** Run babel-check, `node app/scripts/test-rider-km.js` and `test-expense-book.js`. Expected: clean/PASS. Fix any test that asserted the rider lines on the card.
- [ ] **Step 3: On-screen check (web, Counter 7778 and Owner 7777 JWTs):**
  - Dashboard → Rider km → list → rider → add a reading in the existing form, with no photo needed.
  - The Expenses screen has no rider lines.
  - Owner: hub tile works, the photo icon opens the photo taken in Task 4, and the switch saves.
  - Repeat at 375 px.
- [ ] **Step 4:** Commit `feat(app): Rider km list on the dashboard and hub, off the Expenses card`.

### Task 6: Full regression and wrap-up

- [ ] **Step 1:** Run every server verify suite this area touches, plus the standing ones:
  - `verify-rider-km.js`, `verify-rider-km-place.js`, `verify-attendance-payroll.js`, `verify-expense-book.js`, `verify-order-flows.js`, `verify-register-expenses.js` (known flaky: re-run once before calling it a regression).
  - **Never `verify-gst-sales.js`.**
- [ ] **Step 2:** Run all app `scripts/test-*.js`. Expected: PASS.
- [ ] **Step 3:** Add a short CLAUDE.md note under sub-project 1's continuations (what moved, the setting, deploy order: server first, switch on only after every rider phone has the new app, `uploads/rider-km/` must be writable and served like `delivery-proofs`).
- [ ] **Step 4:** Commit. Do not push or open a PR without the user's yes.
