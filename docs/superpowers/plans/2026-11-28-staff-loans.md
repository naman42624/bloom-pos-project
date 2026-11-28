# Staff loans (staff pay PR 5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner can give a staff loan (or turn an advance into one), a monthly instalment is cut on the pay account, and on leaving the rest is cut from final pay or marked collected / written off.

**Architecture:** A new `staff_loans` table. Loan money out is a Salary expense like an advance, but it is never "given" in a month; instead each month on the pay account carries a **loan cut** per open loan, previewed from the instalment and written as a `loan_cut` pay line at Lock (or earlier, when the owner edits that month's cut). `computeCycleFromData` takes the loans as input and subtracts the cuts from Due, so Pay, Lock, reminders, people list and payslip pick them up with no other change.

**Tech Stack:** Express + PostgreSQL async layer (`withMoneyTx`, `getDb` from `config/database-async`), Expo / React Native web.

**Spec:** `docs/superpowers/specs/2026-11-16-staff-pay-account-design.md` (on branch `feature/staff-pay-account`; read with `git show feature/staff-pay-account:docs/superpowers/specs/2026-11-16-staff-pay-account-design.md`) — §2 "Loans", §8 loan bullets, §10 loan test, §12 row 5, §13 items 1, 3, 6.

**Base:** branch `feature/loans`, stacked on `feature/pay-account` (PR #52, not merged). Worktree `.claude/worktrees/cash-safety`.

## Global Constraints

- Schema changes additive only (`ensureColumn`, `CREATE TABLE IF NOT EXISTS`); no apostrophes in `--` SQL comments; async DB layer only.
- Owner only for every new route (`authorize('owner')`), like the rest of `/api/pay` until #49 merges. Staff see their own loan figures only through `GET /api/pay/mine`.
- "Loans: only the owner creates them — directly, or by turning an advance into a loan. No interest." (spec §2)
- "Each payroll shows the instalment, which the owner can change, skip, or increase." (§2) — "editable (0 = skip, up to the balance). The cut is a `loan_cut` line." (§8)
- "Owner creates one from the account ("Give a loan": amount, method, monthly amount, first payday) — money-out like an advance (Salary expense + drawer) — or turns an advance into a loan (… no money moves)." (§8)
- "Leaving: the final cycle offers "Cut the rest of the loan from final pay" (default on, capped at due); anything still left → "Collected" (cash in, register if cash) or "Written off" (owner), recorded and audited." (§8)
- "After a cycle is locked, … turning an advance from it into a loan, is refused ("This month's pay is closed. Add a correction on next month's pay instead.")." (§13.6) — reuse `PAY_LOCKED_MESSAGE` / `LOCKED_MESSAGE`.
- Cash out or in needs an open register at the chosen shop (`lockOpenRegister`, `REGISTER_CLOSED_MESSAGE`); UPI/Bank do not. Every money row needs a shop (`NO_SHOP_MESSAGE`).
- Money worked in paise; amounts at most 2 decimals, at most `MAX_AMOUNT` (as `pay.js`).
- Lock order in every write: salary row (`lockSalaryRow`) → km → shopping → owed advances → loan rows (`FOR UPDATE`, id order) → register. Never lock a loan before the salary row.
- Dialogs via `showAlert` / `showConfirm` only. Staff screens follow `staff-ux-checklist` and `app-ui-quality`.
- Tests run only against a local DB with `DISABLE_PUSH=1` (copy `assertLocalTarget` from `verify-pay-account.js`). Throwaway `VerifyLoan` users only; never touch registers 83, 4383, 7235 or any register the test did not open.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings made in this plan (owner may correct)

1. **First month** of a loan = the earliest unlocked month on the account by default; the owner may pick the next month instead (chips "This month" / "Next month"). Cost if wrong: one more chip.
2. **Cuts are only edited on the earliest unlocked month** (the one Pay accepts). Later open months preview the instalment.
3. **A cut may not take that month's Due below 0** ("Cut at most ₹X this month."), and never more than the loan has left.
4. **Turning an advance into a loan** takes what is still owed on it (`amount − repaid_amount`), sets `salary_advances.loan_id`, and marks it `repaid` with `repaid_amount = amount` so every existing path treats it as settled. No money moves; no expense changes.
5. **Collected** closes the loan for everything left after locked months, in one go (no part collections). It writes a Salary expense with `is_return = 1` (money back), so the expense book and the register close both net it with no change to `register-close.js`.
6. **Collected / Written off are offered on any open loan**, not only after leaving (early repayment). Shown prominently only after the final month is locked.
7. **Status values:** `open`, `repaid` (paid off by cuts or collected), `written_off`. How it closed is in `close_how` (`cut`, `collected`, `written_off`).
8. **Loan and loan-paid-back expenses** are refused for edit and delete in the expense book, like a Pay's Salary expense.
9. **The advance limit (PR 3, #51) still counts an advance later turned into a loan** in its month — never looser than today.

## Review Focus

1. Turning an advance into a loan **after a part Pay in the same month**: Due rises by exactly that advance, nothing is cut twice, and the loan starts with the right balance.
2. **Double tap** on Give a loan / Make it a loan / Collected: the second one makes nothing (409 or the same result), never a second expense or drawer move.
3. **Cut edits at the edges**: 0 (skip), exactly the balance, one paisa over the balance, and a cut that would make Due negative after Pay — the last two refused in plain words.
4. **Leaver final month**: the default cut is the rest capped at Due; after Lock the leftover can be Collected (cash with the register shut is refused) or Written off; locked months never change.
5. **Locked months are frozen**: closing or collecting a loan never changes a locked month's snapshot or its `loan_cut` lines.

Each line has its test in the owning task (marked **RF1–RF5**).

---

### Task 1: Schema and loan cuts in the calculation

**Files:**
- Modify: `server/config/database.js` (pay account block, after `pay_salary_steps`)
- Create: `server/utils/staff-loans.js`
- Modify: `server/utils/pay-account.js` (`computeCycleFromData`, `loadPerson`, `buildInput`, exports)
- Create: `server/scripts/verify-staff-loans.js` (harness copied from `verify-pay-account.js`: `assertLocalTarget`, `api`, `makeUser`, `makeSalary`, `makeAdvance`, `cleanup`, `waitForServer`; each later task adds its section)

**Interfaces:**
- Produces (schema):
  - `staff_loans (id SERIAL PK, user_id INT NOT NULL REFERENCES users(id), amount NUMERIC(10,2) NOT NULL, instalment NUMERIC(10,2) NOT NULL, start_cycle DATE NOT NULL, status VARCHAR(12) NOT NULL DEFAULT 'open', from_advance_id INT, method VARCHAR(20), expense_id INT, register_id INT, location_id INT, created_by INT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, closed_at TIMESTAMP, closed_by INT, close_how VARCHAR(12), close_amount NUMERIC(10,2), close_expense_id INT, close_reason TEXT)`, index `idx_staff_loans_user (user_id)`.
  - `ensureColumn('pay_lines', 'loan_id', 'INTEGER')`, `ensureColumn('salary_advances', 'loan_id', 'INTEGER')`.
- Produces (`server/utils/staff-loans.js`):
  - `loanStateForCycle({ loans, cycleStart, startDay, isLocked, cutLines }) -> [{ id, instalment, left_before, explicit_cut }]` — pure. `loans`: open loans `[{ id, amount, instalment, start_cycle }]`; `cutLines`: every `loan_cut` line of the person `[{ loan_id, cycle_start, amount }]`. Walks months from each loan's `start_cycle` up to (not including) `cycleStart`: a locked month or a month with an explicit line takes the line sum; any other open month takes `min(instalment, left)`. Loans with `start_cycle > cycleStart` or `left_before = 0` are left out. `explicit_cut` = the line sum in `cycleStart` or `null`.
  - `loadLoans(db, userId) -> { loans, cutLines }` (open loans only; `cutLines` with `to_char` dates).
  - `lockLoans(tx, userId)` — `SELECT id FROM staff_loans WHERE user_id = ? AND status = 'open' ORDER BY id FOR UPDATE`.
  - `loanLeft(db, loanId) -> paise` — amount minus `loan_cut` lines in locked months.
- Produces (`computeCycleFromData`): input `loans: [{ id, instalment, left_before, explicit_cut }]` (default `[]`); output adds
  - `loan_cuts: [{ loan_id, amount, left_before, left_after, edited }]`
  - `loan_cut_total`
  - `final_month: boolean` (true when `card.pay_end_date` falls inside this cycle)
  - `Due` also subtracts `loan_cut_total`.
- Default cut per loan, in loan id order: normal month `min(instalment, left_before)`; final month `min(left_before, max(0, due_before_loans − cuts_so_far))`. An `explicit_cut` (including 0) wins.
- `buildInput` passes `loans` from `loanStateForCycle`. A locked month returns its snapshot unchanged. Advances with `loan_id IS NOT NULL` are skipped in `loadPerson`.

- [ ] **Step 1: Write failing pure checks** in `verify-staff-loans.js` (section "Task 1"):
  - `loanStateForCycle`: a loan of 10000 / 1000 from `2026-10-01`, asked for `2026-12-01` with Oct locked (cut line 1000) and Nov open with no line → `left_before` 8000. With a Nov explicit line of 0 → 9000. A loan starting `2027-01-01` → not listed.
  - `computeCycleFromData` with `baseInput` (copy the helper from `verify-pay-account.js`) for a full 5000 month and one loan `{ id: 1, instalment: 1000, left_before: 9000, explicit_cut: null }` → `loan_cut_total` 1000, `due` 4000, `loan_cuts[0]` `{ loan_id: 1, amount: 1000, left_before: 9000, left_after: 8000, edited: false }`.
  - Same with `explicit_cut: 0` → due 5000, `edited: true`. With `left_before: 400` → cut 400.
  - Final month: `card.pay_end_date` = cycle day 15, salary 6000 (earned 3000), loan left 9000 → cut 3000, due 0, `final_month` true. Two loans (left 2000 and 5000), earned 3000 → cuts 2000 then 1000.
  - Spec §10 case (DB, via API cycle view): ₹5,000 salary, a ₹10,000 approved advance in the month, `UPDATE salary_advances SET loan_id …, status = 'repaid', repaid_amount = amount` plus a loan row of 10000 / 1000 starting next month → this month's Due excludes the 10,000 and has no loan cut; next month's view shows cut 1000, `left_after` 9000.
- [ ] **Step 2: Run, expect failures**: `cd server && DISABLE_PUSH=1 node scripts/verify-staff-loans.js` → FAIL (module missing).
- [ ] **Step 3: Add the schema, `staff-loans.js`, and the `pay-account.js` changes** per Interfaces.
- [ ] **Step 4: Run** the new suite (all Task 1 checks PASS) and `DISABLE_PUSH=1 node scripts/verify-pay-account.js` → 95/95 (no loans means no change).
- [ ] **Step 5: Commit** `feat(pay): staff loans table and loan cuts in the pay month`.

### Task 2: Give a loan, make an advance a loan, set this month's cut, Lock

**Files:**
- Modify: `server/routes/pay.js` (new routes, `ownerCycleExtras`, Lock, `MESSAGES`)
- Modify: `server/routes/expenses.js` (`assertNotOnPayAccount`)
- Test: `server/scripts/verify-staff-loans.js` (section "Task 2")

**Interfaces:**
- Consumes: Task 1 (`lockLoans`, `loadLoans`, `loanStateForCycle`, `result.loan_cuts`).
- Produces routes (all `authorize('owner')`, all in `withMoneyTx`, all audited in `audit_logs` with `entity_type 'staff_loan'`):
  - `POST /api/pay/:userId/loans` body `{ amount, instalment, method, location_id?, first_cycle_start, client_ref }` → 201 `{ loan_id, expense_id, register_id }`. Writes:
    - an `expenses` row (category `salary`, description `Loan — <name>`, `employee_id`, `register_id` if cash, `expense_date` today);
    - for cash, `moveSessionCash(tx, registerId, -amount)`;
    - a `staff_loans` row.
    - Audit `staff_loan_given`.
    - **RF2:** a repeat with the same `client_ref` within the same person returns the first loan (200, `repeat: true`) and writes nothing. Store `client_ref` in an additive `staff_loans.client_ref VARCHAR(64)` column with a unique index on `(user_id, client_ref)`.
  - `POST /api/pay/:userId/loans/from-advance` body `{ advance_id, instalment, first_cycle_start }` → 201 `{ loan_id, amount }`. Locks the advance `FOR UPDATE` after `lockOwedAdvances`. Refuses (409 `ADVANCE_LOAN_MESSAGE`) when it has a `loan_id`, has nothing still owed, or is listed in a locked snapshot or a carry line (then `LOCKED_MESSAGE`). Audit `staff_loan_from_advance`.
  - `PUT /api/pay/loans/:loanId/cut` body `{ cycle_start, amount, expected_due }` → `{ loan_id, cycle_start, amount, due_after }`. `cycle_start` must be the earliest open month (`PAY_EARLIEST_MESSAGE`). Replaces this loan's `loan_cut` line in that month (0 is stored as a 0 line = skip). Refuses:
    - `amount > left_before` → 400 `CUT_OVER_LEFT_MESSAGE(left)`;
    - Due after < 0 → 400 `CUT_OVER_DUE_MESSAGE(max)`;
    - `expected_due` ≠ current due → 409 `DUE_CHANGED_MESSAGE`.
    - Audit `staff_loan_cut_set`.
  - Lock: after the snapshot figures are worked out, for every entry in `figures.loan_cuts` without a line, insert `pay_lines (kind 'loan_cut', loan_id, amount, reason 'Loan instalment')` when amount > 0. The snapshot carries `loan_cuts`. Then any loan whose `left_after` is 0 → `status 'repaid', close_how 'cut', closed_at, closed_by`. Lock takes `lockLoans` after `lockOwedAdvances`.
  - `ownerCycleExtras` adds `loans: [{ id, amount, instalment, start_cycle, left, from_advance_id, created_at, method }]` (open loans; `left` = after locked months).
- Validation: person on the account, `salary_type` monthly, not left (`pay_end_date` null or ≥ today) for new loans. `amount` > 0. `0 < instalment ≤ amount`. `first_cycle_start` is a cycle start equal to the earliest open month or the month after it (`LOAN_FIRST_MONTH_MESSAGE`). Cash needs an open register at the shop.
- Messages (exact copy, exported in `MESSAGES`):
  - `LOAN_INPUT_MESSAGE` = `'Type the loan amount and a monthly cut no bigger than the loan.'`
  - `LOAN_FIRST_MONTH_MESSAGE` = `'Pick this month or next month for the first cut.'`
  - `LOAN_LEFT_MESSAGE(name)` = `` `${name} has left, so a new loan can't be given.` ``
  - `ADVANCE_LOAN_MESSAGE` = `'This advance is already a loan or already taken from pay. Refresh and check.'`
  - `CUT_OVER_LEFT_MESSAGE(left)` = `` `Only ${inr(left)} is left on this loan. Cut that or less.` ``
  - `CUT_OVER_DUE_MESSAGE(max)` = `` `Cut at most ${inr(max)} this month — the rest of this month's pay is already paid.` `` (use the existing rupee formatter in `pay.js`, or add `inr` = `₹` + `toLocaleString('en-IN')` with up to 2 decimals).
- `expenses.js`: in `assertNotOnPayAccount`, refuse 409:
  - `LOAN_EXPENSE_MESSAGE` = `'This is a staff loan on the pay account. Change it there.'` when `staff_loans.expense_id` or `close_expense_id` equals the expense;
  - `LOAN_ADVANCE_MESSAGE(name)` = `` `This advance is now a loan on ${name}'s pay account.` `` when the linked advance has `loan_id`.

- [ ] **Step 1: Write failing API checks** (section "Task 2"), on a `VerifyLoan` person on the account from last month with salary 5000, shop 4:
  - UPI loan 10000 / 1000 for this month → 201. Then:
    - one Salary expense of 10000 with `employee_id`;
    - no register change;
    - the cycle view shows `loan_cuts[0].amount` 1000 and Due reduced by 1000;
    - `loans[0].left` 10000.
  - **RF2:** the same body with the same `client_ref` again → `repeat: true`, still one loan and one expense.
  - Cash loan with no open register at the shop → 400 `REGISTER_CLOSED_MESSAGE`, nothing written. With the test's own register opened on shop 4: `expected_cash` falls by the amount.
  - `instalment` 0 or > amount → 400 `LOAN_INPUT_MESSAGE`. A `first_cycle_start` two months ahead → 400 `LOAN_FIRST_MONTH_MESSAGE`. A person with `pay_end_date` yesterday → 400 `LOAN_LEFT_MESSAGE`.
  - **RF1:** in an open month with a 3000 approved advance:
    - Pay 1000 first, then from-advance with instalment 500 → Due rises by exactly 3000 and the advance is `repaid` with `loan_id` set;
    - the loan amount is 3000;
    - the second from-advance → 409 `ADVANCE_LOAN_MESSAGE`.
    - An advance listed in a locked snapshot → 409 `LOCKED_MESSAGE`.
  - **RF3:** cut 0 → Due rises by the instalment. Cut = left → accepted. Cut = left + 0.01 → 400 `CUT_OVER_LEFT_MESSAGE`. After paying the full Due, raising the cut by 1 → 400 `CUT_OVER_DUE_MESSAGE`. Stale `expected_due` → 409.
  - Lock with a previewed 1000 cut → one `loan_cut` line of 1000 with `loan_id`, snapshot `loan_cuts` present, loan `left` 9000. A loan whose last 1000 is cut at Lock → `status 'repaid'`, `close_how 'cut'`.
  - Expense book: `PUT` and `DELETE /api/expenses/:id` on the loan expense → 409 `LOAN_EXPENSE_MESSAGE`; on a loan-made advance's expense → 409 `LOAN_ADVANCE_MESSAGE`.
- [ ] **Step 2: Run, expect failures.**
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Run** `verify-staff-loans.js` (Tasks 1–2 PASS), `verify-pay-account.js` 95/95, `verify-staff-money.js` 75/75.
- [ ] **Step 5: Commit** `feat(pay): give a loan, turn an advance into a loan, monthly loan cut`.

### Task 3: Close a loan — Collected or Written off

**Files:**
- Modify: `server/routes/pay.js`
- Test: `server/scripts/verify-staff-loans.js` (section "Task 3")

**Interfaces:**
- Consumes: Task 2 routes and `loanLeft`.
- Produces `POST /api/pay/loans/:loanId/close` (owner) with body `{ how: 'collected' | 'written_off', expected_left, method?, location_id?, reason? }`, returning `{ loan_id, how, amount, expense_id }`.
  - **Order:** take the salary row lock (of the loan's person) first, then the loan row `FOR UPDATE`.
  - **Refusals:**
    - The loan is not `open` → 409 `LOAN_CLOSED_MESSAGE`.
    - `expected_left` ≠ `loanLeft` → 409 `LOAN_CHANGED_MESSAGE`.
  - **Deletes** this loan's `loan_cut` lines in open months only.
  - **`collected`:**
    - Needs `method` (cash/upi/bank) and a shop. Cash needs an open register.
    - Writes an `expenses` row: category `salary`, `is_return = 1`, amount = left, description `Loan paid back — <name>`, `employee_id`, plus `register_id` if cash.
    - Cash then does `moveSessionCash(tx, registerId, +left)`.
    - Sets `status 'repaid', close_how 'collected', close_amount, close_expense_id`.
  - **`written_off`:**
    - Needs `reason`: 1–200 characters, else `WRITE_OFF_REASON_MESSAGE`.
    - Sets `status 'written_off', close_how 'written_off', close_amount, close_reason`. No money moves.
  - Audits `staff_loan_collected` / `staff_loan_written_off`.
- Messages:
  - `LOAN_CLOSED_MESSAGE` = `'This loan is already closed. Refresh to see it.'`
  - `LOAN_CHANGED_MESSAGE` = `'The loan changed since you opened it. Check what is left and try again.'`
  - `WRITE_OFF_REASON_MESSAGE` = `'Type why this loan is written off.'`

- [ ] **Step 1: Write failing checks** (section "Task 3"):
  - **RF4 (leaver):**
    - Setup: a loan of 9000 / 1000. The person has `pay_end_date` on day 15 of last month, salary 6000, so earned is 3000.
    - Last month's view shows cut 3000, Due 0 and `final_month` true.
    - Lock it → loan `left` 6000.
    - `collected` by cash with no open register → 400 and nothing written.
    - With the test register open: `expected_cash` rises by 6000; one `is_return = 1` Salary expense of 6000; loan `repaid / collected`.
    - A second close → 409 `LOAN_CLOSED_MESSAGE` (**RF2**).
  - `written_off` without a reason → 400. With a reason → `written_off`, and no expense is written.
  - **RF5:**
    - Before the close, save last month's snapshot and its `loan_cut` lines.
    - After the close: both are byte-identical.
    - An open month's explicit cut line for the loan is gone, and that month's Due no longer subtracts it.
  - A stale `expected_left` → 409 `LOAN_CHANGED_MESSAGE`.
  - Register close preview for the test register counts the collected cash. Its expected figure equals the running `expected_cash`.
- [ ] **Step 2: Run, expect failures.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the loans suite (all PASS), `verify-pay-account.js`, `verify-register-expenses.js` (14/15 allowed: the known "fetch failed" flake only).
- [ ] **Step 5: Commit** `feat(pay): close a staff loan as collected or written off`.

### Task 4: Screens — Loans on the Pay account and My pay

**Files:**
- Modify: `app/src/services/api.js` — add `giveLoan(userId, body)`, `loanFromAdvance(userId, body)`, `setLoanCut(loanId, body)`, `closeLoan(loanId, body)`.
- Modify: `app/src/utils/payAccount.js`
- Modify: `app/src/screens/PayAccountScreen.js`, `app/src/screens/MyPayScreen.js`
- Test: `app/scripts/test-pay-account.js` (add a loans section)
- Modify: `CLAUDE.md` (one bullet under the staff pay work, after the PR 4 bullet)

**Interfaces:**
- Consumes: the Task 2 and Task 3 routes, `result.loan_cuts`, `result.final_month`, `extras.loans`.
- Produces (`payAccount.js`):
  - `breakdownRows` adds `add('Loan cut', r.loan_cut_total, '-')` after Given.
  - `loanCutLine(cut)` → `'Instalment ₹1,000 · ₹9,000 left after this'`. A cut of 0 gives `'Skipped this month · ₹9,000 left'`.
  - `checkCutAmount(text, cut, due)` → `{ ok, paise, message }`. It mirrors the server's RF3 rules with the same words.
  - `buildLoanBody({ amountText, instalmentText, method, locationId, firstStart, clientRef })`.
  - `buildCutBody(...)`.
  - `firstMonthChoices(view)` → `[{ label: 'This month', start }, { label: 'Next month', start }]`.

**Screen (owner, `PersonPay`).** A **Loans** card sits after "Given this month".
- **Each open loan:**
  - Title `Loan ₹10,000`, with the meta line `Started <month>`.
  - Then `loanCutLine` for this month.
  - Then a **Change cut** button. It opens a sheet with one amount field, pre-filled with the cut, and the hint `0 skips this month`.
  - Then a smaller **Close loan** link. It opens a sheet with two choices:
    - **Paid back now**: method chips and a shop. Confirm says `₹6,000 back from <name> by Cash`.
    - **Write off**: a reason field.
- **Last month on the account:** when `result.final_month` is set and the month is locked with `left > 0`, the card shows `₹6,000 of the loan is still owed` above the two choices. They are shown open, not behind the link.
- **Bottom of the card:** **Give a loan** opens a sheet with:
  - an amount field;
  - a monthly cut field;
  - method chips (Cash / UPI / Bank, default UPI);
  - first-month chips (default This month);
  - the shop from `pickShop`.
  - **Save** first confirms `Give ₹10,000 loan to <name>? ₹1,000 is cut each month from <month>.`
  - Each open of the sheet makes a new `client_ref`.
- **Given this month:** each advance row gets a **Make it a loan** link while the month is not locked. It opens a sheet with the monthly cut and the first month, then confirms `This ₹3,000 advance becomes a loan. It is no longer cut from this month's pay.`
- Locked months show the cuts read-only.
- **Server refusals** show through `serverWords` in an `ErrorBox` / `showAlert`. Refresh the view after every write.

**My pay.** The breakdown gets the Loan cut row from the shared `breakdownRows`, plus one line `Loan left ₹9,000` when any cut is listed (`left_after` summed). No buttons, and no names of who gave the loan.

**Tap counts.** Write these in the commit message and check them on screen:
- Give a loan: Pay account → person → Give a loan → type 2 fields → Save → Confirm.
- Change a cut: Change cut → type → Save, which is 3 taps.
- Make it a loan: link → Save → Confirm, which is 3 taps.

- [ ] **Step 1: Write failing app tests** in `test-pay-account.js`:
  - `loanCutLine({ amount: 1000, left_after: 9000 })` → `'Instalment ₹1,000 · ₹9,000 left after this'`.
  - `loanCutLine` with amount 0 → `'Skipped this month · ₹9,000 left'`.
  - `checkCutAmount('9000.01', { left_before: 9000 }, 5000)` → not ok, with the server's left message.
  - `checkCutAmount('0', …)` → ok, paise 0.
  - `breakdownRows` with `loan_cut_total: 1000` → a `Loan cut` row with sign `-` before `Paid`.
  - `buildLoanBody` sends the amounts as strings and carries `client_ref`.
- [ ] **Step 2: Run** `cd app && node scripts/test-pay-account.js`. Expect the new checks to FAIL.
- [ ] **Step 3: Implement** the helpers, the api methods and both screens.
- [ ] **Step 4: Run** the app tests (all PASS) and check that `npx babel` transforms both screens cleanly.
- [ ] **Step 5: Commit** `feat(app): loans on the pay account and My pay`.
