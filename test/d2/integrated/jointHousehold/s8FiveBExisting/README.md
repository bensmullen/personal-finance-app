# S8-5B evidence on merged capabilities

This directory is scoped to #470. The baseline for the source audit is
`647c320527433ab764d42e9139a05533beb29ed6`.

## Financial evidence

The Cedar household contains two members, a joint BANK, a separately titled
member BANK and an SSA destination. Source books are authored before execution.
The reserve, taxable lots, restricted plan and debts have distinct owners,
identities and effective dates. The fixtures use exact USD cents and synthetic
tax and issuer terms. #331 supplies the earlier integration baseline. #426,
#439, #453 and #460 supply the merged producer and consumer interfaces. #148
retains C1–C3 delivery coordination. The controlled oracles are PFA-DET-016,
019, 020, 021 and 023, PFA-TAX-015, §5.11 S1–S8 and ADR-023.

| Evidence | Actual boundary exercised | Literal checks |
| --- | --- | --- |
| `benefitsTreasury.test.ts` | Explicit A1 and B2 selection through the application compiler, actual detail and summary, independent reference, synthetic annual tax owner | $1,277.81 SSA gross, $91.37 Medicare, $28.14 withheld and $1,158.30 BANK. Pension $739.47 gross, $37.16 withheld and $702.31 BANK. TIPS $56 noncash indexation and $10.56 coupon. EE $243.40 redemption of $240.99 basis. The $1,300 due-period bill requires the actual redemption, and an earlier bill cannot draw on the later proceeds. The separate synthetic annual law accrues $103.21 federal tax and applies $65.30 of actual withholding. |
| `maturity.test.ts` and EE branches | Treasury original qualifier, canonical lot writer and tax-character bridge | Negative $157.50 TIPS indexation, $9.43 coupon, $1,000 floor redemption and explicit incomplete floor tax. EE redemption and current-accrual elections, noncash accrual, missing law, a one-cent quote difference, and duplicate maturity. |
| `debt.test.ts` and `requiredExtra.test.ts` | Production B1 compiler and issuer/BANK writers, plus the fixed-lender extra-principal route | Separate borrowers and accounts, $71.23 purchase, $11.15 linked refund, $3.04 interest, $22.05 actual card settlement against $30 due, $60.05 HELOC draw, $101.41 student installments, and $100 required before $0.37 extra. A BANK withdrawal, later cash, and a one-cent lender change preserve the appropriate posted prefix. |
| `payroll.test.ts` | Signed employer, Section 125 and FSA original providers, canonical payroll and annual tax participants, reference and summary | $983.27 gross, $116.98 elected premium with $158.02 employer subsidy, $33.81 FSA salary reduction, $71.19 withholding. The composed deposit is $761.29. Separate zero, missing wage law and balanced one-cent false-final cases preserve the relevant cash and funding boundaries. |
| `health.test.ts` | Selected C3 application cash route, independent plan, invoice and BANK, reference, summary, selected worker and archive | The elected-case oracles specify a $23.07 restricted employer grant, $83.28 medical payment and $70.19 reimbursement credited against expense. The closeout cohort authors a fully reimbursed $70.19 expense and an expected $228.38 forfeiture. The premature-publication case retains January's $1,040.22 joint BANK balance and rejects February's deposit. The repaired cases await exact-head CI. |
| `premiums.test.ts` | Explicit standalone Medicare and C1 after-tax attachments beside a sourced SSA payment, real scheduler and warm replay | Zero-net SSA still recognizes the $91.37 deduction. The other member's $41.23 BANK Medicare payment and the $37.83 after-tax health premium use distinct claims. Settlement consumes cash without recognizing expense again. |
| `retirementCash.test.ts` | Readiness of the opt-in, cash-only IRA adapter | Optimized execution moves $131.27 between owned accounts without adding statement income or household net worth. The frozen reference leaves the transfer unselected. Retirement tax and RMD satisfaction remain incomplete. |
| `replayWorker.test.ts` | Production worker message handler in fresh child processes, independently installed synthetic publishers | Baseline benefits, Treasury and debt results. Transported selected-month evidence for A1/B2. The C3 repair covers both January and February selection. Unregistered originals, stale BANK permission in warm/cold archive, and EE or clinic withdrawal during the projected callback. |
| `growth.test.ts` and `legacyHeloc.test.ts` | Bounded 1/12/24 pension application/worker archive and separate legacy HELOC writer/archive | Count source calls, immutable books and bytes, envelopes, retained claims/identities/journal proofs, worker structured-clone size proxy and portable bytes. Measure issuer history rows actually touched separately from the 0/66/276 intrinsic rows in the independently authored legacy books. Verify historical windows and terminal state. |

