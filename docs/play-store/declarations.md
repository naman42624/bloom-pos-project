# Declarations (App content)

**Which Play Console page:** Policy and programs > App content (name may differ slightly). Each heading below is one form on that page.

## Privacy policy
Paste: `<PUBLIC_APP_URL>/privacy`. It must open without a login.

## App access
- Answer: **All or some functionality is restricted** (name may differ slightly): the app needs a shop account.
- Instructions to give Google (paste only when Google asks; until then you are only on internal testing, which needs no reviewer login):
  > This app is a work tool for staff of one shop. Sign-in needs an account made by the shop. Demo account on our demo server: employee code `<DEMO CODE>`, PIN `<DEMO PIN>`. The demo server holds made-up data only.
- OWNER CHECK: the demo server and demo account do **not** exist yet. Do not invent them. When Google asks for login access, tell Claude and a separate demo server and database with made-up data will be set up. Never give Google a login to the real shop.

## Ads
**No**, the app does not contain ads.

## Content rating (questionnaire)
- Email: naman.b956@gmail.com. Category: **Utility, productivity, communication or other** (name may differ slightly), not a game.
- Violence, sexual content, bad language, drugs, gambling: **No** to all.
- Does the app let users share content or talk with each other publicly? **No.** Voice notes and photos are saved on an order, seen only by the shop's team.
- Does the app share the user's location with other users? **Yes.** A rider who starts sharing is seen by the shop's owner and managers. Nobody outside the shop sees it. (Answering Yes only adds a "Shares location" notice; it does not raise the age rating.)
- Can users buy digital goods? **No.**
- Expect a rating like "Everyone" or "3+". Do not change answers to get a different rating.

## Target audience and content
- Target age group: **18 and over** only.
- Could the app appeal to children? **No.**

## News app
**No.**

## Government app
**No.**

## Financial features
**None** (name may differ slightly): the app is not a bank, loan, payment or crypto app. It only records cash or UPI amounts of the shop's own sales.

## Health apps
**No** health features.

## Data safety
Answers are in `data-safety.md`.

## Advertising ID
**No**, the app does not use the advertising ID.

## Foreground service (location)
Google asks this in App content > "Foreground service permissions" (name may differ slightly) because the app asks for `FOREGROUND_SERVICE_LOCATION`.

- Foreground service type: **Location**.
- What the use is (type or pick): **User-initiated location sharing.** A rider taps "Share my location" and then "Start sharing". The app then sends the rider's position to the shop about every 30 seconds so the shop can follow the delivery on a map, even if the rider switches to another app or locks the phone. A notification stays on the screen the whole time. The rider taps Stop, or signs out, or it ends by itself when there are no deliveries left.
- Why it must keep running when the app is not open: deliveries happen while the rider is riding with the phone in a pocket. Stopping when the screen turns off would show the shop nothing.
- The app **does not** use the background location permission (`ACCESS_BACKGROUND_LOCATION` is not in `app/app.json`).

### Video for Google (about 30 seconds)
Film on a real Android phone with the screen recorder, using the test shop (Test Loc) and a test rider login. Upload it to YouTube as **Unlisted** and paste the link.

1. (0:00) Open the app and sign in as the test rider. If the phone asks to allow notifications, tap **Allow**.
2. (0:05) Tap the **Deliveries** tab at the bottom (the screen is called My Deliveries).
3. (0:08) Tap **Share my location**.
4. (0:12) The notice "Share your location while delivering?" appears. Let it stay on screen for a moment so a viewer can read it. It says the shop can see you on the map and that a notification stays until you tap Stop.
5. (0:18) Tap **Start sharing**. Accept the system location prompt (choose "While using the app").
6. (0:22) Pull down the notification bar so the **sharing notification** is visible. Press Home and show it is still there.
7. (0:27) Open the app again and tap **Stop**. Pull the bar down once more to show the notification is gone.

The button words above are the ones in the app today (checked in the code). OWNER CHECK: if your phone shows different words, say what you see and Claude will fix this script. Do not film real customers or a real home address.

## Location permission
- The app asks for location **only while in use** (foreground). It has **no background location permission**.
- Two uses: automatic clock-in (checked while the app is open; only arrive and leave events are sent), and rider sharing started by the rider (foreground service above).
- No "Allow all the time" is requested. Because of this, Google's "background location access" form should not apply (name may differ slightly). If Play shows it anyway, tell Claude before answering.

## Account deletion
- The phone app has **no account creation**. Staff accounts are made by the shop owner or manager; Sign Up is hidden in the phone app (it exists only on the web).
- Delete-account link to give Google: `<PUBLIC_APP_URL>/privacy#delete`.
- OWNER CHECK: deletion is by hand, on email request, within 30 days. There is no in-app or automatic deletion.

## Other forms you may see
- **Government, financial, health, news, COVID-19 apps:** No / not applicable.
- **Permissions (photo and video access):** the app does not read the photo library in the background; it asks only when a user taps to add a photo. If Play asks for a reason, say: "to attach a photo to an order".
- **Exact alarms, full-screen intent, VPN, SMS, call log:** the app does not use these.
