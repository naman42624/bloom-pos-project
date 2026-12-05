# Play Store PR 1 — app setup, secure login, error screen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Android build configuration Play-ready, keep the login token in the phone's secure storage, and replace a white-screen crash with a "try again" screen.

**Architecture:** A dynamic `app/app.config.js` takes the static `app.json` and applies every Play setting through one pure, tested function. A small token store hides where the token lives (secure storage on phones, today's storage on the web). One error boundary wraps the whole app.

**Tech Stack:** Expo SDK 58 (managed, no `android/` folder), React Native 0.88, expo-secure-store (new), plain-node tests in `app/scripts/test-*.js` (babel-loaded, same pattern as `test-push-rules.js`).

**Spec:** `docs/superpowers/specs/2026-12-03-play-store-release-design.md` (parts A, B and the error boundary from D).

## Global Constraints

- Application id `com.flowerpoint.pos` for `android.package` and `ios.bundleIdentifier`. Name stays "Flower point POS". `slug` and `extra.eas.projectId` unchanged.
- Android permissions kept: `ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION`, `CAMERA`, `RECORD_AUDIO`, `POST_NOTIFICATIONS`. `ACCESS_BACKGROUND_LOCATION` never appears; it is also listed in `android.blockedPermissions`.
- No unencrypted traffic in production builds: the cleartext plugin applies only when `APP_VARIANT=development`.
- `android.googleServicesFile` is set only when `app/google-services.json` exists. That file is git-ignored and never committed.
- `android.allowBackup` is `false`.
- Phones (`Platform.OS !== 'web'`) keep the token only in expo-secure-store. Never fall back to plain storage on a phone. The web keeps `AsyncStorage` key `@bloomcart_token` exactly as today.
- Error screen copy, exact: title "Something went wrong.", button "Tap to try again".
- No server change. Web behaviour unchanged. Expo Go must still start (no native-only import at module top level without a guard, as `pushDevice.js` does).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, PR or merge without the user's yes.

## Review Focus

1. **Upgrade from an older phone build** that stored the token in AsyncStorage: the person stays signed in once, the token moves to secure storage and the old key is deleted. (Task 2 test `migrates a legacy token once`.)
2. **Secure storage throws** (rare devices, locked keystore): reading gives "signed out", saving throws to the caller, nothing is written to plain storage; the sign-in still works for this session. (Task 2 tests `read failure means signed out`, `save failure never writes plain storage`; Task 3 step on login.)
3. **Build with no `google-services.json`** must still produce a config (push simply off). (Task 1 test `no firebase file, no googleServicesFile`.)
4. **Crash, then "Tap to try again" crashes again**: the error screen comes back, never a white screen or a loop. (Task 4 test `a second crash shows the screen again`.)
5. **Removing background location before PR 2**: today's hooks ask for background permission, get "denied", and fall back (geofence stops; rider tracking uses its foreground watcher). Nothing must throw. (Task 1 step 6 reads both hooks and confirms; no code change there in this PR.)

---

## File Structure

- Create `app/app.config.js` — Expo dynamic config; calls `applyPlayConfig`.
- Create `app/config/playConfig.js` — pure `applyPlayConfig(config, env)`; no Expo imports (plain CommonJS, so tests and Expo both load it).
- Modify `app/plugins/withAndroidCleartext.js` — unchanged behaviour; only applied by `playConfig` in development.
- Modify `app/app.json` — id, permissions, plugin options, adaptive icon (static parts).
- Create `app/assets/adaptive-icon-foreground.png` — 1024×1024, logo inside the central 66%.
- Modify `app/eas.json` — `env.APP_VARIANT` per profile; production `buildType: app-bundle`, preview `apk`.
- Modify `.gitignore` — `app/google-services.json`, `app/GoogleService-Info.plist`.
- Create `app/src/utils/tokenStoreCore.js` — pure `createTokenStore({ secure, legacy, isPhone })`.
- Create `app/src/services/tokenStore.js` — wires the core to expo-secure-store / AsyncStorage.
- Modify `app/src/context/AuthContext.js` — every token read/write/remove goes through the token store.
- Create `app/src/components/AppErrorBoundary.js`; modify `app/App.js`.
- Tests: `app/scripts/test-play-config.js`, `app/scripts/test-token-store.js`, `app/scripts/test-error-boundary.js`.

---

### Task 1: Play build configuration

**Files:** create `app/config/playConfig.js`, `app/app.config.js`, `app/assets/adaptive-icon-foreground.png`, `app/scripts/test-play-config.js`; modify `app/app.json`, `app/eas.json`, `app/plugins/withAndroidCleartext.js` (comment only), `.gitignore`.

**Interfaces:**
- Produces: `applyPlayConfig(config: ExpoConfig, env: { APP_VARIANT?: string, hasGoogleServices: boolean }): ExpoConfig` (returns a new object, never mutates `config`).

- [ ] **Step 1: Write the failing tests** in `app/scripts/test-play-config.js` (plain node, `assert`, load `../config/playConfig.js` with `require` and `../app.json`):
  - `production: no cleartext plugin` — `applyPlayConfig(appJson.expo, { hasGoogleServices: false }).plugins` contains no entry equal to or starting with `./plugins/withAndroidCleartext`.
  - `development: cleartext plugin present` — same with `APP_VARIANT: 'development'` contains it.
  - `no firebase file, no googleServicesFile` / `firebase file sets ./google-services.json` (`hasGoogleServices: true` → `android.googleServicesFile === './google-services.json'`).
  - `ids` — `android.package === 'com.flowerpoint.pos'` and `ios.bundleIdentifier === 'com.flowerpoint.pos'`.
  - `permissions` — `android.permissions` deep-equals the sorted Global Constraints list (no `android.permission.` duplicates); `android.blockedPermissions` includes `android.permission.ACCESS_BACKGROUND_LOCATION`.
  - `no background location anywhere` — `JSON.stringify(result)` contains neither `ACCESS_BACKGROUND_LOCATION` outside `blockedPermissions` nor `"isAndroidBackgroundLocationEnabled":true` nor `"isIosBackgroundLocationEnabled":true`; `ios.infoPlist` has no `NSLocationAlways*` key and no `UIBackgroundModes` containing `location`.
  - `allowBackup false`; `adaptiveIcon.foregroundImage === './assets/adaptive-icon-foreground.png'` and that file exists and is 1024×1024 (read PNG header bytes 16–24).
  - `input untouched` — the `config` passed in deep-equals a copy taken before the call.

- [ ] **Step 2: Run** `cd app && node scripts/test-play-config.js` — Expected: FAIL (`Cannot find module '../config/playConfig.js'`).

- [ ] **Step 3: Static config.** In `app/app.json`: the two ids; `android.permissions` = the Global Constraints list; `android.blockedPermissions` = `["android.permission.ACCESS_BACKGROUND_LOCATION"]`; `android.allowBackup: false`; `android.adaptiveIcon.foregroundImage`; remove the cleartext plugin entry (playConfig adds it); expo-location options `isIosBackgroundLocationEnabled: false`, `isAndroidBackgroundLocationEnabled: false`, `isAndroidForegroundServiceEnabled: true`, drop `locationAlwaysAndWhenInUsePermission`; `ios.infoPlist` keeps only `NSLocationWhenInUseUsageDescription` ("Flower point uses your location while the app is open, to clock you in at the shop and to share a rider's position during deliveries they start."), removes `UIBackgroundModes` location. Add an expo-camera / microphone usage text only if a plugin requires one (check `expo-audio`'s plugin option `microphonePermission`: "Flower point uses the microphone to record voice notes on orders.").

- [ ] **Step 4: Implement** `applyPlayConfig` in `app/config/playConfig.js` (adds the cleartext plugin only for development; sets `googleServicesFile` only when `hasGoogleServices`), and `app/app.config.js`: `module.exports = ({ config }) => applyPlayConfig(config, { APP_VARIANT: process.env.APP_VARIANT, hasGoogleServices: fs.existsSync(path.join(__dirname, 'google-services.json')) })`.

- [ ] **Step 5: Icon, EAS, ignore.** Make the foreground PNG from `assets/icon.png`: scale the logo to 676 px and centre it on a transparent 1024×1024 canvas (use `../server/node_modules/ffmpeg-static` or `sips`; record the command in the commit body). `eas.json`: `development.env.APP_VARIANT = "development"`, `preview.env.APP_VARIANT = "preview"` (+ `android.buildType: "apk"` kept), `production.env.APP_VARIANT = "production"`, `production.android.buildType = "app-bundle"`. `.gitignore`: the two Firebase/Apple files.

- [ ] **Step 6: Run** the test → PASS. Then `npx expo config --type public` with no env and with `APP_VARIANT=development`: both print without error; the production one has no cleartext plugin. Read `useGeofence.native.js` and `useDeliveryTracking.native.js` and note in the report that a denied background permission is handled (Review Focus 5).

- [ ] **Step 7: Commit** `chore(app): Play build configuration (ids, permissions, no cleartext, icon)`.

### Task 2: Token store

**Files:** create `app/src/utils/tokenStoreCore.js`, `app/src/services/tokenStore.js`, `app/scripts/test-token-store.js`; modify `app/package.json` (expo-secure-store via `npx expo install expo-secure-store`).

**Interfaces:**
- Produces: `createTokenStore({ secure, legacy, isPhone }) → { readToken(): Promise<string|null>, saveToken(token: string): Promise<void>, clearToken(): Promise<void> }`. `secure` = `{ getItemAsync, setItemAsync, deleteItemAsync }`; `legacy` = AsyncStorage-like `{ getItem, setItem, removeItem }`. Key in both: `@bloomcart_token` for legacy, `bloomcart_token` for secure (secure-store keys allow only `[A-Za-z0-9._-]`).
- `app/src/services/tokenStore.js` default-exports `{ readToken, saveToken, clearToken }` built from the real modules; on web `isPhone` is false and `secure` is never loaded (`require('expo-secure-store')` only inside a `Platform.OS !== 'web'` branch).

- [ ] **Step 1: Write the failing tests** with in-memory fakes:
  - `web keeps the old key` — `isPhone:false`: save writes legacy `@bloomcart_token`, read returns it, clear removes it, secure untouched.
  - `phone saves only to secure storage` — legacy has no `@bloomcart_token` after save.
  - `migrates a legacy token once` — legacy holds `t1`, secure empty → read returns `t1`, secure now `t1`, legacy key gone; a second read does not touch legacy.
  - `secure wins over a stale legacy token` — both set → returns secure value and deletes the legacy key.
  - `read failure means signed out` — `getItemAsync` throws → resolves `null`, does not throw.
  - `save failure never writes plain storage` — `setItemAsync` throws → `saveToken` rejects; legacy unchanged.
  - `migration write fails` — `setItemAsync` throws during migration → read returns `null` and the legacy key is deleted anyway (no plain token stays on the phone).
  - `clear clears both` — on a phone, clear deletes the secure key and the legacy key; one throwing does not stop the other; resolves.

- [ ] **Step 2: Run** `node scripts/test-token-store.js` → FAIL (module missing).
- [ ] **Step 3: Implement** the core, then the wiring file. Install expo-secure-store with `npx expo install` (exact SDK 58 version), and confirm `app.json` gets its plugin only if the package docs require one.
- [ ] **Step 4: Run** → PASS; `node scripts/babel-check.js src/utils/tokenStoreCore.js src/services/tokenStore.js`.
- [ ] **Step 5: Commit** `feat(app): keep the login token in secure storage on phones`.

### Task 3: AuthContext uses the token store

**Files:** modify `app/src/context/AuthContext.js`; extend `app/scripts/test-token-store.js` only if a pure helper is extracted.

**Interfaces:** consumes `tokenStore.readToken/saveToken/clearToken` from Task 2.

- [ ] **Step 1:** Replace the read at restore (line ~204) with `readToken()`. Replace each `AsyncStorage.setItem(STORAGE_KEY_TOKEN, token)` (login, staffLogin, completeJoin, and the two at ~401/~413) with `saveToken(token)`. Replace each `multiRemove([STORAGE_KEY_TOKEN, …])` with `clearToken()` plus `multiRemove` of the remaining keys.
- [ ] **Step 2: Failure rule.** In the login paths, a `saveToken` rejection is caught: the session continues in memory (dispatch still runs) and a `console.warn` notes it; the user simply signs in again after a restart. In `completeJoin` keep today's order (personal-device marker first) and today's catch.
- [ ] **Step 3: Check** `grep -n "STORAGE_KEY_TOKEN" app/src/context/AuthContext.js` shows only the constant (or none); `node scripts/babel-check.js src/context/AuthContext.js`; every `app/scripts/test-*.js` and `verify-*.js` passes.
- [ ] **Step 4: On-screen (web, 1280 px and 375 px):** start the local API on a free port with `DISABLE_PUSH=1`, `npx expo start --web`; sign in with a minted test token flow already used in this project (never user 1, never a password change), reload — still signed in; sign out — `localStorage['@bloomcart_token']` gone. Record results in the report.
- [ ] **Step 5: Commit** `refactor(app): AuthContext reads and writes the token through tokenStore`.

### Task 4: "Something went wrong" screen

**Files:** create `app/src/components/AppErrorBoundary.js`, `app/scripts/test-error-boundary.js`; modify `app/App.js`.

**Interfaces:** produces `AppErrorBoundary` (class component, props `{ children }`), static `getDerivedStateFromError(error) → { error }`, method `retry()` that sets `{ error: null, attempt: attempt + 1 }`; children are rendered under `key={attempt}` so a retry remounts them.

- [ ] **Step 1: Write the failing tests** (plain node, babel-load the file with `react` from node_modules; `react-native` replaced by a stub module exporting `View`, `Text`, `TouchableOpacity`, `StyleSheet.create = (s) => s`):
  - `getDerivedStateFromError stores the error`.
  - `retry clears the error and bumps attempt`.
  - `a second crash shows the screen again` — after retry, `getDerivedStateFromError` again yields a state whose render output contains "Something went wrong." (call `render()` on an instance with that state and search the element tree for the text).
  - `render without error returns children under key attempt`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Plain screen: centred title "Something went wrong.", one large button "Tap to try again" (min 48 px tall), app pink `#E91E63`. `componentDidCatch` logs with `console.error` only. Follow `staff-ux-checklist` and `app-ui-quality` skills.
- [ ] **Step 4: Wrap** in `App.js`: `<AppErrorBoundary>` around everything `App()` returns except `DialogHost` (dialogs must still work on the error screen).
- [ ] **Step 5: Run** the test → PASS; babel-check both files; all app tests pass; web smoke: app loads at 1280 and 375 px.
- [ ] **Step 6: Commit** `feat(app): show a try-again screen instead of a blank screen on a crash`.

---

**Not in this PR (later PRs of the spec):** location notice, rider Start/Stop and the background task reading `readToken()` (PR 2); privacy page and Play documents (PR 3); building the app, Google Maps key, target API check, phone testing (PR 4).
