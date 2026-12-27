# Financial planning journeys · #489
## Acceptance inventory for the continuation

Each row below separates the edits that can change an ordinary forecast from
operations requiring independent originals. The question table below it gives
required inputs, derived context and optional details. Read both with the
[backend evidence by family](backend-phase1-readiness.md#backend-completeness-matrix).
A saved request alone never changes the amounts.

| Route | Model owner and executable effect | Independent records required for a positive | Outside the admitted path |
|---|---|---|---|
| A1 | Income → cashFlow monthly pension → paycheck deposits and statement income. Event → salary stop in Current Plan or What If. | Own, spousal or survivor SSA and elected pension need dated award, coordination, payer history and bank. Compare monthly gross and deductions. | No generic SSA income substitute, PIA, election math or assumed survivor rights (§5.1). |
| A2 | Investing payroll → salary allocation to Traditional/Roth 401(k) or HSA and supported employer additions → contribution usage, holdings and take-home pay. | 403(b), governmental 457(b), TSP, SEP, SIMPLE and signed payroll require specific plan, compensation, usage, law and funding. | No generic 401(k) alias, unknown after-tax authority or mixed signed paycheck. |
| A3 | Personal purchase → funded Traditional or Roth IRA. Holding activity → same-plan 401(k) conversion, compatible direct transfer, split employer rollover or linked indirect legs → owned value and tax diagnostics. | IRA conversion, December inventory, basis recovery and deduction require custody, filing and annual sources. | No automatic backdoor pair, unproved mega release or assumed Roth ordering. |
| A4 | Planning → explicit hypothetical liquid withdrawal schedule → domainMechanics → retirement cash down, bank up by net, explicit tax advance, selected month. Ask for source, bank, first date, gross, withholding and repeat choice. Use owner and currency from accounts. | A signed single distribution needs custody, BANK and remittance. | No implicit sale, actual RMD, tax basis inference, early distribution conclusion or recurring funded history. See [planning boundary](retirement-history-feasibility.md). |
| B1 | Liability and FixedLoanPlan → VS4 isolated Debt service, extra and shortfall. Mortgage amendments retain their own editor. | Household service and card or HELOC recognition require lender schedule, statement or reset and independent payment permission. | No IDR, assumed minimum, perpetual rate or neutral cash transfer as debt service. |
| B2 | Investment owns opening lot. Ordinary bill, par note and bond schedules use domainMechanics. | TIPS or EE cash, basis and noncash interest require issue terms, index or vintage, custody, prior election and settlement. | No ordinary bond substitution, future CPI or exemption assumption. |
| B3 | Account and Investment own the balance. Expense owns tuition. Neither disburses plan cash. | Trustee, lot, expense and use history for qualified or nonqualified cash, plus beneficiary and shared IRA room for Roth. | No plan transfer or beneficiary aging decision. |
| C1 | Insurance owns coverage. Only an explicit household cost estimate may be budgeted separately from insurer activity. | Effective coverage, exclusive bank or payroll funding and wage treatment require insurer and payer. | No implicit deduction, coordination or subsidy income. |
| C2 | Person and bank links only. No self-certified Medicare premium route. | Monthly election inventory, CMS and income evidence, SSA or authorized bank. Show each part and payer. | No default base premium, implied election or second payment. |
| C3 | Income and Expense own salary and paid costs. No user-created restricted entitlement. | Plan, payroll, receipt, paid-use and plan-year close records for deduction, reimbursement, carry and forfeiture. | No inferred reimbursement, carryover, grace or unrestricted account. |

For household effects use the ordinary compiled participant, scheduled canonical
commit, tax observer, frozen execution and replay. Use only current worker
results for comparisons. A signed source needs the selected household, model,
run, scenario, dates and cutoff through last release. Even same-person,
same-month, equal-amount evidence lacks a provider-issued request link.


For a household member planning a change, begin below the existing outlook.
Keep Overview for household results, Planning for retirement and Current Plan
sources, Investing for accounts and moves, Debt for borrowing, Cash for income
and health, Settings for portable backup. Follow the [Phase 1 matrix](backend-phase1-readiness.md)
and PFA-DET-016–023 §5, TAX-015, INV-025–028, INS-013 and UX-015–024.

| Question and owner | Reuse | Ask and confirm | Review details and validation | Where to see the effect or resolve a gap |
|---|---|---|---|---|
| A1 When will benefits start? Planning → Income or benefit request | member, DOB, existing income, bank | monthly pension assumption in Income or claim month and kind, optional known quote | worker or survivor, sponsor, quote date, withholding, deduction. Never infer an award or double-adjust an election | cashFlow for modeled pension. benefitSources for gross, withholding, Medicare, deposit in Planning and Cash. Need award, history and bank |
| A2 How much goes into my plan? Investing → payroll or workplace request | holding, owner, salary, sponsor, annual use | 401(k) or HSA allocation in existing editor, otherwise plan account, payer, bucket, date and amount | employer terms, compensation and annual scope. Keep TSP, 403(b), governmental 457(b), SEP and SIMPLE distinct | payrollAuthoring → contribution allowance and cash. workplaceCashSource needs signed plan, payroll and law |
| A3 Save or move retirement money? Investing → purchases, holding activity or custody request | account owner, year, funding and prior use | IRA purchase, conversion or rollover legs separately | basis and December inventory, acceptance and trustee. Never infer eligibility or combine backdoor legs | personalPurchases and domainMechanics or IRA source selections → Cash. Form 8606 and annual closeout required for characterization |
| A4 How much should I take out? Planning → distribution request | eligible owner, liquid account and bank | date and gross | withholding and remittance. No implicit sale | retirementCashSource → monthly gross, credit and deposit. Need custody and bank. Recurring funded RMD unsupported under #350 and Proposed ADR-022 |
| B1 Which debt should I pay? Debt → Liability, fixed loan schedule or service request | loan family, owner, principal, rate, term from maturity when possible | first monthly payment, bank and order for a current fixed loan, or a dated service request | optional scheduled extra principal, statement or reset. Required before extra | FixedLoanPlan → isolated debt worker with opening cash. Current Plan uses b1Sources → balances, service and shortfalls. Need lender, card or line history and bank |
| B2 When will my bond pay? Investing → Investment and Treasury request | wrapper, holding, acquisition and lot | TIPS or EE, requested event and date | maturity, settlement, basis and election. No inferred CPI or vintage | fixedIncomeSources → monthly cash and tax evidence. Need Treasury and custody history |
| B3 How can I use education savings? Investing → 529 request | owner, plan holdings and basis, expense or receiving account | beneficiary, purpose, date and amount | reimburse to the owner's bank, pay the school against an existing tuition bill, or transfer to the beneficiary's Roth. Check shared IRA capacity and lot evidence | educationCashSource or educationRothSource → basis and earnings. Need trustee and law. Plan transfer unsupported |
| C1 How will I pay for coverage? Cash → health policy | payer, members, salary or bank | coverage dates, monthly member premium, payroll or bank | employer share and eligibility from insurer. No duplicate expense | healthSources → payroll or debit. Need insurer, wage rules and signed funding |
| C2 How is Medicare paid? Cash → Medicare request | member and available banks | month, election, part and payer if applicable | known cost, surcharge and lookback. Separate none, unknown and zero | medicareMonths → benefit deduction or bank. Need complete monthly inventory, CMS and applicable income evidence |
| C3 What can I set aside or claim? Cash → FSA request | salary, person, expense and bank | plan year election or paid expense and reimbursement | employer amount, carryover or forfeiture only with plan evidence | fsaCashSource → payroll, restricted entitlement and reimbursement. Need plan, receipt, payment and closeout |

## Interaction contract

Keep the Calm heading, chart and status first. One compact question opens the
relevant choices. Use inherited type, teal actions, one readable column, wrapping
labels and 44px targets at 1440×900, 390×844 and enlarged text. Keyboard and
touch follow the same order. Show only applicable fields, then a named review
with source, effect and correction. Back preserves answers. Cancel discards the
draft. Confirm changes the model once. The existing Save or Export persists it.
Keep pending, stale, error and partial results distinct. Inspect a single month,
with trace detail collapsed. Compare through What If on a separate scenario.

No second editor for DOB, plan horizon, account, salary, expense, loan, holdings,
regular purchases, payroll, eligible holding operations or tax facts. A request
records only intent and links in the portable model. Recheck linked facts on
review. The exact model fingerprint changes for source selection. A request
never publishes, signs, posts, supplies law or proves its own fulfillment.
Only independently selected originals can drive the corresponding conditional
writers. Keep the monthly evidence separate from the requested amounts.
The installed host has no institutional readers. Independent rendered review,
financial review and #120 remain outstanding.

## Evidence and handoff

| Journey | Browser task and CI screenshot | Independent economic checks to review |
|---|---|---|
| A1 | In `e2e/planning-goals.spec.ts`, correct a fractional cent by keyboard or touch, review a claim, save, reload, open What If and remove. Compare `quote-390`, `quote-1440` and `pension-result`. A modeled pension reaches checking without an award. | `ordinaryHousehold/combined.test.ts` and `e2e/personal-mvp.spec.ts` use synthetic originals for the conditional payment and withdrawal cases. Inspect `published-retirement`. |
| A2–A4 | Save and reopen an employer contribution, Form 8606 balance and distribution request. Compare entered withholding with the exact amount after that deduction. The IRA and payroll editors remain the owners of modeled purchases. | `retirementLifecycle/workplace.test.ts`, `conversion.test.ts`, `iraCloseout.test.ts` and `ordinaryHousehold/lifecycle.test.ts` cover signed payments, shared capacity, annual character and mismatched monthly evidence. |
| B1–B3 | Review an auto loan extra payment and priority, create a Series EE opening lot from its statement, and reopen an unsupported plan transfer. | `ordinaryHousehold/combined.test.ts`, `mixedLifecycle.test.ts` and `retirementLifecycle/education.test.ts` cover qualified loan, Treasury and education results. The opening statement records one unit at statement value. It cannot establish an issuer schedule or a sale. |
| C1–C3 | Record, reopen and recover a health policy, preserve the FSA paycheck link, and change no Medicare election to an elected zero at 200% text. Compare `medicare-large-text` and the mobile actions. | `ordinaryHousehold/medicare.test.ts` and `combined.test.ts` cover the independent inventory, paid routes, payroll, bank and restricted benefits. |

The family tests under `test/d2/integrated` exercise conditional economics.
They are separate from the browser tests of the shipped host. The latter
exercise saved intent and missing evidence, with the installed synthetic
Medicare test explicitly isolated. Only existing scenario changes affect
What If. The request amount is never a comparison delta. A changed model,
cutoff or scenario needs fresh independent source selection.

Review the exact PR run's `browser-traces-*` archives under
`test-results/planning-goals-*` for the screenshots, including
`saved-request.png` for the linked-owner tasks. Verify reading order, focus,
navigation clearance, zoom and understandable recovery independently on both
sizes. Review financial character and source revisions separately before PM
acceptance. No real SSA, pension, employer, loan, Treasury, trustee, CMS or
benefits feed or new tax rules ship here. A request has no institution-issued
fulfillment link. It stays incomplete even if a separate forecast happens to
contain a similar payment. The coverage link retains only the request's
paycheck and employer-share context. The Insurance policy remains the sole
owner of its amount and coverage dates.

## Corrections and independent review

- From Overview, Cash or a comparison, expand the notice about requests awaiting records. Follow the dated entry to its original editor. A draft in that area stays open until reviewed or cancelled. The selected month compares the request with independently calculated amounts. A quote's dollar basis is descriptive and never triggers an inflation adjustment.
- In Debt, use “Model fixed auto or student payments” for the standalone report. Confirm the loan is current before saving the schedule. The owner for the run and any mortgage settings are session choices. The isolated worker uses the existing fixed monthly compiler and cannot authorize Current Plan payments. Review the two-payment examples in `planningRequests.test.ts` and the `loan-390` and `loan-1440` browser tasks. An off-schedule extra must be corrected before the extra cent can reduce principal.
- In Cash → Insurance & coverage, open a recorded monthly policy. Edit and confirm to replace the same policy and its paycheck link together. Cancel leaves both unchanged. Removal affects only the local plan. Moving back to a request is a separate confirmed action. Imported policies with other terms require correction at their original owner. A premium does not establish HSA eligibility.
- Review `policy-correction-390` and `policy-correction-1440` alongside the saved requests. The two viewport suites also exercise a direct tuition request, including removal of the previous reimbursement bank and a keyboard-accessible return from Overview. The primary-action check measures rendered contrast against the button background. Manually inspect focus, clipping, text scaling and the mobile navigation on the live production build.
- In `householdBankHealthFsa/sourceAdmission.test.ts`, compare the saved member premium with independent employer shares differing by a cent and check the payroll link. In `ordinaryHousehold/mixedCombined.test.ts` and `medicare.test.ts`, compare the selected month's new committed keys with the complete history retained for replay. The display cache stores only the selected rows. Source reobservation still applies on reuse.

## Executable forecast changes and evidence

- **Planning → Model a retirement withdrawal** uses ForecastSchedule.draw.
  The bank belongs to the selected account owner or the household. Choose
  positive USD cash, explicit federal withholding (including zero), a first date
  and once or monthly. A monthly estimate needs an exclusive stop date and a
  day present in every month. The forecast debits gross retirement cash, credits
  the bank and recognizes the tax advance together. Tax character stays
  incomplete. No holding sale, retirement allocation or RMD satisfaction.
  Accounts must cover the run. Correct the investment owner in setup. For a
  shortfall reduce the amount or end the schedule earlier.
- **Cash → Insurance & coverage → Budget a health premium** uses
  ForecastSchedule.premium. Choose the member, personal or household bank,
  the member's cost and payment dates. This is a budget assumption only.
  Exclude any spending already recorded. Overlapping health coverage requires
  correction. Insurer-paid, employer and pretax elections have no fallback here.
- **Review on the same page** in Planning or Investing. Select a month after
  applying forecast setup. Use the current worker's opening or prior close,
  current close and replayed journal. Carrying values on rollover legs differ
  from income. Compare cash by account in Cash. These changes include all
  activity that month. Only a new run with a changed input isolates an edit.
  Session setup is confirmed again after reloading a model.
- **Source review** in Cash or Debt compares independent observations for the
  selected month with the requested person, account, lot or part, as applicable.
  Multiple observations remain separate. Evidence cannot prove fulfillment.
  No comparable row means no usable comparison, including where the journal
  exposes only an aggregate. See the individual narrative below the comparison.
- **CI evidence** in browser-traces archives includes full pages named
  withdrawal-entry, withdrawal-review, withdrawal-planning, withdrawal-result,
  recalculated, Overview, Investing, Debt and Planning for both widths. Also
  inspect correction, stale-overview, withdrawn, coverage and treasury, including
  cash-double. The last two source sets are confined to the browser test
  bundle. Their signed originals never come from request amounts. The
  application host remains empty. The Medicare withdrawal test checks a
  projected month withheld before the worker releases detail. Compare these
  artifacts with the exact cash and independent replay assertions in
  test/forecastSchedules.test.ts and the ordinary household suites above.

For an unpriced USD fund or equity, edit the holding in Investing and enter
the opening price of one unit. A conversion destination with zero units still
needs a positive price. This assumption is revisable at the same holding.
The application derives opening market value from quantity and price. A
previously recorded valuation, linked asset or custodian-specific Treasury
lot retains its own authority. The conversion requires separate previously
taxed basis, ownership, acceptance and same-plan confirmation. Inspect
conversion-confirm and conversion-investing in the browser archives.

Selected retirement evidence uses a private month index for each verified
forecast. A warm selection still checks the current publisher, model and
submitted amounts. The second-member test in ordinaryHousehold/lifecycle
changes a deposit by one cent and withdraws the source after warming the index.
