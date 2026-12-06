# Data safety answers

**Which Play Console page:** Policy and programs > App content > Data safety (name may differ slightly).

These answers match the public privacy page (`/privacy`, text in `app/src/content/privacyPolicy.js`). If the app changes what it collects, change the privacy page and this file together.

"Collected" means the data leaves the phone and goes to the shop's server. "Shared" in Google's meaning is sending to another company for its own use. We send nothing to another company for its own use. Notification delivery through Google and Expo is a service provider doing our job, which Google does not count as "sharing" (name may differ slightly; if the form asks, answer that it is processing for us).

## The first questions

| Question | Answer |
|---|---|
| Does your app collect or share any of the required user data types? | Yes |
| Is all of the user data collected by your app encrypted in transit? | Yes. Everything uses HTTPS. Proof: `app/config/playConfig.js` (plain http is allowed only in development builds) and `app/src/services/api.js` (the live server address is https). |
| Do you provide a way for users to request that their data is deleted? | Yes |
| Where to ask for deletion (URL) | `<PUBLIC_APP_URL>/privacy#delete` |

OWNER CHECK: deletion is done **by hand, on request, within 30 days**. There is no delete button in the app. By saying "Yes" you promise to actually do it when someone asks. If you are not ready to, tell Claude before submitting.

## Data types

For every type below, pick: **Collected: yes. Shared: no.** The "required or optional" and "purpose" columns are what to tick. Purpose is always **App functionality** (and **Account management** for sign-in data). Never tick Advertising, Analytics, Fraud prevention, Personalization or Developer communications.

| Google data type | Collected | Shared | Required or optional | Purposes | What it is in this app | Proof in the code |
|---|---|---|---|---|---|---|
| Location > Approximate location | Yes | No | Optional (the app works if you refuse) | App functionality | Same readings as below; Android gives both kinds | `app/app.json` (ACCESS_COARSE_LOCATION) |
| Location > Precise location | Yes | No | Optional | App functionality | Rider live position about every 30 s while sharing, with speed and direction; arrive/leave position for auto clock-in | `app/src/utils/riderSharing.js`, `app/src/hooks/useDeliveryTracking.native.js`, `app/src/utils/clockInLocation.js`, `app/src/hooks/useGeofence.native.js`, `server/routes/delivery-tracking.js` |
| Personal info > Name | Yes | No | Required | App functionality, Account management | Staff name; customer names typed by staff | `server/routes/auth.js`, `server/routes/customers.js` |
| Personal info > Phone number | Yes | No | Required | App functionality, Account management | Staff phone; customer phone numbers | same |
| Personal info > Address | Yes | No | Required | App functionality | Customer delivery addresses typed by staff | `server/routes/customers.js`, `server/routes/sales.js` |
| Personal info > User IDs | Yes | No | Required | App functionality, Account management | Employee code | `server/routes/auth.js` |
| Personal info > Email address | Yes | No | Optional | App functionality, Account management | Staff can type a customer's email; a website sign-up accepts one; the Profile screen shows it. | `app/src/screens/CustomerFormScreen.js`, `server/routes/auth.js`, `app/src/screens/ProfileScreen.js` |
| Photos and videos > Photos | Yes | No | Optional | App functionality | Photos on orders, delivery proof, expense receipts, product photos, rider bike-meter photo. Only when the user taps to add one. The camera is also used when staff tap Scan to read a label; that picture is read on the phone and is not saved or sent, so it is not collected. | `app/src/screens/SaleDetailScreen.js`, `app/src/components/expenses/AddExpenseSheet.js`, `app/src/components/attendance/RiderMeterSheet.js`, `app/src/components/delivery/DeliveryActionsPanel.js`, `app/src/screens/ProductFormScreen.js` |
| Audio files > Voice or sound recordings | Yes | No | Optional | App functionality | Voice notes on orders. Microphone used only when the user taps to record. | `app/src/components/VoiceNoteRecorder.js`, `app/src/components/AttachmentVoiceRow.js` |
| Financial info > Purchase history | Yes | No | Required | App functionality | Orders and amounts of the shop's customers; amounts owed. OWNER CHECK: declared "yes" so the form is not under-declared. This is the shop's own sales record, not a user's bank or card. If you decide it does not count, untick it. | `server/routes/sales.js`, `server/routes/customers.js` |
| Financial info > Payment info (card or bank number) | No | | | | The app records "cash" or "UPI" and a reference typed by staff. It never takes a card number. | `server/routes/sales.js` |
| App info and performance (crash logs, diagnostics) | No | | | | No analytics or crash-report tool is installed. | `app/package.json` |
| Device or other IDs | Yes | No | Required for notifications | App functionality | The phone's notification address (push token). Sent to Expo and Google's Firebase Cloud Messaging to deliver notifications. Not the advertising ID. | `app/src/services/pushDevice.js`, `app/src/services/api.js` (registerPushToken) |
| App activity (page views, search history, installed apps, other actions) | No | | | | No analytics. Clock-in and clock-out times (attendance) are kept. OWNER CHECK: Google has no exact type for them; the safe choice, which is recommended, is to declare them under **Personal info > Other info** (collected, not shared, required, App functionality). | `app/src/` |
| App activity > Other user-generated content | Yes | No | Required | App functionality | Order notes and card messages typed by staff or customers | `server/routes/sales.js` |
| Web browsing, Messages, Contacts, Calendar, Files and docs, Health and fitness | No | | | | Not read. | `app/app.json` (no such permissions) |

Notes for the form:
- **Not collected:** battery level. The rider request has a `battery_level` field but it is always empty (`app/src/utils/riderSharing.js`).
- **Location while the app is closed:** a rider who started sharing keeps sending a position after the app is closed, until they tap Stop, sign out or have no deliveries. This runs as a foreground service with a notification. There is no background-location permission (`app/app.json`). When Play asks "is location collected in the background?" (name may differ slightly), answer: the app uses a foreground service for rider-started sharing; see `declarations.md`.
- **Customers:** a customer with a website-made account can sign in to the phone app (Shop and My Orders). Their name, phone, addresses and orders are covered by the rows above.
- **Staff photos:** there is no staff profile photo.
- **Ads:** no ads, no advertising ID. Data is **not sold**.

## Security practices (the last part of the form)

| Question | Answer | Proof |
|---|---|---|
| Data encrypted in transit | Yes | HTTPS to the shop's server |
| You can request that data be deleted | Yes, `<PUBLIC_APP_URL>/privacy#delete` | `app/src/content/privacyPolicy.js` section `delete` |
| Committed to Play Families policy | No (the app is for adults) | |
| Independent security review | No | |

The login token is kept in the phone's secure storage (`app/src/services/tokenStore.js`). PINs are stored only as a scrambled value (`pin_hash` in `server/routes/auth.js`).
