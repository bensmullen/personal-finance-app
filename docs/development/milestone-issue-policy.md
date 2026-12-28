# Roadmap Issue Traceability Policy

**Status:** required project planning discipline  
**Owner:** ChatGPT product architecture / milestone review layer  
**Allocation authority during shadow:** `docs/development/milestone-issue-register.json`  
**Controlled milestone authority:** `docs/specs/roadmap/post-pr21-implementation-roadmap.md`

## Purpose

An open backlog issue is not a guaranteed future deliverable merely because its GitHub text says “before private alpha.” Every work issue needs one explicit milestone owner and a **first mandatory stage gate**. The roadmap defines sequencing; the issue register maps GitHub IDs to that sequencing. GitHub's live issue/PR state is authoritative for completion; the register is a planning index, not a copied status database.

**Authority boundary** — The register holds stable delivery metadata and success intent. The original GitHub issue owns the approved outcome, financial decisions and exclusions. The [native operating policy](agent-operating-policy.md) governs branch ownership and implementation. The roadmap owns sequencing and product commitments.

## Issue lifecycle

1. **At creation**, classify each non-learning issue on GitHub. Include its owner stage, first mandatory gate, dependencies, controlled requirements and success intent. This lightweight classification can precede coding. Include the register row, dependency edges and traceability tests in the **same implementation PR**. Do not require a registration-only PR, preliminary merge or full CI cycle just to begin work. A pending register row is a visible reconciliation obligation until reviewed and merged.
2. **Before a milestone handoff or closeout,** re-read the **live** GitHub open/closed status for that stage's listed issues, inspect current roadmap and requirement authority, reconcile issue/PR closure, and check that no newly opened non-learning issue is missing from the register. Do not let a stage complete with an unresolved mandatory item unless the product owner explicitly changes the stage/gate in the controlled roadmap. An investigation is complete only when the cause and any necessary repair follow-up have a linked resolution.
3. **Classify a change by authority before editing planning files:**
   - **Task-local (Level 1)** — Keep repairs within approved semantics and the same delivery graph on the original issue and feature branch. The implementer owns caller coverage, tests and ordinary technical decisions.
   - **Delivery graph (Level 2):** A new mandatory non-learning issue, changed first mandatory gate/owner, dependency, consolidation or requirement allocation requires a register update reviewable alongside the implementation and the normal live-issue traceability check. Update the roadmap **when the change affects milestone sequencing, commitments or release gates**, not just because a register row changed. Keep both aligned when those shared facts change.
   - **Product/architecture authority (Level 3):** A change to supported financial meaning, provenance/source authority, tax/legal rules, key public interfaces, user commitments or release acceptance needs a resolved PM decision and the applicable canonical spec, ADR and/or controlled roadmap update. Also change the register only if its delivery graph or requirement ownership changes. Never relabel this as a path-only repair.
   Preserve existing first mandatory gates; never silently downgrade “before private alpha,” waive original-source evidence, or delete a mandatory row. Preserve one active writer, authenticated source contracts, selected exact-head implementation CI and independent QA.
4. **When work is completed,** close the corresponding issue against merged and audited evidence, and keep the historical register record as an auditable link (the item need not remain open). Do not mistake “PR merged” for completion of a distinct human-UAT or financial-readiness gate.
   Reconcile the current issue and review evidence under the [handoff policy](handoff-authoring-policy.md).
5. **When an issue is consolidated into another,** copy its complete acceptance criteria into the surviving open issue, then close the superseded issue as duplicate with a direct link. Remove the closed issue from the active gate list, keep a `closed_consolidations` historical row pointing to the survivor and original gate, and verify the surviving stage still blocks on the moved work. This is not product completion.
6. **When a candidate/agent-lesson issue is created,** use the separate `agent-learning-policy.md` candidate registry and dispositions, not this product-stage gate.

## Stage-gate preflight

- **U1/D1**: verify current final owner #120 uncoached UAT AND inherited mortgage funding reconciliation (formerly #99/#94). D1-C PR #89 and U1B phases already merged are not, by themselves, D1 acceptance.
- **D2/R5**: #103's entire unimplemented withdrawal/RMD scope is administratively consolidated into D2-A #146. Verify all consolidated owners #146/#147/#148 and shared-seam/integrated closeout #149, plus completed prep #114. Domain backend and early interface work may run during U1 #120 after approved financial contracts; final D2-D needs accepted U1 UAT and combined household integration.
- **R11/private alpha**: verify BOTH dividend reinvestment and personally funded contribution scheduling in #100 (former #104), plus #101, #102 and #105, plus every other normative R11 checklist item; a completed issue register does not replace R11's wider requirements.
- **Legacy administrative queue**: reconcile the nine historical open implementation issues in the register using merged-PR evidence; do not infer unfinished functionality merely from their open issue state.

## Verification limits

`test/milestoneIssueRegister.test.ts` validates static register identity, gate mapping, dependency consistency and roadmap linkage in ordinary CI. The separate GitHub Action `.github/workflows/issue-milestone-traceability.yml` also checks **live** open non-learning issues when an issue opens/reopens/is edited, when the register/check changes in a PR, and weekly. The report lists every missing issue number. Only an issue event with that issue as the sole gap can warn while its classification is pending. PR, scheduled and manual checks fail on any missing row. The workflow is active on main; its status must be checked when a new issue is created or the register changes. Candidate issues remain covered by their separate learning registry. Before every milestone handoff and closeout, human/ChatGPT reviewers must still inspect live issue state and substantive acceptance evidence; a green coverage check alone cannot prove that an issue is complete.

An issue-event gap against main may remain visible during development. Require complete live coverage on the combined PR before merge and on main before release. Actual prerequisite work still needs merged acceptance. Dependency-cycle checks, source and replay review, financial acceptance and independent PM UAT remain mandatory. Only the PM merges.

## Metadata shadow and reviewed cutover

During shadow, continue the issue lifecycle and register requirements above. The live workflow publishes a read-only comparison of the register, its lossless import and the observed GitHub issues. Historical and consolidated records remain in the comparison after closure. Labels and Projects can display the allocation.

After independent review and explicit PM approval of a coordinated cutover, assign ordinary tasks within approved goal, stage, first gate and requirement boundaries through a validated `PFM_TASK_META_V1` block on the live issue. Existing controlled commitments still require their applicable review and canonical updates. The register becomes a generated snapshot for offline planning, including source and freshness. Check live metadata coverage before acceptance. Issue closure still requires separate acceptance evidence.

The [migration runbook](goal-framework/metadata-migration.md) records the rollout, the write boundary and the rollback inventory.
