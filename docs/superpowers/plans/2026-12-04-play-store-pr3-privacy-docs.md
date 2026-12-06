# Play Store PR 3 — privacy page and Play documents — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A public `/privacy` page in the web app, and every text the owner pastes into Play Console, drafted and checked against what the app really does.

**Architecture:** `/privacy` is one more web-only public page, handled in `App.js` before login like `/p/` and `/slip/`, with its text in one data module so the page and a test read the same words. The Play documents are plain Markdown in `docs/play-store/`, each written from the code (permissions in `app.json`, data the app sends), not from memory.

**Tech Stack:** Expo web (React Native Web), plain-node tests in `app/scripts/test-*.js`, Markdown.

**Spec:** `docs/superpowers/specs/2026-12-03-play-store-release-design.md`, parts E and F. Branch `feature/play-docs`, stacked on PR 2 (`feature/play-location`, #62).

## Global Constraints

- Publisher: **Naman SAS POS Solutions**. Contact: **naman.b956@gmail.com**. App name: **Flower point POS**. Application id `com.flowerpoint.pos`. Both appear on the page and in the store listing; nowhere else gets the email.
- Privacy page URL: `<PUBLIC_APP_URL>/privacy` (also `/privacy/`). No login, no API call, no cookies, no analytics, no third-party script or font. Plain words a shop worker can read. "Last updated" date: 2026-12-04.
- Every data item on the page and in the data-safety answers must be true of the code at this branch's head. Known facts (verify, don't assume):
  - Collected from staff: name, phone, employee code, PIN (stored only as a hash), photo if added, attendance times, location while the app is open (auto clock-in) and while a rider has sharing on (with speed and heading), voice notes and photos attached to orders, the device's push token.
  - Entered by staff about customers: name, phone, addresses, order details, card messages, amounts owed.
  - Not collected: battery level (the app sends none), contacts, call logs, SMS, advertising id, crash reports, analytics.
  - Sent to: the shop's own server (operator Naman SAS POS Solutions); Expo and Google (Firebase Cloud Messaging) to deliver notifications; Google Maps shows maps on the phone. Nothing is sold or used for ads.
  - Kept: while the shop uses the app; nothing is deleted automatically today. Say so plainly. Deletion: email the contact (or ask the shop owner), with what is deleted, what may be kept (sales and bills the shop must keep by law), and within 30 days.
  - Encrypted in transit (HTTPS); login token in the phone's secure storage.
- The page has a section "Delete your account or data" at anchor `#delete` — this URL is the Play "account deletion" link.
- Web behaviour unchanged except the new `/privacy` path. No server change. No new dependency.
- Documents in `docs/play-store/` use plain English, short steps, and say for each Play Console field exactly what to type or pick. Mark every answer that depends on something only the owner knows with `OWNER CHECK:`.
- Test rules unchanged (test logins only, never user 1, `DISABLE_PUSH=1`, no passwords; this PR needs no logins).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, PR or merge without the user's yes.

## Review Focus

1. **A claim on the page that the code contradicts** (e.g. "we don't share location" while the rider map shows it to the shop) — Task 1's facts test reads `app.json` permissions and checks each permission has a matching sentence; Task 2's data-safety doc lists the code location for each answer.
2. **`/privacy` caught by the wrong route** — e.g. `/privacy` must not open the login screen, and `/p/ABCD2345` must still open the price page. Task 1 tests the path matcher with both.
3. **Page unreadable on a 375 px phone** — long words/email overflowing. Task 1 on-screen check at 375 px.
4. **Production 404** — `/privacy` needs the same Nginx SPA fallback as `/track/`. Task 1 adds it to `VPS_DEPLOYMENT_GUIDE.md` §17 and the release steps doc repeats it.
5. **The owner pastes a field wrong in Play Console** — Task 2 docs give the literal text, the character limits (title 30, short description 80, full description 4000) and a test that checks the limits.

---

## File Structure

- Create `app/src/content/privacyPolicy.js` — the page text as data (sections of headings + paragraphs + lists), plus `PRIVACY_PATH_RE`.
- Create `app/src/screens/PrivacyScreen.js` — renders the data; readable column, max width 720 px.
- Modify `app/App.js` — `getIsPrivacyPage()`; render `PrivacyScreen` before the others.
- Modify `VPS_DEPLOYMENT_GUIDE.md` §17 — `/privacy` in the fallback list.
- Create `docs/play-store/`: `README.md`, `store-listing.md`, `data-safety.md`, `declarations.md`, `release-steps.md`, `tester-guide.md`, `closed-test-plan.md`, `phone-test-checklist.md`.
- Tests: `app/scripts/test-privacy-page.js`, `app/scripts/test-store-listing.js`.

---

### Task 1: The `/privacy` page

**Files:** create `app/src/content/privacyPolicy.js`, `app/src/screens/PrivacyScreen.js`, `app/scripts/test-privacy-page.js`; modify `app/App.js`, `VPS_DEPLOYMENT_GUIDE.md`.

**Interfaces — produces:** `PRIVACY_POLICY = { title, updated: '2026-12-04', publisher, contactEmail, sections: [{ id, heading, paragraphs: string[], bullets?: string[] }] }`; `isPrivacyPath(pathname): boolean` (`/privacy` or `/privacy/` only). Section ids, in order: `who`, `what`, `why`, `location`, `shared`, `kept`, `security`, `delete`, `children`, `changes`, `contact`.

