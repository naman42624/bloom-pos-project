# Change attendance while paying (old Payroll tab) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the Payroll tab, after Calculate, the owner sees every day of the period and can set any past day to Present (with times), Half day, Leave or Absent. The change is saved to the real attendance record and the pay is worked out again.

**Architecture:** One new owner route writes the `attendance` rows for one person and one day, audited. `POST /staff/payroll/calculate` also returns a `days` list and respects the status it saved: `half_day` counts as a half day, and `absent`/`on_leave` rows are not worked days or hours. The Payroll tab gets a day list and an edit sheet.

**Tech Stack:** Express + PostgreSQL (new code on the async layer `config/database-async`), Expo / React Native web.

**Spec (short design, from the owner's answers on 2026-11-28):** The owner asked: "the attendance is not currently editable during the salary pay flow, make it so if there were some changes they can be done." The owner chose:
- the **old Payroll tab**, not the pay account, where day marks already exist;
- **"Real attendance too"**: the change writes the attendance record itself, so attendance reports change as well, and it needs a time for added days.

There is no other spec. The rulings below are the design calls.

**Base:** branch `feature/payroll-attendance-edit` off `origin/main` (75986d9). Worktree `.claude/worktrees/payroll-attendance`. Independent of the staff pay PRs.

## Global Constraints

- Schema additive only. No apostrophes in `--` SQL comments. New code uses the async DB layer only.
- Owner only (`authorize('owner')`), like the rest of Payroll.
- Never delete an attendance row. "Absent" on a day with a clock-in sets `status = 'absent'` and keeps the clock times.
- Only the status values the old `schema.sql` CHECK allows: `present`, `half_day`, `on_leave`, `absent`. Only the clock methods it allows: `'manual'`. Production may still carry that constraint.
- Times are typed in shop-local `HH:MM` and stored the way clock-in stores them: UTC wall clock in a naive TIMESTAMP. Use `utils/time.js` (`localMidnightUtc` / the same conversion `shopDayRangeUtc` uses). Never use the server's local time.
- A plain Calculate with nothing edited must return exactly today's figures. Every existing field stays the same; only `days` and `default_times` are added.
- Dialogs use `showAlert` / `showConfirm` only. Run the screen through `staff-ux-checklist` and `app-ui-quality`.
- Tests use throwaway users only (prefix `VerifyAttEdit`), and a JWT the test signs itself with `JWT_SECRET`. No owner password is needed. Local DB only. Never touch registers 83, 4383 or 7235.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings (owner may correct)

1. **Days up to yesterday only.** Today can't be changed, since staff may still be clocking in or out. Message: `You can change days up to yesterday.`
2. **A day inside an already-paid period can't be changed.** "Paid" means a `salary_payments` row overlaps that day, using the same overlap rule as disburse (status not cancelled). The pay would no longer match.
3. **A day with two or more clock-ins** (a split shift): the status can be changed, and it applies to every row that day. The times can't be changed here. Message: `This day has 2 clock-ins, so its times can't be changed here. You can still pick Present, Half day, Leave or Absent.`
4. **An added day (no row yet)** goes to the person's primary shop and gets `clock_in_method = clock_out_method = 'manual'`. Its `total_hours` and `effective_hours` are set from the times, and `late_arrival` is 0. The times are pre-filled from the person's active shift; if there is no shift, from the existing row; if neither, `09:00`–`18:00`.
5. **Absent on a day with no row** saves nothing and returns success. That day already counts as absent.
6. **Every edit is audited** in `audit_logs` (`entity_type 'attendance'`, action `attendance_day_edited`, before and after rows). It also stamps the additive columns `attendance.edited_by`, `attendance.edited_at` and `attendance.edit_note` (`'Changed in Payroll'`).
7. **Follow-up, not in this PR:** the new pay account (#52) counts any clock-in as present. Once this merges, it must also respect `absent` / `on_leave` / `half_day` statuses. `buildInput` in `pay-account.js` must read the status, leave absent/leave rows out of present days and partial days, count `half_day` as a half day, and add tests (see CLAUDE.md), logged for the #52 branch.

## Review Focus

1. **Times across the IST/UTC boundary.** A day edited to `09:00`–`18:00` stores `03:30`–`12:30` UTC. It reads back as `09:00`–`18:00` in `days` and in the Attendance screens. A `clock_out` earlier than or equal to `clock_in` is refused.
2. **A calculate before and after with nothing edited is byte-identical.** This holds for a person with real split shifts and partial days too.
3. **Re-editing the same day** (Present → Absent → Present) never creates a second row, and a double tap never creates two rows.
4. **Half day saved by status and also confirmed as a partial-day candidate** counts once, not twice.
5. **A daily-salary or hourly-salary person:** marking a worked day Absent removes that day's pay and hours.

Each line has its test in Task 1 (marked **RF1–RF5**).

---

### Task 1: Server — edit a day, and Calculate reads it

**Files:**
- Modify: `server/config/database.js`: `ensureColumn('attendance', 'edited_by', 'INTEGER')`, `ensureColumn('attendance', 'edited_at', 'TIMESTAMP')`, `ensureColumn('attendance', 'edit_note', 'TEXT')`.
- Create: `server/utils/attendance-edit.js`.
- Modify: `server/routes/staff-management.js`: the new route next to `/payroll/calculate`, and the calculate changes.
- Create: `server/scripts/verify-payroll-attendance-edit.js`.

**Interfaces:**
- Produces `PUT /api/staff/payroll/attendance-day` (owner).
  - Body: `{ user_id, date, status, clock_in?, clock_out? }`.
  - Returns 200 `{ date, status, rows: [{ id, status, clock_in: 'HH:MM'|null, clock_out }] }`.
  - Runs in one transaction. Lock order: `SELECT … FROM attendance WHERE user_id = ? AND date = ? FOR UPDATE`, then insert or update.
  - Times are needed for `present` / `half_day` when the day has no row. They are optional with one row (the row's times are kept). They are refused with 2+ rows (ruling 3).
  - The double tap is safe (**RF3**): an insert happens only when the locked select found no row. Take `pg_advisory_xact_lock(7306, user_id)` first, so that two first-time inserts can't race. Namespace 7306 is new; 7301–7305 are in use.
- Produces `server/utils/attendance-edit.js`:
  - `localTimeToUtc(dateStr, 'HH:MM') -> 'YYYY-MM-DD HH:MM:SS'`
  - `utcToLocalTime(ts) -> 'HH:MM'`
  - `buildPayrollDays({ periodStart, periodEnd, attendance }) -> [{ date, status, clock_in, clock_out, sessions, edited }]`. `status` is one of `present`, `half_day`, `on_leave`, `absent`, `none`.
- Calculate changes:
  - `halfDays` = the set union of confirmed partial dates and dates whose row status is `half_day`, deduped by date (**RF4**).
  - `daysWorked` already excludes `absent` / `on_leave`. Keep it.
  - `totalHours` sums only rows whose status is `present` or `half_day` (or NULL).
  - For `daily`, the base pay uses that union count.
  - Add `days` (from `buildPayrollDays`) and `default_times: { clock_in, clock_out }` (ruling 4 order) to the response.
- Messages (exact copy):
  - `DAY_INPUT_MESSAGE` = `'Pick Present, Half day, Leave or Absent.'`
  - `DAY_TODAY_MESSAGE` = `'You can change days up to yesterday.'`
  - `DAY_TIMES_MESSAGE` = `'Type a start and end time, with the end after the start.'`
  - `DAY_PAID_MESSAGE(id)` = `` `This day is in a period already paid (payment #${id}). Check Payroll History.` ``
  - `DAY_SESSIONS_MESSAGE(n)` = `` `This day has ${n} clock-ins, so its times can't be changed here. You can still pick Present, Half day, Leave or Absent.` ``
  - `DAY_NO_SHOP_MESSAGE` = `'This person has no shop set. Add one in their profile first.'`

- [ ] **Step 1: Write failing checks** in `verify-payroll-attendance-edit.js`.
  - **Setup:** create a throwaway owner and staff member with a monthly 6000 salary at Test Loc (4), plus a shift of 10:00–19:00. Use a period in last month, with seeded attendance rows inserted directly, stored as UTC.
  - **RF2:** calculate before any edit equals the saved baseline on every field except `days` and `default_times`. Include one split-shift day and one partial-day candidate.
  - **Present on a day with no row**, `09:00`–`18:00`:
    - one row, status `present`, method `manual`, `effective_hours` 9;
    - stored as `03:30:00` to `12:30:00` UTC (**RF1**);
    - the `days` entry reads `09:00`–`18:00`, `edited` true;
    - `days_worked` +1, `deductions` lower by 200;
    - an audit row exists.
  - **RF3:** the same edit twice, plus two parallel PUTs → still one row. Then Absent → same row, status `absent`, times kept, `days_worked` back. Then Present again (no times) → same row, status `present`.
  - **Leave on an empty day** → a row with `on_leave` and no clock-in; `leave_days` +1.
  - **Absent on an empty day** → 200 and no row (ruling 5).
  - **RF4:** a partial-day candidate saved as `half_day` and also sent in `confirmed_half_day_dates` → `half_days` 1, deduction 100.
  - **Refusals:**
    - date = today → 400 `DAY_TODAY_MESSAGE`;
    - `clock_out` ≤ `clock_in` → 400 `DAY_TIMES_MESSAGE`;
    - a bad status → 400 `DAY_INPUT_MESSAGE`;
    - a split-shift day with times → 400 `DAY_SESSIONS_MESSAGE(2)`;
    - the same day with status only → 200 and both rows changed;
    - a day inside an inserted `salary_payments` period → 409 `DAY_PAID_MESSAGE`;
    - a non-owner → 403.
  - **RF5:**
    - a `daily` person (rate 300): Absent on a worked day → `base_pay` falls by 300;
    - an `hourly` person: `total_hours` falls by that row's hours.
  - **Cleanup:** remove every created row, user and payment.
- [ ] **Step 2: Run, expect failures:** `cd server && node scripts/verify-payroll-attendance-edit.js` (the dev API on :3001 started with `DISABLE_PUSH=1`).
- [ ] **Step 3: Implement** per the Interfaces.
- [ ] **Step 4: Run** the new suite (all PASS). Also run `verify-order-flows.js` and `verify-register-expenses.js` to show nothing shared moved (`TRACKING_LINK_SECRET` must be exported to both, per CLAUDE.md).
- [ ] **Step 5: Commit** `feat(payroll): change a day's attendance while paying`.

### Task 2: Payroll tab — the day list and the edit sheet

**Files:**
- Modify: `app/src/services/api.js`: add `editPayrollDay(body)` → `PUT /staff/payroll/attendance-day`.
- Create: `app/src/utils/payrollDays.js`.
- Create: `app/scripts/test-payroll-days.js`.
- Modify: `app/src/screens/SalaryManagementScreen.js` (Payroll tab, below Attendance Summary).
- Modify: `CLAUDE.md`: one bullet under sub-project 6 (Attendance) naming the route, the rulings and the #52 follow-up.

**Interfaces:**
- Consumes: Task 1 `days` and `default_times`, and the route.
- Produces in `payrollDays.js`:
  - `dayLabel(day)` gives:
    - `'Present 09:00–18:00'`
    - `'Half day 10:00–14:00'`
    - `'Leave'`
    - `'Absent'`
    - `'No record — counts as absent'`
    - `'Present · 2 clock-ins'` for multi-session days.
    - It adds `' · changed'` when `edited`.
  - `daysToShow(days, showAll)`: when not `showAll`, every day except plain single-session `present`.
  - `checkTimes(inText, outText) -> { ok, message }` uses the server's `DAY_TIMES_MESSAGE` words.
  - `buildDayBody({ userId, date, status, inText, outText, sessions })` sends no times when `sessions >= 2`, or for `on_leave` / `absent`.
  - `isEditable(day, today)` is false for today or later.

**Screen:**
1. The **Days** card sits under Attendance Summary, after Calculate. It has a `Show all days` / `Show changed and missing days only` toggle.
2. Each row is a big tap target showing the date, `dayLabel` and a chevron. Today and future rows are greyed and can't be tapped.
3. Tapping a row opens a sheet titled `Change <Mon 3 Nov>`:
   - four chips: Present, Half day, Leave, Absent. The current status is selected; for `none`, Present is selected.
   - for Present or Half day, `Start` and `End` time fields pre-filled from the row, else from `default_times`. They are hidden with the note `This day has more than one clock-in, so only the status can be changed.` when `sessions >= 2`.
   - one **Save** button.
4. **Save** saves, then runs Calculate again. It keeps the confirmed half-day dates, through the existing `handleCalculatePayroll`. A short line `Saved. Pay worked out again.` appears.
5. A server refusal shows its words with `showAlert`. A Save that would change nothing does nothing.
6. The Pay button keeps today's guard. A pay figure is only shown after the latest Calculate.
7. Tap count, from a calculated payroll: tap the day → pick a chip → Save = 3 taps. Write this in the commit message.

- [ ] **Step 1: Write failing app tests** for every `payrollDays.js` function:
  - `dayLabel` covers each status, the multi-session case and the changed case.
  - `daysToShow` hides plain present days and keeps `none`, `absent` and `half_day`.
  - `checkTimes('18:00', '09:00')` is not ok.
  - `buildDayBody` with `sessions: 2` sends no times.
  - `isEditable` is false for today.
- [ ] **Step 2: Run** `cd app && node scripts/test-payroll-days.js` and expect FAIL.
- [ ] **Step 3: Implement** the helper, the api method and the screen.
- [ ] **Step 4: Run** the app tests (PASS) and a babel transform of the screen.
- [ ] **Step 5: Commit** `feat(app): change attendance days on the Payroll tab`.