The common source fixture has several compatible cohorts. The B1 historical
compiler excludes benefits, modeled operations and selected health. The
retrospective C3 cash cohort supplies a cash-only request.
`combined.test.ts` uses the dated opening on an explicitly selected
A1/B1/B2/C3 request. It asserts January and February household BANK totals of
$2,453.18 and $3,102.22, the February $70.19 reimbursement against the
$83.28 January payment, the remaining $228.38 restricted balance, and
separate BANK, claim, lot and debt effects. The test exercises both evaluators,
summary, warm and cold archive, and an independent child process for the
baseline and February monthly result.
The signed payroll and standalone premium tests attach their independent
sources at the production kernel boundary. The latter has a warm replay
witness, and its test-only overlay has no application model-basis export.
The worker cohort uses explicit request selection and independent registration,
including cases where the response carries a capability limitation.

The growth assertions measure bounded representative work. The returned
publisher envelopes include repeated immutable evidence and do not measure CPU
time. The legacy HELOC meter separately counts history bytes touched by the
consumer. Full multi-family recurring stress and application growth under a
normal C2 session remain engineering-validation work. GitHub CI and independent
financial review own executable results.

## Reference readiness for #149

The exact-head CI results at `03ccb99ae32087c7629757c21055b44240b4d52b`
exposed two opt-in callback selections outside the non-mixed reference
contract. The patched tests keep the optimized financial oracles and check
the reference state and journal at the same opening and horizon.

| Route | Source and dispatch evidence | Exact readiness result |
| --- | --- | --- |
| Opt-in IRA CASH | `retirementCash/index.ts:166–176, 320–341, 535–557` admits a v1 inline cash-only attachment. The #470 fixture supplies inline cash and approval terms with no funded RMD or raw original allocation source. The ordinary forecast compiler has no corresponding attachment. `referenceHouseholdExecution.ts:485–506, 586–604` restricts non-mixed preparation to selected B1, health, benefit and tax owners, excluding this retirement callback. | Optimized IRA $1,000 → $868.73 and member BANK $42.06 → $173.33 with one transaction and incomplete retirement tax and RMD coverage. The reference agrees with the no-attachment run in canonical state, leaving IRA $1,000 and member BANK $42.06 with no transfer or allocation. #469 and final #149 must establish supported physical A4 selection through independent reference, archive and ordinary worker release. |
| Legacy HELOC servicing | `helocServicing/index.ts:19–23, 211–255, 267–273` attaches the legacy source-ID participant. It derives the interest and settlement journals from issuer and BANK originals and uses the canonical D2 writers. Its registered callback owner is excluded by the same non-mixed reference filter. The merged #426 compiler instead selects `createConsumerHelocDrawParticipant` in `src/application/householdProjection.ts:258–267`, which dispatches `prepareConsumerHelocService` in `b1Shared/helocDraw.ts:132–137`. `test/d2/integrated/b1Shared/helocCompact.test.ts:228–241` independently checks the compiled route's exact reference journal and state. | One legacy issuer/BANK pair posts $11.00 service from $500.00 and $1.00 expense, reducing $1,000.00 principal to $990.00 and retaining a settlement receipt. The non-mixed reference leaves BANK $500.00 and principal $1,000.00 with zero journals and receipts. Legacy optimized detail, summary and cold terminal replay remain covered. Final #149 must resolve independent-reference coverage for any combined route that still consumes this legacy attachment. |

