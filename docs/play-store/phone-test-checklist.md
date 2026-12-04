# Phone test checklist

**Which Play Console page:** none. Use this on a real Android phone with the release (or preview) build, before widening the test.

Use the Test Loc shop and a test login only. Write PASS or FAIL in the Result column and a short note. Any FAIL: tell Claude what you saw.

## A. Rider sharing and clock-in (from PR 2 reviews)

| # | Check | Steps | Pass/fail | Notes |
|---|---|---|---|---|
| 1 | Sharing survives Recents swipe | Start sharing. Swipe the app away from Recents. Wait 2 minutes. Ask the owner if the position still moves on the live map. | | |
| 2 | Sharing survives Back on first screen | Start sharing. Press Back until the app closes. Check the notification stays and the map still updates. | | |
| 3 | Sharing with screen locked | Start sharing, lock the screen for 5 minutes while walking. Check the map and the notification. | | |
| 4 | Stop works after reopening | After the three checks above, open the app and tap Stop. The notification must disappear. | | |
| 5 | Stops on sign-out | Start sharing, sign out. Notification gone, map stops. | | |
| 6 | Stops on PIN switch to another person | Start sharing, switch to another person with a PIN. Notification gone, map stops for the first rider. | | |
| 7 | Stops after last delivery delivered | Start sharing with one delivery, mark it delivered. Sharing stops by itself and the notification goes. | | |
| 8 | Notice never over the PIN pad | Lock the app, open it. The clock-in notice must not show over the PIN pad; it waits until the PIN is entered. | | |
| 9 | Attendance switch is immediate | In Attendance turn auto clock-in on, then off. Each takes effect at once. Refuse location: 'Open Settings' shows. | | |
| 10 | Short open inside the shop clocks in | Stand inside the shop (Test Loc, ask owner for a test spot). Open the app for a few seconds. You are clocked in. | | |
| 11 | Battery savers (Xiaomi, Oppo, Vivo, etc.) | Repeat the lock-screen check on a phone with an aggressive battery saver. If sharing is killed, tell Claude so a plain 'allow in battery settings' line is added. | | |

## B. Build and permissions (from PR 1 reviews)

| # | Check | Steps | Pass/fail | Notes |
|---|---|---|---|---|
| 1 | Merged manifest audit | Ask Claude to read the built manifest. Check MODIFY_AUDIO_SETTINGS, RECEIVE_BOOT_COMPLETED and storage permissions are needed or blocked; SYSTEM_ALERT_WINDOW must be absent. | | |
| 2 | Target API 36 | Ask Claude to confirm the built app targets API 36. | | |
| 3 | Test server, not the live one | Before the first preview build decide the test server. The phone must not use the live shop data. | | |
| 4 | Google Maps key | Open a map screen (live delivery map). The map tiles must show, not a blank grey box. | | |
| 5 | EAS file variable | Confirm GOOGLE_SERVICES_JSON exists in EAS before a build that needs push. A test notification arrives. | | |
| 6 | Outdated expo packages | Ask Claude to run 'npx expo install --check' and decide what to update. | | |
| 7 | Secure storage | Sign in, close the app fully, open it again: still signed in (or asks for PIN as designed). Also check in Expo Go. | | |
| 8 | Customer Sign Up hidden | On the sign-in screen there is no Sign Up button in the phone app. | | |

## C. Native checks (spec part D)

| # | Check | Steps | Pass/fail | Notes |
|---|---|---|---|---|
| 1 | Maps | Rider map and a delivery's map open, zoom and show the pin. | | |
| 2 | Printing | Print a bill and a label from the phone. A real printer or 'Save as PDF' works. | | |
| 3 | Label windows | Open the label sheet screen. It opens on the phone (no window.open failure). | | |
| 4 | Scanner | Quick Checkout > Scan. Scan a printed label. The item is added; scanning again adds 1. | | |
| 5 | Photo | Add a photo to an order (camera and gallery). It shows on the order. | | |
| 6 | Voice note | Record and play a voice note on an order. Permission asked only when tapping record. | | |
| 7 | Share | Use a Share button (for example order link). The phone's share sheet opens. | | |
| 8 | Android Back button | Back goes one screen back everywhere; on the first screen it leaves the app without losing a half-made order. | | |
| 9 | Keyboard over inputs | Open Quick Checkout and Log Order. Typing in lower fields is not hidden by the keyboard. | | |
| 10 | Edge-to-edge insets | Top bar and bottom buttons are not under the status bar or the navigation bar, on a phone with gesture navigation. | | |
| 11 | Deep links | Open a tracking link or a price link on the phone. It opens in the browser or the app as designed, not a blank screen. | | |
| 12 | Error screen | Cause a failure if possible. The 'Something went wrong. Tap to try again.' screen shows and Try again works. | | |

## D. Open question for the owner (not a test)

| # | Check | Steps | Pass/fail | Notes |
|---|---|---|---|---|
| 1 | Clock out then open the app in the shop | Someone who clocks out and then opens the app inside the shop is clocked in again (the web does the same today). Decide: leave it, or block it (which would also stop auto clock-in for split shifts). OWNER CHECK: your decision. | | |
