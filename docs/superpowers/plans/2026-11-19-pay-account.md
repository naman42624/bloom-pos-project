# Pay account and payroll Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the owner one right answer per employee per pay cycle: **Due**. That covers salary, leaves, half days, advances, bonus, fine, corrections, shopping money and rider km. Payroll goes into each person's running account: pay in parts, lock the month, carry the balance to the next. Employees get a payslip, and the owner gets payday reminders and a "ran ahead" notice when an advance goes past what someone has earned so far.

**Architecture:**
- **Live calculation.** One pure function `computeCycle` in `server/utils/pay-account.js` works out a cycle from loaded data; a thin loader feeds it from the DB. A locked cycle is never recomputed: its result is frozen in `pay_cycles.snapshot`.
- **Money lines.** Money that already has a home is read from there, never copied: advances come from `salary_advances`. `pay_lines` holds only what has no other home: salary payments, bonus, fine, correction, the opening carry, leave pay and km carry.
- **Who is on the new account.** Each employee joins when the owner saves their new salary card with "Start from" (spec §13.1). Everyone else keeps today's Payroll unchanged.
- **Routes and screens.**
  - Server: new routes under `/api/pay`, owner-only, plus the person's own payslip.
  - App: one new owner screen, `PayAccountScreen` (list + cycle view), with the salary card settings on the existing salary form, and the payslip on the staff Profile.

**Tech Stack:** Express + pg via the async layer (`config/database-async.js`, `withMoneyTx`), Expo/React Native web.

**Spec:** `docs/superpowers/specs/2026-11-16-staff-pay-account-design.md`. That file lives on branch `feature/staff-pay-account`; read it with `git show feature/staff-pay-account:docs/superpowers/specs/2026-11-16-staff-pay-account-design.md`. The relevant parts are §7, §8 ("Ran ahead"), §9, §10, §12 row 4 and all of §13. Loans (§8, staff_loans, `loan_cut`) are PR 5 and are **not** in this plan.

## Global Constraints

- **Additive schema only.** New tables and new nullable or defaulted columns, through the existing `ensureCoreTables`/`ensureColumn` patterns in `server/config/database.js`. Never DROP, RENAME or retype. Read the `db-migration-safety` skill before Task 1.
- **Old figures never change** (spec §5 anti-goal). Past `salary_payments`, `salary_advances`, expenses and register figures read exactly as before. The only writes to old tables are:
  - new rows of the same kinds today's payroll writes (a Salary expense, a `salary_payments` row, register cash);
  - at Lock, marking advances repaid exactly as today's disburse does (`repaid_amount = amount`, `status = 'repaid'`).
- Use the async DB layer only in new code; never the sync `getDb()` from `database.js`. No apostrophes inside `--` SQL comments.
- Money is computed in paise (integers). **Day-based amounts are rounded once:** paise = round(salary_paise × days ÷ 30), never as a per-day rate × days. This keeps ₹5,000 × 13 days at ₹2,166.67, matching spec §13.10.
- **Day rate** = monthly salary ÷ 30 (spec §2). A full cycle with no cuts earns exactly the monthly salary, whatever its length (§7.2).
- **Partial stay** (joined or left inside the cycle, §13.10): earned = day rate × (present days + 0.5 × half days). No paid leaves and no carried leave.
- **Full stay** (§13.7): earned = monthly salary − day rate × days cut. Days cut = max(0, days off − paid leave available) + 0.5 × half days.
- Sundays count as days off. Days after today in an open cycle count as present for Due (a preview) but not for `earned_to_date`.
- **Cycle** = from `cycle_start_day` (1–28) to the day before the next start. Payday is 1–28 and defaults to the cycle start day.
- **Who is on the account:** `employee_salaries.pay_account_from` (DATE, a cycle start) is set. Only `salary_type = 'monthly'` rows can join. Not set → today's Payroll, untouched.
- `POST /staff/payroll/disburse` for an employee on the account → 409 `PAY_ACCOUNT_MESSAGE` = `{Name} is on the new pay account. Pay from Pay account → {Name}.`
- A locked cycle refuses any new or removed line, and any day-mark change: 409 `LOCKED_MESSAGE` = `This month's pay is closed. Add a correction on next month's pay instead.`
- **Visibility.**
  - Every new `/api/pay` route is `authorize('owner')`, except the payslip routes, where a person reads their own.
  - Managers get no pay-account access in this PR. #49 (who sees what) is not merged; a follow-up opens it with `canSeePay` (spec §12 note).
  - The "ran ahead" notice and payday reminders go to the owner only for now, for the same reason.
