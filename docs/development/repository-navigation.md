# Repository navigation

This is a task-entry map, not a financial specification, capability-completion
claim, public-API promotion or write grant. Start with one relevant row; expand
through actual callers and material branches. The live task issue owns scope
and acceptance. Do not preload every linked file or copy this map into every
handoff. Update a row when moving its entry point; CI checks local link targets.

## Authority and operating guidance

Use the [specification manifest](../spec-manifest.json) to locate the owning
capability by domain/requirement prefix, then only the needed sections. Use the
[requirements index](../specs/verification/requirements-index.json) when
requirement-level traceability is relevant. The
[canonical schema](../personal_finance_canonical_schema_v1.0.json) and
[executable financial semantics](../personal_finance_executable_financial_semantics_v0.1.md)
outrank implementation. [Architecture](../architecture/system-software-architecture.md)
and [ADRs](../architecture/adr/README.md) explain boundaries and decisions.

[Root guidance](../../AGENTS.md) routes operating actions to the detailed
[operating procedures](agent-operating-policy.md), [handoff policy](handoff-authoring-policy.md)
and [verification policy](verification-policy.md). For a changed file, inspect
ancestor `AGENTS.md` files explicitly; root-launched sessions do not imply
automatic descendant loading. Existing scoped guidance includes
[application](../../src/application/AGENTS.md),
[simulation](../../src/simulation/AGENTS.md), [UI](../../ui/AGENTS.md) and
[documentation](../AGENTS.md). Discover any additional ancestor guidance from
the current tracked tree, rather than treating this list as exhaustive.

## Capability entry points

These are concrete navigation roots, not a complete call graph. Specification
prefixes below are search keys for the manifest/index, not new requirements.

| Task / authority lookup | Start here | Follow through | Relevant test roots |
| --- | --- | --- | --- |
| User-authored facts and application behavior; PFA-UX | [Application facade](../../src/application/personalMvp.ts), [compiler entry](../../src/application/compiler/index.ts) | [UI shell](../../ui/PersonalFinanceApp.tsx), [entity editor](../../ui/EntityEditor.tsx), [compiler](../../src/application/compiler/), [browser journeys](../../e2e/) | [Household projection](../../test/personalHouseholdProjection.test.ts), [browser journeys](../../e2e/) |
| Wages, payroll contributions and health deductions; PFA-DET / PFA-TAX / PFA-INS | [Cash-flow compiler](../../src/application/compiler/cashFlow.ts), [payroll writer preparation](../../src/simulation/payrollContributions.ts) | [Wage originals](../../src/simulation/d2/integration/householdWages/), [VS2 execution](../../src/simulation/verticalSlice2.ts), [reference VS2](../../src/simulation/r3/referenceVerticalSlice2.ts), [tax participant](../../src/simulation/tax/participant.ts), [canonical state](../../src/state/index.ts) | [Payroll contributions](../../test/d1PayrollContributions.test.ts), [withholding](../../test/payrollWithholding.test.ts), [integrated D2](../../test/d2/integrated/) |
| Shared consumer debt and BANK contention; PFA-DET | [Debt compiler sources](../../src/application/compiler/b1Sources.ts), [B1 composition](../../src/simulation/d2/integration/b1Shared/) | [Scheduler](../../src/simulation/intraperiodScheduler.ts), [household execution](../../src/simulation/householdExecution.ts), [reference execution](../../src/simulation/r3/referenceHouseholdExecution.ts), [state](../../src/state/index.ts) | [B1 composition tests](../../test/d2/integrated/b1Shared/), [kernel parity](../../test/r3HighThroughputKernel.test.ts) |
| Medicare route originals, mixed SSA/BANK and due history; PFA-DET / PFA-INS | [Module contract](../../src/simulation/d2/integration/medicareRoutes/README.md), [route execution](../../src/simulation/d2/integration/medicareRoutes/execution.ts) | [Month descriptor](../../src/simulation/d2/integration/medicareRoutes/monthDescriptor.ts), [run scope](../../src/simulation/d2/integration/medicareRoutes/runScope.ts), [state](../../src/state/index.ts), [replay](../../src/simulation/r3/replayArtifact.ts) | [Medicare integration tests](../../test/d2/integrated/medicareRoutes/) |
| Replay, source reobservation, worker or monthly-result problems; PFA-DET / PFA-PERF | [Application forecast](../../src/application/householdProjection.ts), [portable replay](../../src/simulation/r3/replayArtifact.ts) | [Monthly money](../../src/application/monthlyMoney.ts), [interactive forecast](../../src/application/interactiveForecast.ts), [worker execution](../../ui/forecast/execute.ts), [protocol](../../ui/forecast/protocol.ts), [controller](../../ui/forecast/controller.ts) | [Portable checkpoints](../../test/portableHouseholdReplayCheckpoints.test.ts), [kernel parity](../../test/r3HighThroughputKernel.test.ts), [integrated D2](../../test/d2/integrated/) |
| Agent scope, policy, lifecycle or publication problems; goal-framework requirements | [Framework guide](goal-framework/README.md), [scope discovery](../../tools/codex/goal-framework/scope-discovery.mjs), [scope coordinator](../../tools/codex/goal-framework/scope-coordinator.mjs) | [Native hook entry](../../.codex/hooks/pfm-hook-entry.py), [policy](../../.codex/hooks/pfm-policy.py), [bootstrap](../../tools/codex/bootstrap-pr.sh), [execution boundaries](goal-framework/execution.md), [context/baseline](../../tools/codex/goal-framework/context.mjs) | [Scope coordinator](../../test/goalFrameworkScopeCoordinator.test.ts), [lifecycle](../../test/goalFrameworkLifecycle.test.ts), [tooling self-tests](../../tools/codex/tooling-self-test.mjs) |

