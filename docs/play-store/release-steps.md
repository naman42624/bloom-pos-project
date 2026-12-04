# Release steps: from zero to internal testing

**Which Play Console page:** several. This is your list. Do the steps in order. If any step fails, stop and tell Claude what the screen says.

Things you need first: a Google account for Play Console, a one-time Play developer fee (about US$25), a Google account for Firebase, an Expo account, and the shop's web address. Keep passwords and keys to yourself; never send them to anyone, including Claude.

## 1. Put the server and privacy page online first
1. Deploy the **server** before anything else (the app needs the newest server). Your usual deploy steps.
2. Set `PUBLIC_APP_URL` on the server to the shop's public web address (for example `https://shop.example.com`).
3. Deploy the web app so `/privacy` works.
4. Nginx must send `/privacy` to the web app the same way it does for `/track/`. In `VPS_DEPLOYMENT_GUIDE.md` section 17 there is a line `location = /privacy { try_files $uri /index.html; }`. Make sure it is in your Nginx file, then reload Nginx.
5. Check: open `<your web address>/privacy` on your phone with no login. It must show the page. Also open `<your web address>/privacy#delete`; it must jump to "Delete your account or data". If you get a 404, Nginx is missing the line.

## 2. Create the app in Play Console
1. Open Google Play Console and click **Create app** (name may differ slightly).
2. App name: `Flower point POS`.
3. Default language: **English (India)**.
4. App or game: **App**. Free or paid: **Free**.
5. Tick the declarations (developer program policies, US export laws). Click **Create app**.

## 3. Fill in the forms, in this order
1. Main store listing: `store-listing.md`.
2. App content > Privacy policy, App access, Ads, Content rating, Target audience, Data safety, Foreground service, Financial features, Health: `declarations.md` and `data-safety.md`.
3. Where Play shows a red or yellow "to do" list on the Dashboard, work down it.

OWNER CHECK: every `OWNER CHECK:` line in those files is your decision. Read each before you click.

## 4. Firebase (needed for notifications)
1. Go to the Firebase console and create a project (any name; turn Google Analytics **off** - the privacy page says no analytics).
2. Add an **Android app**. The package name is exactly `com.flowerpoint.pos`.
3. Download `google-services.json`. Do **not** put it in git (it is ignored on purpose).
4. Save the file's full path. Give it to Expo's build service as a secret file variable. In a terminal, from the `app` folder, run:
   ```
   eas env:create --name GOOGLE_SERVICES_JSON --type file --visibility secret
   ```
   When it asks for the value, give the path to the file. (This is the command written at the top of `app/app.config.js`.)
5. For notifications to arrive, the Firebase key must also be added to Expo (credentials > Android > FCM V1 service account key; name may differ slightly). OWNER CHECK: if you are unsure, ask Claude to walk you through it before the first build.

## 5. Build
1. In a terminal: `cd app`, then `eas login`.
2. For a test APK you can install directly: `eas build -p android --profile preview`.
3. For Play: `eas build -p android --profile production`. This makes an `.aab` file. The version number goes up by itself.
4. Wait for the build to finish. The page shows a download link.
5. First build only: when EAS asks to create a signing key, say **yes** and let Expo keep it. Do not delete it later; losing it blocks updates.

## 6. Upload to Internal testing
1. Play Console > **Testing > Internal testing** (name may differ slightly).
2. Click **Create new release**. Upload the `.aab` file.
3. Release name: leave the suggested one. Release notes: `First test build.`
4. Click **Next**, then **Save**, then **Start rollout to Internal testing**.
5. **Testers** tab: **Create email list**, name it `Staff`, and paste the Google account emails of your testers (one per line, they must be Gmail or Google accounts). Tick the list.
6. Copy the **opt-in link** (shown under "How testers join your test"). Send it to the testers with `tester-guide.md`.
7. Internal testing normally needs no review, but new apps can take a few hours before the link works.

## 7. If the application id is already taken
Play rejects `com.flowerpoint.pos` on the first upload if someone else owns it. If so: tell Claude **before anything else**. A new id must be chosen in `app/app.json` and `app/app.config.js` and in the Firebase Android app, then built again. The id cannot be changed after the first upload to Play.

## 8. After the first install
Do `phone-test-checklist.md` on a real phone. Do not widen the test until it passes.