- Copy is plain and non-technical. In the app use showAlert/showConfirm only. Read `staff-ux-checklist` and `app-ui-quality` before Task 7.
- Tests use throwaway users created and removed by the test (pattern: `server/scripts/verify-staff-money.js` `makeUser`), and refuse to run unless DATABASE_URL is local. Never use real users or reset real PINs. Never touch registers 83, 4383 or 7235 or any register a test did not open; prefer UPI. Never run `verify-gst-sales.js`.

## Review Focus

1. **Today, before payday:** the owner opens a cycle mid-month. Due must not cut the days still to come (they count as present), and the "ran ahead" figure must use only days so far. Test: Task 2 "mid-cycle preview".
2. **An advance dated inside a locked cycle**, for example one turned from an old expense, must land in the earliest open cycle, never change the locked one. Test: Task 2 "advance into locked cycle" and Task 4 "locked snapshot unchanged".
3. **Paying in parts:** ₹2,000 now, the rest later, then a second Pay must leave Due at 0. Two Pay taps sent at once must not both go through. Test: Task 4 "part pay" and "double tap".
4. **Overpaid cycle:** Lock with Due −₹300 carries −₹300 into the next cycle (§10). Test: Task 4.
5. **A salary change in the middle of a cycle** applies from the next cycle only (§7.1). Test: Task 2 "next salary".

---

### Task 1: Schema, cycle dates, salary card and go-live

**Files:**
- Modify: `server/config/database.js`
- Create: `server/utils/pay-cycle.js`
- Create: `server/routes/pay.js` (mount at `/api/pay` in `server/server.js`, behind `authenticate`)
- Create: `server/scripts/verify-pay-account.js`

**Interfaces:**
- **Schema.**
  - `employee_salaries` gains:
    - `paid_leaves_per_month INT DEFAULT 0`
    - `cycle_start_day INT DEFAULT 1`
    - `payday INT`: NULL means the cycle start day.
    - `pay_start_date DATE`
    - `pay_end_date DATE`
    - `pay_account_from DATE`
    - `next_monthly_salary NUMERIC(10,2)`
    - `next_salary_from DATE`
  - Table `pay_lines`:
    - `id SERIAL`
    - `user_id INT NOT NULL REFERENCES users(id)`
    - `cycle_start DATE NOT NULL`
    - `kind VARCHAR(20) NOT NULL`: one of `salary`, `bonus`, `fine`, `correction`, `carry`, `leave_pay` or `km_carry`.
    - `amount NUMERIC(10,2) NOT NULL`: signed as it adds to Due, except `salary`, which is stored positive and subtracts.
    - `method VARCHAR(20)`
    - `expense_id INT`
    - `salary_payment_id INT`
    - `register_id INT`
    - `location_id INT`
    - `reason TEXT`
    - `advance_ids TEXT`: a JSON array, used for `carry`.
    - `created_by INT`
    - `created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`
    - Index on `(user_id, cycle_start)`.
  - Table `pay_cycles`:
    - `id SERIAL`
    - `user_id INT NOT NULL`
    - `cycle_start DATE NOT NULL`
    - `cycle_end DATE NOT NULL`
    - `locked_at TIMESTAMP`
    - `locked_by INT`
    - `leave_choice VARCHAR(10)`: `lapse`, `carry` or `pay`.
    - `leave_carried NUMERIC(5,1) DEFAULT 0`
    - `closing_balance NUMERIC(10,2)`
    - `snapshot TEXT`
    - `UNIQUE(user_id, cycle_start)`
  - Table `pay_day_marks`:
    - `id SERIAL`
    - `user_id INT NOT NULL`
    - `date DATE NOT NULL`
    - `mark VARCHAR(10) NOT NULL`: `present`, `half`, `leave` or `absent`.
    - `set_by INT`
    - `set_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`
    - `UNIQUE(user_id, date)`
- **`pay-cycle.js`** (pure, dates as `YYYY-MM-DD` strings):
  - `cycleFor(dateStr, startDay) -> { start, end }`
  - `nextCycleStart(start, startDay)`
  - `paydayFor({ start, end }, payday, startDay) -> dateStr`: the first date ≥ start whose day of month is `payday`.
  - `daysBetween(a, b)`: inclusive.
  - `isSunday(dateStr)`