The paired results establish reference selection limits for these fixtures.
The accepted shared B1 route retains its existing positive reference checks.
A2/A3, the supported physical A4 floor, 529-to-Roth B3, the separate #350
publisher gate and #120 UAT remain open dependencies of final S8-5B.

## C2 session readiness

| Boundary | Reproducible source location at the audit baseline | Result |
| --- | --- | --- |
| Ordinary setup | `ui/PersonalFinanceApp.tsx:1104–1124`, the `setHouseholdExecution` callback for forecast setup | The session stores dated settings, cash and investment owners, profiles, retirement bindings and optional contention policy. It supplies no `benefitSources.mixedMedicare`. |
| Request producer | `ui/forecast/useInteractiveForecast.ts:60–76`, `effectiveConfiguration` and the baseline submission | The hook combines that configuration with session settings, calls `createHouseholdForecastRequest`, and forwards the resulting request. Neither the descriptor inventory nor a route-scope reference is constructed here. |
| Compiler and selection | `src/application/householdProjection.ts:146–148, 315–335`, `createHouseholdForecastRequest` and `forecastExecutable` | Explicit `benefitSources` passes through to the compiler. `createMixedMedicareRouteParticipant` is reached only for an explicit `mixedMedicare` selection. |
| Opt-in cold worker | `test/d2/integrated/medicareRoutes/mixedPortableWorker.ts:22–74, 103–120` | A separate test process authors originals, installs the publishers and publishes the run's month inventory before restoring the transported evidence. This is an opt-in composition test. |

`medicareReadiness.test.ts` installs a matching source inventory and compares
the ordinary request configuration with a request carrying the explicit
descriptor. The unselected request hits the existing multi-member capability
gate. The explicit request reaches compiler participant selection.

Ordinary C2 selection, worker execution and final release remain **UNPROVEN /
MISSING PRODUCTION INTEGRATION**. Final #149 must supply the normal descriptor
and source composition, bind the real worker's final release and retain the
mixed-route cases in final S8-5B. #120 owns uncoached normal-session UAT.
The other merged source APIs can be tested with an explicit caller selection
at the production application/worker boundary. Such a test establishes only
the entry point and release it actually invokes.

## CI repair after run 51619631275

At `b8a2e9e7e5540f71b8505bba9093dc076ef86c3d`, the verification plan,
typecheck and shards 1, 2, 3, 5 and 6 passed. Shard 4 failed the two elected
health horizons and both selected-month worker cases. Reviewer artifact
`17782617234` reported `Evidence predates its source as-of`. The February
settlement qualifier received January 2025 publication stamps for a December
2025 employer grant.

The Cedar cash publisher now authors distinct publication records for the
plan, covered member, plan limit, medical receipt, BANK destination,
adjudication, reimbursement approval and complete history. It stamps the
original employer grant with its December publication and availability
instants. Opening, payment, deposit and closeout keep their actual economic
dates. The negative pins a grant history stamp one day before its unchanged
as-of and checks the retained January journal, restricted balance and BANK
prefix. Fresh-worker selection checks both month indexes and rejects clinic
withdrawal during the final projected callback.

The audited local verifier returned SKIP for `health.test.ts` because Node 22
was unavailable. No local tests ran. The new head requires independent CI.

Both elected health cohorts author New York and NYC residence and annual
married-joint filing. The verified 2026 federal catalog requires the
`federal_base_deduction_only` fact and excludes uncovered senior and other
deductions. One Cedar member was born in 1957. The fixture does not establish
that eligibility, and the controlled catalog explicitly lacks final 2026 New
York and NYC liability law. Its federal rules also end before the 2027 closeout.
See `src/rules/tax/lawCatalog.ts:147–186` and
`src/simulation/tax/participant.ts:417–461`. There is no supported exact
full-horizon annual law for these original facts in that catalog.

`PFA-TAX-009` marks tax-affected outputs incomplete. The cash reimbursement
writer separately emits `FSA_PAYROLL_TAX_INCOMPLETE` without inferring a wage
base or deduction. The cash and net-worth results retain tax-affected incomplete flags.
In the partial reimbursement cohort, $13.09 of unreimbursed expense separately
keeps FSA cash coverage incomplete. The fully reimbursed closeout cohort
expects complete FSA cash coverage with tax-affected outputs still incomplete.

