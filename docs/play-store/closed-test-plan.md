# Closed test plan (not started)

**Which Play Console page:** Testing > Closed testing, and the Dashboard task "Apply for production access" (name may differ slightly).

**Status: not started. Do not begin until internal testing and `phone-test-checklist.md` are done.**

## The rule
For a **new personal** developer account, Google asks for a closed test with **at least 12 testers who stay opted in for 14 days in a row** before you may apply for production (everyone can then install the app). OWNER CHECK: this rule changes over time and does not apply to some business accounts. Read what your Dashboard says today before you plan around it. If it shows no such task, skip this file.

## Who could be the 12
Staff and trusted people with a Google account and an Android phone: the florists, counter staff, riders, your manager, family and friends. They only need to install the app and open it. They do not need real accounts: ask Claude for demo logins on the demo server first. OWNER CHECK: never give a tester a login to the real shop unless they are real staff.

## Day by day
| Day | What to do |
|---|---|
| Before | Internal testing passed. Demo server ready if testers are not staff. Make a Closed testing track, add an email list of 12 or more. |
| 0 | Upload the release to Closed testing, send the opt-in link and `tester-guide.md`. Count how many opted in. If under 12, invite more now. |
| 1 | Check every tester installed. Remind those who did not. |
| 2-6 | Testers open the app once or twice a day. Collect problems in one list. Fix and upload a new build if needed (tester count stays). |
| 7 | Check the count is still 12 or more. Replace anyone who left. |
| 8-13 | Keep using it. Do not remove anyone. |
| 14 | Confirm 12 or more stayed opted in for 14 days. On the Dashboard click **Apply for production** and answer Google's questions (how you tested, what feedback you got). |
| After | Google reviews. It can take days. Fix what it asks. |

Notes: if the count dips under 12 the 14 days may restart; check the Dashboard's counter.