Health/FSA, retirement, education and fixed-income families also have their
original evaluators under [D2](../../src/simulation/d2/). Locate their governing
specification and concrete integration writer before asserting physical
completion. A proposal, source binder or enum is not proof of actual posting.
The map deliberately does not duplicate current issue/PR status.

## How to trace a change

Use [existing scope discovery](../../tools/codex/goal-framework/scope-discovery.mjs)
for commit/tree-pinned forward and reverse dependency evidence. It distinguishes
static, type, dynamic, require and URL occurrences and reports gaps/limits.
An import edge is not a function-call, financial branch or authenticity proof.
Do not replace partial evidence with a claim of complete scope.

For affected cross-layer work, apply the existing handoff closure review:
source/evaluator → alternate selected writers → actual journal/claim →
archive/replay → last externally observable result/callback. Include the
independent reference, warm/cache and cold-worker paths, and zero/no-election
branches when relevant. Identify the owner of registration/bootstrap side
effects, not just the function that consumes them. Keep purpose-specific source
checks distinct even when their input bytes match.

Root `src/*.ts` compatibility facades are not places for new engine logic.
`verticalSlice*`, `d2` and `r3` are retained implementation names; discover their
current role from contracts/callers instead of renaming them for aesthetics.
UI imports of compiler leaves are existing dependencies, not permission to
widen the application's public interface. Reference evaluators must retain
independent execution/oracles rather than aliasing optimized implementations.

## Debug from the observed boundary

| Symptom | Inspect first | Keep distinct |
| --- | --- | --- |
| Rejected input or missing financial source | Owning compiler/qualifier and its direct negative test | Unsupported input, source invalidity, absent permission and lack of cash |
| Wrong/absent financial effect | Selected writer, canonical transaction/claim and committed state | Proposal versus posting; recognition versus settlement; preview versus selected execution |
| Replay/worker result differs | Replay codec, source registry installation and actual final release owner | Warm versus cold, historical versus current observation, complete versus incomplete prefix |
| Agent blocked before edit or publication | Exact hook phase, receipt, Git state and current grant | Git readiness, receipt ownership, native permissions, remote acknowledgement and CI acceptance |
| CI failure | Exact-head selected job/shard receipt and first failing boundary | Assertion failure, process failure, environment skip, timeout and unavailable evidence |

Use synthetic fixtures and bounded diagnostics. Preserve exact diagnostic
identity, source/cutoff/run identity where needed, and causal phase without
logging raw financial histories, credentials or personal records. Fix all
confirmed sibling failures in the same issue; do not widen grants from this map.

## Maintenance and limits

The existing architecture command also runs the small navigation checker.
It checks tracked root-to-guide byte chains against the checked-in Codex limit,
plain local Markdown file/directory links in this map and root guidance, and
required guidance entry points. It refuses unsupported tracked override/fallback
configuration rather than claiming a complete instruction chain. It does not
load global user guidance, run Codex, grant writes or certify effective native
instruction delivery. No new routine operator gate or local-verifier permission
is created. Runtime configuration/permission evidence remains under the
existing framework qualification process.

The architecture boundary check covers tracked TS/TSX sources in `src`, `app`
and `ui`. Literal deferred imports, require forms and module-relative URL
references participate in layer checks; deferred imports and URLs are not
misreported as synchronous module-initialization cycles. Nonliteral loading is
reported as unresolved, not treated as complete. Tool `.mjs`, Python/host
protocols, aliases and arbitrary computed loader APIs remain outside a claim
of complete application dependency analysis; scope discovery and review retain
those limits. Do not infer total call-graph coverage from a green checker.