## Pension source-byte blocker for final #149

`growth.test.ts` asserts the existing 2.5× limit for both `returnedBytes`
and `immutableBytesRead`, per pension publisher role across baseline, cold archive
restore and warm reobservation. The 1/12/24 cash oracles and journal, archive
and worker transport bounds remain in the same test. A failure reports the
12-month and 24-month measurements for each affected role and phase.

The production observer at
`src/simulation/d2/retirement/benefits/pensionOriginalBinding/household.ts:71–88`
asks all four publishers for the complete run-horizon inventories before it
checks the existing capture. Period preparation calls `readSelection` again
at lines 167–176 and 219–225. Each positive BANK posting goes through the
registered original authority at lines 54–64 and 259–265, which calls the
same full-book observer. The BANK confirmations and unpaid installment
history each carry one row per month. A full book returned for each monthly
preparation or posting therefore has quadratic total source-byte growth even
when the admitted book and its digest are reused.

Run `51637870703` at `35c8e582205e6464ee470b9387c30a2ff626cea4`
completed with unit shards 1 and 4 failing. Verification plan, typecheck and
unit shards 2, 3, 5 and 6 passed. Artifact `17789577304` records all twelve
growth failures across both byte metrics and both publishers in baseline,
cold and warm paths. The baseline measurements are below.
The fresh February worker case withdraws the pension history publisher during
the projected notification and checks that the final result contains no detail.

| Baseline publisher and metric | 12 months | 24 months | Growth |
| --- | ---: | ---: | ---: |
| BANK `returnedBytes` | 2,253,039 | 8,280,363 | 3.675× |
| BANK `immutableBytesRead` | 2,163,504 | 8,107,008 | 3.748× |
| History `returnedBytes` | 702,039 | 2,260,167 | 3.219× |
| History `immutableBytesRead` | 611,658 | 2,085,174 | 3.410× |

`PENSION_SOURCE_BOOK_AMPLIFICATION` requires a production contract change.
`pensionOriginalBinding/types.ts` queries by role, entitlement and full run
scope. It provides no occurrence, segment or frontier query. `observeBook`
requires exactly one original in each returned inventory and rechecks the
run-wide pins against fresh replies. `pensionOriginalBinding/index.ts:117–168`
requires full-horizon publication coverage, reconciles every required earlier
installment from commencement and qualifies payments from the supplied BANK
confirmations. A segment cannot carry that meaning under the existing API.

Under #149, the pension production writer needs to version the
`pensionOriginalBinding/types.ts` publisher contract and change the binder in
`index.ts` and `household.ts` to consume it. BANK must offer independently
authenticated, versioned per-occurrence confirmations. History must offer
versioned, bounded installment ranges with a publisher-owned frontier proving
complete coverage from commencement through the selected cutoff, including
no-payment periods, competing originals, revisions and withdrawals. The
frontier must bind each occurrence or range to its publisher, entitlement,
member, version, date interval and full run observation scope. Distinct
originals and economic occurrence identities remain addressable in replay.

At initial admission, reconcile the complete chronological inventory once.
At canonical posting, independently read the addressed occurrence and current
frontiers before and after staging where required. At each outward release,
observe fresh publisher frontiers that bind the complete committed history,
including terminal-only occurrences. A changed frontier requires bounded
authenticated reconciliation or a fail-closed result. A missing, late,
amended or withdrawn original or a changed last installment must invalidate
the affected candidate or outward evidence when observed at its publisher.
Retain the actual gross/net/withholding, ownership, tax, claims and idempotency
identities through optimized/reference execution, warm and cold replay and
worker release. Verify both total source-byte metrics against the existing
2.5× limit using actual publisher replies. The contract requires production
publisher and consumer changes even if an in-process test can reuse one
immutable object. Final observation follows ADR-023's separate publisher
observations at their respective read instants.

## Combined FSA and Treasury admission blocker for #149

