# D2 backend Phase 1 review and #489 handoff

[Original #149 PM direction](https://github.com/bensmullen/personal-finance-app/issues/149) · [Phase 1 PR #491](https://github.com/bensmullen/personal-finance-app/pull/491) · [Frontend #489](https://github.com/bensmullen/personal-finance-app/issues/489) · [PM UAT #120](https://github.com/bensmullen/personal-finance-app/issues/120)

## Evidence and release boundary

The base is `69bf2a1602a77bb2d149feb4c743e1303de5b873`. Merged #488
(`6576ba7685623dc2730e1a09631828dcb822b5ac`) supplied the accepted software
floor. Its [selected run 52133151935](https://github.com/bensmullen/personal-finance-app/actions/runs/52133151935)
passed verification plan, spec, architecture, tooling, typecheck, build,
forecast feasibility, unit 1–6, E2E 1–8 and the aggregate. The Phase 1 PR's
[Checks tab](https://github.com/bensmullen/personal-finance-app/pull/491/checks)
owns candidate-head evidence. Use the displayed head, run attempt and selected
plan together. The inherited run cannot verify the repairs. Local verification
is paused by the PM.

The production route starts with an independently installed
`HouseholdSourceSetPublisher.select` in
[householdSourceSelection](../../../src/application/householdSourceSelection.ts).
It selects addresses for the saved model fingerprint, household and members,
scenario and run, as-of, data cutoff and horizon. A comparison additionally
requires the publisher to recognize the exact compiled alternative fingerprint.
The [compiler](../../../src/application/compiler/householdProjection.ts)
reconciles canonical opening state. Each domain independently qualifies its
originals and BANK permission where applicable. The selected writer applies
one candidate to [canonical state](../../../src/state/index.ts). The
[tax participant](../../../src/simulation/tax/participant.ts) consumes
committed evidence, and [frozen reference execution](../../../src/simulation/r3/referenceHouseholdExecution.ts)
independently schedules and evaluates the selected household using the qualified
domain writers. [Portable replay](../../../src/simulation/r3/replayArtifact.ts)
binds the independently supplied model to compact journal evidence and
reobserves originals. The [worker](../../../ui/forecast/execute.ts) reobserves
at the final outward boundary, including around exposed selected-month
progress callbacks. Those observations establish validity at each publisher's
read under PFA-DET-023 and ADR-023.

The [shipped host](../../../ui/forecast/householdSourceHost.ts) registers zero
institutional readers. A request, archive, development fixture or saved
publisher address grants no authority. Conditional positives below establish
the software contract using independent synthetic host inputs. Model-authored
operations produce model-generated economics. Provider-observed simulations
also have `actualHistoryAvailable: false`. Independent financial review and a
PM merge are required before #489 is dispatched.

## Backend completeness matrix

Evidence paths beginning **Ordinary** refer to
[`test/d2/integrated/ordinaryHousehold`](../../../test/d2/integrated/ordinaryHousehold).
**Combined** refers to
[`test/d2/integrated/jointHousehold/s8FiveBExisting`](../../../test/d2/integrated/jointHousehold/s8FiveBExisting).
**Lifecycle** refers to
[`test/d2/integrated/retirementLifecycle`](../../../test/d2/integrated/retirementLifecycle).
Read the ordinary-path and component assertions jointly. The component scope
can be narrower than the selected household and worker scope.

| Family and authority | Supported backend and exact evidence | Conditional inputs and remaining boundaries |
| --- | --- | --- |
| A1 SSA and defined-benefit pension · DET-016, TAX-015 | `benefitSources` reaches the SSA/Medicare writer and `createHouseholdPensionParticipant`. Gross awards, BANK deposits, withholding credits, Medicare deductions and sourced pension basis are distinct. Ordinary `mixedCombined.test.ts` and `mixedLifecycle.test.ts` exercise selected posting, replay and worker. Combined `pensionFrontier.test.ts` observes due history and issuer and BANK revisions. Annual benefit treatment requires filing and provisional-income inputs. | SSA must publish complete claimant/worker awards or nonpayment records and coordination. Pension sponsor must publish elected schedule, death/survivor and prior paid history, funding, withholding and basis events. BANK signer and annual federal and residence-specific authority are separate. PIA inference, unproved spouse/survivor combinations and custom pension formulas remain gated. |
| A2 workplace and HSA · DET-017, INV-025, TAX-015 | `workplaceCashSource` admits the A2 employer addition and a supported single signed payroll allocation. Existing authored 401(k)/HSA uses contribution policies and canonical payroll. TSP, 403(b), governmental 457(b), SEP and SIMPLE use distinct family and bucket checks. Ordinary `lifecycle.test.ts` verifies $151.28 restricted and $171.10 net worth. Ordinary `mixedLifecycle.test.ts` exercises TSP in a mixed household. Lifecycle `workplace.test.ts` supplies family, payroll, revision and capacity component evidence. | Employer, plan/custodian, applicable BANK and annual usage/law sources must cover participant, plan, compensation, employee/employer type and bucket. Signed workplace paycheck and generic salary cannot both own an occurrence. The ordinary mixed fixture covers a TSP addition, with additional family evidence at the component boundary. Mixed paycheck allocations outside the published contract, nongovernmental 457, SARSEP and special catch-up or self-employed plan provisions remain gated. |
| A3 IRA, conversion and rollovers · DET-018, INV-026, TAX-015 | `iraContributionSource`, `iraConversionSource` and `iraCloseoutSource` lead to separate owned cash operations and tax evidence. Ordinary `lifecycle.test.ts` checks a $23.18 regular contribution and $0 statement income from conversion. Ordinary `mixedLifecycle.test.ts` checks worker IRA usage independently of the retiree's $350.01 529-to-Roth usage. Lifecycle `conversion.test.ts` and `iraCloseout.test.ts` add literal basis, deductible portion, year-end inventory, distinct-year/cutoff and filing revision evidence. Phase 1 keeps a 2027 opening out of the 2026 custody inventory and preserves the closed zero IRA requirement. The existing authored domain route compiles bounded conversion, direct/split rollover and paired indirect legs subject to its explicit authored constraints. | Need source custody, separate regular contribution BANK debit, beneficiary/destination trustee, compensation and annual use, full eligible Traditional/SEP/SIMPLE December 31 balances including closed/zero and independent Form 8606 chain. One annual closeout selection per run is the current normal contract. Legacy inline IRA cash attachment applies in optimized fixture scope and is omitted by the historical non-mixed frozen path. It has no ordinary posting contract. Actual separate after-tax lot release and applicable mega-backdoor or Roth vintage/ordering/recapture remain gated. |
| A4 retirement cash · DET-017, TAX-015, #350 | `retirementCashSource` reaches the one-occurrence liquid distribution writer. Phase 1 includes the named second member in household source coverage after canonical account validation. New Ordinary `lifecycle.test.ts` checks $502.37 IRA, $677.82 BANK, $19.81 federal credit, $497.63 gross and no RMD allocation, compares frozen state/journal with cold replay, and refuses wrong owner/run/cutoff and the final projected worker result after custodian revocation. Ordinary `retirementOpening.test.ts` protects ownership of transfer and investment instructions. | Actual authorized distribution needs qualified liquid cash, independent custodian and BANK evidence, net and remittance. Early-distribution/additional tax and state law require separate evidence. Cash-only admission gives no liquidation or holdings authority. A single current original is the ordinary frontier. A history observer or hypothetical future withdrawal confers zero actual RMD credit. |
| B1 fixed auto/student, cards and HELOC · DET-019 | The compiler binds exact lender/issuer and BANK addresses, canonical liability, legal owner and scenario. VS4 fixed required-before-extra service and the separately qualified card/HELOC writers feed canonical balances, expenses, claims and cash. Ordinary `combined.test.ts` preserves January after February's one-cent lender change. Combined `debt.test.ts` and `requiredExtra.test.ts` cover expense separate from service, insufficient funds and schedule order. | Need real issuer/lender originals, dated contract/index/phase, allocation and independently permitted BANK. Specialized IDR/forgiveness, promotions and unsupported caps/capitalizations are gated. The legacy `d2-heloc-servicing/v1` attachment uses cumulative original history. Combined `legacyHeloc.test.ts` deliberately shows optimized $489 BANK/$990 debt versus unchanged $500/$1,000 in the non-mixed frozen path. Ordinary qualified HELOC uses the separate B1 references and replay contract. |
| B2 TIPS / Series EE · DET-021, INV-027, TAX-015 | `fixedIncomeSources` binds canonical holdings and wrapper. Coupon, inflation-linked principal, noncash basis/OID movement, EE accrued and previously recognized interest, maturity and redemption use the Treasury participant, applicable BANK and tax observation. Ordinary `combined.test.ts` and `mixedLifecycle.test.ts` cover selected integration. Combined `maturity.test.ts` and `benefitsTreasury.test.ts` check floor, coupon and contention, including $243.40 EE proceeds and $2.41 prior recognition excluded. | Treasury terms/CPI ratio and custody lot/previous election history must cover each period, with BANK and dated tax and residence facts for the admitted wrapper. Specialty vintage, disposition, education exemption and unknown future data stay gated. |
| B3 529 · DET-022, INV-028, TAX-015 | `educationCashSource` and `educationRothSource` qualify original plan/usage and expenses or exact beneficiary Roth routing. One plan balance, proportional earnings/basis, eligible tuition claim settlement and IRA capacity are distinct. Ordinary `lifecycle.test.ts` checks BANK $151.04, 529 $448.96 and Roth $450.03. Ordinary `mixedLifecycle.test.ts` checks $101.03 nonqualified gross, $80.83 basis and $20.20 federal earnings. Lifecycle `education.test.ts` supplies joint capacity/basis negatives. | Plan and trustee, lot histories, education institution/payment, exclusive expense/use and state recapture and federal additional-tax authority remain separate. Plan-to-plan/beneficiary changes have a pure evaluator and no normal canonical lot transition writer. Require sending and receiving trustee instructions and independently verified post-transfer continuity/aging law before admission. Ordinary `comparison.test.ts` verifies the explicit unsupported boundary. |
| C1 health premiums · DET-020, INS-013 | `fsaCashSource` can carry complete `SelectedHealthPremiumInventory`. The health compiler binds effective coverage, canonical policy and salary, and distinct gross/member/employer share and exclusive payroll/BANK route. Ordinary `mixedCombined.test.ts`, Combined `combinedPremium.test.ts` and `payroll.test.ts` check literal postings, recurring expense exclusivity, and rejection of an otherwise balanced one-cent altered payroll candidate. | Insurer/employer coverage and payroll originals, eligibility, verified wage-base law and BANK debit or payroll remittance. No deduction inferred from after-tax premium, no generic expense standing in for a health contract, and no ambiguous overlapping coverage. |
| C2 Medicare and IRMAA · DET-020, INS-013, TAX-015 | `medicareMonths` resolves a complete registered run inventory and compact descriptors. SSA-deducted and BANK-paid events share obligation identity and durable due history; no-election and elected zero are explicit. Ordinary `medicare.test.ts` checks $1,000.01 gross, $77.29 deduction, $922.72 deposit, $1,420.75 total cash, $44.13 payable against $44.12 BANK, and terminal no-election withdrawal around the last callback. | Medicare/SSA, trustworthy CMS premium-year/filing-status rules, the applicable MAGI lookback or approved determination, and BANK for direct debits. Unsupported plan overlap, missing no-election inventory and unpublished comparison scenario fail closed. Explicitly claimed IRMAA is distinct from the evidence needed to recalculate it. |
| C3 health FSA · DET-020, INS-013, TAX-015 | Qualified household FSA source inventory drives restricted entitlement, employee/employer payroll, BANK-paid expense, qualified reimbursement, year-end carryover or forfeiture. Ordinary `mixedCombined.test.ts` and `mixedLifecycle.test.ts` exercise normal selection and worker with $228.38 restricted remaining. Combined `health.test.ts`, `combinedPremium.test.ts` and `replayWorker.test.ts` cover paid expense, no election, invalid rule and replay. | Need plan/election and eligibility owners, complete plan-year payroll, signed employer funding, expense, BANK, reimbursement and closeout history. Federal plan-year cap, employer-selected carryover or grace/forfeiture and plan eligibility are distinct. FSA entitlement adds no household liquid cash or net worth. |
| Shared annual tax · TAX-015 | Phase 1 rejects a compiled final settlement one millisecond before annual close while allowing the independently specified one-cent estimated payment. `compileHouseholdTax` selects dated catalog rows and annual filing facts; `participant.ts` consumes committed withholding and jurisdiction-specific economics. Actual liability and cash settlement need separate eligibility, base, funding and settlement timing. | The catalog is limited; observations, receipts and withholding can remain valid while affected after-tax outputs are incomplete. Rules projected explicitly as assumptions carry modeled provenance. Do not copy a member's tax facts into a different person, filing unit, account class or year. |

## Effective-year authority checked

- **Federal income and benefit tax.** The compiled federal catalog installs
  2024 and 2026 ordinary/preferential, employee payroll and NIIT rules with
  scope limits. Its 2026 base deduction requires affirmative eligibility.
  Do not substitute another year for 2025 or use nominal projection as enacted
  2027 law. 2026 state support is versioned and partial by jurisdiction and base,
  and local Philadelphia is limited to its explicit July 2026–June 2027
  interval. New York/NYC, California and Colorado have 2026 gaps in the
  installed catalog. SSA provisional income and pension investment-in-contract
  treatment still depend on household and payment evidence.
  [Catalog](../../../src/rules/tax/lawCatalog.ts) · [IRS Rev. Proc. 2025-32](https://www.irs.gov/pub/irs-drop/rp-25-32.pdf) · [SSA tax treatment, IRS Pub. 915](https://www.irs.gov/publications/p915) · [Pensions, IRS Pub. 575](https://www.irs.gov/publications/p575)
- **Retirement contribution limits and forms.** 2026 IRA regular ceiling
  $7,500 and ordinary employee deferral ceiling $24,500 agree with the D1
  authored catalog. A2 separately requires plan-specific SIMPLE/SEP,
  457(b), TSP and compensation and annual-use evidence. The public HSA
  2026 self/family limits are $4,400/$8,750. Neither establishes an employer
  election or actual payroll. The 2026 Form 8606 instructions require
  per-person aggregation, December 31 values and outstanding rollovers, with
  Roth SEP/SIMPLE and early distribution treated separately. Current ordinary
  selected cash and closeout coverage remains narrower than those instructions.
  [IRS Notice 2025-67](https://www.irs.gov/pub/irs-drop/n-25-67.pdf) · [IRS Rev. Proc. 2025-19](https://www.irs.gov/pub/irs-drop/rp-25-19.pdf) · [2026 Form 8606 instructions](https://www.irs.gov/instructions/i8606)
- **529 and fixed income.** IRS Pub. 970 distinguishes qualified expense
  adjustments, direct same-beneficiary trustee routing and date/annual limits.
  Federal publication alone cannot establish state recapture or adjudicate
  aging after beneficiary/plan changes. Treasury CPI/index and issue-specific
  terms and IRS investment-income rules must match the actual lot and year.
  [IRS Pub. 970](https://www.irs.gov/publications/p970) · [IRS Pub. 550](https://www.irs.gov/publications/p550) · [Treasury TIPS](https://treasurydirect.gov/marketable-securities/tips/) · [Treasury Series EE](https://treasurydirect.gov/savings-bonds/ee-bonds/)
- **Medicare and health FSA.** Medicare's current costs and IRMAA inputs
  do not establish an individual election, prior filing or authorized payer.
  The IRS 2026 employee salary-reduction ceiling is $3,400 and up to $680
  may carry if the applicable plan permits it. The compiler requires
  independently sourced effective coverage and plan-year evidence, even where
  a statutory ceiling is published.
  [Medicare costs](https://www.medicare.gov/basics/costs/medicare-costs) · [IRS 2026 inflation adjustments](https://www.irs.gov/newsroom/irs-releases-tax-inflation-adjustments-for-tax-year-2026-including-amendments-from-the-one-big-beautiful-bill)

## #350 and remaining review

Actual recurring funded RMD is **EXTERNAL_AUTHORITY_BLOCKED / NO-GO**. The run-bound compiler and ordinary worker retain typed source or capability diagnostics.
Require a genuine custodian covering complete active since-commencement
history, revisions/tombstones and scoped account-year usage, plus a publisher
revision guarantee over the selected **canonical financial commit**,
independently signed BANK funding and effective account/legal/tax rules.
The history frontier qualifies observations only. An unchanged February point
read cannot prove a January original is still valid. Keep any hypothetical
withdrawal on the model-generated planning side; an actual RMD satisfaction
entry requires a different authority. ADR-022 remains Proposed.
Ordinary `retirementHistory.test.ts` distinguishes missing publisher, missing
fence, changed source, wrong owner and the guard-observed but unsupported route.
[Original #350](https://github.com/bensmullen/personal-finance-app/issues/350) · [IRS RMD FAQs](https://www.irs.gov/retirement-plans/retirement-plan-and-ira-required-minimum-distributions-faqs)

Independent review should trace the new two-member withdrawal through the
canonical opening, claim/journal and exact tax credit, and validate the annual
tax close guard and unsupported legacy routes against the selected CI.
Existing tests keep literal wrong owner/run/cutoff, missing and revoked
original, zero/no-election, a one-cent shortfall/change, failed atomic commit
and a valid prior prefix. Ordinary `medicare.test.ts` and Combined
`growth.test.ts` retain the 1/12/24 period protections. The 12→24 bound is
2.5× over protected reads, returned/immutable bytes, journal/claims, retained
archive and worker sizes. The legacy HELOC suite separately counts intrinsic
cumulative issuer books. Metrics concern the measured test traffic and
serialized graphs. Authentic institution traffic and browser structured-clone
timing are outside that measured evidence.

## Frontend #489 contract after independent backend acceptance

Save durable canonical model inputs and the optional publisher/run address.
Keep the chosen as-of, cutoff, horizon and scenario visible. Save/Load and
comparison must preserve identities and retire stale results. A source selector
looks up a trusted installed publisher. Backup and messages carry portable
inputs and references; selection and actual issuer evidence are separately
requalified in the worker. Display observed versus modeled provenance and
typed incomplete, unsupported, stale, and error states. Use
[`HouseholdForecastPoint`](../../../src/application/householdProjection.ts)
and [monthly money](../../../src/application/monthlyMoney.ts) for measured
amounts with currency, dated diagnostics, trace IDs and claim/settlement
details. Withhold affected detail when evidence fails.

| Family | Durable authoring and operation | Read model and negative to expose |
| --- | --- | --- |
| A1 | Person/worker, claim/election and quote basis/effective dates; pension sponsor, election and beneficiary; publish addresses and separate authored assumptions. | Benefit rows gross, withheld, net BANK, Medicare deduction, valid/suspended periods. Revoked award, survivor or missing pension history stays visible as unavailable. |
| A2 | Owned account family, sponsor, compensation/year, employee/employer bucket, payroll funding and annual use. | Workplace deposits, restricted accounts, statutory bucket/plan usage and missing law; missing employer original, unsupported or duplicate paycheck selection. |
| A3 | Funded regular IRA instruction, separate conversion/rollover legs, named owners and receiving account, annual filing/custody evidence. | IRA contribution, conversion, rollover and closeout readouts with gross/basis/character, shared capacity and distinct vintage. Wrong owner, duplicate use, unclosed year and unavailable mega or legacy branch. |
| A4 | Owner, retirement source, liquid account, gross/date, household BANK and withholding remittance; separately label hypothetical planning. | Monthly distributions and allocations, gross/withholding/net, year-specific incomplete tax and no RMD satisfaction. Show source unavailable after revocation and recurring RMD NO-GO. |
| B1 | Lender/issuer, fixed contract or statement/reset history, source BANK, required/extra instructions and explicit priority. | Principal, interest, payments, outstanding and unfunded claims, expenses counted once. Explain one-cent shortage, missing quote/index, unsupported legacy HELOC. |
| B2 | Wrapper account, issue/vintage and lot, index/schedule and named settlement account. | Coupon cash, indexed principal/basis, redemption and distinct tax facts. Missing index/vintage or unsupported disposition means partial/unavailable evidence. |
| B3 | Plan owner/beneficiary, held plan lot and funded basis, qualified expense or nonqualified request, named trustee and Roth account. | Education movements and basis/earnings/IRA room, existing tuition claim settlement, state/additional tax incomplete and plan-transfer unsupported. |
| C1 | Dated policy/covered members, employee/employer amounts, payer, exclusive pretax payroll or aftertax BANK and signed allocation. | Premiums and net payroll/withholding/claims, no duplicated expense, unsupported overlap or missing wage base. |
| C2 | Member-month Parts and surcharges, applicable lookback/appeal, exclusive SSA or BANK route, explicit no election or elected zero. | Gross benefit, decline or deduction and BANK settlement/outstanding obligation. Do not collapse zero into absence. Wrong month/cutoff, unmatched comparison and withdrawn inventory remain diagnosable. |
| C3 | Plan-year election and payroll, eligibility, incurred and paid expense, receipt/claim, reimbursement account, closeout rule. | Restricted entitlement, contribution/employer credit, reimbursement, carryover or forfeiture separate from cash. Missing source, ineligible or duplicate expense and unsupported grace/coordination require typed gaps. |

#489 waits for accepted backend software on merged main. #120 remains paused.
Neither the candidate software nor GitHub checks establish final D2/R5 readiness.
