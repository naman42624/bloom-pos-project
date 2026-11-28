# Rider km readings: a better place, and riders add their own (short design)

Date: 2026-11-28. Branch `feature/rider-km-place` (off `origin/main` after #49).

## Why
A km reading is just writing down the bike meter. It does not belong on the Expenses screen, which is about money. The readings belong with arriving and going home, i.e. with clock-in and clock-out.

## What the user decided
- Counter staff and riders can both add readings.
- A reading the rider adds needs a photo of the meter.
- A rider cannot clock in or out without the reading.
- Auto clock-in (geofence, riders only) stays (option A): the arrival time is kept, and the rider then has to add the Arriving reading before they can clock out.

## Approaches considered
- **A (picked):** keep auto clock-in; the reading becomes a must-do right after; clock-out is blocked until it is done.
- **B:** turn auto clock-in off for riders and make the tap-to-clock-in carry the photo. Rejected: a rider who forgets to tap starts late and their pay comes out wrong.

## Design
**Rider (Attendance tab):**
- **Clock In** (by hand) opens one sheet: "Bike meter now" with a camera button and a number box. Clock In finishes only after the reading is saved. That is one sheet and one button, not two steps.
- **Auto clock-in:** a push notification and a banner at the top of the Attendance tab say "Add your bike meter reading". Clock Out stays blocked with that same message until the reading is added.
- **Clock Out** opens the same sheet as "Going home" (photo and number), then clocks out.
- **"Add km reading"** button for any other time (another trip, a meter typed wrong):
  - It adds a new reading and never changes an old one.
  - A rider cannot edit or remove their own readings. Copy: "Ask the counter to fix it."
- The rider's reading time is always "now" (no time picker). The photo comes from the camera only, not the gallery, wherever the platform allows it.
- **Camera fails:** "Ask the counter to add your reading." A reading the counter adds counts for the block.

**Counter staff:**
- A "Rider km" row on the counter dashboard, next to "Collect dues". It opens the list of riders at this shop, each showing today's state ("Arrived ✓ 12,340" / "Going home: not yet").
- Tapping a rider opens the existing reading form. A photo is optional here.
- Their existing powers stay the same: editing their own readings, the 7-day back limit and gaps.

**Owner/manager:**
- The same "Rider km" list, reached from the Attendance/Staff hub.
- Settling stays on the rider's km account page (`RiderKmScreen`), reached from Salary and Settlements as today.
- A reading that has a photo shows a camera icon. Tapping it opens the photo.

**Expenses screen:** the rider lines come off `ShoppingMoneyCard`. The "Going home" reminder at register close (`KmCloseReminder`) stays.

**Server:**
- An additive `rider_km_readings.photo_url` column (and `photo_by_rider` is not needed: `created_by = user_id` already says the rider added it).
- New `POST /api/rider-km/mine/readings` (multipart, `delivery_partner` only):
  - `kind` arrive/leave/typed and `meter`, or `typed_km`, plus a required `photo`.
  - The time is always the server's now.
  - It goes through the same checks as `/readings`: meter can't go down, duplicate, settled range, "is that big number right".
  - Photos are stored like delivery proofs, under `uploads/rider-km/`.
- `/readings` (counters) takes an optional photo.
- **Block:** applies to `POST /attendance/clock-in` and `/clock-out` when a `delivery_partner` clocks themself in or out.
  - Clock-in needs an `arrive` reading after the rider's last clock-out (or from today, if there is none).
  - Clock-out needs an `arrive` reading in this session and a `leave` reading after it.
  - Typed-km readings do not count.
  - The block never applies to owner/manager attendance edits (#54's payroll edit, missed clock-in approvals) or to auto clock-in.
  - Refusals are 409 with a `code` and plain copy, e.g. "Add your bike meter reading first. Tap Clock In again to take the photo."
- **Switch (my call):** owner setting `rider_km_required`, default off. An old app on a rider's phone has no camera sheet, so turning the block on before every rider phone is updated would lock them out of attendance. The owner turns it on after updating. With it off, everything above still shows; it just does not block.

## Non-goals
- No change to km maths, rates, gaps, settling, or the pay account's `km_carry`.
- No per-rider "no bike" switch.
- No OCR of the meter photo.

## Clashes with open PRs (checked 2026-11-28)
- #49 merged today; this branch starts after it.
- No open PR (#50–#54) touches `rider-km.js`, `RiderKmScreen`, `KmReadingForm`, `ShoppingMoneyCard`, `ExpensesScreen`, `AttendanceScreen`, `DashboardScreen`, clock-in/out or the geofence auto clock-in.
- Shared files, likely small text clashes only:
  - `database.js`: every PR adds patches. Put the new column next to the `rider_km_*` tables, not at the end.
  - `api.js`: add the new calls next to the rider-km calls.
  - `MainNavigator.js`: #52 and #53 add `MyPay`. Add the new screen next to the `RiderKm` lines.
  - `attendance.js`: #52 and #53 change only salary-advance repay. This branch changes clock-in and clock-out.
- #54 (owner edits attendance while paying) goes through `staff-management.js`, not clock-in, so the block cannot stop it.
- The pay account (#52) reads km settlements, not readings, so nothing there changes.

## Left to the builder
Exact layout of the sheet (run `staff-ux-checklist` and `app-ui-quality`), the photo size limit (same as delivery proofs), the test list (a new `verify-rider-km-place.js`; extend the existing rider-km checks).
