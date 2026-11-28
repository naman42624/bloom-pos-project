# Final fixes report
- I1: server/utils/pay-account.js default cut = min(instalment, left, max(0, dueBeforeLoans - cutsSoFar)); routes/pay.js /people keeps a leaver with an open loan (owed starts true on open loan); cycle view gains additive pay_end_date; app loanStillOwed shows the Paid back / Write off box for any view where the person has left. Tests: verify-staff-loans FF I1 x3.
- I2: PayAccountScreen sendLoan/sendClose reuse isRegisterClosed + a second OpenRegisterSheet, retry after opening. (Screen only, babel clean; no UI test.)
- m1: pay.js close: collected with 0 left closes as repaid/cut, no expense, audited. Test FF m1.
- m2: chip onPick clears loanError/closeError/advError. m7: canGiveLoan hides Give a loan for leavers. m8: given entries carry additive `source`; canMakeLoan hides the link for shopping_money. m9 makeLoanConfirm, m10 closeLoanConfirmFull. App tests: test-pay-account 68/68.
- Also: spec 10 test now gives the person present marks (default cut is now capped by Due, earlier it relied on empty earnings).
- Results: verify-staff-loans 32/32, verify-pay-account 95/95, verify-staff-money 75/75, babel clean.

## Re-review fix: open-month loan walk
- server/utils/pay-account.js buildInput: when the previous month is open, its computed loan_cuts are kept (prevLoanCuts) and this month loan left_before is set to that month left_after (loans left at 0 dropped); locked months still use the lines walk. loanStateForCycle itself unchanged.
- Test: verify-staff-loans "FF re-review" (first open month earns below the instalment; second left_before = first left_after; third = second; carried = first due).
- Results: verify-staff-loans 33/33, verify-pay-account 95/95, verify-staff-money 75/75.