- **Routes.**
  - `GET /api/pay/card/:userId` (owner): returns the card fields plus `on_account: boolean` and `current_cycle`.
  - `PUT /api/pay/card/:userId` (owner, withMoneyTx). Body: `{ paid_leaves_per_month, cycle_start_day, payday, pay_start_date, pay_end_date, monthly_salary?, start_from? }`.
    - Validation:
      - leaves are an integer from 0 to 31;
      - the cycle day and payday are integers from 1 to 28;
      - dates are ISO, with end ≥ start;
      - salary > 0.
      - Failing any of these → 400 `CARD_INPUT_MESSAGE` = `Check the highlighted box and try again.`, with `field` naming the box.
    - Only `salary_type = 'monthly'` rows → otherwise 400 `MONTHLY_ONLY_MESSAGE` = `Only monthly salaries can use the pay account.`
    - **`start_from` (go-live):** a date that must equal a cycle start for the card's cycle day and be ≤ today's cycle start; otherwise 400 `START_FROM_MESSAGE` = `Pick the first day of a pay month that has already started.`
      - Sets `pay_account_from` once. A second go-live → 409 `ALREADY_ON_MESSAGE` = `{Name} is already on the pay account.`
      - Writes the opening `carry` line in that cycle: amount = −(sum of `amount − repaid_amount` over approved advances dated before `start_from`), with `advance_ids` = those ids and reason `Advances given before the pay account started`. When there are none, it writes no line.
    - **`monthly_salary` change:** for a person already on the account, it sets `next_monthly_salary` and `next_salary_from` = the next cycle start, and writes a `salary_history` row with reason `From <D Mon>`. For a person not yet on the account, it behaves like today's POST /salaries: it updates `monthly_salary` and writes a history row.
    - Audit `pay_card_set` with before and after.

- [ ] **Step 1: Write failing checks in `verify-pay-account.js`.**
  - Unit checks for `pay-cycle.js`:
    - `cycleFor('2026-11-19', 1)` = `{start:'2026-11-01', end:'2026-11-30'}`.
    - `cycleFor('2026-11-03', 5)` = `{start:'2026-10-05', end:'2026-11-04'}`.
    - `cycleFor('2026-03-01', 28)` = `{start:'2026-02-28', end:'2026-03-27'}`.
    - `paydayFor({start:'2026-11-05',end:'2026-12-04'}, 1, 5)` = `'2026-12-01'`.
    - `isSunday('2026-11-22')` is true.
  - Live checks, with a throwaway owner and a throwaway employee who has a monthly salary row:
    - The card PUT sets fields.
    - Go-live with two unpaid advances (₹300 with ₹100 repaid, and ₹200) → one carry line of −400 with both ids.
    - A second go-live → 409.
    - Bad cycle day 29 → 400 with `field`.
    - A salary change after go-live → `next_monthly_salary` set and `monthly_salary` unchanged.
    - Non-owner → 403.
