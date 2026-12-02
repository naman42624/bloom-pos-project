# Live refresh (PR 1 of live updates) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff screens refresh themselves within about 2 s of a relevant change made by anyone, with no reload.

**Architecture:**
- The server sends a tiny `live:change` message (kinds plus location, no row data) over the existing Socket.io server after every successful write in the order-related routers.
- One app-wide socket (`LiveContext`) passes it to a `useLiveRefresh` hook. The hook calls each screen's own silent reload: debounced, plus on reconnect, on return to view, and every 60 s while focused.

**Tech Stack:** Express + Socket.io 4.8 (server, already installed), socket.io-client 4.8 (app, already installed; server gets it as a devDependency for tests), Expo React Native + React Navigation 7.

**Spec:** `docs/superpowers/specs/2026-12-01-live-updates-urgent-alerts-design.md` — this plan covers §6.1, §6.2 and §6.6's Nginx note. §6.3–§6.5 (urgent alerts, push) are PR 2.

## Global Constraints

**The message**
- Message payload carries **only** `{ kinds, locationId }` — never amounts, names or row data (spec §6.1). Screens re-read through their normal authorized API.
- `kinds` values are exactly: `order`, `delivery`, `order_request`, `production`. `notification` is reserved for PR 2.
- Event name: `live:change`.

**Rooms**
- `user:<id>` for every connected user.
- `staff` for every staff role.
- `owners` for owners.
- `loc:<locationId>` for each of a non-owner staff user's `user_locations`.

**Who counts as staff**
- Staff roles: `owner, manager, employee, counter_staff, florist_staff, delivery_partner`.
- `helper` and `customer` join only `user:<id>`.

**Connecting**
- A socket connection is refused for:
  - a missing or invalid token;
  - an unknown user;
  - an inactive user;
  - a helper whose access ended (reuse `refuseIfExpired` from `server/utils/helper-access.js`).

**Timing (app)**
- Debounce: 800 ms trailing.
- Safety refresh: every 60 s while the screen is focused.
- Also reload on reconnect, when the web tab becomes visible, and when the app returns to the foreground.
- While unfocused: remember "stale" and reload once on focus.

**Reloads**
- A reload must never show a full-screen spinner, reset scroll, or clear typed input.
- A screen passes `enabled: false` while an edit modal or form on it is open.