Shard 1 artifact `17789508355` from the same run records
`FSA_CASH_RUN_SCOPE_INVALID` for direct and fresh-worker combined admission.
The Cedar FSA publisher binds both inventory and frontier replies to the
original household, two-member roster, full authored model and exact run
scope. The source qualification test checks the coordinates on the forecast
request, qualifies that exact inventory, and rejects the same source address
on an unrelated run.

Both `compileHouseholdKernelForRun` and the baseline worker first qualify
FSA against the full model in `src/application/householdProjection.ts:849–850,
1253–1257`. The shared compiler then removes the selected TIPS and EE
Investments from its legacy-domain view
(`src/application/compiler/householdProjection.ts:344–348`). The unmodified
FSA binding reaches `hasDomainMechanics`, which calls
`selectedHealthPolicyOwnership` on that filtered model
(`src/application/compiler/domainMechanics.ts:39–43`). The ownership lookup
checks the complete model fingerprint
(`src/application/compiler/healthSources.ts:245–249`) and rejects the different
view before any writer posts. Reissuing the inventory for the filtered view
would fail the earlier full-model qualification. Removing the Treasury
selection also changes the dated opening route. The ordinary liability
compiler rejects the resulting retrospective balances, and B1 historical
mode rejects selected FSA.

The production owner needs to carry full-model-validated health policy
ownership into the legacy-domain view while preserving B2's exclusive
ownership of selected lots. The same compiler is used during cold model
requalification (`src/application/householdProjection.ts:407–411`). The worker
reobserves admitted sources on both sides of the projected callback and before
releasing monthly detail (`ui/forecast/execute.ts:68–82,179–186`). The full
combined financial test retains its literal BANK, liability, position and
settlement oracles. Replay and the two fresh-worker months are independently
runnable and still require an admitted full baseline. After production repair,
the replay test checks that later FSA inventory withdrawal invalidates warm and
cold access. The separate health and pension cohort retains its fresh-worker
withdrawal evidence.

## #470 continuation evidence

The current-accrual EE case asserts a balanced $243.40 BANK debit to the
receiving account against the retired asset, a settled $243.40 receipt right,
zero closing quantity and basis, and $2.41 of interest carried as previously
recognized. Under the same synthetic federal rule, current-accrual redemption
accrues $102.85 and applies $65.30 in withholding, leaving $37.55. The
redemption-election case accrues $103.21. Canonical optimized/reference
execution, the cold archive and fresh-worker selected evidence have distinct
assertions. The worker has a second case for withholding the receipt when the
EE issuer withdraws during the projected notification.

The independent no-election publisher attests both members, the model and
the run/cutoff with empty cash and restricted event inventories. The case
checks zero FSA entitlement, cash and claims, authenticated warm and cold
replay, a fresh baseline and a cold selected February result. A withdrawal
after admission invalidates both replay paths. A withdrawal during fresh
monthly worker progress produces an error with no financial detail, while
withdrawal before baseline yields an unavailable forecast.

| Original acceptance | Checkpoint disposition |
| --- | --- |
| 1–2 | The composed case and separate source cohorts assert actual postings with synthetic literal cents. Signed payroll, standalone premiums and required-before-extra remain separate supported routes. Unified ordinary authoring and a single worker route covering all of these remain open. |
| 3 | Existing scarcity, order, one-cent rollback and source negatives remain, with new no-election and current-accrual release cases. |
| 4 | Selected paths assert independent reference, cold/warm replay and worker outcomes. Ordinary C2 selection, physical A4 from #469 and the legacy HELOC reference gap remain open. |
| 5 | The 1/12/24 pension and separate legacy HELOC measurements remain. Pension BANK/history proportionality is blocked by the production source contract above. |
| 6–7 | The change is scoped to this test subtree on draft PR #473. The bounded verifier returned SKIP because Node 22 was unavailable. Exact-head CI and financial review are pending. |

Unsupported tax law, recurring RMD issuer #350 and #120 UAT remain separate
gates. The pension byte assertions and full original histories remain part of
the draft's acceptance evidence.
