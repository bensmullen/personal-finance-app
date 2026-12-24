# Post-PR21 Implementation Roadmap

**Version:** 0.6.25-draft
**Status:** Controlled implementation plan
**Requirement policy:** none

## 1. Purpose

**Historical implementation record:** Dated branch, CI, merge and blocker transcripts were consolidated out of this active planning document. The immutable [pre-cleanup roadmap snapshot](https://github.com/bensmullen/personal-finance-app/blob/136e22980cd3b28eb9cf07cbb555c2def34c24fa/docs/specs/roadmap/post-pr21-implementation-roadmap.md), original GitHub issues/PRs and canonical specs preserve audit details and approved decisions. Prior transcripts are not live `PFM_TASK_V3`/`ALLOWED_PATHS` grants or current Codex readiness instructions.

This roadmap controls stabilization, forecasting, and the foundations of financial-planning/decision support after PR21. R11 is the gate before private-alpha infrastructure; explicitly identified planning/optimization tracks may continue beyond that gate. Milestone IDs are planning identities; GitHub PR numbers may differ.

The sequence intentionally measures and improves the current deterministic path before multiplying it through stochastic simulation or strategy search. Calibration, onboarding, and deterministic planning foundations may develop in parallel where their boundaries are isolated, but stochastic household runtime implementation does not begin until the D1 and D2 deterministic gates are complete. User-facing outputs remain capability-gated until their required tax, investment, insurance, calibration, and other semantics are ready.

The long-term architecture is a comprehensive financial-planning system, not only a forecast viewer. Forecasting remains the authoritative evaluation engine; planning layers define decisions, goals, constraints, candidate strategies, and comparisons without duplicating financial formulas.

A routine stochastic forecast or strategy evaluation is a budgeted computation product. Accuracy/convergence and compute cost are joint requirements. The implementation SHALL preserve local execution where it is efficient enough and SHALL remain portable to server/cloud workers when local execution cannot meet latency, memory, device, or product-service constraints. Routine forecasts or planning reruns that require multi-dollar cloud compute per user action are not an acceptable steady-state design; exact budgets are established from measured R1/R6/planning data.

### Parallel engineering framework reliability gate

Framework reliability [#218](https://github.com/bensmullen/personal-finance-app/issues/218), [#231](https://github.com/bensmullen/personal-finance-app/issues/231), [#249](https://github.com/bensmullen/personal-finance-app/issues/249) and [#322](https://github.com/bensmullen/personal-finance-app/issues/322) owns bounded optional verification, compatible policy hooks, session/receipt provenance, precise worktree bootstrap, active-writer safety and operator-owned interrupted-task recovery. Never bypass hooks, expire foreign writers or discard local commits. These are independent engineering evidence gates, not automatic D1/U1/D2 or private-alpha release blockers. Incident details and learning candidate #217 live in their original issues and PRs.

### Independent CI-efficiency optimization gate

[#224](https://github.com/bensmullen/personal-finance-app/issues/224) owns nonduplicated parallel unit and duration-aware E2E sharding, test inventories, containment, diagnostics and fail-closed aggregate deployment checks. Speed improvements cannot weaken financial, long-horizon or browser acceptance. Historical CI registration and implementation transcripts remain in #224 and its PRs.

## 2. Dependency sequence

~~~text
R0  Specification decomposition and traceability  [complete]
 |
R1  Performance instrumentation + benchmark fixtures
 |
R2  Interactive deterministic execution foundation
 | \
 |  +--> R4 UX/editor cleanup
 |        \
 |         +--> O1 foundation work (candidate/import boundary only)
 |
 +--> R3 High-throughput deterministic kernel
      | \
      |  +--> C1 Provider-neutral calibration contract
      |       \
      |        +--> R8 provider-adapter work when C1 is stable
      |
      +--> T1A Phase B household tax integration <--- T1A Phase A
                |
                +----> D1 Deterministic financial semantics <--- R4
                       |   + D1-A authoring/account semantics (Issue #70)
                       |   + D1-B remaining deterministic domain mechanics
                       |   + D1-C combined truth-table + semantic audit (#80)
                       |                  |
                       |                  v
                       |              U1 Guided financial UX (#120)
                       |                  |
                       |                  v
                       |            D1 gate: uncoached UAT accepted
                       |
                       +--> P1 Deterministic planning/strategy foundation
                       |
                       +--> O1 authoritative-model/editor integration
                       |
                       +--> A1 concentration safeguard implementation
                       |
                       +--> D2-A/B/C backend in parallel with U1
                              |  (from merged D1-C + approved contracts;
                              |   D2-D owns shared seams and final U1 handshake)
                              |
                              +--> D2-D + accepted D1/U1 --> R5 <---- C1
                                   |
                                   v
                                R6 Monte Carlo orchestration
                                   |
                                   v
                                R7 Baseline probabilistic household engine
                                   | \
                                   |  +--> P2 Stochastic strategy evaluation /
                                   |       progressive optimization
                                   |
                                   +--> R10 Probabilistic + planning decision UX

D1 (including U1) + D2 + O1 + P1 + T1A target-cohort coverage +
T1B private-alpha tax floor + A1
                         |
                         v
              R11 Private-alpha readiness /
                  stabilization-exit gate

P3  Integrated cross-domain optimization (tax + portfolio + insurance +
    retirement/debt/liquidity as supported) follows P1 and the applicable
    domain capabilities; stochastic automated optimization additionally
    requires P2. It is not a blanket private-alpha prerequisite.

R9  Full issuer/RSU/employer-risk stochastic modeling is conditional
    before private alpha: required if the target cohort needs it; otherwise
    it remains an explicit tracked post-alpha capability.

T1B Advanced/specialized tax domains progress with the capabilities that need
    them. PFA-TAX-016 (wash sale, capital-loss carryforward, tax-loss
    harvesting, and bounded 1031 exchange) is mandatory before private alpha;
    other T1B domains gate only affected outputs unless the cohort requires them.
~~~

### 2.1 Parallel-development coordination contract

Parallel work is allowed only across stable ownership boundaries. The purpose of parallelization is to shorten calendar time without creating sibling branches that redefine the same financial meaning or require manual reconciliation of competing implementations.

The following coordination rules apply to every parallel wave:

- **Merged-main is the integration authority.** Parallel lanes SHALL start from a common merged prerequisite base. A sibling feature branch SHALL NOT become an undeclared dependency of another sibling branch. When one lane changes a public contract needed by another, the dependent lane pauses at that boundary, rebases after the owning change merges, and then continues.
- **One owner for each shared semantic hotspot.** Existing cross-cutting compiler/execution/editor surfaces SHALL have one active implementation owner at a time. Other lanes either consume the merged public contract or restrict themselves to isolated modules, fixtures, adapters, and tests. A second lane SHALL NOT add compatibility shims or duplicate formulas merely to avoid waiting for the owner.
- **Interface changes synchronize before implementation continues.** If parallel work discovers that a frozen boundary is insufficient, use a small dedicated synchronization/specification change first, merge it, and rebase every affected lane. Do not let two branches independently evolve the same interface.
- **Parallel branches may add isolated modules freely, not competing integration paths.** New calibration adapters, import parsers, stochastic process modules, or domain rule modules can develop concurrently when they consume stable contracts. Shared household compilation, execution ordering, authoritative state mutation, funding, tax settlement, and normal-user editor semantics remain single-owner integration surfaces.
- **Every dependent wave starts from audited merged state.** Before a milestone that consumes multiple parallel lanes begins, the prerequisite lanes must be merged, ordinary CI green, and the merged result semantically audited. Green sibling PRs are not equivalent to an audited integrated main branch.

For the currently planned lanes, ownership is:

| Lane | Safe parallel scope | Shared integration boundary |
| --- | --- | --- |
| T1A Phase B | Household tax integration after R3 + Phase A | Owns tax household execution until merged; D1 does not start against an unmerged T1A-B branch |
| D1-C | Original PFA-DET-001–014 financial/combined-household semantics and verification | Owns integrated D1 financial semantics until PR #89 merges; merging the code does not constitute UAT acceptance |
| U1 (#120) | After merged D1-C: visual authoring, charts and diagnostics for existing D1 facts | Sole writer of active `ui/**`, `app/**`, shared editor surfaces and tests; release/freeze a specific UI/read-model seam before D2-D integrates it, without requiring full U1 UAT for other D2 work |
| D2-PREP (#114, merged PR #116) | Complete: 55 synthetic mapping/fixture cases and bounded verification, **not** executable D2 breadth | Historical preparation baseline; do not rerun its V3 implementation or infer integrated D2 completion |
| D2-A #146 / B #147 / C #148 | After merged D1-C and approved *consumed* domain contracts, build disjoint D2 backend/domain implementations **concurrently with U1**, using frozen public interfaces and dedicated test paths | No sibling writes to U1-owned UI/application files, shared compiler/ledger/tax/settlement or to each other's public contracts; a domain change must synchronize through D2-D |
| D2-D #149 | Early shared-contract synchronization may overlap U1 and D2 domain work; later serial integration, combined truth table, UI handshake and final D2 signoff | One shared integration writer for canonical/execution/payroll/settlement/read models; defer only occupied U1 editor paths, then require accepted U1 #120 for final integrated UAT/R5 gate |
| C1 | Normalized calibration contract, immutable fingerprints, synthetic calibration | Must not change household financial semantics or stochastic runtime behavior; safe alongside T1A-B/D1 |
| O1 | During D1: candidate/import schemas, parsers, provenance, idempotency, telemetry, synthetic fixtures | Authoritative model mutation and shared editor/compiler integration wait for D1 merge |
| P1 | Planning-owned orchestration and decision/strategy configuration | Starts after D1; consumes the merged decision-overlay/execution boundary and does not change financial formulas |
| A1 | Before D1 merge: analysis/spec/fixtures only | Executable concentration classification/compiler/UI integration starts after D1 because it shares investment/read-model semantics |
| R5/R6 | Stochastic runtime/orchestration only after D2 + C1 | Own stochastic stream/run/orchestration contracts; D1+D2 deterministic semantics are frozen inputs |
| R7 | After R5/R6 contracts are stable, disjoint stochastic process modules may proceed in parallel | Correlation model, shared process identities, aggregation contracts, and orchestration remain single-owner synchronization surfaces |
| R8 | Provider adapters against the merged C1 boundary | Adapter work may proceed independently; it must not redefine CalibrationSet or silently change user-facing forecast assumptions |
| T1B | Isolated effective-dated rule/catalog work may proceed with consuming capabilities; PFA-TAX-016 is mandatory before R11 | Household/execution integration waits for the consuming domain's stable boundary or uses a dedicated synchronization change |

**Shared D2 integration:** [#149](https://github.com/bensmullen/personal-finance-app/issues/149) coordinates source-to-posting-to-replay contracts, tax/funding/authoring overlaps and final S8 evidence. [#202](https://github.com/bensmullen/personal-finance-app/issues/202) paid FSA expense/BANK reimbursement and [#203](https://github.com/bensmullen/personal-finance-app/issues/203) issuer card servicing add bounded real cash routes but do not satisfy final C3 or debt/tax breadth. [#204](https://github.com/bensmullen/personal-finance-app/issues/204) retains the J1/J2 RMD journal architecture: a physically paid withdrawal alone cannot establish annual account/year RMD satisfaction without original-backed allocation. The live issue register controls their current dependencies and readiness.

**Substantial U1 design and UAT:** Follow the [five-stage design gate](../../alpha/u1b-five-stage-design-gate.md): capability/user-journey inventory, PM visual contract, bounded implementation, actual-render independent QA and uncoached PM UAT. [#120](https://github.com/bensmullen/personal-finance-app/issues/120) alone owns integrated D1/U1 and supported D2 normal-user acceptance. Shared context #240, charts #252 and Planning #187 retain their own task acceptance. Financial investment authoring/trades-related semantics remain with #100/#146/#149; forecasting does not execute securities trades. Prior issue branches or PR registration sequences are historical evidence, never new authorizations.

### 2.2 Issue-backed milestone and private-alpha gates

**Machine-readable issue-to-stage register:** `docs/development/milestone-issue-register.json` (maintained under `docs/development/milestone-issue-policy.md`). This register assigns each live non-learning product/bug/planning issue a stage owner, mandatory closeout gate, dependencies, and relevant controlled requirements. GitHub remains the live status authority; registration alone does not prove implementation. A new backlog issue cannot be silently left unassigned, and a mandatory stage issue cannot be deferred past its gate without an explicit controlled roadmap change and product-owner decision.

| First mandatory gate | Durable owner and acceptance boundary |
| --- | --- |
| `D1_U1` | #120 owns normal-user U1/D1 and supported D2 source/funding UAT |
| `U1B_B`, `U1B_C`, `U1B_D` | #129/#136 chart data/display, #142 partial Cash V4, #161 funded mortgage/equity; all subordinate to #120 final acceptance |
| `U1B_UX`, `U1B_E` | #170/#181/#171/#240 plus #189/#101 tax/payroll and #252/#187 chart/Planning; source-aware real-render QA and uncoached #120 UAT |
| `D2` | #114 prep, #146 retirement, #147 debt/bonds/529, #148 healthcare and #149 S1–S8 shared integration. Exact current child prerequisites (including #331/#340/#348/#350) are in the register. |
| `R11` | #100 investments, #101 payroll, #102 Taxes, #105 plans, #108 eight households and #138 PFA-TAX-016; completion of isolated components does not waive private-alpha readiness |
| `FRAMEWORK_RELIABILITY`, `CI_OPTIMIZATION` | Hook/receipt safety and complete verification orchestration, not automatic product capability acceptance |
| `FINANCIAL_AUDIT_P1`, `FINANCIAL_AUDIT_REPRO` | Independent pinned-baseline investigations and bounded repairs; final integrated audit still required |
| `FUTURE_CONDITIONAL` and deferred gates | Planned or investigation-only capabilities with explicit decisions/triggers rather than automatic release requirements |

**Historical consolidations preserve financial obligations:** #99 → #94 → #120 (mortgage funding, U1/D1), #104 → #100 (funded reinvestment/contributions), and #103 → #146 (ordinary distributions, annual RMD, withholding and basis). Administrative closure never establishes transferred financial acceptance.

This table summarizes durable owners, not every issue or current PR state. The [machine register](../../development/milestone-issue-register.json) owns *all* mandatory issue IDs, dependencies, gate IDs and requirement allocation; live GitHub issues/PRs own actual acceptance, V3 file authorization and completion. The existing issue-traceability Action checks coverage, not financial correctness or UAT. Section 18 retains the full R11 checklist. Task-local file additions do not need a roadmap/register PR unless they change delivery or product authority.

## 3. R1 — Performance instrumentation and baselines

Implement PFA-PERF-001 through PFA-PERF-004 and PFA-PERF-013 through PFA-PERF-018 foundations first.

Deliver:

- phase timers across application/engine/UI boundaries;
- a developer performance dashboard with latest/rolling measurements;
- three maintained synthetic fixture classes: Golden Household, realistic household forecast, and computationally complex/stress household;
- a lightweight coverage inventory for the realistic and complex fixtures showing which important canonical objects, primitives, rules, events, scenarios, and execution mechanics are exercised;
- repeatable benchmark capture;
- explicit attribution of engine, application/worker, serialization, React/chart, and explanation/render cost;
- baseline measurements before optimization;
- provider-neutral CPU/worker/memory/throughput accounting suitable for estimating local or cloud execution cost;
- cost-per-rerun measurement/estimation plumbing that can translate metered provider units into currency once a deployed provider exists;
- initial comparison of feasible local/browser execution versus server/cloud execution on representative devices;
- scaling-shape measurements that vary horizon and representative model/operation counts so later R3 work can distinguish fixed overhead from growth-rate problems.

Before R1 closeout, any engineering-reference baseline captured outside the repository-supported Node 22/npm 10 runtime SHALL be recaptured on the supported runtime before it is promoted to an approved budget or used as the authoritative R3 comparison baseline. Older measurements may remain labeled as reference-only evidence.

Do not set hard latency or currency-cost budgets until baseline data exists. After R1/R6 measurements exist, define explicit p50/p95 latency, convergence, memory, and per-run compute-cost budgets. Before private alpha, every enabled stochastic execution placement must have measured or defensible estimated marginal currency cost per rerun for the representative fixtures/quality levels, and metered paths must report representative/p50/p95 cost where sample volume permits.

If the realistic and/or computationally complex/stress household materially miss the approved local execution budgets on representative supported hardware, R1/R6 closeout SHALL explicitly review whether further local optimization, cloud/server execution, or a hybrid placement policy is appropriate. The review must include cost-per-rerun and privacy/operational tradeoffs; it must not assume cloud execution is automatically the answer.

**User validation:** not normally required. Objective timing and correctness are automated/engineering verification.

## 4. R2 — Interactive deterministic execution foundation

Deliver the highest-value UAT responsiveness fixes:

- fast reconciled current snapshot that does not run the full forecast;
- explicit forecast state machine: idle/running/stale/completed/incomplete/unsupported/error;
- Web Worker or equivalent off-main-thread long forecast execution;
- request identity and stale-response suppression;
- meaningful edit commit/debounce behavior rather than heavy work on each keystroke;
- automatic deterministic baseline forecast when valid execution configuration exists;
- in-memory deterministic result cache using an application-owned calculation fingerprint;
- lazy explanation resolution;
- bounded/virtualized/collapsed detailed tables;
- summary-first chart rendering.

Persistent derived caching may be added later behind a discardable/versioned cache boundary.

**User validation:** required at milestone closeout. Closeout instructions SHALL ask the user to verify current-state responsiveness, edit/recalculate behavior, running/stale/error states, and preservation of the last valid result while a replacement is executing.

## 5. R3 — High-throughput deterministic simulation kernel

R3 is a computational-architecture milestone, not ordinary cleanup. Use R1 measurements and scaling-shape data to transform the correctness-oriented reference execution path into the reusable simulation foundation for deterministic forecasts, stochastic realizations, and planning-candidate evaluation.

Use measurements to rank work. Likely candidates include:

- contention/linearization enumeration;
- repeated authoritative-state/primitive-state cloning;
- repeated filtering/sorting and object lookup;
- repeated canonical serialization/fingerprinting;
- trace materialization;
- recompilation of invariant schedules/dependency metadata;
- repeated invocation of complete vertical-slice/sub-simulation runners for already-prepared individual operations;
- runtime structures whose cost grows unnecessarily with accumulated historical identities, obligations, transactions, or prior periods.

R3 SHALL:

- create the immutable compiled-household/reusable execution boundary required by PFA-PERF-011;
- establish lightweight shared operation/execution kernels so domain slices remain semantically modular without forcing full sub-simulation overhead for each operation;
- pre-resolve/index stable relationships, schedules, dependencies, supported rule bindings, and hot lookups where semantics allow;
- provide a scenario/decision overlay seam so a localized planning change can reuse unrelated compiled household structure;
- reduce avoidable whole-state/history copying and repeated scans/serialization in hot paths while preserving authoritative snapshots at required boundaries;
- support bounded execution-level lineage with richer explanation materialization only where needed;
- measure scaling versus horizon/model size/history/operation count, not just one absolute benchmark;
- preserve an implementation-neutral simulation interface so a later Rust/WebAssembly/native/server acceleration spike can target measured hotspots without changing financial semantics.

Do not optimize semantic ordering by assumption. Scheduler/execution changes must demonstrate equivalence against authoritative semantics with reference/property tests. Do not move an inefficient engine to cloud/server execution merely to hide local latency; execution placement is evaluated after measured algorithmic/data-structure optimization.

R3 SHALL implement PFA-PERF-019 through PFA-PERF-023 and satisfy the reusable execution requirements before high-count stochastic orchestration or automated strategy search is treated as production-capable.



**User validation:** not normally required unless a user-visible behavior changes. Financial/result equivalence and performance improvement are primarily automated/engineering verification.

## 5A. D1 — Deterministic household financial-semantic readiness

D1 is the original deterministic financial-semantic milestone. It implements and verifies PFA-DET-001 through PFA-DET-014 after R3's reusable execution foundation and T1A Phase B's applicable tax integration are available. D1-C computational/financial code is merged, but **D1 acceptance still requires current U1 owner Issue #120 to pass independent ChatGPT review and uncoached normal-user UAT**. D2's *backend implementation* can progress alongside that U1 work from the audited merged D1-C baseline and separately approved domain contracts; D2-D and R5 cannot close ahead of accepted D1/U1. PFA-DET-015 combines the D1 and D2 readiness conditions. R4 was prior editor cleanup, not U1 acceptance.

D1 SHALL complete the deterministic semantic audit from user input through canonical representation, executable behavior, accounting/state effects, tax characterization, and user-visible result for the initial private-alpha scope.

Required deterministic use cases include:

- traditional, Roth, and after-tax 401(k) employee contributions;
- employer 401(k) matching/non-elective contributions and employer HSA contributions;
- automatic effective-dated 401(k)/HSA/IRA contribution-limit and catch-up calculation, including applicable combined employee/employer limits;
- in-plan 401(k) Roth conversions;
- supported direct and indirect retirement rollovers preserving pre-tax/Roth/after-tax basis and tax character;
- traditional and Roth IRA contributions/holdings;
- taxable brokerage funding, purchases, sales, gains/losses, interest/dividends, and dividend reinvestment;
- ordinary mortgage amortization, refinance, and extra principal payments;
- HSA payroll contributions and applicable account/tax behavior;
- checking/savings interest;
- Treasury bill/bond interest/coupon and principal/maturity behavior;
- CDs;
- cryptocurrency positions/disposals;
- a bounded supported deterministic options contract;
- insurance premiums and deterministic payout/stress-event behavior;
- applicable short/long-term capital-gain, interest, dividend, retirement/HSA, fixed-income, crypto, and option tax characterization;
- payroll-only funding for supported 401(k)/HSA employee contributions; and
- checking/savings-only funding for the initial supported IRA/brokerage/Treasury/CD personally funded flows.

D1 SHALL include independent truth-table fixtures for each required case plus at least one combined realistic household. Verification must reconcile cash, account/position/asset state, liabilities, income/expense/gain/tax recognition, transfers/contributions, and ending net worth without double counting.

**D1 phase provenance, not current task dispatch:** #70 established original authoring/account and contribution semantics; the D1-B domain slices completed the named financial mechanics above; [#80/PR #89](https://github.com/bensmullen/personal-finance-app/pull/89) provided D1-C integrated computational foundations; and the original #94 U1 technical authoring work transferred the final supported U1/D1 source/normal-user acceptance obligation to [#120](https://github.com/bensmullen/personal-finance-app/issues/120). Historical sequences do not create active Codex branches or substitute for financial truth-table evidence. D1 still requires PFA-DET-001–014 source-of-funds, basis, taxation, correct cash/state/net-worth and independent representative-household proof; D2 PFA-DET-016–023 remains separately required before R5. Any unsupported named alpha behavior must carry a precise user-visible capability boundary rather than a completion claim.

**D2 handoff (approved sequencing change):** D1 financial **computational** foundation is the merged and semantically audited D1-C; accepted U1 #120 is a *D1 closeout and D2-D final UAT gate*, **not** a prerequisite for disjoint D2-A/B/C backend implementation. Approved, versioned domain contracts and stable merged main remain prerequisites to economic code. D2-D #149 exclusively coordinates changes to shared canonical, compiler, scheduler, accounting/funding, payroll, tax and read-model contracts, one owner at a time. While a U1 stage owns a shared UI/application/editor/CSS/test file, D2 implementation MUST NOT write that file concurrently; record the blocked seam in #149 and integrate after that specific file/API is released, not necessarily after full U1 UAT. Reject unknown law/plan terms as capability-incomplete rather than permitting domain authors to improvise. Merged D2-PREP #114/PR #116 remains a fixture baseline, not an implementation authorization.

**User validation:** required at U1 acceptance. D1 closeout SHALL use an **uncoached, goal-based** walkthrough proving that users can discover, configure, correct, and understand supported financial inputs/results. A script describing every field and click is not evidence of intuitive UX.


## 5B. D2 — Common-household deterministic breadth before stochastic runtime

D2 is a new hard gate between D1 and R5. It exists because the canonical vocabulary already anticipates several common household instruments/benefits that would materially distort a long-horizon forecast if stochastic simulation began before their deterministic mechanics were trustworthy.

D2 SHALL implement and verify PFA-DET-016 through PFA-DET-023 and the corresponding PFA-INV, PFA-INS, and PFA-TAX requirements. Required pre-stochastic breadth includes:

1. **Social Security retirement, spousal, and survivor benefits** with claiming/start-date, household coordination, COLA, and applicable tax semantics.
2. **Defined-benefit pensions** with basic benefit/formula or quoted-benefit authoring, beneficiary/joint-survivor behavior, commencement, COLA, and applicable tax semantics.
3. **403(b), governmental 457(b), and TSP** ordinary contribution/limit/rollover/distribution mechanics without flattening their legally distinct rules into a generic 401(k).
4. **SEP IRA and SIMPLE IRA** ordinary employee/employer contribution, limit, rollover/distribution, and tax-character mechanics.
5. **Auto loans, student loans, credit-card balances, and HELOCs** with real principal, interest, payment, extra-payment/payoff, and revolving/variable-rate behavior where applicable.
6. **Basic Medicare costs and premiums**, including materially applicable income-related premium adjustments.
7. **Basic health-insurance premium mechanics** with household coverage, employer/employee share, effective dates, and pre-tax versus after-tax funding character.
8. **529 plans**, including contributions, qualified/non-qualified distributions, beneficiary/owner identity, ordinary plan-to-plan rollovers/beneficiary changes, and a bounded 529-to-Roth-IRA rollover path under effective-dated statutory constraints.
9. **Backdoor Roth and mega-backdoor Roth mechanics**, preserving basis, pro-rata treatment, plan eligibility, contribution limits, and conversion/rollover tax character.
10. **TIPS and Series EE savings bonds** with their distinct principal/accrual/redemption and tax-character mechanics.
11. **Health FSA mechanics** with payroll contributions, plan-year limits, reimbursements, and supported carryover/grace/use-it-or-lose-it terms.
12. **Traditional IRA to Roth IRA conversion** as a first-class conversion path with basis/tax recognition and separate settlement.

D2 is not permission to make every rare statutory or plan-specific exception a universal pre-stochastic requirement. The ordinary household contract for each named family must be complete and testable; uncommon variants may be capability-gated only when the boundary is explicit and cannot silently change a supported result.

**Domain ownership and parallel boundaries:** D1-C's merged economic computation is the financial base. D2 backend may advance during U1, but shared tax/ledger/execution/issuer/authoring interfaces remain single-owner. [#146](https://github.com/bensmullen/personal-finance-app/issues/146) owns retirement, benefits, IRA conversions and inherited #103 distribution/RMD scope; [#147](https://github.com/bensmullen/personal-finance-app/issues/147) owns debt, HELOC, TIPS/EE, education and 529-to-Roth; [#148](https://github.com/bensmullen/personal-finance-app/issues/148) owns health insurance, elected Medicare/IRMAA and restricted FSA; [#149](https://github.com/bensmullen/personal-finance-app/issues/149) owns canonical shared S1–S8 interfaces, cross-domain seams, source-backed normal-user authoring and final D2 integration. The live issues and financial capability specs—not historic task branch paragraphs—authorize implementation.

**Native proof and integrated verification:** The merged S1–S5 issuer foundations #276/#285/#286/#277/#278/#279/#280, [#336/PR #339](https://github.com/bensmullen/personal-finance-app/pull/339) native SSA/Medicare and [#340/PR #347](https://github.com/bensmullen/personal-finance-app/pull/347) sourced fixed-loan/BANK debits provide bounded authentic posting and replay, not complete A/B/C economics. [#348](https://github.com/bensmullen/personal-finance-app/issues/348) is the new mandatory **production** source-history admission/performance prerequisite: real combined FSA/card/SSA/loan households must keep independent original publisher reads, total validation work, payload bytes and replay proportional to distinct occurrences while preserving changed/withdrawn/late-known source rejection and atomic rollback. [#331](https://github.com/bensmullen/personal-finance-app/issues/331) remains **test-only and blocked** until #348's governance registration, implementation, independent semantic/CI audit and merge. Preserve its 1/12/24 non-HELOC publisher/source-byte and avoidable history-work growth, separately instrument the legacy HELOC issuer's unavoidable cumulative-checkpoint rows and validation cost, and never substitute modeled cash or relax original-source/replay negatives. [#332](https://github.com/bensmullen/personal-finance-app/issues/332) catalogs missing A/B source/funding/basis/tax/issuer/authoring routes; #149/#120 own final S8-5B and UAT.

**HELOC issuer-original size boundary:** For the currently supported v1 HELOC servicing port, each freshly issued complete installment original embeds its prior principal-repayment checkpoint. Twelve events contain 66 prior rows and 24 contain 276 before other source work, so producer-returned source bytes and the mandatory B1/issuer validation of each original are intrinsically superlinear. The reviewer-approved #348/#331 carve-out removes only the **unsupported global proportional-byte claim for those HELOC-original bytes**; it does not permit redundant historical issuer rereads, omission of cumulative provenance, altered/withdrawn prior rows, stale BANK funding permission, or accepted/replayed postings without current independent qualification. Keep issuer+B1 payload/visit counts separate from proportional non-HELOC and avoidable source work. #149 retains the later decision whether a versioned authenticated HELOC history-delta publisher is necessary for S8-5B/throughput, rather than creating an unapproved new authority or #331 blocker.

**Separate recurring retirement publisher scaling (#350):** [#350](https://github.com/bensmullen/personal-finance-app/issues/350) owns the authenticated live history/frontier and incremental original-withdrawal/RMD usage protocol required for proportional repeated funded distributions and independent replay. That producer-authority/versioning work is a separate mandatory **D2 final-closeout gate** under #149, not a prerequisite for #331’s original single funded-retirement and combined 1/12/24 other-source witness. Its architecture/spec design can run in parallel with #348’s production repair, but shared retirement/state/replay implementation must wait until #348 merges or an independently audited no-overlap interface is established. Neither source revocation, funded J1, exact journal, nor final D2 acceptance is waived.

**S8-5B source-admission unblocker (#478):** After independently accepted/merged #469 shared lifecycle writer, [#478](https://github.com/bensmullen/personal-finance-app/issues/478) owns the bounded production correction for authenticated full-model FSA + selected B2 Treasury composition without double posting, and for signed per-installment pension BANK/history publisher reads with current since-commencement completeness/revision/withdrawal frontier. Test-only [#470](https://github.com/bensmullen/personal-finance-app/issues/470) preserves its 12→24 original-source byte-growth oracles and cannot merge as an accepted proof until the #478 production contract is merged and independently reverified. Missing actual pension institutional authority remains explicitly incomplete; this does not alter #350 recurring funded RMD or #120 UAT gates.

**Mandatory cross-domain integration:** A↔B aggregate IRA and 529-to-Roth capacity; A↔C SSA/Medicare/IRMAA, employer/employee payroll and FSA taxation; B↔C competing cash funding and noncash rights; D2↔#101/#138 withholding, authoritative tax-year credit/settlement and capital-character/basis; D2↔#120 normal-user saved/linked account entry, source-aware outputs, accessibility and integrated UAT. Group RMD `applied` requires true J1 account/year source history and funded allocation under [#204](https://github.com/bensmullen/personal-finance-app/issues/204). One actual economic/journal/settlement proof and archive/replay, no duplicated money, no fake source or capability completion. Ordinary supported pensions, plans, bonds, 529, debt and C1–C3 premiums/coverage/reimbursements must be physically testable or explicitly unsupported without claiming completion.

**Audit and deferral do not waive gates:** Pinned-main financial-audit reports #295–#299 and specific repairs #308/#309/#310 inform independent integrated QA; accepted source-qualified 8/20/120/360/649-month reference/read-model parity #326/#306 is not full tax, worker, C3 or UAT evidence. The *only* deferred T1A positive portable interest replay under [#313](https://github.com/bensmullen/personal-finance-app/issues/313) concerns custom tax participants with compiler-issued modeled interest and needs future PM approval of independent issuer/canonical tax-model authority; it does not defer ordinary live interest recognition, negative/source validation, tax cash or native selected-window replay.

**Final D2 closeout:** S8-5B reconciles all supported A/B/C branches including funding, account positions, contributions/bases, liabilities, retirement/benefits, tax withholding/settlement, medical/FSA, bonds/529, replay and truthful U1 outputs. Every material source/tax/year-end/cross-domain gap must close with actual postings and independent exact-head CI/financial review; #149 and [#120](https://github.com/bensmullen/personal-finance-app/issues/120) remain mandatory even when domain phases or #331 pass.

**R5 gate:** do not begin stochastic household runtime implementation until D1 and D2 are complete on merged main, D2-D integrated verification/UAT is green, the applicable PFA-TAX-015 tax characterization is complete, and C1 is merged.

**User validation:** required at D2 closeout. The user walkthrough SHALL prove the named common-household capabilities are authorable in recognizable financial terms and that unsupported special cases are surfaced before a forecast is trusted.


## 6. P1 — Deterministic planning / strategy-evaluation foundation

P1 begins after D1 confirms that the original deterministic financial mechanics used by private-alpha planning decisions are semantically correct and testable. Because T1A Phase B is already a D1 prerequisite, P1 may use authoritative tax evaluation for supported tax-sensitive decisions. P1 may proceed in parallel with D2 and C1, but it SHALL capability-gate any strategy conclusion that depends on a D2 domain until that domain is merged and verified.

P1 now includes a required **deterministic portfolio-optimization floor for private alpha**. The planning boundary SHALL support explicit capability scope so portfolio-only analysis can remain modular from tax-aware portfolio analysis and later integrated planning. Commercial entitlements are outside financial semantics and may gate access to these capabilities later without changing the correctness of an enabled evaluator.

Implement the initial PFA-PLAN contract with a deliberately bounded supported decision set:

- typed separation of facts, assumptions, decisions, goals, constraints, strategies, and outcomes;
- durable/reproducible strategy identity;
- deterministic evaluation of two or more candidate strategies through the authoritative engine;
- explicit objective/constraint configuration without a hidden universal score;
- comparable result summaries and explanation of material decision/outcome differences;
- capability diagnostics when missing tax/investment/insurance/other semantics could materially change a conclusion;
- no automated financial action;
- compiled-plan reuse for localized decision overlays where semantically valid;
- explicit optimization-scope metadata identifying enabled decision/consequence domains and materially omitted domains;
- bounded deterministic portfolio candidate generation/ranking for supported contribution priority, employer-match capture, contribution allocation, movement toward explicit target allocation/ranges, and rebalancing;
- portfolio-only pre-tax/tax-excluded evaluation where meaningful and clearly scoped; and
- tax-aware account/location and other tax-sensitive decisions only where authoritative tax coverage exists.

P1 does not require Monte Carlo optimization, efficient-frontier/risk-optimal allocation, a new canonical Goal/Strategy object, or complete cross-domain planning. Its deterministic optimizer must disclose that conclusions depend on fixed return assumptions and bounded candidate/search scope. Its purpose is to deliver useful basic portfolio decision support before stochastic work while establishing the stable planning boundary that P2 later upgrades.

**User validation:** P1 requires focused user validation of whether a supported strategy comparison is understandable and decision-relevant. Financial equivalence and reproducibility remain automated/engineering verification.

## 7. C1 — Calibration contract before stochastic implementation

Before stochastic runtime code hard-codes any distribution/provider shape:

- define the provider-neutral normalized CalibrationSet boundary;
- define immutable normalized calibration snapshots/content fingerprints;
- provide a synthetic/internal baseline calibration for tests and engineering development;
- ensure the same calibration snapshot can be reused across many forecast runs;
- ensure a forecast references the calibration fingerprint rather than duplicating calibration data per run.

C1 is the early contract half of the former R8 work. It prevents rework without prematurely choosing external providers.

C1 is the primary implementation lane that may run fully in parallel with T1A Phase B and D1. To preserve that independence, C1 SHALL remain confined to the provider-neutral calibration contract, normalized immutable snapshots/fingerprints, and synthetic/internal calibration. It SHALL NOT change deterministic household economics, tax/account/funding semantics, or stochastic runtime execution merely to make a calibration shape convenient.

**User validation:** not required.

## 8. R4 — UX/editor cleanup

R4 may overlap R2/R3.

Implement PFA-UX with emphasis on:

- friendly entity labels and relationship resolution;
- no duplicate title/name summaries;
- no primary raw UUID display;
- removal/replacement of Choose-only unsupported reference controls;
- domain-oriented editing instead of primitive/rule IDs;
- structured additional/expert/technical drill-down;
- improved charts/status states and novice-first information hierarchy;
- component decomposition where it reduces rerender coupling.

**User validation:** required. Milestone closeout SHALL provide a concise walkthrough covering novice comprehension, entity editing, advanced-detail discoverability, chart readability, and any remaining confusing/dead controls.

## 8A. U1 — Financial authoring technical foundation (#94) and UX acceptance (#120)

**U1 acceptance authority:** D1-C financial computation is the base. [#120](https://github.com/bensmullen/personal-finance-app/issues/120) alone owns final uncoached PM D1/U1 and supported D2 UX/financial forecast UAT. Apply PFA-UX-015–024, the controlled [single-owner fact registry](../verification/u1-fact-ownership.json), [approved five-stage design process](../../alpha/u1b-five-stage-design-gate.md) and [Calm production parity contract](../../alpha/u1b-calm-production-parity.md). Interim screenshots and chart PRs do not imply #120 completion.

**Quiet, comprehensible UI:** Primary destinations are Overview, Cash, Investing, Real Estate, Other Assets, Debt and Planning, with explanatory *embedded* financial charts, source-aware summary, a small number of obvious actions, progressive disclosure and accessible help. Blocking errors and financial gaps remain visible. Designs must address hierarchy, information density, typography, layout, language, navigation, loading/partial/stale/error states, keyboard/touch and responsive 1440×900 desktop and 390×844 mobile behavior; evaluate real rendered journeys with PM review, not just mockups or CSS CI.

**Source ownership and human-readable facts:** Every normal-user field is classified as fact, assumption, decision, derived/advanced or unsupported with unit, meaning, examples, help, provenance, dependencies and repair state. One canonical writer per semantic business fact is identified in the U1 registry; other screens read and deep-link to the same owner. Income owns employment wages; Money/Accounts and Spending own bank/spending facts; Debt owns loans; Investments & retirement owns holding lots and activity; Household & People owns people/filing/health; Insurance & coverage owns supported term-life policy; Life Events owns retirement/death events; Current Plan owns horizon/execution. A premium, investment transfer or insurance payout must not be duplicated as another expense/income writer. DOB-derived ages and dated pay/valuation are computed only with sufficient source/effective-rule proof. Gross wage ≠ net wage/MAGI; original mortgage principal ≠ current debt; observed history ≠ projected assumption. Only exact same-scope duplicate facts may auto-merge; material conflicts require a source-linked repair action.

**PFA-UX-024 useful one-click first forecast:** [#181](https://github.com/bensmullen/personal-finance-app/issues/181) owns one richly populated synthetic, saved/reloadable, genuinely **completed supported-scope** working-to-retirement flagship, automatically running from its initial action without a secondary setup screen. The requested DOB-derived **age-90 horizon** and editable **age-65 retirement proposal** must not be conflated with actually supported computed-year coverage. Previously approved 2.5/3/5% and six-month starter assumptions remain editable, not forced. Show useful first-screen Cash, Investing, Debt and Planning insight, with minimal source-derived user input; never fabricate Social Security/Medicare, future law, payroll withholding, return, mortgage funding or tax cash, or label incomplete output `completed`. [#189](https://github.com/bensmullen/personal-finance-app/issues/189) owns explicitly selected projected-current-law capability; [#101](https://github.com/bensmullen/personal-finance-app/issues/101) owns employer-source payroll gross-to-net/withholdings and durable credits before wage-dependent complete cash; [#102](https://github.com/bensmullen/personal-finance-app/issues/102) owns the larger Taxes workspace. The one flagship is not the separately required eight-household/four-plan [#108](https://github.com/bensmullen/personal-finance-app/issues/108) and [#105](https://github.com/bensmullen/personal-finance-app/issues/105) planning demo.

**Truthful economic interpretation:** Chart period and annual measures must distinguish stock balances from summed flows; total modeled cash is not automatically bank-spendable cash. Debt reports must distinguish scheduled from *paid* interest/principal and derive same-date property equity from linked facts. Partial selected-month Cash uses cannot become inferred paycheck/discretionary income or a complete twelve-month funding allocation. Chart interaction, context navigation and Planning/retirement source explanations remain linked to their live issues [#170](https://github.com/bensmullen/personal-finance-app/issues/170), [#171](https://github.com/bensmullen/personal-finance-app/issues/171), [#187](https://github.com/bensmullen/personal-finance-app/issues/187), [#240](https://github.com/bensmullen/personal-finance-app/issues/240) and [#252](https://github.com/bensmullen/personal-finance-app/issues/252), not an obsolete PR merge order. Retain actual source, allowed years, plan ownership and explicit unsupported attribution.

**Final PM UAT:** Exact-head CI plus independent actual-render/semantic/financial review, source-owned edit/Save/reload, real-household data provenance, accessible responsive desktop/mobile journeys and **uncoached goal-based PM UAT** on #120 are necessary. A completed technical chart/layout foundation, synthetic demo or green E2E test cannot close U1/D1. Disjoint D2 backend work may run before PM UAT only when shared U1 application/editor writers are not simultaneously occupied; #149 closes D2↔U1 seams before R5.

## 9. O1 — Assisted onboarding and import foundation

O1 begins after the R2/R4 interaction foundations are stable enough to support a guided workflow. Its foundation may proceed in parallel with R3/C1/T1A-B/D1, but O1 is split at the authoritative-mutation seam:

- while D1 is active, O1 may build onboarding-specific candidate/import contracts, parsers/extractors, provenance/idempotency, privacy-safe telemetry, synthetic fixtures, and review workflows in isolated modules;
- O1 SHALL NOT independently redefine shared account classification, contribution/funding semantics, retirement bindings, tax facts, or normal editor/compiler mutation paths owned by D1;
- after D1 merges, O1 integrates confirmed candidates into the authoritative model using the merged D1 authoring semantics and then performs onboarding dry runs.

Implement PFA-ONB with emphasis on:

- a minimum viable household model that reaches useful current-state and forecast outputs before optional detail is requested;
- privacy-safe instrumentation for time to first useful forecast, manual-entry burden, completion/abandonment, corrections, import success, unsupported formats, and source-path mix;
- a typed candidate boundary for document/CSV/conversational extraction that distinguishes factual candidates from goals, constraints, assumptions, decisions, and other planning inputs;
- deterministic validation, provenance, approximate-versus-exact preservation, conflict detection, and user confirmation before authoritative model mutation;
- guided structured onboarding plus at least one bulk/file import or extraction path appropriate to the intended alpha cohort;
- deliberate separation of current snapshot facts, transaction history, and forward-looking planning inputs;
- optional guarded text/voice conversational intake for goals, rough spending, household facts, and high-value missing fields where prototype evidence shows it reduces effort;
- supported-format detection and safe failure rather than partial silent imports;
- synthetic fixtures/documents/conversations for automated testing, with real personal data used only inside the approved privacy boundary;
- progressive completeness guidance that tells the user which missing inputs materially improve supported outputs.

O1 SHALL run representative onboarding dry runs before R11 and use the results to set an explicit time/manual-effort target rather than inventing one in advance. The dry runs should measure whether users can reach a meaningful forecast without transcribing their entire financial life manually.

A production Plaid/bank-aggregation integration is not required for O1 or private alpha if the measured assisted workflow meets the target.

**Alpha exploration dependency (#108):** maintain eight synthetic, heavily populated, family-linked example households as a separate R11 demo-library obligation. Its non-normative authored fixture blueprints live in `docs/alpha/household-blueprints.md` with a monthly expense category matrix and fixture acceptance guidance. Implementation of the eight one-click multi-plan sample experiences follows the audited relevant D1/D2 semantics and reuses the O1 candidate/authoritative-model boundary. Multi-state tax, rental/estate law and incomplete asset domains must show capability limitations, not false complete outputs. Commercial account aggregation remains optional; a future provider evaluation must not stall the demo library. Direct read-only linking is the preferred eventual default for personal-data onboarding; use a narrow evidence-driven CSV/statement fallback, not a universal importer. See `docs/alpha/account-connectivity-evaluation.md`. H01 includes extended adult children/partners/grandchildren with separate economic ownership; H02 includes all six family members; H03 has explicit zero-vs-two-children saved plans; H08 is a Denver couple approaching retirement with a dependent adult child and exactly $5m opening net worth, with long-term support, retirement timing and legal/benefits capability gaps flagged. The sample library does not bypass #105 independent plan semantics.

**User validation:** required. Closeout should observe actual onboarding behavior rather than only reviewing screens. The user should verify that the workflow feels substantially faster than manual field-by-field setup and that extracted information is easy to review/correct.

**Future education-advisor reuse (non-blocking):** The optional [PFA-ADV contextual financial guide](../capabilities/contextual-financial-education-advisor.md) may later reuse O1's confirmed intake/provenance and existing U1/P1 source-backed explanations. Any limited, read-only alpha experiment must be separately privacy-reviewed and feature-gated. The advisor, its user-memory persistence, its AI provider, an orchestration gateway, and MCP are **not R11/private-alpha requirements**; no existing U1/O1/P1 owner or gate changes.

## 10. T1A/T1B — Tax development track

### T1A — Target-cohort/common-household tax floor

T1A Phase A begins after R2 and may develop in parallel with R3/C1. T1A Phase B household integration begins only after R3 and Phase A are merged, and the applicable target-cohort tax integration is a prerequisite to D1 closeout. D2 extends the common-household tax floor through PFA-TAX-015 for its added retirement/benefit/account families. R5/R6 do not begin before D2.

T1A is not “all tax law.” It is the deterministic per-realization tax coverage materially required by the households and outputs targeted for personal use/private alpha. Tax-affected stochastic outputs remain blocked/scoped until their required tax semantics are covered.

For the actual private-alpha cohort, implement the materially applicable subset of PFA-TAX-010: federal ordinary income tax with filing status/progressive brackets, standard/basic deductions, employee payroll taxes, applicable state/local income taxes, taxable interest/dividends including qualified-dividend treatment, realized short/long-term capital gains, basic traditional/Roth retirement tax treatment, NIIT where material, cash-flow-relevant withholding/settlement, and RMD/retirement-distribution mechanics when the age/horizon makes them material.

Property tax may remain a modeled household expense and sales tax may remain embedded in spending assumptions when no separate tax-engine interaction is required. Self-employment/business, AMT, complex credits/phaseouts, rental/pass-through, foreign, estate/gift, and equity-compensation-specific taxation remain T1B unless an alpha participant requires them.

Create the reusable tax-rule catalog boundary from PFA-TAX-011. During personal/local development the catalog may be version-controlled app data. Before/within shared private-alpha persistence, common effective-dated rule definitions should be stored once per version/content fingerprint, while household models store facts/elections/references rather than duplicate copies of tax law. Executable tax algorithms remain in the rules engine.

As tax coverage expands, preserve the optimization-ready composition and multi-period state seams from PFA-TAX-017/018. This reserves future comprehensive applicable-law tax optimization without making exhaustive tax-code encoding part of T1A, D2, or the private-alpha gate.

Examples of tax-independent results may continue to display in accordance with PFA-TAX-008. Objective output validity SHALL be driven by dependencies/capability diagnostics rather than a global all-or-nothing tax switch.

### T1B — Advanced/specialized tax domains

Add specialized capital-gains, retirement, equity-compensation, real-estate, and other jurisdiction/product mechanics alongside the capabilities that require them. T1B now contains one mandatory private-alpha slice under PFA-TAX-016: wash-sale handling, capital-loss netting/carryforward, tax-loss harvesting evaluation, and a bounded Section 1031 real-property exchange contract. These four mechanics SHALL be complete before R11/private alpha. Other T1B behavior gates only materially affected outputs unless the alpha cohort requires it.

**T1B isolated PFA-TAX-016 foundation [#138](https://github.com/bensmullen/personal-finance-app/issues/138):** Pure effective-dated wash sale/basis and holding, character-preserving capital-loss netting/carryforward, tax-loss-harvesting analysis and bounded one-for-one U.S. nondepreciable investment-land 1031 rules require their own evidence; full household lot/property/tax-year, funding and decision integration remains a separate accepted R11 gate. Current issue/spec contracts govern exact eligibility and source requirements, not old branch/PR start instructions.

T1B may parallelize safely at the rule/catalog layer when it adds isolated effective-dated rules behind the existing tax contract. A T1B slice that changes household compilation, recognition ordering, funding/settlement, or shared tax-execution interfaces SHALL wait for the current owner of that shared boundary to merge, or use a dedicated synchronization change before both lanes continue.

**User validation:** required only when a tax milestone changes user-facing workflows/results. Automated rule/invariant tests remain the correctness authority; user validation checks understandable presentation and expected real-world workflow.

## 11. R5 — Stochastic runtime foundation

**Start condition:** the full D1 gate (including U1 accepted UX/UAT) and the full D2 common-household breadth gate are complete on merged main, including D1-C and D2-D integrated truth-table verification, semantic audits, and accepted UAT; PFA-TAX-015 is complete for the admitted D2 scope; and C1's calibration contract is merged. Issue #70/D1-A or D1 by itself is not sufficient. Do not use R5 to discover or patch unresolved ordinary household financial semantics.

Implement the higher-authority stochastic semantics before Monte Carlo orchestration:

- seeded RandomSource/RandomStream implementation;
- distinct stochastic cohort identity and scenario identity;
- stable process identities/substreams;
- P31 probabilistic and P33 correlated-process executable support needed by the initial model;
- immutable stochastic run configuration referencing C1 calibration;
- one reproducible stochastic household realization;
- explicit rejection of unsupported distributions/dependencies.

Do not add high realization counts until one realization is semantically complete and reproducible.

**User validation:** not required.

## 12. R6 — Monte Carlo orchestration

Add:

- compile-once/many-realization execution;
- worker pool or bounded parallel batches;
- deterministic realization identity independent of scheduling;
- common-random-number cohorts for paired scenario comparison;
- streaming/online distribution aggregation;
- bounded memory;
- progressive refinement and stopping based on convergence evidence rather than a permanently fixed high realization count;
- representative-path identity/summary capture;
- stochastic performance/resource-cost telemetry;
- cancellation/supersession;
- provider-neutral execution placement so the same stochastic contract can run locally when practical or on cloud/server workers when required.

Persistence at this stage SHALL be bounded: do not retain every path or every rerun. Persist the current successful aggregate result plus, at most, one immediately preceding successful aggregate per saved scenario/configuration, together with reproducibility metadata. Keep the last good result current until a replacement completes successfully; failed/cancelled runs never evict it.

Superseded unpinned successful aggregates SHOULD enter an initial seven-day recovery grace period before garbage collection. Exact production duration remains configurable. Explicitly pinned/saved stochastic snapshots are retained separately and SHALL be subject to a simple user-facing saved-snapshot count limit plus a backend byte quota. Exact count/byte limits are set after representative storage measurements. Identical artifacts SHOULD be deduplicated by deterministic fingerprints.

Retained stochastic results SHALL store aggregate distributions/percentiles, threshold and liquidity-shortfall probabilities, decision metrics, convergence/sample metadata, and exact model/Forecast Basis/calibration/tax/stochastic/version identities. They SHALL NOT store the full transaction/state/trace history for every realization by default. Detailed representative paths SHOULD be regenerated on demand from retained realization identities when compatible engine/rule/calibration artifacts remain available; pinned long-lived results may additionally retain compact representative-path summaries.

Calibration and tax-rule artifacts are content-addressed/deduplicated separately and retained while referenced or required by retention policy. Saved plan/scenario definitions are durable configuration and SHALL be stored independently of derived forecast results.

Initial path counts, convergence thresholds, and compute/cost budgets shall be established empirically. A routine forecast that cannot meet both statistical and compute budgets SHALL be optimized, progressively refined, narrowed, or capability-gated rather than normalized as an expensive cloud operation.

**User validation:** not normally required; orchestration correctness/reproducibility is automated.

## 13. R7 — Baseline probabilistic household engine

Introduce uncertainty incrementally against C1's synthetic/internal calibration:

1. broad asset-class returns and correlations;
2. inflation;
3. material interest-rate processes;
4. income/salary uncertainty;
5. expense variability;
6. later employment, longevity, major expense, real-estate, and other life-event processes.

After R5/R6 freeze the random-stream, process-identity, correlation, realization, and aggregation contracts, individual R7 process families may be implemented in parallel when they live behind those contracts and do not redefine them. Changes to shared correlation structure, process identity, aggregation/result meaning, or orchestration are synchronization changes and remain single-owner until merged.

User decisions remain explicit scenario controls unless behavioral uncertainty is intentionally enabled.

R7 may expose engineering/developer results before T1A is complete, but a tax-affected result SHALL NOT be presented to a normal user as a complete household probability until PFA-TAX-008/009 are satisfied.

**User validation:** limited/developer validation may occur, but normal-user UAT waits for tax/calibration completeness appropriate to the output.



## 14. P2 — Stochastic strategy evaluation and progressive optimization

After P1 and the required R7 probabilistic semantics exist, add strategy-set stochastic evaluation using PFA-PLAN, PFA-PROB, and PFA-PERF-024. Preserve the declared capability scope from P1 so portfolio-only, tax-aware, and later integrated searches can use the same stochastic evaluation machinery without forcing every domain into every product surface:

- common Forecast Basis and common-random-number cohorts for materially comparable candidates;
- bounded lower-cost stochastic screening followed by higher-confidence evaluation of survivors;
- dominance/tradeoff analysis without forcing all goals into one unexplained scalar score;
- candidate-count, realization-count, convergence, latency, memory, and cost telemetry;
- cancellation/supersession and bounded parallel evaluation;
- explicit disclosure when search is heuristic, bounded, or incomplete;
- authoritative finalist reevaluation at the required tax/investment/insurance/domain completeness level.

P2 may remain post-alpha if the private-alpha product uses only the bounded deterministic portfolio optimizer from P1 and clearly labels its fixed-assumption limitations. If a private-alpha feature presents an uncertainty-aware/risk-optimized recommendation based on stochastic search, the applicable P2 requirements become part of that feature's launch gate.

**User validation:** required before automated stochastic strategy recommendations become a normal-user feature.

## 15. R8 — Institutional market/economic calibration adapters

R8 is now only the provider-adapter/data half of calibration work because C1 defined the internal contract earlier. Adapter implementation may begin after C1 is merged and can run in parallel with D1 or later engine work because it consumes, rather than redefines, the CalibrationSet boundary.

Implement one or more institution/provider adapters using explicit provenance, horizon, return basis, volatility/dependence, mapping methodology, licensing, version pinning, and immutable normalized content fingerprints. Do not silently blend providers. If an adapter exposes a deficiency in the C1 contract, repair/freeze C1 through a dedicated synchronization change before continuing adapter and runtime work; do not fork the calibration model inside an adapter.

Company-specific data is added only where exposure is material or explicitly requested.

**User validation:** required before institutional calibration becomes the default basis for user-facing stochastic results. The user should verify source/date disclosure, refresh behavior, and understandable distinction between assumptions and guarantees; numerical ingestion/mapping correctness should be automated.

## 16. A1/R9 — Concentrated positions and equity compensation

### A1 — Private-alpha concentration safeguard

A1 is required before private alpha even if full R9 is deferred. Because A1 shares investment classification/read-model/editor semantics with D1, executable A1 integration begins after D1 is merged. Analysis, specification refinement, and isolated fixtures may proceed earlier, but a parallel A1 branch SHALL NOT independently change the shared investment/compiler/UI surface while D1 owns it.

- detect or allow declaration of material single-issuer concentration;
- show the concentration clearly;
- never silently treat a concentrated individual stock as diversified;
- provide explicit capability diagnostics;
- optionally provide deterministic hold/sell/diversify or price-shock stress scenarios without pretending those shocks are issuer-specific probabilities.

If an intended alpha participant needs concentrated-stock/RSU planning, implement the necessary safe subset or full R9 before onboarding that participant.

### R9 — Full concentrated issuer/equity-compensation model

Resolve the canonical representation of equity awards, then add:

- issuer/sector stochastic refinement;
- RSU vesting/forfeiture/withholding lifecycle;
- employer-stock and human-capital correlation;
- concentrated-tail outputs;
- hold/sell/diversify probabilistic comparisons.

Unvested RSUs remain contingent compensation until an actual modeled vesting event satisfies the conditions and posts the owned shares/cash.

If R9 is not completed before private alpha because the cohort does not require it, it SHALL remain explicitly listed as an unresolved required capability in this roadmap/TODO register. It must not disappear from planning merely because alpha begins.

### L1 — Workplace retirement plan loans (tracked deferred capability)

401(k)/workplace-plan loan mechanics are not an initial private-alpha gate unless an alpha household actually has a plan loan. They remain an explicit tracked requirement under PFA-INV-023, analogous to deferred full RSU support: alpha may proceed without them only when the cohort does not need them.

Implement L1 after the alpha-critical D1/P1 work, preferably alongside the advanced retirement/T1B domain work whose tax/distribution semantics it depends on, unless a participant need pulls it earlier. Before general product support is claimed, L1 must model origination, plan/account economic effect, payroll principal/interest repayment, statutory/plan limits, employment-termination/default/offset behavior, and applicable tax consequences without disguising the loan as a normal withdrawal or consumer debt.

**User validation:** required if A1/R9 or L1 is used by an alpha participant.

## 17. R10 — Probabilistic and planning decision UX

Implement PFA-UX-010 through PFA-UX-013 and make probability/distribution and strategy-comparison outputs understandable. Planning comparison surfaces in R10 require P1 for the enabled decision set; P2 is required only for an enabled automated stochastic optimization/recommendation surface:

- deterministic and stochastic views of the same material metrics;
- deterministic preview auto-refresh after validated committed/debounced edits;
- stochastic rerun only after explicit user action on confirmed/saved changes;
- percentile fan/range charts;
- threshold probabilities;
- liquidity-shortfall probability;
- scenario probability deltas;
- calibration/model-assumption disclosure;
- explicit stale status when model inputs changed after the last stochastic run;
- Forecast Basis visibility sufficient to distinguish apples-to-apples comparisons from historical snapshots;
- ability to rerun two saved plan/scenario definitions under one selected common Forecast Basis for normalized decision comparison;
- clear distinction between a durable saved plan definition and a pinned stochastic forecast snapshot;
- saved-snapshot/recovery management using a count-oriented user model rather than exposing backend byte accounting;
- drill-down to regenerated or retained representative deterministic paths/explanations;
- strategy views that identify material decision differences, goals/constraints, tradeoffs, evaluation fidelity, and capability limitations rather than presenting an unexplained score;
- explicit distinction between a modeled recommendation, a bounded comparison, and any claim of exhaustive optimality.

Retain deterministic views for immediacy, audit, and explanation; do not present them as the single expected future.



**R10 user validation:** required. Closeout instructions SHALL cover comprehension of deterministic versus stochastic views, stale/rerun behavior, probability language, scenario/strategy comparison, recommendation limitations, and whether the result supports an actual planning decision.

## 18. R11 — Private-alpha readiness / stabilization-exit gate

This is the exit gate from the post-PR21 personal-use stabilization period, not the beginning of stabilization.

Before private-alpha infrastructure:

- O1 onboarding dry runs establish and meet an explicit pre-infrastructure time-to-first-useful-forecast/manual-effort target using the intended onboarding paths, and the workflow does not require burdensome field-by-field transcription of the household;
- the assisted-input architecture preserves factual-versus-planning semantic categories, candidate review, provenance, ambiguity handling, idempotency, and the privacy boundary required by PFA-ONB;
- performance, convergence, memory, and per-run compute-cost budgets are documented and met for supported realistic use, with explicit cost-per-rerun measurement/estimation for every enabled stochastic execution placement;
- Golden, realistic-household, and computationally complex/stress fixtures pass their applicable correctness/performance checks and their coverage inventories show the supported product is exercised materially beyond the simple Golden Household;
- **#108** eight intentionally diverse, synthetic, prepopulated alpha households are independently selectable/resettable with zero manual entry and at least four genuine independently saved comparable alternative plans per model (following #105); their available cash flows, liabilities, holdings and supported forecasts reconcile, and advanced unsupported financial/tax outputs are explicitly gated;
- D1 is complete on merged main: every original PFA-DET deterministic use case has an independently specified truth-table test, the combined realistic household reconciles, source-of-funds constraints are enforced, **U1 guided UX is audited/merged, and uncoached product-owner D1 UAT is accepted**; completion of Issue #70 or PR #89 semantic merge alone does not satisfy this gate;
- D2 is complete on merged main: Social Security/pensions, expanded retirement plans and Roth-conversion paths, common consumer debt, Medicare/health premiums/FSA, TIPS/EE bonds, and 529 plans/rollovers have independent deterministic evidence plus D2-D combined-household reconciliation and accepted UAT;
- current-state UI is responsive;
- deterministic forecasts do not block the UI;
- stochastic forecasts are reproducible and convergence metadata is interpretable;
- common-random-number scenario comparison works where applicable and comparison UX distinguishes shared-Forecast-Basis decision comparisons from non-normalized historical snapshots;
- user-facing stochastic outputs have applicable tax/calibration completeness;
- the mandatory PFA-TAX-016 private-alpha tax slice is complete: wash-sale rules, capital-loss netting/carryforward, tax-loss harvesting evaluation, and bounded 1031 exchange mechanics are authoritative and verified;
- major UAT editor/UX defects are resolved;
- caching/persistence cannot make stale results look current or destroy the last successful result on failed rerun; saved plans are independent from derived results; recovery/grace-period behavior, snapshot limits, deduplication, and aggregate-only stochastic storage are exercised;
- A1 concentration safeguards exist;
- P1 deterministic strategy-evaluation foundation **and the bounded deterministic portfolio optimizer required by PFA-INV-024** are implemented for the supported alpha planning decision set, with understandable tradeoffs and capability diagnostics; stochastic optimization/P2/P3 are not required unless an enabled alpha feature depends on them;
- any enabled portfolio-planning or insurance-planning recommendation surface meets the applicable PFA-INV/PFA-INS requirements, while unsupported domains remain explicitly capability-gated;
- full R9 is completed if the initial alpha cohort requires it, otherwise it remains an explicit tracked TODO;
- workplace retirement plan loans (L1/PFA-INV-023) are implemented if an alpha participant requires them; otherwise they remain an explicit tracked post-alpha TODO and are not silently treated as ordinary debt/withdrawals;
- privacy/persistence boundaries remain suitable for personal use.

**User validation:** required. The milestone closeout SHALL provide a focused end-to-end private-alpha readiness checklist. Automated CI/financial verification SHALL pass before asking the user to perform UAT.

Private-alpha infrastructure remains governed by the system/software architecture and begins after this gate. The private-alpha launch itself remains blocked until the O1 onboarding pipeline is wired through the secured shared-service authentication/persistence/privacy boundary and an end-to-end onboarding dry run confirms that the launch target still holds with the deployed architecture.

## 19. P3 — Integrated cross-domain financial planning and optimization

P3 is the long-term integration track after P1 and the applicable domain capabilities mature; it additionally depends on P2 for stochastic automated optimization. It combines supported planning decisions across portfolio/investments, taxes, insurance, retirement, debt, liquidity, and other future domains without moving their financial formulas into the optimizer.

As tax coverage matures, P3 explicitly includes comprehensive applicable-law tax-strategy optimization across supported federal, state, local, and other tax rules. Tax-sensitive search SHALL remain grounded in the authoritative tax engine's jurisdiction composition, multi-period state, rule versions, and explicit unresolved legal predicates. The planning objective SHALL remain the household's broader supported financial goals rather than tax minimization in isolation.

P3 SHALL remain capability-composable: portfolio-only, tax-aware portfolio, tax-strategy, and broader integrated planning may be exposed independently or together. Future product tiers MAY gate access to larger planning suites, search breadth, or higher-cost evaluation, but commercial entitlements SHALL NOT change authoritative financial semantics or make a lower tier silently less correct within an enabled capability.

P3 SHALL use progressive evaluation rather than brute-force high-fidelity Monte Carlo across every possible combination:

```text
feasibility/rule screening
        ↓
fast deterministic evaluation
        ↓
candidate generation/search
        ↓
bounded stochastic evaluation
        ↓
eliminate dominated/unpromising candidates
        ↓
higher-confidence finalist evaluation
        ↓
explain material tradeoffs and limitations
```

The portfolio capability (PFA-INV) and insurance capability (PFA-INS) may be implemented incrementally as real planning use cases require them. Full P3 is not a blanket R11/private-alpha prerequisite; however, the product SHALL NOT market or present an unsupported domain as part of a comprehensive recommendation.

**User validation:** required for each integrated planning surface introduced to normal users.

## 20. Explicit deferred-capability/TODO register

The following items SHALL remain visible until closed:

- **Full concentrated issuer + RSU/employer-risk stochastic modeling (R9):** conditional pre-alpha, but mandatory future capability if not completed before alpha. Trigger earlier if an intended participant has material concentrated stock or equity compensation.
- **Advanced portfolio-planning depth (PFA-INV):** allocation optimization beyond the required deterministic floor, broad rebalancing policy, account-location optimization, security selection, and other advanced planning may remain incremental. The D1+D2 deterministic account/instrument/contribution/conversion/funding mechanics named by PFA-DET/PFA-INV are **not deferred** and are required before R5.
- **Advanced insurance planning (PFA-INS):** probabilistic claims, coverage optimization, underwriting/product-specific recommendation logic, and unsupported policy families may remain incremental. D1 deterministic premiums/payouts plus D2 health-insurance and Medicare premium mechanics required by PFA-DET/PFA-INS are **not deferred** and are required before R5.
- **Stochastic strategy optimization (P2):** may remain post-alpha if alpha offers explicit scenario/strategy comparison rather than automated optimization; trigger before exposing an automated stochastic strategy recommendation.
- **Integrated cross-domain optimization (P3):** long-term product capability spanning the supported tax, investment, insurance, retirement, debt, liquidity, and future planning domains, including comprehensive applicable-law tax-strategy optimization as rule coverage matures. It is intentionally not a blanket private-alpha prerequisite, and its domain modules remain independently exposable through capability-scoped planning.

- **Contextual education and conversational what-if financial guide (PFA-ADV):** future, optional capability that explains financial concepts and source-backed forecasts *and* helps users create and simulate alternate financial plans from conversation. It asks for missing planning inputs, distinguishes illustrative assumptions, presents editable draft changes, explains comparable tradeoffs, and requires explicit approval before independently saving a plan. **No financial/securities advice, position recommendations, or autonomous authoritative edits.** Depends on existing O1 candidate/provenance semantics, P1 independent plan/scenario management (#105), authoritative simulations, and U1 accessible chart/explanation surfaces. This additional advisor feature is not a P1/#105/R11/private-alpha requirement. **Trigger:** post-alpha gated feature planning after accepted plan authoring and the requisite privacy/provider/tool-boundary review; alpha education-only experiments remain optional.
- **AI tool orchestration gateway (future implementation choice):** evaluate a provider-neutral, read-only-first, typed/permission-controlled gateway for authoritative contextual reads, user-directed candidate-plan authoring, simulation preview/comparison and explicit save approval. The conversational plan workflow is an approved future *product requirement*; its exact gateway architecture is undecided. **Trigger:** stable P1/#105 identity, authoring, preview/run and approval seams with a demonstrated user workflow; not mandatory for O1/P1 or R11.
- **MCP adapter for external AI clients (future idea):** consider an authenticated MCP surface over explicitly reviewed gateway operations so participating external assistants could inspect authorized finance results. Requires cross-household authorization, privacy, provider consent and threat review. **Trigger:** real external-client demand and a secured shared-service architecture; not a substitute for the embedded contextual guide.
- **Optional ChatGPT-plan allowance / API provider path (future idea):** evaluate participating-app Sign in with ChatGPT delegated plan usage, subject to commercial availability/eligibility; retain separately billed API-provider fallback and explicit user-facing usage budgets. **Trigger:** post-alpha cost/privacy/vendor evaluation. Ordinary ChatGPT subscriptions alone do not grant API billing credits.

Additional deferred capabilities may be added here only with an owner/trigger or planned milestone; deferral SHALL NOT silently erase a requirement.
