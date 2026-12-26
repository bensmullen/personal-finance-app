# Personal Finance App — Codex engineering agreement

**PM decision, 2026-12-26: Native, outcome-owned implementation.** Codex owns
ordinary engineering and architectural decisions needed to deliver the selected
product capability. **No repo V3 hook authorization, per-file ALLOWED_PATHS,
one-publication Stop or automatic BLOCKED for technical discoveries.**
Historical `.codex/hooks/` and V3 issue fields are inactive and advisory
only; the original issue's product goals, approved financial semantics,
dependencies and explicit exclusions still matter. The active config disables
repository hooks. Do not revive custom GF-06–09/#466, #475's native supervisor
or a new daemon. See [operating policy](docs/development/agent-operating-policy.md).

## Product authority and non-negotiable correctness

Authority: [canonical financial specs](docs/spec-manifest.json), executable
semantics, controlled capability/milestone specs, ADRs, then implementation.
Missing real provider/issuer/legal or financial-product authority means
**truthful INCOMPLETE or explicit PM/source-owner escalation**, never invented
financial transactions or permissive defaults.

- Use exact Money, explicit units/rates/rounding and deterministic economic order.
  Internal periods are half-open `[start,end)`; accounting postings balance
  by currency. No double income/expense recognition, household-owned transfer
  gains, overlapping holdings/containers or uncommitted-state mutations.
- Verify source owners, current authorization, withdrawals/revisions, BANK
  settlement, annual capacity, tax characterization, optimized/reference
  agreement, cold replay, registered workers and final outward release.
  Test real positive and negative branches, including zero/no-election, one
  cent, failed commit and invalid source. Never treat modeled forecast entries
  as authenticated posted transactions.
- Preserve privacy, accessibility, security, idempotency, provenance and
  bounded 1/12/24-period source/serialization growth. Do not duplicate large
  original books or leak sensitive financial data.
- No test/golden weakening, source/law fabrication, new secrets or broad
  production privilege to make CI green.

## Ownership and autonomy

Take one **open original GitHub issue or approved product objective** and its
existing feature branch/PR. Treat previously listed `ALLOWED_PATHS` as
orientation, not a hard write gate. Make required changes to callers, types,
tests, architecture and documentation across the affected codebase without
requesting another per-file grant. Search relevant [navigation](docs/development/repository-navigation.md)
and applicable nested `AGENTS.md`, not the entire policy/archive history.

Codex handles ordinary defects, refactoring, CI failures, integration
adjustments and technically resolvable questions **without PM intervention**.
Keep working through the capability, including material sibling branches and
review feedback; a published checkpoint is NOT task completion. Request PM
input only for a new consequential product/financial/tax/legal decision,
unavailable authenticated outside authority, security/privacy risk, or a
genuine competing writer/ownership conflict. Technical uncertainty is research
and implementation work, not a PM-level blocker.

**One active writer per Git branch/worktree.** Parallel tasks use distinct
branches; coordinate shared interfaces and do not change another active
writer's work without coordination. Preserve existing worktrees and commits.
Never reset/clean around ambiguous state, force-push, modify `main` directly,
merge PRs, delete branches, alter protections or run unapproved deployments.
The PM owns priorities, UAT, consequential financial decisions and ALL merges.

## Work, GitHub CI and finish condition

1. Establish the actual existing branch/worktree and clean or preserved
   starting state; do not silently switch or overwrite an active writer.
2. Implement the complete capability with reasonable technical judgment.
   Commit/push to its authorized PR branch and continue, **not Stop**.
3. Observe **the new exact-head GitHub Actions selected CI** (including
   verification plan, all selected unit/E2E shards and aggregate), retrieve
   diagnostics for every failure, repair within the same task and recheck new
   heads. Use bounded 1–2 minute checks rather than expensive continuous
   reasoning/polling. Managed Code Review can supplement independent QA.
4. Finish when all feasible authorized implementation is present, full
   selected exact-head CI is green and remaining external limitations are
   accurately documented. Green CI alone does not imply financial acceptance.
   Return exact PR head/run and independent QA gaps. Do not merge.

**PM pause on Codex local verification remains active.** No local Node probe,
typecheck, tests, builds, validators, benchmarks, E2E, servers, installers or
alternative runners until PM expressly reauthorizes. Read-only source/Git
checks are allowed; GitHub CI owns software verification.

Read [learning policy](docs/development/agent-learning-policy.md) and
[milestone policy](docs/development/milestone-issue-policy.md) for
reviewed process learning and accepted milestone dependencies.

If Codex runs out of its actual session, tool, usage or access capability,
report the concrete limit and preserve all work. Do not promise automatic
resumption after process exit or falsely claim continuous CI monitoring.
Read [verification policy](docs/development/verification-policy.md) and
[handoff policy](docs/development/handoff-authoring-policy.md) for evidence
handoff; only [active learning](docs/development/agent-lessons.json) applies.
