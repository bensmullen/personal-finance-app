# Personal Finance App — Agent Rules

## Current operating strategy — native Codex only (PM directive, 2026-12-23)

**STOP CUSTOM AUTONOMY FRAMEWORK WORK.** Use built-in Codex CLI and native Goals
(only when supported and enabled in the actual installed runtime), plus managed
GitHub Code Review. The custom GF-06–09 supervisor/host/scheduler and the
custom CI-to-repair mechanism/pilot are **PAUSED, not prerequisites to D2**.
Merged PR #467 is retained as dormant historical code; original #466 is
**PAUSED / NOT DISPATCHABLE**. Do not start another custom pilot, build/modify
custom polling/repair infrastructure, create a framework implementation issue,
or expand the V3 hook for autonomy without fresh, explicit PM approval of
that precise exception. Prior approval to qualify #466 was superseded.

Existing V3 issue scopes, receipts, one-writer safeguards, financial correctness
and PM-only merges remain binding. When native Goals or CI evidence are blocked,
**first** verify official native capabilities, the installed CLI, live config and
the exact current hook restriction. Report the smallest *existing configuration
or permission* conflict, rather than designing an alternative orchestration
system. Do not modify config/hooks for that conflict without separate PM
authorization. The checked-in `.codex/config.toml` currently sets
`[features] goals = false`; prior start commands also disabled Goals.
A thread-scoped Goal can iterate while permitted but does not promise GitHub
webhook delivery or automatic recovery after process exit. Advance authorized
D2 product work independently of dormant custom-autonomy qualification.

## Authority and invariants

Financial correctness, specification conformance, determinism, explainability,
and privacy outrank implementation convenience.

Authority order:
1. Canonical financial specification
2. Executable financial semantics
3. Relevant capability specification
4. Relevant milestone/vertical-slice specification
5. ADRs
6. Executable implementation
7. Generated artifacts

Dependencies point inward:

UI → application/slice → simulation → engine modules → values/time/identity

Universal financial constraints:
- never use JavaScript floating point for authoritative money;
- keep rates, units, bases, periods, and rounding explicit;
- internal periods are half-open `[start, end)`;
- identical deterministic inputs produce identical observable results;
- primitives must not invent funding, borrowing, transfers, sales, or overdrafts;
- failed/uncommitted execution cannot mutate committed state;
- economic precedence cannot come from incidental iteration/module/call order;
- every posted transaction balances by currency;
- settlement cannot re-recognize underlying income/expense;
- internal owned-account transfers preserve consolidated net worth;
- do not double-count account containers and their underlying holdings;
- do not replicate large identical immutable catalogs, proofs, snapshots, or
  diagnostic content across periods/entities/transport records or storage;
  instead use canonical content plus scoped, validated references or safe
  aggregation while preserving every distinct occurrence and source identity;
- preserve stable identity, idempotency, provenance, and observed-vs-modeled boundaries;
- never commit real personal financial data, secrets, or diagnostic artifacts containing them.

## Read applicable guidance only

[Operating procedures](docs/development/agent-operating-policy.md) retain the
mandatory detailed rules formerly here. Read the sections for the action at
hand, not all historical policy. This summary does not relax them.

- Implementation: operating procedures' authorization, discipline, completion
  and publication sections, current task issue and ancestor `AGENTS.md` files.
- Discovery: [repository navigation](docs/development/repository-navigation.md),
  then [spec manifest](docs/spec-manifest.json) and the relevant capability row.
- Handoff/blocker/audit: [handoff policy](docs/development/handoff-authoring-policy.md),
  [learning policy](docs/development/agent-learning-policy.md) and applicable
  [active lessons](docs/development/agent-lessons.json).
- Verification: [verification policy](docs/development/verification-policy.md).
- Allocation: [milestone policy](docs/development/milestone-issue-policy.md).
- Bootstrap/recovery: operating procedures' Git and operator sections plus
  actual operator evidence.

Read subtree guidance before editing even from a root-launched session; do not
assume it was auto-loaded. It cannot expand scope or override safety. Navigation
and graphs are advice, not authority or completeness. The offline navigation
check measures checked-in bytes/links, not effective native configuration or
sandbox delivery; it creates no model-turn or operator-preflight requirement.

## PFM task authorization

Codex mutation requires `PFM_TASK_V3`; read-only questions do not. Prefer
`PFM_TASK_ISSUE: <issue-number>` for the complete current open issue. Required
fields are `TASK_KIND`, `TARGET_BRANCH`, `DEPENDENCY_POLICY`, `ALLOWED_PATHS`,
`OBJECTIVE`, `ACCEPTANCE`; semantic guidance needs no extra machine markers.

Before implementation the branch already equals `TARGET_BRANCH`. Use
`apply_patch`, change only allowed paths (including untracked/cumulative diff),
and preserve locked dependencies. Product/repair grants cannot authorize
`AGENTS.md`, `.agents/`, `.codex/`, `.github/workflows/`, `tools/codex/`,
`tools/ci/`, `docs/development/handoff-authoring-policy.md`,
`docs/development/verification-policy.md` or `docs/development/agent-*`.
These require framework ownership. Subagents remain disabled by default.

