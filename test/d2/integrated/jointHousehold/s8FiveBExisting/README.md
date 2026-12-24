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
| `health.test.ts` | Selected C3 application cash route, independent plan, invoice and BANK, reference, summary, selected worker and archive | The elected-case oracles specify a $23.07 restricted employer grant, $83.28 medical payment and $70.19 reimbursement credited against expense. The closeout cohort authors a fully reimbursed $70.19 expense and an expected $228.38 forfeiture. The elected cases failed their horizon checks at `da2aeeff`; see the WIP checkpoint below. |
| `premiums.test.ts` | Explicit standalone Medicare and C1 after-tax attachments beside a sourced SSA payment, real scheduler and warm replay | Zero-net SSA still recognizes the $91.37 deduction. The other member's $41.23 BANK Medicare payment and the $37.83 after-tax health premium use distinct claims. Settlement consumes cash without recognizing expense again. |
| `retirementCash.test.ts` | Readiness of the opt-in, cash-only IRA adapter | Optimized execution moves $131.27 between owned accounts without adding statement income or household net worth. The frozen reference leaves the transfer unselected. Retirement tax and RMD satisfaction remain incomplete. |
| `replayWorker.test.ts` | Production worker message handler in fresh child processes, independently installed synthetic publishers | Baseline benefits, Treasury and debt results. Transported selected-month evidence for A1/B2. The C3 cases failed before child submission at `da2aeeff`. Unregistered originals, stale BANK permission in warm/cold archive, and EE withdrawal during the actual projected callback. |
| `growth.test.ts` and `legacyHeloc.test.ts` | Bounded 1/12/24 pension application/worker archive and separate legacy HELOC writer/archive | Count source calls, immutable books and bytes, envelopes, retained claims/identities/journal proofs, worker structured-clone size proxy and portable bytes. Measure issuer history rows actually touched separately from the 0/66/276 intrinsic rows in the independently authored legacy books. Verify historical windows and terminal state. |

The common source fixture has several compatible cohorts. The B1 historical
compiler excludes benefits, modeled operations and selected health, while the
selected C3 historical cash cohort is cash-only. The ordinary compiler can
compose explicitly addressed B1, A1 and B2 sources with an authored opening.
The signed payroll and standalone premium tests attach their independent
sources at the production kernel boundary. The latter has a warm replay
witness, and its test-only overlay has no application model-basis export.
The worker cohort uses explicit request selection and independent registration,
including cases where the response carries a capability limitation.

The growth assertions measure bounded representative work. The returned
publisher envelopes include repeated immutable evidence and do not measure CPU
time. The legacy HELOC meter separately counts history bytes touched by the
consumer. Full multi-family recurring stress and application growth under a
normal C2 session remain engineering-validation work. Local verification was
attempted with the audited launcher and returned SKIP because Node 22 was
unavailable. GitHub CI and independent financial review own executable results.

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

## CI repair checkpoint

The reviewer reported two TypeScript errors at PR #473 head `9fbb7ce`.
The pension fixture now keeps the meter parameter distinct from its imported
factory and checks the original identity against `PensionIdentity` while
retaining the named beneficiary for the quoted award and election. The bounded
verifier returned SKIP because Node 22 was unavailable.

The exact-head unit diagnostics from run `51522299813` were unavailable in the
implementation session. Source inspection shows that `premiums.test.ts` passes
the full two-member Medicare request to `attachMedicareBank`, with confirmations
only for the standalone BANK bill. The composer emits the worker's SSA
deduction obligation as well. The standalone adapter rejects a non-BANK intent
or a confirmation count that differs from the positive obligation count. A
repair needs to reconcile the request with the independently authored BANK
member source and independently check the downstream journal and replay
assertions against the unit diagnostics. The current assertions are preserved.

The pension growth test bounds source call counts, unique source bytes and
serialized worker/archive and retained state sizes. Its repeated immutable
publisher bytes remain measured separately and have no 12-to-24 growth
assertion. The legacy HELOC test measures consumed historical rows separately
from intrinsic issuer history. Neither fixture supplies ordinary C2 worker
release or changes the final #149 and #120 gates.

### WIP after run 51614851096

The reviewer observed failed typecheck and unit shard 4/6 at
`da2aeeff3097753ef0e1df5aff0a021a5028d876`. Shards 1, 2, 3, 5 and 6 passed at
that head. The cash debit projection now discriminates `AccountingLeg` before
reading `accountId`. It still checks the same three required-versus-extra funding
cases and exact amounts.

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
base or deduction. These warnings can accompany committed periods. A validation
failure in period execution retains the prior state and sets `stoppedAt`.
The application read model copies the engine status, `reachedThrough` and
`stoppedAt` into the worker result. The four unresolved assertions therefore
need the actual termination boundary and committed journal before the $83.28
medical payment, $70.19 deposit or $228.38 forfeiture can be claimed as posted
in the respective cohorts. Those figures remain in the authored expectations.

The two selected-month tests failed on the baseline worker response before
they could submit a transported selection to a fresh child. Their failure
context now prints the released status and horizon, observation flags,
committed point bounds and cash, and diagnostics. The fiscal assertions,
selection and replay checks retain their original expectations. The audited
launcher returned SKIP because Node 22 was unavailable. Review still needs the
actual baseline release and the detail and summary stopping diagnostics for
both horizons. Ordinary C2 integration, A4 after #469, legacy HELOC reference
coverage and #120 UAT remain required follow-on evidence.