- [ ] **Step 2: Run** `cd server && node scripts/verify-pay-account.js`. The checks must fail.
- [ ] **Step 3: Implement** the schema, `pay-cycle.js`, the routes and the mount.
- [ ] **Step 4: Run it until it passes;** also `verify-staff-money.js` and `verify-register-expenses.js` (test-owner login from `VERIFY_OWNER_*`; ask the controller if it isn't set).
- [ ] **Step 5: Commit** `feat(pay): pay account schema, cycles, salary card and go-live`.

### Task 2: `computeCycle`, the calculation

**Files:**
- Create: `server/utils/pay-account.js`
- Modify: `server/scripts/verify-pay-account.js`

**Interfaces:**
- Consumes `pay-cycle.js` (Task 1) and `findPartialDays` from `server/utils/shift-work.js`.
- **`computeCycleFromData(input) -> result`** (pure).
  - Input:
    - `card`: `{ monthly_salary, next_monthly_salary, next_salary_from, paid_leaves_per_month, cycle_start_day, payday, pay_start_date, pay_end_date, pay_account_from }`
    - `cycle`: `{start, end}`
    - `today`
    - `presentDates`: dates that have an attendance row with `clock_in`.
    - `partialDates`: from `findPartialDays`.
    - `marks`: `{date: mark}`
    - `leaveCarriedIn`
    - `carriedIn`: the previous cycle's closing balance, or 0.
    - `advances`: `[{id, date, amount, source, given_by_name}]`, already assigned to this cycle.
    - `lines`: `pay_lines` rows of this cycle.
    - `leaveChoice`: `lapse`, `carry` or `pay`; defaults to `lapse`.
  - Returns:
    - `salary`
    - `day_rate`
    - `stay`: `{from, to, full: boolean, days}`
    - `days`: an array of `{date, kind}`, where kind is `present`, `half`, `off`, `future` or `outside`, plus `marked` and `partial_candidate`.
    - `days_off`
    - `half_days`
    - `paid_leave_available`
    - `days_cut`
    - `earned`
    - `earned_to_date`
    - `unused_leave`
    - `leave_pay`
    - `bonus`, `fine`, `corrections`
    - `carried`: carriedIn plus any `carry` lines.
    - `km_carry`
    - `given`: advances, `[{id, date, amount, label}]`.
    - `given_total`
    - `paid`: salary lines, `[{id, amount, method, created_at}]`.
    - `paid_total`
    - `due` = earned + bonus − fine + corrections + carried + leave_pay + km_carry − given_total − paid_total.
    - `leave_carried_out`
  - All money is rounded to 2 decimals from paise.
- **Day rules.**
  - A mark wins.
  - Otherwise: a date in `presentDates` is present; a date after `today` is future (counted as present for `earned`, but not for `earned_to_date`); anything else is off.
  - A `partialDates` date stays present unless it is marked `half`.
  - Days outside `pay_start_date`/`pay_end_date` are `outside`.
  - `leave` and `absent` marks are both off.
- **Salary for the cycle** = `next_monthly_salary` when `next_salary_from` ≤ `cycle.start`; otherwise `monthly_salary`.
- **`earned_to_date`:** a full stay uses day rate × (days in stay up to today) minus the cuts so far; a partial stay uses the partial formula up to today.
- **`loadCycle(db, userId, cycleStart) -> { input, locked }`.** It builds the input.
  - Advances: `salary_advances` where `status IN ('approved','repaid')`, dated on or after `pay_account_from`, and not listed in any `pay_cycles.snapshot` or in a `carry` line's `advance_ids`.
  - Each such advance is assigned to the cycle of its date when that cycle is not locked, or else to the earliest unlocked cycle on or after it.
  - `carriedIn` = the previous cycle's `closing_balance` when it is locked. When it isn't locked, use the previous cycle's computed due, or 0 when the previous cycle is before `pay_account_from`.
  - `leaveCarriedIn` = the previous locked cycle's `leave_carried`.
- **`computeCycle(db, userId, cycleStart)`.** If the cycle is locked, it returns the parsed snapshot with `locked: true`. Otherwise it returns `computeCycleFromData(loadCycle(...).input)` with `locked: false`.

- [ ] **Step 1: Write failing unit checks** for `computeCycleFromData`, with values verbatim from spec §10 and §13.10. Use a 30-day cycle 2026-11-01..30 with `today` after the end unless stated.
  - Full month, no leave: ₹5,000, every day present → earned 5000, due 5000.
  - 2 paid leaves, 4 days off of which 2 are Sundays → days_cut 2, earned 5000 − round(500000×2/30) paise = 4666.67.
  - A half day marked `half` with no other days off and 0 leaves → days_cut 0.5.
  - **Joiner** on the 16th, 4 leaves, 13 present days and 2 Sundays off → partial: round(500000×13/30) = 2166.67 (spec §13.10).
  - **Leaver** with `pay_end_date` 2026-11-10 and present every day to then → partial: 10 days.
  - **Carried-in leave:** 2 leaves + 1 carried, 3 days off → days_cut 0.
  - **Pay unused leave:** 2 leaves, 0 days off, choice `pay` → leave_pay 333.33.
  - **Sunday counted:** a Sunday off with 0 leaves → cut.
  - **₹500 case:** ₹5,000 salary and one advance of 500 → due 4500.
  - **Overpaid:** earned 5000, paid lines 5300 → due −300.
  - **Mid-cycle preview:** today = 2026-11-10, present every day to then → earned 5000, earned_to_date = 1666.67.
  - **Next salary:** next_monthly_salary 6000 from 2026-12-01 → the Nov cycle uses 5000 and the Dec cycle uses 6000.
- [ ] **Step 2: Write failing live checks** for `loadCycle` assignment, with a throwaway employee on the account from 2026-10-01 (cycle day 1).
  - An advance dated in an open October cycle lands in October.
  - **Advance into a locked cycle:** after inserting a `pay_cycles` row locking October with a snapshot listing no advances, an advance dated in October lands in November.
- [ ] **Step 3: Run; the checks must fail. Implement. Run until they pass.**
- [ ] **Step 4: Commit** `feat(pay): computeCycle, the pay account calculation`.

### Task 3: Cycle view, day marks and lines

**Files:**
- Modify: `server/routes/pay.js`
- Modify: `server/scripts/verify-pay-account.js`

**Interfaces:**
- **`GET /api/pay/people`** (owner): every active staff member with a salary row, as `{ user_id, name, role, on_account, salary_type, cycle: {start,end}, payday, due, locked }`. Due is shown only for people on the account; everyone else gets `on_account: false` and no due.
- **`GET /api/pay/:userId/cycle?start=`** (owner). `start` defaults to the cycle containing today. Returns `{ person: {id,name,role}, cycle, locked, payday, result, prev_start, next_start, can_lock }`.
  - `can_lock` is true when the cycle end < today.
  - A `start` before `pay_account_from` → 400 `BEFORE_ACCOUNT_MESSAGE` = `This month is before {Name} joined the pay account. See Payroll History for older pay.`
- **`PUT /api/pay/:userId/marks`** (owner). Body `{ date, mark | null }`. The date must lie in an unlocked cycle on or after go-live; `null` clears the mark. Audited as `pay_day_mark`.
- **`POST /api/pay/:userId/lines`** (owner). Body `{ cycle_start, kind: 'bonus'|'fine'|'correction', amount, reason }`.
  - `bonus` and `fine`: amount > 0, stored signed (fine negative).
  - `correction`: a non-zero signed amount, entered as + or −.
  - The reason is required (1–200 chars). Otherwise 400 `LINE_INPUT_MESSAGE` = `Type an amount and a reason.`
  - Audited as `pay_line_add`.
- **`DELETE /api/pay/lines/:id`** (owner). Allowed only for kinds bonus, fine and correction in an unlocked cycle. Audited as `pay_line_remove`.
- Every write to a locked cycle → 409 `LOCKED_MESSAGE`.

- [ ] **Step 1: Write failing live checks.**
  - The cycle GET returns a result that matches `computeCycle`.
  - A mark of `half` on a date changes `days_cut` by 0.5; clearing it restores the value.
  - A bonus of 200 raises due by 200; a fine of 100 lowers it by 100; a correction of −50 lowers it by 50; deleting the bonus restores due.
  - A reason missing → 400.
  - Writes to a locked cycle (insert a `pay_cycles` row) → 409 with `LOCKED_MESSAGE`.
  - The people list gives due only for people on the account.
- [ ] **Step 2: Run, fail, implement, pass.**
- [ ] **Step 3: Commit** `feat(pay): cycle view, day marks, bonus, fine and corrections`.

### Task 4: Pay and Lock

**Files:**
- Modify: `server/routes/pay.js`
- Modify: `server/routes/staff-management.js` (the disburse refusal only)
- Modify: `server/routes/expenses.js` (the locked-cycle refusal on advance-linked edits only)
- Modify: `server/scripts/verify-pay-account.js`

**Interfaces:**
- **`POST /api/pay/:userId/pay`** (owner, withMoneyTx). Body: `{ cycle_start, amount, method: 'cash'|'upi'|'bank', location_id, expected_due, take_shopping?: { expected_total }, apply_km?: { expected_paise } }`.
  - **Order inside the transaction:**
    1. Lock the user row (`FOR UPDATE`).
    2. Recompute due.
    3. If it differs from `expected_due` (in paise) → 409 `DUE_CHANGED_MESSAGE` = `Pay changed since you opened it. Check the amount and tap Pay again.`
  - **Amount checks:**
    - amount > 0 and ≤ due + (take_shopping total if any);
    - otherwise 400 `PAY_AMOUNT_MESSAGE` = `Pay an amount up to what is due.`
  - **Cash:** needs an open register at `location_id` (default: the employee's primary shop, as disburse does today) → otherwise 400 with today's `REGISTER_CLOSED_MESSAGE` from `register-guard.js`. Lock it with `lockOpenRegister` and move `expected_cash` down by the amount.
  - **What one Pay writes:**
    - a Salary expense: same columns as today's disburse, with description `Salary — {Name} ({D Mon}–{D Mon})`, `employee_id` and `register_id`;
    - a `salary_payments` row: period = the cycle, `net_amount` = amount, `status 'paid'`, `expense_id`, and the other numeric columns from `result` (base_salary = salary, deductions = cut amount, bonus, `days_in_period`, `days_worked`), so Payroll History keeps listing it;
    - a `pay_lines` `salary` line linking `expense_id`, `salary_payment_id` and `register_id`.
  - **Shopping money:** when `take_shopping` is given, reuse `takeShoppingFromPay` from staff-management.js (export it). It creates an approved `shopping_money` advance dated today, which `loadCycle` then counts as given in this cycle. Same stale check as today (`STALE_TAKE_MESSAGE`).
  - **Rider km:** when `apply_km` is given, reuse `lockCarryForPayroll` and `applyCarryAtPayroll` (`server/utils/rider-km-data.js`), and write a `km_carry` line with the signed amount.
  - **Double tap:** two Pay requests sent at once — the second one recomputes after the first commits, so its `expected_due` no longer matches and it gets 409.
- **`POST /api/pay/:userId/lock`** (owner, withMoneyTx). Body `{ cycle_start, leave_choice: 'lapse'|'carry'|'pay' }`.
  - The cycle end must be < today; otherwise 400 `LOCK_EARLY_MESSAGE` = `You can lock this month after {D Mon}.`
  - Locking twice → 409 `LOCKED_MESSAGE`.
  - Recompute with the leave choice. If the choice is `pay`, first write a `leave_pay` line.
  - Insert the `pay_cycles` row with the snapshot (the full result plus the counted advance ids), `closing_balance` = due and `leave_carried` = unused leave if the choice is `carry`, else 0.
  - For every counted advance and every advance in this cycle's `carry` line: `repaid_amount = amount`, `status = 'repaid'`. This is the same write today's disburse makes, with an audit `pay_cycle_locked` listing the ids.
- **Disburse refusal:** `POST /staff/payroll/disburse` for an employee with `pay_account_from` set → 409 `PAY_ACCOUNT_MESSAGE`. The check goes before any write; keep the route's existing sync/async shape around it.
- **Locked-cycle expense edits:** in `expenses.js`, editing or deleting an expense linked to an advance that sits in a locked cycle's snapshot → 409 `LOCKED_MESSAGE`. Put the check next to `lockLinkedAdvance`.

- [ ] **Step 1: Write failing live checks** (UPI unless a check needs cash; cash only on a register the test opens itself at Test Loc 4 and closes after):
  - **₹500 case end to end:** ₹5,000 salary, an advance of 500 → due 4500. Pay 4500 by UPI → due 0, with one Salary expense of 4500, one `salary_payments` row and one salary line.
  - **Part pay:** pay 2000 → due 2500; pay 2500 → due 0.
  - **Double tap:** two Pay calls with the same `expected_due` fired together → exactly one 201.
  - **Stale due:** a wrong `expected_due` → 409 `DUE_CHANGED_MESSAGE`.
  - **Cash with no open register** → 400; cash with the test's own register → `expected_cash` goes down by the amount.
  - **Lock:**
    - before the cycle end → 400;
    - after it (use a past cycle) → the `pay_cycles` row exists, the advance is marked repaid, and the next cycle's `carried` equals the closing balance;
    - locking again → 409.
  - **Overpaid:** pay 300 more than due, lock → next cycle carried −300.
  - **Locked snapshot unchanged:** after the lock, add an advance dated in the locked cycle → the locked cycle's GET is unchanged, and the advance shows in the next open cycle.
  - **Disburse refusal:** `/staff/payroll/disburse` for this employee → 409 with the message naming them.
  - **Old figures unchanged:** snapshot the `salary_payments`, `salary_advances` and expenses rows of a second throwaway employee *not* on the account before and after the run → byte-identical.
- [ ] **Step 2: Run, fail, implement, pass.** Then run `verify-staff-money.js`, `verify-register-expenses.js` and `verify-expense-book.js`; their results must match the pre-task baseline.
- [ ] **Step 3: Commit** `feat(pay): pay in parts and lock the month`.

### Task 5: Ran-ahead notice, payday reminders, payslip routes

**Files:**
- Modify: `server/routes/staff-money.js` (`POST /advance`, after commit)
- Create: `server/utils/pay-reminders.js`
- Modify: `server/server.js` (schedule)
- Modify: `server/routes/pay.js`
- Modify: `server/scripts/verify-pay-account.js`

**Interfaces:**
- **Ran ahead** (spec §8): after a committed advance to someone on the account, compute their current cycle. If `given_total + paid_total > earned_to_date`, notify the owner with `notifyByRole({ roles: ['owner'], title: 'Advance ahead of pay', body: '{Name} has been given ₹X more than earned so far this month.', type: 'pay_ran_ahead', data: { screen: 'PayAccount', userId } })`.
  - Never notify the giver. Never change the advance response.
  - A failure to notify is logged and swallowed; the advance itself already succeeded.
- **Reminders:** `runPayReminders(db, today)`.
  - For each person on the account whose payday is tomorrow or today, send `'{Name}\'s pay is due tomorrow'` or `'{Name}\'s pay is due today: ₹{due}'` to the owner (type `pay_reminder`).
  - Idempotent: record each send in `audit_logs` (entity_type `pay_reminder`, entity_id user id, action `tomorrow:{cycle_start}` or `today:{cycle_start}`) and skip if it already exists.
  - Schedule it from `server.js` once at boot and every 60 minutes; it runs only after 08:00 shop time.
- **Payslip:**
  - `GET /api/pay/mine?start=`: any staff role, own only. Same shape as the cycle GET, plus a `cycles` list of their cycles since go-live, each with `{start, end, locked, due, paid_total}`. Someone not on the account → `{ on_account: false }`.
  - `GET /api/pay/:userId/payslip?start=` (owner): the same data for anyone.
  - **Fields a person never sees about themself:** `advance_limit` (if present after PR 3), audit data, `created_by` names other than "Owner".

- [ ] **Step 1: Write failing checks.**
  - An advance that takes `given` past `earned_to_date` creates one `pay_ran_ahead` notification for the test owner and none for the giver.
  - One under it creates none.
  - `runPayReminders` called twice on the payday creates one notification.
  - `/pay/mine` as the employee returns their cycle; as another staff member it returns their own (`on_account:false`), never the first person's.
  - The owner payslip route works; a counter caller gets 403.
- [ ] **Step 2: Run, fail, implement, pass.**
- [ ] **Step 3: Commit** `feat(pay): ran-ahead notice, payday reminders, payslip`.

### Task 6: App — data helpers and API client

**Files:**
- Create: `app/src/utils/payAccount.js`
- Modify: `app/src/services/api.js`
- Create: `app/scripts/test-pay-account.js`

**Interfaces:**
- **API methods:**
  - `getPayCard(userId)`, `setPayCard(userId, body)`
  - `getPayPeople()`
  - `getPayCycle(userId, start)`
  - `setPayMark(userId, date, mark)`
  - `addPayLine(userId, body)`, `removePayLine(id)`
  - `payNow(userId, body)`, `lockPayCycle(userId, body)`
  - `getMyPay(start)`, `getPayslip(userId, start)`
- **Pure helpers in `payAccount.js`:**
  - `cycleLabel({start,end}) -> '1 Nov – 30 Nov'`
  - `dueLine(due) -> { text, tone }`, where tone is `'due'`, `'zero'` or `'over'`: `₹4,500 to pay` / `All paid` / `Paid ₹300 extra — taken off next month`.
  - `dayKindLabel(kind) -> 'Present' | 'Half day' | 'Day off' | 'Not yet' | 'Not working here'`
  - `nextMark(currentKind)`: tap to cycle Present → Half day → Leave → Absent → Present.
  - `breakdownRows(result)`: an ordered `[{label, amount, sign}]` for Earned, Leave pay, Bonus, Fine, Corrections, Carried, Rider km, Given, Paid, then Due.

- [ ] **Step 1: Write failing tests** with exact strings:
  - `cycleLabel({start:'2026-11-01',end:'2026-11-30'})` = `'1 Nov – 30 Nov'`.
  - `dueLine(0).text` = `'All paid'`.
  - `dueLine(-300).text` = `'Paid ₹300 extra — taken off next month'`.
  - `nextMark('present')` = `'half'`.
  - `breakdownRows` skips zero rows except Earned and Due.
- [ ] **Step 2: Run** `cd app && node scripts/test-pay-account.js`; it must fail. **Implement, then pass.**
- [ ] **Step 3: Commit** `feat(app): pay account helpers and API`.

### Task 7: App — salary card settings and go-live

**Files:**
- Modify: `app/src/screens/SalaryManagementScreen.js`

Owner's salary form ("Set Salary" modal):
- A **"Pay account" section** under Type, shown only when the type is Monthly, with these fields:
  - Paid leaves a month: numeric, default 0.
  - Pay month starts on day: 1–28, default 1.
  - Payday: 1–28, default the start day.
  - Started working on: date, optional.
  - Last day: date, optional.
- **Not on the account yet:** a switch "Use the pay account from" with the current cycle's start pre-filled and the previous cycle's start as the other choice. On Save it calls `setPayCard` with `start_from`, and shows the confirm: `From {D Mon}, {Name}'s pay is worked out on the pay account. Old Payroll stays as it is. Continue?`
- **Already on the account:** a salary change shows the line `₹{new} from {D Mon}`.
- **Cards:** a person on the account gets a line `On pay account · payday {D}` and a button `Open pay` → `PayAccountScreen` (Task 8).
- **Field errors** from the server (`field`) highlight the box and show the message.
- Tap count: the owner switches someone onto the account in 3 taps plus typing (Update → the switch → Save → Continue).

- [ ] **Step 1: Implement.** Babel-transform the file.
- [ ] **Step 2: Commit** `feat(app): pay account settings on the salary card`.

### Task 8: App — Pay account screen (owner)

**Files:**
- Create: `app/src/screens/PayAccountScreen.js`
- Modify: `app/src/navigation/MainNavigator.js`: register it next to both `SalaryManagement` entries.
- Modify: `app/src/screens/SalaryManagementScreen.js`: a "Pay account" tab next to Salaries and Payroll that opens the list.

**Screen:**
- **List mode** (no `userId` param):
  - Each person on the account shows name, cycle label and `dueLine`, with the people due soonest first.
  - People not on the account are listed below under "Not on pay account yet", with the hint `Set it on their salary card.`
- **Person mode:** the cycle label, with ‹ and › to move between cycles.
  - **The big Due line at the top.**
  - **Breakdown rows** (`breakdownRows`).
  - **"Days"**: a list of the days off and partial-day candidates only, not all 30. Each row: date, label and a tap to change it with `nextMark` (a confirm for `absent`). Collapsed by default; `Show all days` lists every day.
  - **"Given this month"**: each advance with date, amount and label.
  - **Buttons:** Add bonus, Add fine and Add correction (sheet: amount + reason). A line can be removed with a confirm.
  - **Primary button `Pay ₹{due}`**, opening a sheet:
    - amount pre-filled with due and editable, for a part payment;
    - Cash/UPI/Bank;
    - shop picker (default: primary shop);
    - Take shopping money ₹X (shown only when the existing calculate figure is > 0; read it from `api.calculatePayroll`'s `open_shopping_money_total` or add it to the cycle response in Task 3 — implementer's choice, recorded in the report);
    - Apply km balance (riders);
    - Pay.
    
    When the payment makes Due 0 and the cycle has ended, the confirm offers `Pay and lock the month`.
  - **`Lock month`** when `can_lock`: a sheet with Unused leave {n}: Lapse / Carry to next month / Pay ₹X.
  - A locked cycle shows `Closed on {D Mon}` and hides every edit button.
- **Errors:** show the server message as is.
- **Tap counts** (spec §9): a normal month is Payroll tab → person → Pay → Pay and lock = 4 taps. Count it in the report.

- [ ] **Step 1: Implement.** Babel-transform it.
- [ ] **Step 2: Commit** `feat(app): Pay account screen with pay and lock`.

### Task 9: App — My payslip

**Files:**
- Create: `app/src/screens/MyPayScreen.js`
- Modify: `app/src/navigation/MainNavigator.js`
- Modify: `app/src/screens/ProfileScreen.js`: a `My pay` row for any staff role. It shows only when `getMyPay` returns `on_account: true`; check once on focus.
- Modify: `CLAUDE.md`: one roadmap bullet for this PR.

**Screen:** read-only.
- Cycle label with ‹ › (only the person's cycles).
- Due line.
- Breakdown rows, the days list, and given and paid with dates.
- No names of who gave what other than "Owner".
- Nothing about other people.

- [ ] **Step 1: Implement.** Babel-transform it. Run every app test script touched by this branch.
- [ ] **Step 2: Commit** `feat(app): My pay payslip`.
