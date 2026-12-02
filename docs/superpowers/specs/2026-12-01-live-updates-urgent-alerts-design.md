# Live updates and urgent alerts — design

Date: 2026-12-01. Issue 3 of `docs/superpowers/logs/2026-11-28-handoff.md` §3, widened by the user.

## 1. Why

The user's words:
- "any action performed on the platform is only visible and noticed after a reload, and things are not updated live."
- "the owner created a new order, the counter will not know about it until they reload."
- "the notification are also buried as the bell icon already shows 99+ so nothing actually tells the counter that a new order was added."
- They confirmed both problems are real:
  - urgent alerts get buried under routine ones;
  - the web counter never makes a sound.
- They plan to ship the app as an installed app later, so phone push must work properly too.

What success looks like:
- A change made anywhere shows on every other open staff screen within a few seconds, with no reload.
- A new order the counter didn't make interrupts the counter with a sound and a banner that stays until someone taps it.

## 2. What exists today (from the code)

**Server push and the bell**
- `server/routes/notifications.js`:
  - `createNotification` stores one row per user and sends an Expo push to every saved token, with `sound: 'default'`.
  - It never checks the push result.
  - Dead tokens are never removed.
  - `DISABLE_PUSH=1` turns push off.
- `notifyByRole` sends to every active user with the given roles at a location; owners are included at every location.
- `NotificationBell.js` polls `unread-count` every 30 s, only while its screen is focused.
- `NotificationCenterScreen.js` is a flat list.
- In the local copy almost every notification is unread. For example, the owner had 4,806 unread out of 4,819 — the bell is permanently 99+.

**Who gets told what**
- `new_order` (`server/routes/sales.js`, after `POST /sales`):
  - goes to **owner and manager only**, so the counter is never told;
  - is skipped for walk-ins.
- `cod_collected` goes to owner, manager, employee and counter_staff.
- `delivery` (a rider was assigned) goes to the rider.
- A failed delivery sends nothing.
- A late delivery sends nothing. Lateness is only computed on demand by `GET /api/deliveries/at-risk`, which returns two kinds of row (`UNION ALL`):
  - deliveries: `pending`/`assigned`, sale not ready/completed/cancelled, and the scheduled date/time already passed (there is no 30-minute window, whatever its comment says);
  - pickups: `pickup_status = 'waiting'`, past their time, not ready. These have no delivery row.
- `PUT /deliveries/:id/reattempt` keeps the old `scheduled_date`.
- Walk-ins can be saved as `preparing` with production tasks, and can be unpaid or on credit.
- Recurring orders are created by a 30-minute server timer (`processRecurringOrders`), not by an HTTP request.
- A new customer order request (`/api/order-request/*` submit) sends nothing.

**Live connection (`server/server.js`)**
- Socket.io already runs on the same HTTP server, used only by the live delivery map (`LiveDeliveryMapScreen.js`, `useDeliveryTracking.native.js`).
- Its auth middleware verifies the JWT and uses the decoded payload (`{ id, role }`, from `auth.js` `generateToken`) as the user. It never checks that the user is still active, that a helper's access hasn't ended, or that the role hasn't changed since the token was issued.
- The Nginx config in `VPS_DEPLOYMENT_GUIDE.md` §9 already passes `Upgrade` headers on `location /`.
- The planned web-build server block (§17) proxies only `/api/` and would also need `/socket.io/`.

**Phone push (`usePushNotifications.js`)**
- Registers an Expo token on login.
- Android has one MAX-importance `default` channel.
- Nothing is registered on web or Expo Go.
- Nothing unregisters the token on logout or on a PIN staff switch. So on a shared counter phone, every person who ever signed in has the same token saved, and they all get each other's pushes.

## 3. Goals

1. **Live refresh.** These screens refresh themselves within about 2 s of a relevant change made by anyone, on web and native, with no reload:
   - the counter/employee dashboard and the owner/manager dashboard (`DashboardScreen`);
   - Orders Inbox;
   - Sale Details;
   - Deliveries;
   - Pickups;
   - Order Requests;
   - Production queue;
   - the notification bell.
