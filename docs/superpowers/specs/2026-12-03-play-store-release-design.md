# Play Store release (Android, staff only) — design

Status: approved by the user 2026-12-04.

## Why
The shop uses the web app on an Android device. The user wants a compliant, stable Android app on Google Play, for their own staff only. Phone push and (later) UPI reading need an installed app. Account: personal, created in 2026.

## Goals
- An Android build that meets Google Play rules, uploaded by the user to **internal testing** (up to 100 staff, no 12-tester rule).
- Auto clock-in is kept (user: "disable it only if necessary").
- Everything the user must submit is drafted: privacy policy, data safety answers, declarations, store text, reviewer login plan, checklists.
- Each daily flow passes on a real phone before staff rely on the app. The web app stays as backup.

Non-goals: iPhone release, customers on Play, other shops, UPI reading (its own design), public production release now. Closed test (12 testers, 14 days) is written up but not started.
Anti-goals: a reviewer seeing real shop data; staff facing an "all the time" location request; breaking the web app.

## Approaches
1. **Location only while in use (chosen).** Auto clock-in runs while the app is open, as on the web today. Riders are tracked by a visible foreground service that they start. No ACCESS_BACKGROUND_LOCATION.
2. Background location for attendance. Needs Google's form, video and review; may be refused. Today's native code could not work with the app closed anyway: the background task has no login token.
3. APK outside Play. Manual updates; Android may block notification access.

Why 1: the user wants auto clock-in kept, and it stays exactly as it is on the web. Background clock-in can be added later if staff miss it.

## Parts
### A. App setup (app.json, eas.json, plugins)
- Permissions: drop ACCESS_BACKGROUND_LOCATION and duplicates. Keep coarse/fine location, FOREGROUND_SERVICE, FOREGROUND_SERVICE_LOCATION, camera, microphone, notifications. Block what no feature uses (check the merged manifest). expo-location: background off, foreground service on. iOS background mode and "always" texts removed to match.
- No unencrypted traffic in production; the cleartext plugin applies to development builds only.
- `android.googleServicesFile`, only when the file exists. The file is never committed.
- Adaptive icon: foreground image added, inside the safe area.
- Production build = AAB; a `preview` APK for phone testing. versionCode is kept by EAS (`appVersionSource: remote`). Target API 36 asserted.
- `android.allowBackup` off, so a login is not copied to another device.
- Name "Flower point POS". Application id **`com.flowerpoint.pos`** for Android and iOS (user: "can be anything unique"; picked to match the name). Permanent once uploaded; Play rejects it if taken, then pick another before the first upload.

### B. Login storage
- The token moves to expo-secure-store on Android/iOS; the web keeps its storage. An older stored token is moved once, then deleted. If secure storage fails, sign in again; never fall back to plain storage.

### C. Location
- Auto clock-in, native: one shared rule with the web (inside a shop's radius while the app is open). First a plain-language notice with Continue and Not now, then the system prompt. Not now is remembered; Attendance can turn it on later. Roles as today: not owner, counter staff, customer or helper.
- Rider tracking: "Start deliveries" / "Stop" on the rider's deliveries screen, the same notice first. Runs as a foreground service with a visible notification, ends on Stop, sign-out, staff switch, or when no delivery is picked up or in transit. The background task loads the stored token itself and stops on a 401.
- Refused permission: the app works; manual clock-in stays.

### D. Other native checks
- Maps on Android (react-native-maps needs a Google Maps key, else map screens fail), printing, label windows (`window.open` use on native), scanner, photo, voice note, share, maps key, Android back button, keyboard over inputs, edge-to-edge insets, deep links. Each is listed with a pass/fail result; what fails is fixed.
- A screen-level error boundary: "Something went wrong. Tap to try again." No crash service is added (nothing new is sent to third parties).

### E. Review login and privacy
- Reviewers use a **separate demo server and database** holding made-up data; never production. A demo build setting is not needed if Google accepts a demo video, so the demo server is set up only when Google asks for login (closed test or later).
- Public privacy page `/privacy` in the web app: what is collected (name, phone, photo, location while in use, voice notes, customer details, device token), why, who receives it (Expo, Google/Apple push), how long, contact. Same page: how to ask for an account to be deleted. Customer Sign Up is hidden in the phone app (user, 2026-12-04); the web keeps it. So the app has no account creation and in-app deletion does not apply; the answer goes in the declaration.
- Publisher on the privacy page: **Naman SAS POS Solutions**, contact **naman.b956@gmail.com** (user, 2026-12-04).

### F. Documents, in `docs/play-store/`
store listing, data safety answers, declarations (foreground service with video script, permissions), tester guide, release steps, closed-test plan, phone test checklist.

## Who does what
User: Play Console, Firebase project and file, Expo login, EAS build and submit, keystore and keys, accepting terms, screenshots on a real phone, filming the video. No password or key is given to Claude.
Claude: code, tests, drafts, and reading build logs.

## Constraints
Additive server changes only. Web behaviour unchanged except `/privacy`. `/privacy` needs the same Nginx fallback as `/track/`. Server before app. Existing rules on test logins, Test Loc and registers apply.

## Order of work (one PR each)
1. A, B, error boundary. 2. C. 3. E, F. 4. Build, phone test, fixes.

## Open facts
- Google's pages do not say how long internal testing may run, or whether declarations are checked there.
- The end of Google's API-level extension passed on 1 Nov 2026; API 36 is required.
- Nothing has been built natively yet; phone testing may find more.

## Left to the builder
File layout, test shape, notice wording within staff-ux-checklist.

## Carried to PR 4 (from PR 1 reviews)
- Audit the merged Android manifest: libraries add MODIFY_AUDIO_SETTINGS, RECEIVE_BOOT_COMPLETED and storage permissions (max SDK 32); confirm SYSTEM_ALERT_WINDOW is absent; block what no feature uses.
- Assert target API 36 in the built app.
- Phone-test builds must not use the live server and real data: decide the test server before the first preview build.
- Google Maps key for Android map screens.
- `npx expo install --check` lists several outdated expo-* packages (from before this work).
- Check secure storage on a real phone and in Expo Go.
- The owner creates the EAS file variable `GOOGLE_SERVICES_JSON` before a build that needs push.
- Customer Sign Up: hidden in the phone app (user, 2026-12-04); web keeps it. Data safety: no account creation in the app.
- Known, outside this project: `POST /auth/register` lets someone with a customer's phone number take over a staff-created customer account without a code.

## Carried to PR 4 (from PR 2 reviews)

Phone checks (Android, release build):
- Rider sharing keeps going after swiping the app from Recents, after Back on the first screen, and with the screen locked; the notification stays; Stop works after reopening.
- Sharing stops on sign-out, on a PIN switch to another person, and by itself after the last delivery is marked delivered.
- The clock-in notice never shows over the PIN pad; auto clock-in waits until the PIN is entered.
- The Attendance switch starts and stops auto clock-in at once; refusing location shows "Open Settings".
- A short app open inside the shop clocks in (first location reading).
- Phone makers' battery savers (e.g. Xiaomi, Oppo, Vivo) do not kill sharing; if they do, add a plain "allow in battery settings" line.

Open question for the owner (not built): someone who clocks out and then opens the app inside the shop is clocked in again (the web does the same today). Blocking it would also stop auto clock-in for split shifts.
- The customer Shop tab's Place Order button calls the broken `POST /api/sales/customer-order` endpoint (500 on every call). Decide before release whether to hide it in the phone app.
