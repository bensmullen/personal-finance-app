---
name: pfm-verify
description: Interpret GitHub CI/heavy-validation evidence for the Personal Finance App. Local Codex implementation turns do not run verification.
---

# PFM Verification

GitHub Actions runs ordinary verification. Under the ordinary one-publication Stop, the independent
reviewer observes the results.

## Ordinary verification

GitHub Actions determines required gates from changed paths using the repository
verification planner. It may run specification/traceability/editor checks,
architecture validation, Codex-tooling policy tests, TypeScript typecheck,
unit/property tests, web build, and Playwright E2E.

The aggregate `test` gate is authoritative for ordinary pre-merge verification.

The reviewer owns exact-head observation after ordinary publication. The issue-pinned
[native Goal CI exception](../../../docs/development/native-goal-ci-loop.md)
requires a verified same-PR head, the selected plan, every selected job and
shard, the terminal workflow attempt, and a verified managed review disposition.
An admitted opt-in uses only the hook's literal reads in the original owning
turn. Independent review remains required.

## Heavy engineering validation

Use the manually triggered engineering-validation workflow for expensive work:
- performance/baseline capture;
- stochastic/convergence/resource validation;
- onboarding dry-run instrumentation;
- provider/live-adapter integration when the corresponding script and approved
  secret boundary exist.

Heavy validation never runs inside a Codex coding turn.

Full representative/stress/scaling/convergence/provider workloads assigned to
heavy validation must not silently migrate into ordinary CI. Bounded correctness
smoke coverage remains allowed where explicitly appropriate.

## Failure handling

When a gate fails:
1. inspect the concise CI diagnostic;
2. identify the exact failure class and changed surface;
3. have ChatGPT produce a focused `PFM_TASK_V3` repair handoff with the exact
   failure evidence and narrow `ALLOWED_PATHS`;
4. resume the existing remote PR branch with
   `tools/codex/bootstrap-pr.sh resume <branch>`;
5. do not ask Codex to reproduce the failure locally unless repository policy is
   intentionally changed in a dedicated framework PR.

An admitted native Goal collects every selected failure and its bounded
diagnostics before an in-scope repair. A failed unit shard requires the
same-run, same-attempt diagnostic artifact and its complete assertion
inventory. CI and managed review share three
repair pushes. Follow the native Goal CI contract for selected skips,
incomplete evidence and uncertain review. Feasible original-scope work remains
in the owning turn. Green CI can coexist with a verified actionable review
finding. Further publication still requires exact-head repair evidence.

For a Level-1 path gap, the reviewer amends the original issue after a clean
published Stop and validates the saved V3 with the actual parser. A fresh
session takes the amended grant under the ordinary one-publication Stop.

Never change golden/financial expectations merely to make a gate pass.

For multi-period or high-volume boundary changes, review a bounded test that
reuses one large source across many records, checks source-ref tampering and
preserves all occurrences/economics. Inspect serialized payload sizes and unique
source counts; do not infer browser heap or disk usage from trace bytes. Keep
649-month/heap benchmarks in independently triggered engineering validation.
