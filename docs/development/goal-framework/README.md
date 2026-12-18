# Goal-driven development framework

**Decision:** four-phase direction and authority model approved by the PM.  
**Delivery owner:** [goal #362](https://github.com/bensmullen/personal-finance-app/issues/362).  
**Status:** implementation reference, not enabled runtime or task readiness.  
**Planning baseline:** `528520738a46c8f4d117990e5c421908fcb47b8c`, recorded 2026-11-24.

## Purpose and authority

Deliver autonomous bounded tasks inside approved goals, verified hybrid local/cloud execution, safe parallel development, independent QA and eventually delegated eligible merges. Optimize accepted capability delivery per TOTAL coordinator/worker usage, without trading financial correctness, privacy or human UAT authority for throughput.

Current AGENTS, handoff, verification and learning policies remain operative until reviewed changes implement the relevant transition. Planning approval enables neither native Goals/subagents, unattended bootstrap nor merges. No paid API fallback, real financial data, blanket paths or self-approved weakening of controls. Existing D1/D2/private-alpha obligations are unchanged; this engineering track is not a new product prerequisite.

Read [requirements](requirements.md), [interfaces](interfaces.md), [verification and metrics](verification-and-metrics.md), and the detailed [audited safety controls and incremental rollout](safety-and-rollout.md). The latter makes budget/cancellation, approval isolation, app performance and rollout edge cases explicit acceptance; it does not replace these requirements. [plan.json](plan.json) maps owners, dependencies, verification and recommended delivery waves.

## Source of truth

| Information | Location | Update trigger |
| --- | --- | --- |
| Stable requirements, interfaces and exits | This package | Approved scope/interface change |
| Current task scope and acceptance | Original child issue | Handoff, cohesive scope correction, substantive audit |
| Progress, blockers and activation | #362 | Accepted increment, phase, pilot or material decision |
| Actual execution evidence | Exact PR/head, all selected CI and bounded artifacts | Execution; preserve provenance and coverage |
| Usage/performance | Compact versioned artifacts linked from #362 | Prospective baseline and each adopted increment |
| Stage allocation | Existing register until GF-02's reviewed migration | Delivery-graph change, never daily status |
| Superseded history | Linked comments/artifacts | Operative context replaced |

Dot memory, issue closure and a merged technical PR are not approval, native compatibility or goal completion. Do not maintain a second status spreadsheet in repository files.

## Implementation contracts and dependencies

| Package | Issue | Phase | Prerequisites | Deliverable |
| --- | --- | --- | --- | --- |
| GF-01 | [#363](https://github.com/bensmullen/personal-finance-app/issues/363) | P1 | Planning PR merged | Pure authority/APIV and versioned contracts |
| GF-02 | [#364](https://github.com/bensmullen/personal-finance-app/issues/364) | P2 | GF-01 | Lossless operational metadata migration |
| GF-03 | [#365](https://github.com/bensmullen/personal-finance-app/issues/365) | P2 | GF-01 | Idempotent lifecycle and workspace safety |
| GF-04 | [#366](https://github.com/bensmullen/personal-finance-app/issues/366) | P2 | GF-01 | Evidence and applicable-household pre-UAT gate |
| GF-05 | [#367](https://github.com/bensmullen/personal-finance-app/issues/367) | P2 | GF-01 | Usage, reservations, models and safe context |
| GF-06 | [#368](https://github.com/bensmullen/personal-finance-app/issues/368) | P3 | GF-02–05; accepted P2 | Certified local/cloud adapters |
| GF-07 | [#369](https://github.com/bensmullen/personal-finance-app/issues/369) | P3 | GF-02–05; accepted P2 to start; GF-06 to complete full pilot/close | Supervised coordinator MVP, then certified parallel scheduler and real pilot |
| GF-08 | [#370](https://github.com/bensmullen/personal-finance-app/issues/370) | P4 | Accepted GF-07/P3 | Disabled-by-default merge/UAT controller |
| GF-09 | [#371](https://github.com/bensmullen/personal-finance-app/issues/371) | P4 | GF-07, GF-08 | Measured optimization, mutation and final pilot |

The PM approved a bounded, single-writer foreground qualification exception for #369 with #368 paused. It is limited to the approved isolated nonfinancial canary after independent review, merge, task-specific activation and actual host enforcement evidence. The local entrypoint uses the existing GF-05 ledger, separate dedicated implementation and review accounts, and a signed one-use admission. The qualification cap is one initial implementation turn and one independently reviewed repair. Full P3 exit and P4 retain the certified local/cloud dependencies. See [pilot qualification](pilot.md#one-supervised-writer) and [foreground provisioning](execution.md#run-one-foreground-supervised-pilot).

**Recommended dispatch order (PM-approved 2026-12-08):** #363 → #367 + #366 → #365 → #364 → #369 supervised MVP → reassess #368 → complete #369 certified pilot → #370 → #371. The plan/register dependency lists describe eligibility to start implementation; the full pilot/closure gate below remains mandatory. #370 explicitly depends on both #368 and #369; no P4 bypass. Initially one supervised operator-owned manual-V3 writer; existing global maximums of two writers, two read-only workers and two published outcomes awaiting review are unchanged and require certified/admitted execution before parallel adoption. Actual writers require disjoint files AND logical interfaces/state/fixtures.

Do not postpone all benefit until Dot is available: accept independently useful operator-run reports, scope/preflight checks and shadow migration in P2. Record measured friction/cost before wider adoption. Probe unsupported native capabilities read-only in P1; certify paid/native execution only with enforced budgets and stop behavior in P3. Shadow scheduling precedes one live writer, which precedes two. Goals/subagents remain opt-in, not a default fan-out. Detailed increment/canary gates are in safety-and-rollout.md.

One issue normally owns one coherent reviewable PR outcome, including its internal checkpoints and related repairs. Do not create micro-issues, bootstrap tasks or scope PRs for every step. Complete reachable-path discovery beats repeated one-file permission repairs. Parent containment is not a cyclic task dependency.

## Supervised operational MVP (delivery reset)

PM decision 2026-12-08: pause further custom VM, Alpine acquisition, guest builds and native qualification experiments under #368. Preserve all accepted evidence and original native safety requirements. Darwin is an optional feasibility candidate, not an architectural prerequisite. #368 remains open; future work needs a separately reviewed bounded architecture decision with explicit diagnostic exit and cost limits. No extra native boot, paid probe or certification is authorized.

Start #369 after this planning change merges and existing P2 acceptance, live contract and worktree gates are confirmed. First deliver a bounded read-only CI-to-review queue/notification candidate: use trusted GitHub metadata and exact current PR heads, deterministic event/reconciliation logic, finite limits, no model polling or mutation. Reuse the existing operator-owned manual V3 route; do not invent a launch, reviewer, notification or background API. Then selectively consolidate routine task preparation/repair handoff and pilot one operator-controlled writer using existing permissions; no automatic launch, new trust exceptions, native subagents or merge. Only a separately approved and independently reviewed increment may adopt a new effect. Keep actual full #369 acceptance (parallel pair, two independently reviewed outcomes, recovery, native event evidence) and GF-06 certification gates outstanding.

Measure comparable routine PM interventions, CI-to-review lead time and backlog using existing GF-M03/M04/M09 and resource coverage. Aim for 50% fewer routine interventions, zero paid CI polling and no bespoke routine coordination scripts; these are experimental targets, not achieved claims or safety waivers. First increment must provide a usable compact exact-head review status with one finite reconciliation path and demonstrate delivery on real ordinary CI before claiming savings. An Actions summary alone is not proof of delivery to ChatGPT or the PM. Record unsupported notification transport explicitly. No extra status-only PR, per-event model call or synthetic native qualification as a prerequisite to this observation-only increment. One coherent issue owns increments and repairs.

## Goal/task right-sizing and forecast-first interpretation

**One cheap sizing choice at existing goal/task planning, not another agent review or approval.** A goal is a bounded, measurable user capability or milestone, potentially delivered through several PRs. Fold an internal step with no independent acceptance into its existing issue; split a sprawling goal with unrelated financial decisions, incompatible owners or no testable exit into coherent subgoals. A V3 issue normally owns one independently reviewable PR result, including its related repairs and internal checkpoints. Batch small changes sharing authority, owner and tests; split when interfaces, merge order or proof requirements are independently verifiable. A genuinely standalone one-file safety fix may still warrant its own issue. File/line/turn counts are signals, never rigid gates. Record a one-line reuse/batch/split rationale only for non-obvious cases. GF-05 measures happy-path overhead; GF-07 refines the heuristic without extra PM approval.

**Forecast-first economic-value interpretation, subordinate to financial specs:** Prioritize accurate, responsive states users care about (cash, assets/liabilities, taxes, liquidity shortfalls, goals, risk/decision outcomes), not maximal eager accounting detail. Already governing: [PFA-PERF-019–022](../../specs/capabilities/performance-and-execution.md) (shared kernels, bounded history and lazy traces), [PFA-PROB-006/015](../../specs/capabilities/probabilistic-forecasting.md) (aggregate simulations instead of retaining every path), [PFA-PLAN-008](../../specs/capabilities/financial-planning-and-optimization.md) (progressive fidelity), and canonical [executable financial semantics](../../personal_finance_executable_financial_semantics_v0.1.md). Prefer measured incremental reuse, compact references, aggregate outputs and on-demand drilldown when equivalently correct. Preserve exact required money/funding/tax state, source identity, atomicity, needed replay/proof and genuine user-visible capability; don't invent approximate or unsupported economics to save resources. An agent can select the smallest **semantically equivalent** implementation supported by higher authority, with focused invariant/outcome tests. Changes to economics, source permissions or required proof remain PM-owned; no need to escalate ordinary code-shape choices.


## Phase exits

**P1:** Tested goal/authority/APIV, scope census and evidence identities; adversarial stale/revoked/ambiguous approval, unsafe scope and invalid transition cases. Read-only compatibility/trust inventory identifies unavailable interfaces before costly integration. No execution activation.

**P2:** Independently useful metric/evidence and supervised workspace tools; complete legacy-obligation migration equivalence and rollback; denied dirty/foreign/stale grants; bounded duplicate/crash recovery; honest quota and context behavior; wrong-head/household/visual gaps refuse UAT. Native execution is not certified by mocks. Only after shadow proof and review does ordinary issue allocation cease requiring register-only PRs.

**P3:** Deliver the supervised operational MVP incrementally first, then actual local and cloud certification and the full supervised pilot with at least two coherent verified PR outcomes, safe parallelism and a real blocker/recovery case. Both #368 and #369 must be independently accepted before P3 exits. Unsupported modes remain explicit; manual/local-only operation does not complete hybrid acceptance. PM still merges. Model selection, account quota, event wakeups and stop controls must be verified, not inferred from product names.

**P4:** Independently audited merge/UAT controls, isolated targeted mutation, matched-cohort efficiency evidence and final fault-injected pilot. Prove an eligible canary merge and a correctly held UAT-required merge before broader explicitly approved activation; no circular requirement to enable production merging before testing it. Demonstrate kill switch and manual-V3 rollback. All applicable households and actual UI journeys pass before PM UAT. Zero known authorization/merge/UAT bypass is mandatory.

## Decision, dispatch and maintenance boundaries

Autonomous only after applicable implementation/certification: choose approved ready work; discover scope; resolve implementation details; prepare child contracts; make justified same-issue Level-1 corrections between closed turns; launch certified workers and repair within cumulative budgets. Financial/product/privacy/security decisions, release changes, actual UAT and rollout activation remain PM-owned. A shared GitHub login cannot authenticate a human approval. Independent QA is not implementer self-certification.

Before dispatch, re-read saved V3 and current dependencies, audit affected scope once, validate actual parser, check live branch/PR and real operator PR_WORKTREE_READY. Do not infer local cleanliness from remote fetch. Bootstrap remains operator-owned until a certified supervisor is activated. Native inability to cap/stop a run or fence a merge is a capability blocker, never permission to bypass safety.

After substantive review update the ORIGINAL issue with accepted/unmet criteria, exact PR/head/checks, classified failures, scope provenance and next action; re-fetch/revalidate changed contracts. Preserve compact history by reference. Summarize accepted increments and phase/metric/activation changes on #362, not every poll. The lightweight checker establishes mapping and syntax ONLY; it neither starts tasks nor proves runtime safety or financial completion.
