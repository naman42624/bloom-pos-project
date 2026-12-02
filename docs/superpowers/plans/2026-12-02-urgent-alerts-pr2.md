# Urgent alerts and push (PR 2 of live updates) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new order, order request, late or failed delivery, or rider assignment interrupts the right people with a chime and a banner that stays until answered, and a loud phone push on the installed app.

**Architecture:** Urgent rows live in `notifications` (`priority`, `alert_key`). After commit the server sends `live:notification` to each recipient's `user:<id>` room over PR 1's socket. `AlertContext` holds unanswered alerts and drives the banner and chime; pure rules sit in plain-JS modules.

**Tech Stack:** Express, pg, Socket.io 4.8, Expo 58 (`expo-notifications`, `expo-audio`, already installed). No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-01-live-updates-urgent-alerts-design.md` §6.3–6.6, §8–10. Branch `feature/urgent-alerts`, stacked on `feature/live-updates` (#59).

## Global Constraints

- Additive schema only, through `ensureColumn` / `ensureIndex` in `server/config/database.js`; read the `db-migration-safety` skill first. Never rewrite or delete old notification rows automatically.
- Test users only (owner 7777, manager 8117, counter 7778, florist 8447, rider 13855) with minted JWTs; never user 1; no passwords; throwaway data only at location 4; never touch registers 83, 4383, 7235; `DISABLE_PUSH=1`; never run `verify-gst-sales.js`; never push or open a PR.
- The late sweep and the request chime must not alert real users from test servers: `DISABLE_LATE_ALERTS=1` turns the sweep off; suites call it with a location filter.
- Urgent recipients at the order's location: owner (any location), manager, employee, counter_staff.
- Walk-ins and quick sales never alert. Helpers, florists and customers never get urgent alerts.
- Prefer the async DB layer. Notification failures never fail the request that caused them.
- `notifications.data` is text on dev but may be JSONB in production: every reader goes through one tolerant parser.
- The Android channel id is `urgent`. Chime: on arrival, then every 30 s, at most 3 more times.
- No new "Alert.alert with buttons" on web. Run the `staff-ux-checklist` skill on Tasks 5 and 6.

## Review Focus

1. Access ends while a socket is open → that person must get no more content (Task 1).
2. The same alert arrives by socket, by reload and by push → one banner, one chime (Tasks 5, 7).
3. One person answers while another device is offline → its banner is gone after reconnect (Task 5).
4. A shared counter phone switches PIN → the next person never sees or hears the last person's alerts, and pushes follow the person (Tasks 5, 7).
5. The server restarts, or first deploys with hundreds of overdue deliveries → no burst of chimes (Task 3).

---

### Task 1: Re-check live connections when access ends

**Files:** modify `server/utils/live.js`, `server/server.js`, `server/routes/users.js`; test `server/scripts/verify-live.js`.

**Interfaces:**
- Produces: `recheckSockets(userId?: number): Promise<number>` in `live.js` (re-runs the sign-in checks; on refusal `socket.disconnect(true)`; on success replaces live rooms; returns sockets closed). `emitToUsers(userIds: number[], payload: object): void` sends event `live:notification`.
- Every 60 s the server runs `recheckSockets()` with one query for all connected ids, not one per socket.
- `users.js` calls `recheckSockets(id)` after a role, active, location or `access_until` change.

- [ ] **Step 1:** Failing checks in `verify-live.js`: deactivating a throwaway user through the route closes their socket within 2 s; a helper whose `access_until` passes is closed by `recheckSockets()`; a user removed from location 4 stops receiving `live:change` for it.
- [ ] **Step 2:** Run; expect the three to FAIL.
- [ ] **Step 3:** Implement. A DB error during a re-check closes nobody and is logged once.
- [ ] **Step 4:** `verify-live` all pass; `verify-helpers` 70/70. Commit.

### Task 2: Urgent notifications, shop-wide clear, counts

**Files:** modify `server/config/database.js`, `server/routes/notifications.js`; create `server/utils/alerts.js`, `server/scripts/verify-alerts.js`.

**Interfaces:**
- Schema: `notifications.priority TEXT NOT NULL DEFAULT 'normal'`, `notifications.alert_key TEXT`, index on `alert_key`, `deliveries.late_alerted_at TIMESTAMP`.
- `createNotification({ ..., priority = 'normal', alertKey = null })` and `notifyByRole({ ..., priority, alertKey, excludeUserIds = [], push })`. `insertNotifications` keeps its current callers working and returns `[{ id, userId }]`.
- `alerts.js`: `notifyUrgent({ event, id, locationId, title, body, data, excludeUserIds, userIds?, push = true, chime = true })`; `alert_key` is `<event>:<id>`, events `new_order | order_request | late | failed | assigned`.
- Socket payload: `{ id, title, body, type, data, priority, alert_key, created_at, chime }`; a clear is `{ cleared: alert_key }`; a routine row sends `{ refresh: true }` only.
- `parseData(value)` for the text/JSONB difference; API rows always return `data` as an object **string** exactly as today.
- Routine rows for staff are stored, not pushed. Customers are pushed as today.

- [ ] **Step 1:** Failing checks: an urgent row reaches owner, manager, counter and not florist, helper, customer or another location; the creator is excluded; reading one clears every row with that key and sends `cleared` to each person; a personal `assigned` key clears one row; another user cannot clear a key they have no row for (404); unread-count is urgent-only for owner, manager, employee, counter_staff, delivery_partner and all-unread for others; list is unread urgent first, then newest; `read-all?priority=normal` leaves urgent unread, plain `read-all` (old apps) clears the caller's own rows only; a routine call sends no push for staff (stubbed `fetch`, `DISABLE_PUSH` unset only inside the stubbed process).
- [ ] **Step 2:** Run; expect FAIL. **Step 3:** Implement. **Step 4:** Pass, plus `verify-order-flows` 64/64. Commit.

### Task 3: The events

**Files:** modify `server/routes/sales.js` (after `POST /`), `server/routes/recurring-orders.js`, `server/routes/order-request-public.js` (both submits), `server/routes/deliveries.js`, `server/server.js`; create `server/utils/late-deliveries.js`; test `verify-alerts.js`.

**Interfaces:**
- `lateDeliveries(db, { locationId?, sinceHours? })`: the delivery half of `/at-risk`, used by the route and the sweep. `runLateSweep({ locationId? }): Promise<number>`, every 60 s unless `DISABLE_LATE_ALERTS=1`.

Copy (title / body):

| Event | Title | Body | Screen data |
|---|---|---|---|
| new_order | New order | `<sale no.> — Delivery/Pickup/Pre-order · ₹<total> · <customer>` | SaleDetail |
| order_request | New order request | `<name> sent an order request` | OrderRequests |
| late | Delivery is late | `<sale no.> was due at <time>` | DeliveryDetail |
| failed | Delivery failed | `<sale no.>: <reason>` | DeliveryDetail |
| assigned | New delivery for you | one: `To <address>`; several in one batch: `<n> deliveries` | DeliveryDetail / Deliveries |

- Batch assign: one alert per delivery key, one combined push and chime. Reattempt alerts the rider still on the delivery. Reassigning clears the previous rider's `assigned` alert. Assigning the same rider again does not alert twice.
- Assign, batch assign and reattempt clear `late_alerted_at`.
- The sweep claims with `UPDATE ... SET late_alerted_at WHERE late_alerted_at IS NULL RETURNING`, so two processes alert once. Only deliveries whose time passed in the last 2 hours; a delivery with no time never alerts.
- Order requests have no location, so every shop's staff are told: at most one chime and push per 2 minutes (in memory); later ones still save rows with `chime: false`.
- Answering an alert does nothing to the order. An alert clears itself when its subject is done: request approved or declined, delivery delivered, reattempted or cancelled, order cancelled.
- Order requests approved into an order alert as `new_order`, minus the approver.

- [ ] **Step 1:** Failing checks, one per row and rule above, including: walk-in and quick sale alert nobody; a helper sale alerts nobody; fail excludes the rider; sweep twice alerts once; 3-hour-old overdue and no-time deliveries are skipped; 3 requests in a row give one chime; each auto-clear.
- [ ] **Step 2:** Run; expect FAIL. **Step 3:** Implement. **Step 4:** Pass, plus order-flows, quick-sale, order-requests, helpers. Commit.

### Task 4: Push done properly (server)

**Files:** create `server/utils/push.js`; modify `server/routes/notifications.js`; test `verify-alerts.js`.

**Interfaces:**
- `sendPush(messages): Promise<void>`: batches of 100; urgent sets `channelId: 'urgent'`, `priority: 'high'`, `sound: 'default'`; `data` always carries `notificationId`, `alert_key`, `priority`.
- Tickets and, 15 minutes later, receipts: `DeviceNotRegistered` deletes the token; other errors logged once, no retry.
- `register-token`: in one transaction, delete this token from everyone, then insert (dev has no unique index on `user_id, token`, so no `ON CONFLICT`).
- `unregister-token` deletes the caller's token only when a token is sent; without one it keeps today's behaviour.

- [ ] **Step 1:** Failing checks with a stubbed `fetch`: payload shape, 250 tokens make 3 calls, pruning from ticket and from receipt, token moves from one user to another, `DISABLE_PUSH=1` makes no call.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** Pass. Commit.

### Task 5: Banner and chime (app)

**Files:** create `app/src/context/AlertContext.js`, `app/src/components/UrgentAlertBanner.js`, `app/src/utils/alertRules.js`, `app/src/utils/chime.js`, `app/src/utils/notificationTarget.js`, `app/assets/chime.mp3` (made locally, licence-free, under 2 s and 50 KB), `app/scripts/test-alert-rules.js`; modify `LiveContext.js` (`subscribeNotifications`), `RootNavigator.js`, `SettingsScreen.js`, `server/config/database.js` and `server/routes/settings.js` (setting `urgent_alert_sound`, seeded `'1'`).

**Interfaces:**
- `alertRules.js` (pure): `addAlert(list, n)` (by id, then `alert_key`), `clearKey(list, key)`, `fromServer(rows, now)` (unread urgent from the last 2 hours replaces the list), `bannerText(list)`, `chimePlan(state, now)`.
- `notificationTarget(data, role): { tab, screen, params } | null`: the one routing table for banner, list and push taps. Employee and counter orders open in `EmployeeOrders`, owner and manager in `Orders`, riders in `Deliveries`.
- The list reloads from the server on sign-in, reconnect, return to view and every 60 s, so a missed clear fixes itself.

Banner: title, body, **Open** and **Seen**. Several: "3 new orders" or "3 alerts", with **Open list** and **Seen all**. A failed Seen keeps the banner: "Couldn't save. Tap Seen again." Locked: "New order — enter your PIN to see it", no customer details, no buttons. It sits at the top, is never over a field being typed in (it pushes content down), and leaves header buttons reachable at 375 px.

Sound: web unlocks on the first tap or key anywhere; until then the banner shows "Tap here to turn on sound". The owner setting turns it off everywhere. Sound stops at once when the list empties, on sign-out, or on a PIN switch. On the lock screen the chime still plays for the last signed-in person.

- [ ] **Step 1:** Failing unit tests: same alert three ways gives one; clear by key; 2-hour cutoff; collapse text; chime at 0, 30, 60, 90 s and then never; a second alert chimes once and does not restart an old one's count; `chime: false` adds silently; routing per role, text and JSONB data.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** Pass; babel-check; run `staff-ux-checklist`. Commit.

### Task 6: Bell and notification list

**Files:** modify `NotificationBell.js`, `NotificationCenterScreen.js`, `app/src/services/api.js`.

- "Needs attention" (unread urgent) then "Everything else"; "Mark routine as read" replaces "Mark all as read" for staff. Taps use `notificationTarget`. The bell and list also refresh on `live:notification`.
- [ ] **Step 1:** Failing tests for the section split in `test-alert-rules.js`. **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** Pass; babel-check. Commit.

### Task 7: Push on the phone (app)

**Files:** modify `usePushNotifications.js`, `AuthContext.js`, `MainNavigator.js`, `RootNavigator.js`.

- Create channels `urgent` (MAX, sound, vibration) and `default` before asking for the token.
- **Found while planning:** `usePushNotifications(isExpoGo)` is called with no navigation ref, so tapping a push opens nothing. Pass a real ref; route with `notificationTarget`; also handle the tap that started the app; wait until unlocked before opening.
- Foreground: show no system banner or sound for an urgent push when the socket is connected; show it when it is not.
- Re-register on every sign-in and PIN switch (the effect is keyed on user id and token). Logout unregisters this device's token **before** the session is cleared, waits at most 3 s, and never blocks logout. Helpers do not register (the route is not in `HELPER_ROUTES`).
- [ ] **Step 1:** Failing tests for the pure decisions (`shouldShowSystem`, tap held while locked). **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** Pass; babel-check. Commit.

### Task 8: Docs and on-screen check

- [ ] **Step 1:** CLAUDE.md bullet: events, keys, recipients, rooms, sweep, push rules, `DISABLE_LATE_ALERTS`, what was not checked. VPS guide: nothing new beyond `/socket.io/`.
- [ ] **Step 2 (controller):** On web with two test sessions: order by the owner chimes and shows on the counter; Seen on one clears the other; sound unlock; lock screen; rider assignment; list and bell; 375 px. Real phone push can't be checked here (it needs an EAS build); say so in the PR.
- [ ] **Step 3:** Every suite named above, `verify-live`, `verify-rider-km`, `verify-bill-spares`, all `app/scripts/test-*.js`. Clean up test data made by the suites. Commit.

## Calls made in this plan (owner to check)
1. Order requests alert staff at every shop, because a request has no shop on it.
2. An alert clears itself when the thing is dealt with (Task 3).
3. The chime still plays on the lock screen; details stay hidden.
4. Assigning several deliveries at once gives the rider one chime.