- [ ] **Step 1: Write the failing tests**: `isPrivacyPath('/privacy')` and `('/privacy/')` true; `('/privacy/x')`, `('/p/ABCD2345')`, `('/')` false; publisher and email exact; section ids exactly the list above; `delete` section mentions the email and "30 days"; `location` section mentions "while the app is open" and "Stop"; every permission in `app.json` `android.permissions` (CAMERA, RECORD_AUDIO, ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION, POST_NOTIFICATIONS, FOREGROUND_SERVICE_LOCATION) maps to a sentence (a small table in the test from permission → required word: camera → "camera", microphone → "voice", location → "location", notifications → "notification"); no section text contains "battery", "advertis" except in a "we do not" sentence (assert the sentence containing it also contains "not").
- [ ] **Step 2: Run** `cd app && node scripts/test-privacy-page.js` → FAIL.
- [ ] **Step 3: Write** `privacyPolicy.js` from the Global Constraints facts; verify each fact in code first (grep the screens that use camera, voice notes, location, push; note file paths in the task report).
- [ ] **Step 4: Write** `PrivacyScreen.js` (ScrollView, title, "Last updated", headings, paragraphs, bullets, the email as a `mailto:` link; section `View`s get `nativeID={id}` so `#delete` scrolls on web) and wire `App.js`: `isPrivacyPath(window.location.pathname)` checked first, web only. Set `document.title` to "Privacy — Flower point POS".
- [ ] **Step 5:** Add `/privacy` to `VPS_DEPLOYMENT_GUIDE.md` §17 fallback list (`location = /privacy { try_files $uri /index.html; }` style matching the existing lines).
- [ ] **Step 6:** Tests PASS; babel-check; all app tests pass. On-screen at 1280 and 375 px (Expo web on a free port, no login, no API needed): page renders, no horizontal scroll, `/privacy#delete` lands on that section, `/` still shows the login screen, `/p/ABCD2345` still shows the price page (an error state is fine — it has no server).
- [ ] **Step 7: Commit** `feat(web): public privacy page at /privacy`.

### Task 2: Play Console documents

**Files:** create everything under `docs/play-store/`, `app/scripts/test-store-listing.js`.

**Interfaces:** consumes Task 1's URL and section ids (`/privacy`, `/privacy#delete`).

- [ ] **Step 1: Write the failing test** `test-store-listing.js`: parses `docs/play-store/store-listing.md` blocks fenced as ```` ```title ````, ```` ```short ````, ```` ```full ```` and asserts lengths ≤ 30, ≤ 80, ≤ 4000, title is "Flower point POS"; asserts `data-safety.md` and `declarations.md` contain `/privacy#delete`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Write the documents** (each states at the top which Play Console page it is for):
  - `README.md` — what each file is for and the order to use them.
  - `store-listing.md` — title, short and full description (staff-only tool for the shop; no customer ordering in the app), category Business, contact email, privacy URL, screenshot list (which screens, phone size, no real customer data — use Test Loc), feature graphic 1024×500 brief, app icon note.
  - `data-safety.md` — every Data safety question with the answer and, for each data type, the code location that proves it (file path). Data types: Location (approximate, precise), Personal info (name, phone, address), Photos, Audio (voice notes), App activity (none) / Device IDs (push token → "Device or other IDs"), Financial info (purchase history of shop customers — `OWNER CHECK:` whether to declare), encrypted in transit yes, deletion request yes with the `#delete` URL, no data sold, no ads.
  - `declarations.md` — app access (login needed: how reviewers get in — demo account on a separate demo server, set up only when Google asks; until then internal testing), ads: no, content rating answers (business tool, no user content shared publicly), target audience 18+, news app no, government app no, financial features none, health no, **foreground service: type `location`, use "user-initiated location sharing"**, with a 30-second video script (rider opens My Deliveries → taps Share my location → notice → Start sharing → notification visible → Stop), location permission: foreground only, no background location, account deletion: no in-app account creation in the phone app, deletion via `/privacy#delete`.
  - `release-steps.md` — the owner's steps from zero to internal testing: Play Console app create (name, default language English (India), app, free), the forms in order, Firebase project + `google-services.json` + EAS file variable `GOOGLE_SERVICES_JSON` (command from `app.config.js`), `eas build -p android --profile production`, upload the AAB to Internal testing, add testers by email list, share the opt-in link; server deploy first; Nginx `/privacy` fallback; what to do if the id is taken.
  - `tester-guide.md` — for staff, very plain: join link, install from Play, sign in with employee code and PIN, the two location notices, what to do if something breaks (use the web app, tell the owner).
  - `closed-test-plan.md` — the 12 testers / 14 days rule for production on a new personal account, who could be the 12, a day-by-day plan; not started.
  - `phone-test-checklist.md` — every item in the spec's two "Carried to PR 4" lists plus part D's native checks, as a table: check, steps, pass/fail, notes.
- [ ] **Step 4: Run** the test → PASS; all app tests pass.
- [ ] **Step 5: Commit** `docs: Play Console texts, data safety, declarations and release steps`.

---

**Not in this PR:** a demo server and demo data (only when Google asks for login access); screenshots and the video (the owner films them); building the app (PR 4).
