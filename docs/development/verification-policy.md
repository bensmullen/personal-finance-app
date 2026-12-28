# Verification policy — GitHub CI first (2026-12-26)

GitHub Actions is authoritative for ordinary implementation verification.
A Codex checkpoint is **not** a Stop: the agent may continue reading CI,
repairing normal in-scope failures and publishing newer exact-head commits
while the supported session remains active. No extra per-file task grant or
native observer/receipt protocol is required.

## Selected exact-head checks

Read `tools/ci/verification-plan.mjs` and the exact relevant
`test-and-deploy` workflow run/attempt. A selected result requires the
complete selected job set and all selected unit (up to six) and E2E (up to
eight) shards plus aggregate status. Typecheck/build/architecture/tooling/
spec/feasibility gates are evaluated according to that same plan; skipped
unselected jobs are not PASS. Verify head SHA, integration/base and attempt;
pending, canceled, stale, partially selected, or unobserved jobs are not green.

For red CI retrieve each selected failed job's diagnostics/artifact, assemble
all relevant defects (not only the first error) and make the smallest coherent
root-cause patch without weakening legitimate tests or financial semantics.
Commit to the SAME PR and check a fresh exact-head run; keep read polling
bounded (1–2 minutes) and only one relevant run under observation. No default
repair-push count just because a budget was formerly encoded in a hook.
Stop on actual time/usage/access constraints and disclose them precisely.

## Financial and nonfunctional acceptance

For money/tax/source changes require independent literal oracles, exact cents,
effective legal source, original publisher and BANK permission, committed
canonical posting, reference parity, failed-commit rollback, source revocation,
zero/no-election, retained provenance, cold/warm archive replay and final
fresh-worker outward release. Quantify material 1/12/24-period source reads,
payload/caches and execution growth. Test real errors and supported successful
routes. Synthetic providers are testing fixtures, not authenticated production
institutional integrations. No relaxed tests/goldens, CI-only financial
acceptance or PM auto-merge.

Heavy stress/stochastic validation remains a separately selected
engineering-validation responsibility, not added unboundedly to ordinary CI.

## User-experience acceptance

For substantial UI journeys and material shared behavior apply the [UX Quality and AI Audit Contract](ux-quality-ai-audit-contract.md): scope-selected deterministic behavior/accessibility, independent rendered and uncoached goal-based evaluation, financial truth and exact-head evidence. Keep NOT OBSERVED distinct from FAIL and PASS. No automated AI gate or browser permission is activated by this policy. Preserve final PM UAT and independent financial acceptance.

## PM local-verification pause

**Local Codex software verification attempts remain prohibited until the PM
explicitly lifts this pause.** Do not probe Node 22, invoke the old bounded
launcher, run local typechecks/tests/builds/E2E, start test servers, install
packages or use substitute wrappers. Read-only Git and source inspection are
allowed; missing local Node must not cause a task Stop. The old helper/receipt
protocol is historical and inactive when repository hooks are disabled.