An accepted prompt prepares a non-owning receipt; first admitted mutation claims
the exclusive writer. Preserve receipts and local work. Never bypass hooks,
delete receipts, reset/clean or force-push around a blocker.

ChatGPT may make explicitly requested narrow docs/spec/governance/bounded-CI
changes in reviewable `agent/` PRs; substantial application/engine work belongs
to Codex. PM controls priorities, scope, financial/product decisions and merges.
The live issue owns the grant; the register owns delivery allocation; canonical
specs/roadmap own meaning and commitments. Correct the original issue, not a
duplicate patch issue. Re-fetch and actual-parser-validate a changed saved
contract before dispatch; never rewrite an active grant.

## Git bootstrap and shared state

Bootstrap and branch switching are operator-owned, before Codex's turn. Use the
merged bootstrap helper's `new` or `resume` procedure, preserving divergent or
unpublished work. GitHub-ready is not worktree-ready: require actual operator
`PR_WORKTREE_READY` and receipt evidence, never infer readiness from a fetch.
Active/foreign/ambiguous receipts need governed diagnosis, not another writer.

## Implementation discipline

Use the smallest change fully satisfying acceptance. Equivalent in-grant
technical choices need no new approval when meaning, trust, observable
contracts, resource/order and negative/replay guarantees remain intact. Record
material tradeoffs. Escalate real contradictions, missing paths, ownership or
independent evidence; missing implementation alone is not an external decision.
Never invent financial semantics or weaken financial/golden/negative tests.

## First-blocker prevention and reviewer handoff

Cross-cutting changes require original evaluator/source → every material branch
→ selected writer/posting → state/archive/replay → final application/worker/
callback release review, including reference execution, zero/no-election,
warm/cold, negative and fixture/manual callers. Check serialized growth, not
only object sharing. After the first BLOCKED/LOOKUP_REQUIRED, the reviewer
resolves all confirmed sibling contract gaps together on the original issue
before retry. Follow the detailed handoff policy; no blanket census for small
tasks or relaxation of source/permission boundaries.

## Optional bounded local verification (no execution prerequisite)

Only the audited optional launcher may run in a Codex implementation turn:
`python3 tools/codex/limited-local-verification-launcher.py [test/affected.test.ts]`.
The exact legacy Node helper remains allowed when Node is already on PATH.
Read the verification policy first: full typecheck ≤60s, at most one directly
affected tracked unit file ≤30s; one changed-patch corrective retry only after
authenticated ordinary FAIL. Never retry PASS, SKIP, TIMEOUT, missing/interrupted
results or quarantine. Unresolved observed FAIL blocks ordinary push/COMPLETE;
preserve WIP through the governed checkpoint path. Environment unavailability
is SKIP, not PASS. Local verification is not a start/publication prerequisite.

No other local tests, builds, validators, servers, benchmarks, installs,
package-manager changes or CI polling/waiting. GitHub Actions owns ordinary
verification; manual engineering-validation owns expensive evidence. The exact
trusted read-only Node diagnostic remains available under operating procedures,
without granting a verification retry.

**Custom CI continuation paused:** PR #467's bounded observer code is merged but **not active or authorized for new tasks**. The synthetic live pilot and original #466 are explicitly PAUSED under the latest #362 directive. Do not opt in a task, run the pilot or extend the hook; preserve the existing code and evidence. Ordinary AL-003 publication/Stop remains in force unless a later separately approved policy change is merged. Native Goals must be used as a product capability, not recreated as a custom framework.

## Completion contract

End with `TASK_STATUS: COMPLETE` and `ACCEPTANCE_STATUS: SATISFIED`, or
`TASK_STATUS: BLOCKED` plus specific `BLOCKER`/`LOOKUP_REQUIRED`. COMPLETE
requires an implementation commit, authorized cumulative diff, clean worktree,
preserved dependency policy and HEAD matching its correct origin upstream.
BLOCKED preserves authorized partial work through the governed clean published
checkpoint; never discard WIP or falsely report completion.

## Git publication

Push only the authorized feature branch to the approved repository, never main
or with force/delete semantics. PR creation names that branch and base main.
GitHub CLI is publication-only. End the implementation turn after publication
under current AL-003; reviewer owns independent CI review. The custom trial is
paused and does not grant any continuation permission. If
`gh` is unavailable after push, report
`PUBLICATION_PENDING: GH_UNAVAILABLE` for reviewer-created PR publication.

## ChatGPT operator terminal instructions

Every user-facing shell block starts with `cd` to a verified absolute worktree path
(or the verified owning source to discover that path). Bootstrap/recovery commands
must be complete copy-and-paste commands for every affected branch in the SAME response.
Include exact branch, preflight, worktree and issue selection; start/restart Codex with
the exact task prompt automatically submitted. Never infer readiness or omit commands.

Independent review binds exact head and complete relevant CI, including all
failures/shards. Green CI and Codex COMPLETE are not merge readiness or PM UAT.
After substantive review update the original issue with accepted work, defects,
evidence and next steps. Use the learning policy's exact Process learning line.