**Project rules**
- No schema change in this PR.
- The attendance clock-out sweep sends nothing: no screen in spec goal 1 shows attendance (a ruling against spec §6.1's list; the late sweep comes in PR 2).
- CLAUDE.md constraints apply:
  - additive only;
  - test logins only (never the real owner or user 1);
  - never touch registers 83/4383/7235;
  - `DISABLE_PUSH=1`;
  - throwaway data only at location 4 "Test Loc";
  - never change any user's password;
  - never run `verify-gst-sales.js`.
- Run the server from this worktree on its own port (for example 3011) with `DISABLE_PUSH=1`. Run verify scripts with `API_BASE_URL` pointing at it.
- Copy shown to staff follows the `staff-ux-checklist` skill. This PR adds almost none.

## Review Focus

1. **A write that fails (4xx/5xx) or a GET must not send anything.** Otherwise every list view triggers reload storms. Covered by Task 2's checks.
2. **A helper's or customer's socket must receive no `live:change`,** even for writes at their own location. Covered by Task 1/2 checks.
3. **A burst of writes** (batch assign of 10 deliveries) must cause one reload per screen, not 10. Covered by Task 3's rules test.
4. **A refresh landing while staff are mid-edit on Sale Details** (payment modal, edit form) must not wipe what they typed. Covered by Task 4's `enabled: false` wiring and on-screen check.
5. **A PIN staff switch on a shared device** must reconnect the socket as the new user, so the old user's rooms don't linger. Covered by Task 3's `LiveContext` keyed on token and Task 5's on-screen check.

---

### Task 1: Live hub and socket auth (server)

**Files:**
- Create: `server/utils/live.js`
- Modify: `server/server.js:138-207` (socket auth middleware and connection handler)
- Modify: `server/package.json` (devDependency `socket.io-client` `^4.8.3`)
- Create: `server/scripts/verify-live.js` (with crash journal `.verify-live.state.json`, gitignored like `.verify-accounting.state.json`)

**Interfaces:**
- Produces:
  - `setIo(io)`
  - `emitChange({ kinds: string[], locationId?: number|null }) -> void`
    - With a location: emits `live:change` to `loc:<id>` and `owners`.
    - Without one: emits to `staff`.
    - Does nothing when no io is set (scripts, tests).
    - Drops unknown kinds; does nothing if none remain.
  - `async socketUserFor(token) -> { user, rooms } | throws Error(message)`
  - `STAFF_ROLES`
  - `LIVE_KINDS = ['order','delivery','order_request','production']`

**Steps**

- [ ] **Step 1: Write the failing checks in `verify-live.js`.**
  - **Setup:**
    - Use `lib/verify-harness`'s `check`/`assert`/`run`.
    - Mint JWTs with `jwt.sign({ id, role }, process.env.JWT_SECRET)` for test owner 7777 and counter 7778. No logins.
    - Create throwaway users at Test Loc 4, recorded in the journal and deleted at the end and on SIGINT/SIGTERM:
      - one inactive `counter_staff`;
      - one `helper` with `access_until` = yesterday;
      - one active `helper`;
      - one `customer`.
    - Connect with `socket.io-client`, `transports: ['websocket']`.
  - **Checks:**
    - `socket refuses a missing token` — `connect_error` message `Authentication required`.
    - `socket refuses an inactive user` — the connection fails.
    - `socket refuses a helper whose access ended` — the connection fails.
    - `owner socket connects; counter socket connects`
    - `emitChange with location 4 reaches the counter and the owner, not the helper or the customer` — uses a test-only trigger, see Step 3.
    - `emitChange without location reaches every staff socket`
    - `payload has exactly the keys kinds and locationId`

- [ ] **Step 2: Run it and confirm it fails.**
  - Start this worktree's server on port 3011 with `DISABLE_PUSH=1`.
  - Run `API_BASE_URL=http://localhost:3011/api node server/scripts/verify-live.js`.
  - Expected: the refusal checks fail. Today's middleware only verifies the JWT.

- [ ] **Step 3: Implement `server/utils/live.js` and rewire `server.js`.**
  - The `io.use` middleware calls `socketUserFor(token)`, which looks up the user with the async DB layer and applies the same active and `refuseIfExpired` checks as `server/middleware/auth.js`. Reuse the checks rather than duplicating their messages.
  - On connection the socket joins the rooms returned.
  - The existing tracking handlers (`partner:<id>`, `tracking:managers`, `location:update`, `track:delivery`) keep their events and use the looked-up `user.role`.
  - Call `setIo(io)`.
  - Test-only trigger: when `NODE_ENV !== 'production'` and `LIVE_TEST_HOOK=1`, an **owner** socket may send `live:test-emit` with `{ kinds, locationId }`, and the server calls `emitChange`. The script's server is started with `LIVE_TEST_HOOK=1`.

- [ ] **Step 4: Run the script and confirm all Task 1 checks pass.**
  - Expected: `verify-live.js` prints every check passing.
  - Run `verify-order-flows.js` against the same server. Set `TRACKING_LINK_SECRET` the same for the server and the script, per CLAUDE.md. Expected: it stays green.

- [ ] **Step 5: Commit.** `feat(live): one live hub with checked socket sign-in and rooms`

### Task 2: Send a change after every successful write (server)

**Files:**
- Create: `server/middleware/live-changes.js`
- Modify: `server/server.js:98-123` (mount before each router)
- Modify: `server/routes/recurring-orders.js` (`processRecurringOrders`)
- Modify: `server/scripts/verify-live.js`

**Interfaces:**
- Consumes: `emitChange`, `LIVE_KINDS` (Task 1).
- Produces:
  - `liveChanges(kinds: string[]) -> express middleware`
  - `LIVE_ROUTE_KINDS` — an exported object mapping mount path to kinds, exactly as below.

`LIVE_ROUTE_KINDS`:

| Mount | kinds |
|---|---|
| `/api/sales` | `order, delivery, production` |
| `/api/quick-sale` | `order` |
| `/api/helper-cash` | `order` |
| `/api/customers` | `order` |
| `/api/order-requests` | `order_request, order` |
| `/api/order-request` | `order_request` |
| `/api/production` | `production, order` |
| `/api/deliveries` | `delivery, order` |
| `/api/delivery-routes` | `delivery` |
| `/api/recurring-orders` | `order` |

**Steps**

- [ ] **Step 1: Add failing checks to `verify-live.js`.**
  - `every mounted router in LIVE_ROUTE_KINDS sends on a successful write`: require the map and assert it equals the table above.
  - `a successful POST /api/sales at Test Loc 4 sends one live:change {kinds:[order,delivery,production], locationId:4} to the counter socket`:
    - Use a `pickup` order with no payment (`payment_status` pending), so no register is needed.
    - Cancel it at the end, and record its id in the journal.
    - Collect messages for 1.5 s.
    - Expect exactly 1 message from the create and exactly 1 from the cancel.
  - `a failed write sends nothing`: `POST /api/sales` with `{}` returns 4xx and produces 0 messages in 1.5 s.
  - `a GET sends nothing`: `GET /api/sales?limit=1` produces 0 messages.
  - `the helper and customer sockets received nothing during the run`.

- [ ] **Step 2: Run it and confirm the new checks fail.**

- [ ] **Step 3: Implement `liveChanges(kinds)`.**
  - Only for methods other than GET/HEAD/OPTIONS.
  - On `res.on('finish')` with `200 <= statusCode < 300`, call `emitChange` once.
  - `locationId` is the first of these that is set:
    - `res.locals.liveLocationId`;
    - `req.body.location_id`, if a positive integer;
    - otherwise `null`, which means a broadcast.
  - Mount with `app.use(mount, liveChanges(LIVE_ROUTE_KINDS[mount]))` immediately before each existing `app.use(mount, router)` line.
  - In `processRecurringOrders`, call `emitChange({ kinds: ['order','delivery','production'], locationId })` once per location that got new sales.

- [ ] **Step 4: Run `verify-live.js`. Expected: every check passes.** Also run `verify-order-flows.js`, `verify-order-requests.js` and `verify-quick-sale.js`. Expected: unchanged, all passing.

- [ ] **Step 5: Commit.** `feat(live): send a change message after every successful order-side write`

### Task 3: App socket and refresh hook

**Files:**
- Create: `app/src/utils/liveRefreshRules.js` (pure, no React)
- Create: `app/scripts/test-live-refresh.js`
- Create: `app/src/context/LiveContext.js`
- Create: `app/src/hooks/useLiveRefresh.js`
- Modify: `app/src/navigation/RootNavigator.js` (wrap the authenticated tree in `LiveProvider`)

**Interfaces:**
- Produces:
  - `DEBOUNCE_MS = 800` and `SAFETY_MS = 60000`.
  - `liveStep(state, event) -> { state, reload: 'now'|'debounced'|null }`. `state` is `{ focused, enabled, stale }`. `event` is one of:
    - `{ type: 'change', kinds }` (with the screen's `screenKinds` passed in `state.kinds`)
    - `'reconnect'`
    - `'visible'`
    - `'tick'`
    - `'focus'`
    - `'blur'`
    - `'enable'`
    - `'disable'`
  - `LiveProvider`.
  - `useLive() -> { subscribe(fn) -> unsubscribe, connected, reconnectCount }`.
  - `useLiveRefresh(kinds: string[], reload: () => any, { enabled = true } = {})`.

**Steps**

- [ ] **Step 1: Write `app/scripts/test-live-refresh.js`** in the style of the other `app/scripts/test-*.js` files. Assertions:
  - A matching `change` while focused and enabled gives `'debounced'`.
  - A non-matching `change` gives `null`.
  - A `change` while not focused gives `null` and sets `stale: true`; the next `focus` gives `'now'` and clears `stale`.
  - A `change` while `enabled: false` gives `null` and sets `stale`; `enable` gives `'now'`.
  - `reconnect`, `visible` and `tick` while focused and enabled give `'now'`; while not focused they set `stale`.
  - A `focus` with `stale: false` gives `null`. The screen's own `useFocusEffect` already loads on focus, so this avoids a double load.
  - 10 matching changes fed to the scheduler helper within 500 ms produce exactly 1 reload call, 800 ms after the last one. Export a small `makeDebouncer(ms, setT, clearT)` and test it with fake timers.

- [ ] **Step 2: Run `node app/scripts/test-live-refresh.js`.** Expected: it fails because the module is missing.

- [ ] **Step 3: Implement the pieces.**
  - **`liveRefreshRules.js`:** the pure rules above.
  - **`LiveContext`:**
    - Opens `io(getApiOrigin(), { auth: { token }, transports: ['websocket'] })` only when a staff-role user is signed in.
    - It is keyed on the token, so a PIN switch closes the old socket and opens a new one.
    - Fans out `live:change` to subscribers.
    - Bumps `reconnectCount` on every reconnect after the first connect.
  - **`useLiveRefresh`:**
    - Wires `liveStep` to `useLive`, `useIsFocused`, web `document.visibilitychange` and native `AppState` `active`.
    - Runs a 60 s interval while focused.
    - Clears every listener and timer on unmount.

- [ ] **Step 4: Run the tests.**
  - `node app/scripts/test-live-refresh.js` — expected: all passing.
  - `node app/scripts/babel-check.js` on the new files — expected: clean.

- [ ] **Step 5: Commit.** `feat(live): app socket and useLiveRefresh hook`

### Task 4: Wire the screens

**Files (Modify):**
- `app/src/screens/DashboardScreen.js` (`fetchDashboard`, ~332)
- `app/src/screens/OrdersInboxScreen.js` (`list.refresh` plus `fetchOrderRequestsCount`)
- `app/src/screens/SaleDetailScreen.js` (`fetchSale`, ~341)
- `app/src/screens/DeliveriesScreen.js` (`list.refresh`)
- `app/src/screens/PickupOrdersScreen.js` (`fetchOrders`)
- `app/src/screens/OrderRequestsScreen.js` (`fetchRequests(status)`)
- `app/src/screens/ProductionQueueScreen.js` (`fetchTasks` / `fetchOrders`)
- `app/src/screens/NotificationCenterScreen.js` (`fetchNotifications`)
- `app/src/components/NotificationBell.js` (drop the 30 s poll)

**Interfaces:**
- Consumes: `useLiveRefresh(kinds, reload, { enabled })` (Task 3).

Kinds per screen:

| Screen | kinds | enabled |
|---|---|---|
| Dashboard | `order, delivery, production, order_request` | always |
| Orders Inbox | `order, delivery, order_request` | always |
| Sale Details | `order, delivery, production` | `false` while any modal or edit form on the screen is open |
| Deliveries | `delivery, order` | `false` while a selection or batch-assign is in progress |
| Pickups | `order` | always |
| Order Requests | `order_request` | always |
| Production queue | `production, order` | `false` while a step is being saved |
| Notification list | all four | always |
| Bell | all four | always |

The bell's notification count changes when a write creates a notification, so it listens to every kind. PR 2 narrows it.

**Steps**

- [ ] **Step 1: Make each reload silent.**
  - Each screen's reload passed to the hook must not show the full-screen loader or reset scroll or filters.
  - Where the existing function sets the first-load spinner, give it a `{ silent: true }` path. `useOrderListData.refresh` is already silent.

- [ ] **Step 2: Add the hook to each screen and the bell** with the kinds and `enabled` rules above. In the bell, remove `setInterval(fetchCount, 30000)`.

- [ ] **Step 3: Check that everything still builds.**
  - Run `node app/scripts/babel-check.js` on each touched file — expected: clean.
  - Run every `app/scripts/test-*.js` and `verify-*.js` — expected: all passing.

- [ ] **Step 4: Commit.** `feat(live): dashboard, orders, deliveries, pickups, requests, production and bell refresh live`

### Task 5: Docs and on-screen check

**Files:**
- Modify: `CLAUDE.md` (roadmap: a "Continuation — live refresh, PR 1" bullet under sub-project 1, plus the deploy note)
- Modify: `VPS_DEPLOYMENT_GUIDE.md` §17 (add the `location /socket.io/` block from spec §6.6)

**Steps**

- [ ] **Step 1: Write the docs.**
  - **CLAUDE.md** — what was built, plus these rules:
    - `LIVE_ROUTE_KINDS` must gain a line for any new order-side router.
    - Never put row data in `live:change`.
    - Deploy the server before the app.
    - The web block needs `/socket.io/`.
  - **VPS guide:** the Nginx block, verbatim from spec §6.6.

- [ ] **Step 2: Check it on screen.**
  - Use the web build against the 3011 server, with two browser sessions signed in as test users. Use test owner 7777 via a minted token, and counter 7778. Never use the real owner.
  - In session A, create a pickup order at Test Loc. Within about 2 s, session B's dashboard and Orders Inbox show it with no reload.
  - Cancel it in A. B updates.
  - In B, open Sale Details with the add-payment modal open. A change from A doesn't wipe the typed amount, and the screen refreshes after the modal closes.
  - Do a PIN switch in B to another test counter user. The socket reconnects: check the server log for a disconnect followed by a connect for the new id.
  - Stop the server for 10 s, then restart it. B catches up within one reconnect.
  - Repeat the dashboard check at 375 px width, using the same-origin iframe recipe.

- [ ] **Step 3: Commit.** `docs: live refresh notes and the Nginx socket block`
