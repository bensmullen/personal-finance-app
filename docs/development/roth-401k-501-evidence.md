# Roth 401(k) planning evidence for #501

PM UAT #120 remains **FAILED**. The #500 results missed an existing synthetic
household with no planning adapter. Independent audit and an uncoached PM
retest are outstanding. Actual source-funded RMD #350 remains **NO-GO**.

## Reproduction

The two browser checkpoints on PR #502 exercise the application from #500
(`052c982e52dfa0461e4eed34f1ac73654b51ad5c`). Both use the synthetic example,
Taylor, Example salary, RETIREMENT-DEMO, Example sponsor, a 5% Roth election
and projected current law from January 2026 through December 2050. These
are reproducible test choices. The PM's exact dollar inputs were unavailable.

- [First attempt](https://github.com/bensmullen/personal-finance-app/actions/runs/52367196918/job/161975136580)
  stopped at the July 2026 paycheck with “Annual pay eligible for this plan
  is not established.” Both errors did not appear at the same time here.
- [After entering 2026 plan pay](https://github.com/bensmullen/personal-finance-app/actions/runs/52368681827/job/161979963517)
  the browser trace captured 24 PLAN_COMPENSATION_REQUIRED years (2027–2050)
  and 11 ROTH_CATCHUP_PLAN_AND_PRIOR_WAGES_REQUIRED years (2040–2050).
  The 2027 pay message was visible. The script then timed out seeking Error Logs
  inside the original blocking pane after it moved. The Roth count comes from
  the worker response in artifact 18080308865, not a second dialog screenshot.

## Interaction measurement

Count from the holding's Manage contributions action. Count button activations
through submission, excluding navigation, field focus, log inspection and
test instrumentation. Count values typed or selected, including the group name.
The initial path needed salary selection, percentage and group, then a fourth
value of $54,334.04 and two additional buttons to repair the first pay error
(four buttons including Manage and Save). The replacement test uses two values
(percentage and group) and two buttons. A unique gross salary is selected.
The expected number of annual pay and Roth entries is zero. Ambiguous salaries
still need explicit selection. This comparison measures the scripted path,
not a human usability score or an extrapolation of yearly click counts.

## Financial checks

- July 2026 gross $9,000 less $2,520 federal, $276.30 state, $336.15 local
  and $450 after-tax Roth leaves $5,417.55 for modeled checking. The election
  adds no deduction. Compare income and expense statements with no election.
- Six 2026 checks with 3% effective annual growth give $54,334.04 eligible
  gross and $2,716.71 contributed. Remaining elective room is $21,783.29.
  Combined room after usage is $51,617.33.
- The 2050 oracle independently grows months 282–293, rounds gross to cents
  and rounds each 5% contribution half to even. The projected additions
  ceiling is $72,000. The two browser runs measured $10,963.98 of usage
  and $61,036.02 remaining in the combined bucket. Without prior sponsor wages only ordinary deferrals
  are supported. The worker must release 300 periods and 50 annual bucket
  rows without manufacturing historical facts or payroll authorization.

See `test/rothForward.test.ts` for the worker, cold restore, journal and
reference comparisons and `e2e/roth-forward.spec.ts` for the two viewports,
200% text, keyboard, touch, persistence and source recovery. Use the exact
implementation head's Actions results and browser artifacts to establish
which checks passed. On the first implementation run (52371056842),
shards 2 and 5 each measured 23,204 bytes for the 50 capacity rows.
The replay and interaction failures on that head require a fresh run. The reproduction jobs are diagnostic evidence only.