2. **Urgent alerts.** These events are urgent, as agreed with the user:
   - a new order the person didn't make themselves (made by the owner, a manager, other staff, a helper, an approved customer request, or a repeat order the server made) — **never a walk-in** (user's ruling, 2026-12-01);
   - a new customer order request waiting for approval;
   - a delivery that becomes late;
   - a delivery marked failed;
   - **for a rider: a delivery assigned to them** (user's request: riders need "a chime or something").
   
   Each urgent alert does three things:
   - plays a chime;
   - shows a banner on top of whatever screen is open, which stays until it is tapped or marked seen;
   - on the installed app, arrives as a phone notification with sound, even when the app is closed.
3. **Routine stays quiet.**
   - Status changes, "delivered", cash collected on delivery and similar events update the screens and are kept in the notification list.
   - They make no sound and don't count on the bell.
4. **The bell means something.** It counts only unread urgent alerts.
5. **Push works properly for the future installed app.**
   - Dead tokens are removed.
   - One phone gets pushes only for the person signed in on it.
   - Urgent pushes are loud; routine ones are not pushed at all.

## 4. Non-goals and anti-goals

**Non-goals**
- Offline mode or a write queue (CLAUDE.md constraint 3).
- SMS or WhatsApp alerts.
- Live updates on customer-facing pages: `/track`, `/order-request` status, `/slip`.
- Live refresh on screens not listed in goal 1. They keep their current refresh-on-focus.
- Deleting or bulk-editing old notification rows.

**Anti-goals** — it fails even if it "works" when:
- the counter gets so many chimes they turn the sound off (noise must stay low);
- a screen jumps or loses what someone is typing mid-edit because a refresh landed;
- a staff member receives data their role must not see, because the live message carried it.

## 5. Approaches considered

- **A. Live signal over the existing Socket.io connection, with safety refreshes** — **chosen by the user.** The server sends a tiny "this kind of thing changed" message, and each open screen reloads its own data through its normal API call.
  - The catch: a dropped connection misses messages. So screens also reload on reconnect, when the tab or app comes back into view, and every 60 s while focused.
- **B. Polling only.** Every screen asks every 15–30 s. Rejected for two reasons:
  - changes arrive up to 30 s late;
  - several counter devices polling every screen adds real load, because every query on the sync DB layer is a `psql` subprocess.
- **C. Phone push only.** Rejected: the web counter can't receive it, and today that is the device that matters.

## 6. Design

### 6.1 Live signal — server

**New `server/utils/live.js`**
- It holds the Socket.io server: `setIo(io)` is called from `server.js`.
- It exports `emitChange({ kinds, locationId })`.
- `kinds` is a subset of `order`, `delivery`, `order_request`, `production`, `notification`.
- The message carries **only** the kinds and the location id — never amounts, names or other row data. Screens re-read through their normal authorized API, so role filtering (cost, vendor_name, helper allowlists) stays where it already is.

**Connecting**
- Replace the socket auth middleware's user with a DB lookup of the JWT `id`.
- Refuse the connection if the user is inactive, or is a helper whose `access_until` has passed. Use the same check `authenticate` uses; reuse it rather than copying it.
- Join rooms:
  - `user:<id>` for everyone;
  - `loc:<locationId>` for each location linked to staff roles (owner, manager, employee, counter_staff, florist_staff, delivery_partner);
  - owners join every location.
- Helpers and customers join only `user:<id>`.
- The existing delivery-tracking rooms keep working; switch them to the looked-up role and keep their events unchanged.

**Emitting — middleware, not per-route calls**
- Mount an Express middleware ahead of these routers:
  - `/api/sales`
  - `/api/deliveries`
  - `/api/production`
  - `/api/quick-sale`
  - `/api/order-request` (including the public submit)
  - `/api/order-requests` (staff review), or whatever the staff review router is mounted as
  - `/api/helper-cash`
  - `/api/customers` (credits)
- On `res.finish`, for a non-GET request with a 2xx status, it calls `emitChange` with the kinds mapped from the router.
- The location comes from `res.locals.liveLocationId` if the route set it. Otherwise the message goes to all staff rooms.
- Single shop today, so the broadcast fallback is fine.
- Routes may set `res.locals.liveLocationId` where it's cheap; that's the builder's call.
- Why middleware: every current and future write path in those routers is covered without remembering to add a call. A missed emit is exactly the bug being fixed.

**Server-side changes with no request**
- `processRecurringOrders`, the late sweep and the attendance clock-out sweep call `emitChange` directly when they write something.

**Debounce**
- One request causes at most one message.
- The client also debounces (§6.2), so bursts such as a batch assign of 10 deliveries cause one reload per screen.

### 6.2 Live signal — app

**New `app/src/context/LiveContext.js`**
- Mounted once in `RootNavigator` while a staff user is signed in.
- Opens one socket to the API origin, using the same base URL `api.js` uses, with the JWT, and reconnects automatically.
- On a PIN staff switch it reconnects as the new user.
- It exposes:
  - a subscribe function for change messages;
  - `connected`;
  - a `reconnectCount` that screens treat as "reload now".

**New hook `useLiveRefresh(kinds, reload, { enabled })`**
- **While the screen is focused:**
  - calls `reload` after a matching message, debounced to 800 ms trailing;
  - on reconnect;
  - when the web tab becomes visible or the app returns to foreground;
  - every 60 s.
- **While the screen is not focused:** it remembers "stale" and reloads once on focus.
- **Never while the user is typing:** `reload` is the screen's own *silent* refresh — no spinner, no scroll reset, no clearing of inputs.
  - Screens whose current load resets form state (for example Sale Details while an edit modal is open) must pass `enabled: false` during the edit.
- Pure timing and decision logic lives in a plain-JS module, so it can be unit-tested like the other `app/scripts/test-*.js` files.

**Wiring**
- Wire the hook into each screen in goal 1, using the screen's existing silent reload where one exists.
- The bell drops its own 30 s poll and uses the hook with `notification`.

### 6.3 Urgent alerts — server

**Schema** (additive):
- `notifications.priority TEXT NOT NULL DEFAULT 'normal'`, holding `'urgent'` or `'normal'`.
- `notifications.alert_key TEXT NULL`, plus an index on (`alert_key`).
- `deliveries.late_alerted_at TIMESTAMP NULL`.
- Both go through `ensureColumn` (read `db-migration-safety`).

**`createNotification` / `notifyByRole`**
- Gain `priority` (default `'normal'`) and `excludeUserIds`.
- After inserting, emit `notification` to each recipient's `user:<id>` room. That emit carries the new notification's id, title, body, `data` and `priority`, because it goes only to that user, who already owns the row.

**One tap clears it for the whole shop** (user's ruling, 2026-12-01)
- Every shop-wide urgent alert gets an `alert_key` naming the event: `new_order:<saleId>`, `order_request:<requestId>`, `late:<deliveryId>`, `failed:<deliveryId>`.
- Marking one such row read (`PUT /notifications/:id/read`, or Open/Seen in the banner) marks **every** row with the same `alert_key` read.
- It then sends `notification` (with `cleared: alert_key`) to each of those users' rooms, so the banner and chime stop on every device at once.
- A rider's assignment alert is personal: key `assigned:<deliveryId>:<riderId>`, one row.
- Normal notifications keep `alert_key` NULL and behave as today.

**Urgent events and recipients**

| Event | Where | Who gets it (at the sale's location) | Urgent |
|---|---|---|---|
| New order (`POST /sales`) of type delivery, pickup or pre_order — anything with something left to do | after create | owner, manager, employee, counter_staff, except the creator | yes |
| New walk-in or quick sale, whatever its status or payment | — | not notified (unchanged) — user's ruling | — |
| Repeat order created by `processRecurringOrders` (not a walk-in) | after create | owner, manager, employee, counter_staff | yes |
| Delivery assigned to a rider (assign, batch assign, reattempt) | existing notification | that rider | yes (personal) |
| Order request submitted (public submit) | after insert | owner, manager, employee, counter_staff | yes, but at most one chime and one push per shop every 2 minutes; more in that window still create rows and add to the banner count |
| Delivery becomes late (at-risk rule) | new 60 s server sweep, once per delivery via `late_alerted_at` | owner, manager, employee, counter_staff | yes |
| Delivery marked failed | `/fail` route | owner, manager, employee, counter_staff, except the rider who marked it | yes |
| Late pickup (the at-risk pickup rows) | — | shown live on screen, no alert | — |
| Everything else already notified today (`cod_collected`, production tasks, attendance, pay reminders, customer order updates) | unchanged | unchanged | no |

- Walk-ins never alert: the user's ruling, even when the walk-in is still preparing or unpaid.

**The late sweep**
- Reuses the at-risk query; extract it to a shared function so the route and the sweep can't drift.
- Runs in the existing `server.js` timer style.
- Only alerts when `late_alerted_at IS NULL` **and** the scheduled date/time passed within the last 2 hours. So the first run after deploy doesn't chime for every old overdue delivery.
- Reattempt, reschedule (any change to `scheduled_date`/`scheduled_time`) and reassign clear `late_alerted_at`.

**Unread count**
- `GET /notifications/unread-count` counts only `priority = 'urgent'` unread for owner, manager, employee, counter_staff and delivery_partner. Customers, florist_staff and helpers keep today's count of all unread.
- `GET /notifications` sorts unread urgent first, then everything by newest.
- Add `PUT /notifications/read-all?priority=normal`, so the list's "Mark routine as read" can clear the old pile on request.
- Nothing is changed automatically.

### 6.4 Urgent alerts — app

**Urgent banner** (`app/src/components/UrgentAlertBanner.js`, mounted in `RootNavigator` above the navigator and above the lock overlay)
- It appears when a `notification` message with `priority: 'urgent'` arrives, and on load for any unread urgent alert created in the last 2 hours.
- It shows the title and body, with two big buttons:
  - **Open** marks it read and goes to the target, using the same `data.screen` routing as push taps.
  - **Seen** marks it read.
- Several at once collapse to one banner, for example "3 new orders · Open list", which goes to the notification list.
- On the lock screen the banner shows the title only ("New order — enter your PIN to see it"). Open is replaced by the PIN entry.

**Chime**
- A short bundled sound file, played with `expo-audio` (or `expo-av` if that's what's installed). On web it uses an `HTMLAudioElement`.
- It plays when an urgent alert arrives, then again every 30 s while any urgent banner is unanswered, at most 3 extra times.
- **Web sound unlock:** browsers block sound until the page has been tapped once.
  - The first tap anywhere (including PIN entry) unlocks it, by playing the file once muted.
  - Until then the banner shows "Tap here to turn on sound".
- Owner setting `urgent_alert_sound` (on/off, default on) lives in Settings. It's for a device where sound is unwanted.

**In the app (foreground)**
- The banner and chime handle the alert.
- `setNotificationHandler` stops showing the system banner and stops playing the system sound for messages the socket already delivered, to avoid alerting twice. Exactly how is the builder's call: for example, the push `data` carries the notification id and the handler checks whether it was already seen.

**Notification list**
- A "Needs attention" section of unread urgent alerts, then "Everything else".
- A "Mark routine as read" button.
- It also uses `useLiveRefresh`.

### 6.5 Phone push (for the coming installed app)

**What gets pushed**
- Only urgent notifications (the rider's assignment alert included).
- Plus customer order-status notifications, unchanged — customers use the native app.
- Routine staff notifications are stored, but not pushed.

**Android channels**
- Add an `urgent` channel: MAX importance, sound, vibration.
- Urgent pushes set `channelId: 'urgent'` and `priority: 'high'`.
- Keep `default` for the rest.
- On iOS: sound `default` and normal interruption level. Time-sensitive needs an Apple entitlement; it is out of scope and noted.

**Results**
- Read the push tickets that `exp.host` returns.
- On `DeviceNotRegistered`, delete that token.
- Fetch receipts for successful tickets about 15 minutes later (an in-memory timer is fine), and prune the same way.
- Log other errors once; don't retry.

**One phone, one person**
- `register-token` first deletes the same token from every other user, then saves it for the caller.
- The app re-registers on every sign-in and on every PIN staff switch.
- Logout calls the existing `unregister-token` for this device's token.

**Kept as-is:** `DISABLE_PUSH=1` still stops all push sends (the test rule).

### 6.6 Deploy notes (go into CLAUDE.md and the PR)

- Deploy the server before the app. The old app ignores the new socket messages and `priority`, and its bell shows the smaller urgent-only count, which is fine.
- The web-build Nginx block (§17) needs:
  ```
  location /socket.io/ { proxy_pass http://127.0.0.1:3001; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; }
  ```
  Without it the web app falls back to the 60 s safety refresh only.
- Phone push on the installed app needs an EAS build. Nothing native changes beyond what `expo-notifications` already declares, unless the chime library needs adding.

## 7. Delivery in PRs

Two PRs, so the first value lands sooner:
1. **Live refresh**: §6.1, §6.2, the socket auth fix and the screens.
2. **Urgent alerts and push**: §6.3–§6.5. It depends on PR 1's connection.

## 8. Testing

- Server verify scripts, run through the scratchpad JWT preload, with test users only and `DISABLE_PUSH=1`:
  - socket auth refuses an inactive user and an expired helper;
  - a write in each mapped router causes one message in the right room;
  - a helper or customer socket receives no `loc:` messages;
  - message payloads carry no row data;
  - urgent recipients, including creator exclusion;
  - the late sweep alerts once;
  - the unread count is urgent-only;
  - token move between users;
  - a `DeviceNotRegistered` ticket prunes the token (a stubbed `fetch`).
- App unit tests for the `useLiveRefresh` decision logic and the banner collapse/chime-repeat rules.
- On screen on web at 375 px and desktop:
  - two browser sessions; an order made in one appears in the other's dashboard and Orders Inbox within about 2 s;
  - the banner and chime appear on the other;
  - the lock-screen banner;
  - sound unlock.
- **Not checkable here:** real phone push, which needs an EAS build and a device. Say so in the PR.

## 9. Left to the builder

- Exact kinds per router.
- Where to set `res.locals.liveLocationId`.
- Which sound file to use (short, licence-free, bundled).
- How the foreground handler avoids alerting twice.
- How each screen's silent reload is shaped.
- Copy wording, within the staff-ux-checklist.

## 10. Calls I made (the user hasn't ruled on these)

1. Walk-in and quick sales never trigger an urgent alert, even from a helper (§6.3).
2. Routine staff notifications are no longer pushed to phones.
3. The chime repeats every 30 s, up to 3 extra times, while unanswered.
4. The banner also shows urgent alerts from the last 2 hours on load.
8. Customers, florists and helpers keep today's bell count; the urgent-only count is for owner, manager, counter roles and riders.
9. A late alert fires only for a delivery that became late in the last 2 hours; reattempt, reschedule and reassign reset it.
10. Late pickups refresh on screen but don't chime.
11. Repeat orders the server creates refresh screens and count as new orders.
12. Customer order requests chime and push at most once every 2 minutes per shop.
5. Old notifications are left alone. The list gets a "Mark routine as read" button instead.
6. Owner setting to turn the chime off, default on.
7. Split into two PRs.
