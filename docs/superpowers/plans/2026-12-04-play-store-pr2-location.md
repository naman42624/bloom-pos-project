# Play Store PR 2 — location while in use — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep auto clock-in in the phone app without "all the time" location, and let riders share their location during deliveries with a visible Start/Stop.

**Architecture:** One pure geofence rule decides enter/exit for both the web and the phone app; the phone watches position only while the app is open. A plain-language notice comes before the system permission prompt, and each person's answer is remembered on the device. Rider sharing runs as a foreground service the rider starts; its background task signs requests with the token from `tokenStore` (PR 1) and stops itself when the server says nothing is out for delivery.

**Tech Stack:** Expo SDK 58 (expo-location, expo-task-manager), React Native, Express (`server/routes/delivery-tracking.js`, sync DB layer as that file already uses), plain-node tests in `app/scripts/test-*.js`, server verify script against a local API.

**Spec:** `docs/superpowers/specs/2026-12-03-play-store-release-design.md`, part C. Branch `feature/play-location` is stacked on PR 1 (`feature/play-store`, #61).

## Global Constraints

- No `ACCESS_BACKGROUND_LOCATION`, no `requestBackgroundPermissionsAsync`, no `startGeofencingAsync` anywhere in the app (PR 1 blocks the permission; asking for it now throws).
- Auto clock-in roles: `manager`, `employee`, `florist_staff`, `delivery_partner`. Never `owner`, `counter_staff`, `customer`, `helper`.
- Rider sharing: role `delivery_partner` only.
- The notice comes before any system location prompt. Exact copy:
  - Clock-in notice title: "Clock in automatically?" Body: "When you open Flower point at the shop, it uses your location to clock you in. It does not track you when the app is closed." Buttons: "Continue" and "Not now".
  - Rider notice title: "Share your location while delivering?" Body: "While sharing is on, the shop can see where you are on the delivery map. A notification stays on your phone until you tap Stop." Buttons: "Start sharing" and "Not now".
- Rider card on My Deliveries: off — "Share my location" button (green); on — "Sharing your location" with a "Stop" button. Foreground service notification: title "Flower point", body "Sharing your location for deliveries".
- Answers are kept per person and device: AsyncStorage key `@petal_location_notice:<userId>`, value JSON `{ clockIn: 'yes'|'no'|undefined }`.
- Server change is additive only: `POST /api/delivery-tracking/location` answer gains `active_deliveries` (integer). No schema change.
- Web behaviour unchanged except that the web hook now uses the shared rule (same results).
- Staff-facing copy follows the `staff-ux-checklist` skill; big tap targets (min 48 px).
- Test rules: test logins only (owner 7777, manager 8117, counter 7778, florist 8447, rider 13855; minted JWTs; never user 1; no passwords); throwaway rows at location 4 "Test Loc" only; never touch registers 83/4383/7235; `DISABLE_PUSH=1`; never run `verify-gst-sales.js`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, PR or merge without the user's yes.

## Review Focus

1. **A rider kills the app while sharing.** The service keeps going; reopening the app shows "Sharing your location" (state read from `Location.hasStartedLocationUpdatesAsync`), and Stop works. (Task 5 step on the card's initial state.)
2. **The person changes on a shared phone** (sign-out or PIN switch) while sharing is on: sharing stops; the next person's requests never go out under the old token. (Task 5 test `stops when the signed-in person is not a rider`; the task's 401/403 rule.)
3. **Location refused at the system prompt, or "Not now".** The app keeps working, manual Clock In stays, the notice is not shown again on every open; Attendance offers to turn it on. (Task 2 tests; Task 3 step.)
4. **App opened inside the shop twice in a day.** No second clock-in (server already refuses a second open session); no burst of `enter` events while the app stays open (rule emits on change only). (Task 1 tests.)
5. **Network down during sharing.** A failed post is dropped quietly; the service is not stopped by a network error, only by 401/403 or the server's `active_deliveries: 0` after a delivery was active. (Task 5 tests.)

---

## File Structure

- Create `app/src/utils/geofenceRule.js` — `findContainingLocation`, `nextGeofenceEvents`, `canAutoClockIn`.
- Modify `app/src/hooks/useGeofence.js` (web) — use the rule; behaviour unchanged.
- Create `app/src/utils/locationNotice.js` — read/save the per-person answer.
- Create `app/src/components/LocationNoticeSheet.js` — the notice (one component, two texts).
- Rewrite `app/src/hooks/useGeofence.native.js` — foreground watch, notice first.
- Modify `app/src/screens/AttendanceScreen.js` — "Clock me in automatically" switch.
- Modify `server/routes/delivery-tracking.js`; create `server/scripts/verify-delivery-tracking.js`.
- Create `app/src/utils/riderSharing.js` — pure `createLocationTaskHandler`, `shouldStopSharing`.
- Rewrite `app/src/hooks/useDeliveryTracking.native.js` — Start/Stop API, task, stop on person change.
- Create `app/src/components/RiderSharingCard.js`; modify `app/src/screens/DeliveriesScreen.js` (rider view only) and `app/src/navigation/MainNavigator.js` (hook arguments).
- Tests: `app/scripts/test-geofence-rule.js`, `test-location-notice.js`, `test-rider-sharing.js`.

---

### Task 1: Shared geofence rule

**Files:** create `app/src/utils/geofenceRule.js`, `app/scripts/test-geofence-rule.js`; modify `app/src/hooks/useGeofence.js`.

**Interfaces — produces:**
- `findContainingLocation(coords: {latitude, longitude}, locations): Location|null` — shops only (`type === 'shop'`, latitude and longitude set), radius `Number(geofence_radius || 100)` metres, nearest wins.
- `nextGeofenceEvents(prevLocationId: number|null, coords, locations): { insideId: number|null, events: Array<{location, event_type: 'enter'|'exit'}> }` — same transitions the web hook emits today: moving A→B gives exit A then enter B; outside→A gives enter A; A→outside gives exit A; no change gives none.
- `canAutoClockIn(role: string): boolean` — true only for the Global Constraints roles.

- [ ] **Step 1: Write the failing tests**: `inside the radius`, `just outside the radius is null`, `radius defaults to 100`, `non-shop and missing coordinates ignored`, `nearest of two overlapping shops wins`, `outside to inside gives one enter`, `staying inside gives nothing` (call twice with the same coords), `A to B gives exit A then enter B`, `inside to outside gives exit`, `roles` (each of the 8 roles: owner, manager, employee, counter_staff, florist_staff, delivery_partner, customer, helper).
- [ ] **Step 2: Run** `cd app && node scripts/test-geofence-rule.js` → FAIL (module missing).
- [ ] **Step 3: Implement** the rule (move the haversine and `findContainingLocation` out of `useGeofence.js`).
- [ ] **Step 4:** `useGeofence.js` (web) calls `nextGeofenceEvents` and `canAutoClockIn` instead of its own copies; it posts the events in order exactly as today.
- [ ] **Step 5: Run** the test → PASS; babel-check both files; all app tests pass.
- [ ] **Step 6: Commit** `refactor(app): one geofence rule for web and phone`.

### Task 2: Location notice and remembered answer

**Files:** create `app/src/utils/locationNotice.js`, `app/src/components/LocationNoticeSheet.js`, `app/scripts/test-location-notice.js`; modify `app/src/screens/AttendanceScreen.js`.

**Interfaces — produces:**
- `readClockInChoice(storage, userId): Promise<'yes'|'no'|null>`; `saveClockInChoice(storage, userId, choice: 'yes'|'no'): Promise<void>` — key and JSON shape from Global Constraints; a storage error reads as `null` and a failed save resolves (logged).
- `LocationNoticeSheet` props `{ visible, kind: 'clockIn'|'rider', onContinue, onNotNow }` — a bottom sheet (`Modal`, transparent) with the exact copy; primary button full width, min 48 px.
- `AttendanceScreen`: for roles where `canAutoClockIn` is true and `Platform.OS !== 'web'`, a row "Clock me in automatically" with a Switch showing the saved choice. Turning it on runs the same flow as the hook (system prompt via `Location.requestForegroundPermissionsAsync`); if the system refuses, the switch stays off and a line says "Location is off for Flower point. Turn it on in your phone's Settings." with a button "Open Settings" (`Linking.openSettings()`).

- [ ] **Step 1: Write the failing tests** with an in-memory storage: `no answer reads null`, `yes is saved per person` (user 5 yes, user 6 still null), `no is remembered`, `storage read error reads null`, `save error resolves`, `bad JSON reads null`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** `locationNotice.js`, then the sheet and the Attendance row.
- [ ] **Step 4:** babel-check; all app tests pass; on web the Attendance screen shows no new row (check at 375 px with a minted florist token, as earlier on-screen checks did).
- [ ] **Step 5: Commit** `feat(app): ask in plain words before using location; remember the answer`.

### Task 3: Auto clock-in in the phone app

**Files:** rewrite `app/src/hooks/useGeofence.native.js`; modify `app/src/navigation/MainNavigator.js` (the `enabled` expression uses `canAutoClockIn`).

**Interfaces:** consumes Task 1 rule and Task 2 store/sheet. Hook signature unchanged: `useGeofence({ user, locations, enabled })`, plus it now returns `{ notice }` where `notice` is `{ visible, onContinue, onNotNow }` for `MainNavigator` to render `<LocationNoticeSheet kind="clockIn" … />`.

- [ ] **Step 1:** Remove every background API (`TaskManager.defineTask` for geofencing, `startGeofencingAsync`, `requestBackgroundPermissionsAsync`).
- [ ] **Step 2:** Flow when enabled and the app is active: read the choice. `null` → show the notice. Continue → save `'yes'`, ask the system (foreground only); denied → save stays `'yes'` but nothing runs and Attendance shows the Settings line. Not now → save `'no'`, nothing runs. `'yes'` with permission granted → `Location.watchPositionAsync({ accuracy: High, timeInterval: 30000, distanceInterval: 20 })`, each position through `nextGeofenceEvents`, events posted with `api.recordGeofenceEvent` in order, failures logged only.
- [ ] **Step 3:** The watcher stops when the app goes to the background (`AppState` not `active`), when `enabled` turns false, or on unmount; it restarts on return to `active`, and the previous inside-id is reset so a fresh open inside the shop sends one `enter` (Review Focus 4: server refuses a second open session).
- [ ] **Step 4:** babel-check; all app tests pass; web unaffected (this file is native only).
- [ ] **Step 5: Commit** `feat(app): auto clock-in while the app is open, no background location`.

### Task 4: Server tells the rider app if anything is out for delivery

**Files:** modify `server/routes/delivery-tracking.js`; create `server/scripts/verify-delivery-tracking.js`.

**Interfaces — produces:** `POST /api/delivery-tracking/location` answer `{ success: true, message: 'Location recorded.', active_deliveries: <number of this rider's deliveries with status 'picked_up' or 'in_transit'> }`. Nothing else changes.

- [ ] **Step 1: Write the failing verify script** (pattern: other `server/scripts/verify-*.js`; minted JWTs; location 4 only; a crash journal like `.verify-live.state.json`, git-ignored): rider 13855 with no active delivery posts a location → `active_deliveries === 0`; make a Test Loc delivery order, assign to 13855, pick it up → post → `1`; mark delivered → post → `0`; a manager token posting → 403 as today. Clean up every row it made (sale, delivery, `delivery_locations` rows for this run, `delivery_partner_daily` change reverted or the row removed if it created it).
- [ ] **Step 2: Run** against a local API on a free port (`DISABLE_PUSH=1 DISABLE_LATE_ALERTS=1`) → FAIL (field missing).
- [ ] **Step 3: Implement** one extra `SELECT COUNT(*)` in the route.
- [ ] **Step 4: Run** → PASS; also run `verify-rider-km.js` and `verify-order-flows.js` (both touch deliveries) → still green.
- [ ] **Step 5: Commit** `feat(server): location answer says how many deliveries are out`.

### Task 5: Rider Start/Stop sharing

**Files:** create `app/src/utils/riderSharing.js`, `app/src/components/RiderSharingCard.js`, `app/scripts/test-rider-sharing.js`; rewrite `app/src/hooks/useDeliveryTracking.native.js`; modify `app/src/hooks/useDeliveryTracking.js` (web: same return shape, does nothing), `app/src/screens/DeliveriesScreen.js` (rider view shows the card at the top, phone only), `app/src/navigation/MainNavigator.js`.

**Interfaces — produces:**
- `createLocationTaskHandler({ readToken, post, stop, log }) → async ({ data, error }) => void` — takes the latest location; no token → `stop()`; `post(token, body)` resolves `{ status, body }`; status 401 or 403 → `stop()`; 2xx → feeds `shouldStopSharing`; network error → log only.
- `shouldStopSharing(state: { sawActive: boolean }, answer: { active_deliveries?: number }) → { stop: boolean, state }` — stop only when `active_deliveries === 0` after an earlier answer was `> 0`; a missing field never stops.
- Hook `useDeliveryTracking({ user, enabled }) → { sharing: boolean, start(): Promise<void>, stop(): Promise<void>, notice }`.
- The task's `post` uses `fetch` to `${API_BASE_URL}/delivery-tracking/location` with `Authorization: Bearer <token>` (export the base URL from `api.js` if not exported; do not use the `api` singleton, whose token is empty in a headless start).

- [ ] **Step 1: Write the failing tests**: `no token stops`, `401 stops`, `403 stops`, `network error does not stop`, `posts the latest of several locations`, `active then zero stops`, `zero from the start does not stop`, `missing field never stops`, `stops when the signed-in person is not a rider` (the hook's pure decision `shouldRunForUser(user)` — add it to `riderSharing.js`: true only for `delivery_partner`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** `riderSharing.js`.
- [ ] **Step 4: Native hook.** `TaskManager.defineTask` at module level with the handler (real `readToken` from `services/tokenStore`). `start()`: notice (kind `rider`) unless a previous Start this session was accepted; `requestForegroundPermissionsAsync`; `Location.startLocationUpdatesAsync(TASK, { accuracy: High, timeInterval: 30000, distanceInterval: 20, foregroundService: { notificationTitle: 'Flower point', notificationBody: 'Sharing your location for deliveries', notificationColor: '#E91E63', killServiceOnDestroy: false } })`. `stop()`: `stopLocationUpdatesAsync` if started. On mount: `sharing = await Location.hasStartedLocationUpdatesAsync(TASK)`. When `user` changes to someone for whom `shouldRunForUser` is false, or to null: `stop()`. While the app is open and sharing, keep today's socket `location:update` emit only if a socket is passed in (it is not today; leave it out).
- [ ] **Step 5: Card.** `RiderSharingCard` with the Global Constraints copy, `accessibilityRole="button"`, min 48 px; shows "Location is off for Flower point. Turn it on in your phone's Settings." + "Open Settings" when the prompt was refused.
- [ ] **Step 6:** Remove the old automatic start in `MainNavigator` (sharing starts only from the card). Web `useDeliveryTracking.js` returns `{ sharing: false, start: noop, stop: noop, notice: null }` and the card is not rendered on web.
- [ ] **Step 7:** Tests PASS; babel-check all touched files; all app tests pass; web rider view at 375 px unchanged (minted rider 13855 token).
- [ ] **Step 8: Commit** `feat(app): riders start and stop location sharing; it stops when deliveries are done`.

---

**Not in this PR:** privacy page and Play documents (PR 3); building the app and phone tests, including that the service survives the app being closed (PR 4). The Play Console foreground-service declaration (location, "user-initiated location sharing") and its video script are PR 3 documents.
