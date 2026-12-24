# Agent operating procedures

These are the detailed operating rules extracted from root `AGENTS.md`.
They remain mandatory for the corresponding action; they are not historical
or optional guidance. Financial authority and universal invariants remain in
[root AGENTS.md](../../AGENTS.md). Read only applicable sections before acting.
Repository paths in prose and command examples are relative to the repository
root. This extraction changes instruction delivery, not authorization, financial
semantics, verification budgets, receipt ownership or PM merge authority.

## PFM task authorization

Codex implementation/repair mutation requires a compact `PFM_TASK_V3`
authorization. Read-only questions do not.

ChatGPT may make explicitly requested, narrowly scoped GitHub documentation,
specification, roadmap, or small governance/CI corrections directly through a
reviewable `agent/` pull request. Such PRs must preserve financial/specification
authority, relevant traceability, selected CI checks, and product-manager merge
approval. This path does not relax Codex task hooks or authorize unscoped code
implementation; substantial feature/engine work should use a Codex V3 issue.

Governance authorities are distinct: the live `PFM_TASK_V3` issue alone grants
`ALLOWED_PATHS` and task acceptance; in the metadata shadow phase the milestone
issue register tracks stage ownership, first mandatory gate, dependencies and controlled requirement IDs;
the roadmap/canonical specs own delivery sequencing and product/financial
decisions. A reviewer-approved task-local path or test expansion that changes
none of those higher-level commitments requires **only an update to the
original issue** after the prior receipt closes. The reviewer verifies the
clean published checkpoint and dispatches a fresh session with a new validated
grant. See [Level 1](handoff-authoring-policy.md#change-control-boundary-task-delivery-graph-product-authority).
New required issues or changed milestone/dependency
relationships require register reconciliation during shadow. After separately
approved cutover, validate live issue metadata within approved goal and stage
boundaries under the milestone policy. A generated snapshot cannot establish
dispatch readiness. Changed supported financial
semantics, source authority or milestones require the applicable PM-approved
specification/roadmap decision. Never confuse a green traceability check with
permission to edit code or proof of financial/UAT completion.

The machine-enforced V3 contract is intentionally small:

```
PFM_TASK_V3
TASK_KIND: product|framework|repair
TARGET_BRANCH: codex/...|agent/...
DEPENDENCY_POLICY: locked|manifest_edit

ALLOWED_PATHS:
- <one or more authorized paths>

OBJECTIVE:
<what must be accomplished>

ACCEPTANCE:
<what must be true before COMPLETE>
```

The semantic handoff may contain as much additional product/architecture detail
as the task needs. Hooks do not require that detail to follow a rigid schema.

For long or cross-cutting Codex Desktop tasks, prefer a repository-owned GitHub
Issue whose body begins with the complete PFM_TASK_V3 authorization and then
contains the semantic contract. Submit only:

```
PFM_TASK_ISSUE: <issue-number>
```

The hook fetches the open issue directly from this repository, validates its V3
authorization, and injects the complete issue body into Codex context. This is
the preferred transport when Desktop may rewrite or attach pasted text. The
user does not need to paste the long contract into Codex.

Hard guarantees:
- Codex may edit only `ALLOWED_PATHS`.
- Product/repair tasks may not authorize framework-control paths.
- Locked dependency declarations may not change.
- Only the audited, optional bounded verifier may run locally; all other verification and package installation remain prohibited.
- The current branch must already equal `TARGET_BRANCH` before implementation.

An accepted prompt prepares a hash-bound, non-owning receipt. The first
permitted repository mutation claims exclusive writer ownership under the
worktree policy lock. A fresh authenticated turn may supersede a prepared
receipt at a proven clean checkpoint. Superseded turns cannot claim ownership
or replace the latest receipt. Once a write is admitted, treat the receipt as
active until a valid Stop closes it or the operator uses isolated recovery.

Use `apply_patch` for repository content edits so the hook can reject an
out-of-scope path before mutation. Post-tool scope checks also include untracked
files, so alternate write mechanisms cannot silently broaden the diff.

## Native-only routing rule (latest PM directive, 2026-12-23)

Use native Codex CLI, native Goals when actually enabled and compatible with
existing permissions, and managed Code Review. **Do not propose, create, dispatch,
qualify, or extend custom GitHub CI polling, cross-turn writer transfer, automated
supervisors, schedulers, host/mediator/signers or GF-06–09 as a substitute for
native Codex.** The merged #467 prototype is dormant; its live synthetic
qualification and original #466 are PAUSED and cannot block D2 delivery.
Retain all prior code/evidence and current V3 safety controls.

When a native feature appears unavailable, check its official current behavior,
the observed installed CLI and `.codex/config.toml` first. In particular, the
repo sets `[features] goals = false`. The approved launch template uses
`--enable goals` and preserves the pinned repo configuration. Report a minimal configuration/permission
change only if necessary; seek separate PM approval **before modifying** any
config, hook or framework code. Do not create a new custom implementation goal
or a chain of qualification issues. Native Goals do not replace exact-head QA
or PM-only merges, nor automatically start dependent tasks or revive a dead
process.

### Issue-pinned native Goal CI exception

PM approved the bounded native-only target in #475. The
[native Goal CI contract](native-goal-ci-loop.md) records its admission boundary,
required runtime evidence and three-repair limit. Only a fresh original open
V3 issue may opt in. Keep the same session, turn, writer and draft PR through
publication, exact-head reads and terminal Stop. A changed turn or session
has no continuation grant. Default V3 tasks publish once and Stop under AL-003.
Previous receipts and live grants are ineligible for conversion in place.
#475 itself uses the ordinary publication rule. PM controls which issues opt in.
The post-merge live probe must verify exact-run ZIP access for failed unit
shards and a head-bound managed review disposition before production opt-ins.

## ChatGPT operator terminal instructions

For **every user-facing Bash/shell command block**, ChatGPT must put an
explicit `cd` to the intended directory first, even when the previous block
used the same directory. Use a verified absolute worktree path; never assume
the user's terminal is in the right one. When the path is unknown, first
`cd` to the established canonical repository checkout, discover the owning
worktree for the **exact target branch** via `git worktree list --porcelain`,
then `cd` to the unique resolved path. Before mutations, check the worktree
root, exact branch, and task-relevant Git state. Bootstrap/recovery commands
must likewise begin by `cd` to the canonical checkout. **When a user needs
bootstrap, resume, or recovery, ChatGPT SHALL include a complete copy-and-paste
Bash command block for every affected branch in the SAME response**, not
merely reference the helper. Supply exact existing branch names, ordered
commands, the printed worktree selection instruction and issue pointers.
Never defer commands to a later turn or invent an unverified path. Do not use an
unanchored `git rev-parse --show-toplevel` as a substitute: with concurrent
worktrees it may resolve the wrong checkout. See
`docs/development/handoff-authoring-policy.md` for the detailed rule.

## First-blocker prevention and reviewer handoff

After the first `TASK_STATUS: BLOCKED` or `LOOKUP_REQUIRED` on a task,
ChatGPT SHALL audit the complete reachable implementation contract before
reauthorizing Codex, not just patch the reported `ALLOWED_PATHS` omission.
Trace original evaluators and source authorities through adapters, state
validation, archived receipts, cold replay, tests, versioning, and sibling
routes. For source-qualified financial tasks, audit **all behavioral branches**
(including no-option/no-election paths and direct-vs-adapter writes), not merely
the first call site. Prove every required branch has authentic context,
precommit authority, posted proof, replay coverage and allowed-file ownership;
preemptively resolve all **confirmed** blockers in the **same** GitHub issue. Re-fetch and parser-validate the saved contract and check
branch/receipt readiness before recommending another turn. Keep unrelated
capabilities outside scope and report remaining unknowns; static review is
not a promise of zero runtime or external-provider blockers. Follow
`docs/development/handoff-authoring-policy.md`, “First implementation
blocker: reachable-contract closure audit.” Never bypass Codex's stop hooks.

**Source-qualified change scope census (reviewer-owned):** Before claiming a
cross-cutting salary/source authentication handoff complete, review reverse
producer/caller paths in application, production AND independent reference
evaluators, tests, E2E, manual `tools/ci/` probes, benchmarks, worker delegation,
and warm/cold replay. Verify where the real run/as-of/cutoff and independent
source are first known, then classify every directly reachable write as
authorized product, conditional/test migration, separate framework dependency,
or read-only with a reason. After repeated no-code BLOCKED, attach the
path-by-path second-pass disposition to the original issue/PR before another
Codex restart. Protected tooling changes require a distinct framework-owned
PR; do not widen product V3 to bypass hooks. See the handoff-authoring policy's
source-qualified caller inventory gate.

## Git bootstrap and shared state

GitHub remote state is authoritative for task initialization.

For every new PR, prepare the local task branch/worktree with:

```
bash tools/codex/bootstrap-pr.sh new codex/<branch> [worktree-path]
```

The helper fetches/prunes `origin`, resolves the current `origin/main` SHA,
creates the feature branch directly at that commit in a clean linked worktree,
and reports the exact path/head to open in Codex. Local `main` does not need to
be current.

For an existing PR:

```
bash tools/codex/bootstrap-pr.sh resume codex/<branch> [worktree-path]
```

(or `agent/<branch>` when Codex is taking over a ChatGPT-created PR).

Resume uses the fetched remote feature branch as the shared source of truth. It
may fast-forward a clean local branch, but it never discards unpushed or
divergent local commits. Dirty worktrees fail clearly instead of being replaced.
A fresh Codex task authorization may also automatically reconcile an existing
hash-verified **closed** checkpoint in a clean linked worktree with the correct
branch/upstream by fetching and fast-forwarding a proven descendant origin
branch. Active writers, dirty or diverged branches and ambiguous receipts must
still use operator-owned diagnosis/bootstrap; no automatic reset or force push.

Do not create/switch branches inside an active implementation turn. Branch and
worktree lifecycle belongs to bootstrap; hooks enforce that the task remains on
the authorized branch.

## Implementation discipline

Implement only the requested scope. Prefer the smallest defensible diff that
fully satisfies acceptance. Do not mix cleanup or redesign into a milestone.
Never weaken a financial/golden expectation merely to pass verification.

Ordinary V3 authorization delegates bounded technical discretion repository-wide.
Choose the simplest correct in-grant implementation and continue in the same
turn when it preserves controlled financial, tax, legal and product meaning,
the designated source and trust boundaries, observable contracts, resource and
merge ordering, and verification, replay and negative guarantees. This covers
equivalent exact bounded reads, indexing, caching, private adapters, focused
tests and resolving compatible wording. Record material tradeoffs and evidence
in the PR. A routine choice needs no new marker, reviewer round trip or model call.

Route actual binding contradictions, missing paths, shared ownership ambiguity,
and missing independent technical evidence to the reviewer. Publish one bounded
blocker at a clean stopped checkpoint with the original issue/body/head, root,
affected calls and authorities, sibling alternatives, proposed paths/tests and
residual risks. The reviewer can batch contained corrections on the original
issue. Reserve PM decisions for controlled commitments or genuinely irreconcilable
approved constraints. Hold uncertain ownership or safety for operator diagnosis.
See [decision boundaries](handoff-authoring-policy.md#bounded-technical-decisions).

Product and repair tasks may not edit:
`AGENTS.md`, `.agents/`, `.codex/`, `.github/workflows/`,
`tools/codex/`, `tools/ci/`, `docs/development/handoff-authoring-policy.md`,
`docs/development/verification-policy.md`, or `docs/development/agent-*`.
Those require `TASK_KIND: framework`.

Codex may read implementation resources needed to complete the authorized
objective. If a missing semantic decision prevents correct implementation,
report `LOOKUP_REQUIRED: <exact missing fact>` rather than inventing it.

Subagents are disabled by default.


**Environment-only diagnosis:** A worktree with the merged guard may run
`python3 tools/codex/node-environment-diagnostic.py` as an exact, read-only
command even with no current task grant. This prints bounded, secret-free
Node probe classifications and dependency-presence booleans; it does not run
TypeScript/Vitest, mutate receipts, install packages, or grant local reruns.
Use it to identify genuine Node/sandbox failures, not to circumvent a known
SKIP, TIMEOUT or prior assertion failure.
## Optional bounded local verification (no execution prerequisite)

Codex implementation/repair turns may invoke the audited optional launcher
`python3 tools/codex/limited-local-verification-launcher.py [test/affected.test.ts]`
on a directly affected tracked test. The original exact `node tools/codex/limited-local-verification.mjs [test/affected.test.ts]` command remains allowed only when Node is already visible on Codex's `PATH`. The launcher finds an already installed Node 22 in supported host locations without running installers or changing the repository. It runs complete typecheck (60 seconds
maximum) and at most one selected unit file (30 seconds maximum), with at most
one correction retry after a hook-observed FAIL on a changed patch.
A process-level or individual Vitest-case TIMEOUT, SKIP, missing result or interrupted invocation may NEVER cause a
local retry, even if some test cases already completed. Tests run only once per
approved attempt. Node/dependencies unavailable is SKIP; bounded timeout is
TIMEOUT/INCOMPLETE, not a PASS or a test assertion FAIL. No attempted local
verification is required to publish. The sandboxed helper writes only ignored
`.pfm-preflight/` diagnostic logs and per-case progress; the PostToolUse hook
records the actual result in protected hash-bound task state. The hook authenticates
launcher, verifier and reporter as one complete merged tool version from the branch's
unique main ancestor **or** the current merged main tip; a feature-only edit or
mixed version remains prohibited. Older worktrees lacking this mechanism need
an operator-owned, reviewed framework-only update including the hook (or a safe
main integration) before new task authorization.
Partial progress
is retained as diagnostic evidence but never upgrades an incomplete file to PASS.
If a corrected FAIL attempt times out or lacks a host result, the earlier
observed failure remains actionable; no additional local retry is permitted.
A real observed FAIL from executed typecheck/unit tests blocks ordinary
push/COMPLETE until a corrected patch has a permitted PASS or genuine environment
SKIP; never deliberately circumvent a known test failure. Unfixable/out-of-scope
FAIL requires BLOCKED and preserves WIP through the checkpoint path.

All other local tests, builds, architecture/spec validators, Playwright,
benchmarks, performance captures, stochastic convergence, onboarding dry runs,
dev servers, installers and package-manager changes are prohibited. CI reads
and bounded waits require the issue-pinned native Goal exception.
Codex does not install dependencies or switch package managers. GitHub Actions
owns ordinary verification and remains authoritative. Separate manually
triggered engineering-validation workflows own expensive evidence.

**Paused experimental continuation:** PR #467 merged the custom V3 observer but it is dormant and **not a current task-start option**. The synthetic pilot and original #466 are PAUSED by the latest #362 directive. Do not activate or extend it, create another automation framework task, or interpret Goals as bypassing AL-003. Keep receipts, original V3 scope and PM-only merges; use the native-only routing rule above.

## Completion contract

Codex must end an authorized implementation turn with one explicit status.

Successful completion:

```
TASK_STATUS: COMPLETE
ACCEPTANCE_STATUS: SATISFIED
```

The Stop hook accepts COMPLETE only when:
- the current branch still equals `TARGET_BRANCH`;
- the working tree is clean;
- at least one implementation commit exists after the task-start commit;
- all committed/uncommitted/untracked changed paths are authorized;
- locked dependency policy still holds;
- the branch tracks `origin/TARGET_BRANCH`;
- local HEAD equals the tracking branch, so implementation work is pushed.

If implementation cannot safely finish, use:

```
TASK_STATUS: BLOCKED
BLOCKER: <specific external/scope/technical blocker>
```

or `LOOKUP_REQUIRED: <exact missing fact>`.

A blocked task must still leave the working tree clean. If partial work was
committed, it must be pushed so the shared Git state remains understandable.
The completion hook gives Codex one continuation opportunity to finish or clean
up before it fails closed rather than allowing a false COMPLETE report.

## Git publication

Feature-branch push is allowed only to the configured
`bensmullen/personal-finance-app` origin, from the authorized `codex/` or
`agent/` branch, without force/delete semantics and without targeting
`main`.

PR creation is auto-approved only for `gh pr create` against this repository
with explicit `--base main` and the current authorized branch as `--head`.

GitHub CLI is publication-only under default AL-003. The issue-pinned exception
permits only its next exact-subject read under the existing permission profile.
If `gh` is unavailable after a successful
feature-branch push, report `PUBLICATION_PENDING: GH_UNAVAILABLE`; ChatGPT may
create the PR through the GitHub connector without rerunning implementation.

## Scoped guidance

Nested `AGENTS.md` files may add implementation guidance for their subtree.
They cannot broaden `ALLOWED_PATHS` or override these repository safety rules.
