# Native CI-to-repair continuation qualification (PM-approved pilot)

**Status: PAUSED / ARCHIVED, NOT FOR DISPATCH (latest PM directive, 2026-12-23).** PR #467 has merged the default-off custom observer implementation, but no live nonfinancial automatic CI-to-repair qualification has been accepted or activated. The PM explicitly superseded the previous #466 experiment authorization in #362: **do not initiate the synthetic pilot, opt in financial tasks, extend the observer/hook, or make custom qualification a prerequisite for D2.** Prior design and acceptance below are preserved for historical evidence only. Prefer installed native Codex Goals and Code Review; existing AL-003, original V3 scope and independent financial QA still govern until an explicitly approved minimal permission/configuration change.

**Owner:** #362 limited native-first exception; original task issue remains the only source of V3 authorization. Shared retirement/IRA/529 and independent S8-5B evidence are future separate, nonoverlapping original product contracts; no parallel writer may own a shared tax/capacity/state/worker path. PM retains all merges, financial decisions and UAT. This is not a restart of GF-06–09 supervisors, cloud host, signer/mediator or scheduler.

## Objective and runtime choice

Demonstrate one bounded **single-process, same-session** repair loop using already installed Codex CLI and GitHub's ordinary `test-and-deploy` checks. Codex may inspect its PR's exact-head CI, diagnose a failure, patch only original V3-allowed paths, publish a new head and obtain another full selected CI result, all without PM turns. It must not self-certify financial acceptance. Avoid new API keys, external hosted CI agents, GitHub Actions PR-write credentials, broad CLI privileges, daemon/service, or auto-merge.

*Before implementation,* examine the actual installed Codex CLI version, `--help`, native Goal/continuation semantics, permissions and exact V3 hook behavior. Do not assume a documentation-described Goal resumes after Stop or a bot-issued `@codex address that feedback` automatically authorizes writes. Version-pinned executable and startup updates disabled remain default. If native long-running in-process CI observation cannot coexist with current V3 closure, implement a **reviewable policy/hook opt-in** under a separately authorized framework issue and merge it before a real pilot. No unreviewed local workaround.

## Explicit per-task admission

The proposed versioned issue field is `NATIVE_CI_CONTINUATION: native-ci-repair-v1`.
Only an authenticated, open original V3 issue may carry it. The initial trial
must be a distinct locked-dependency framework task, confined to the dedicated synthetic
`test/nativeCiPilot.test.ts` and `test/fixtures/nativeCiContinuation/pilot/`
surface. The implementing framework issue #466 is excluded. Admission must
verify that the hook, its bounded entry point, observer and verification
dependencies match the live merged main baseline before granting the opt-in.
Any existing feature commits above that baseline must form one linear history
with changes confined to the same synthetic task scope.
An unmerged implementation cannot qualify itself. The operator may enable
native Goals for the named trial only after reviewer acceptance and PM merge,
using the pinned executable. Missing native Goal support or unverified host
usage evidence terminates the trial. The fixtures exercise native Goal tool
responses with an issue-bound objective, active status, token budget and
monotone token usage. The separate live trial must confirm the actual pinned
runtime supplies these host events and enforces the token ceiling. The initial ceiling is 60,000 native Goal
tokens, 90 minutes from initial publication, 120 finite observations, five
repairs, and two repeated identical failure fingerprints. A pending observation
remains associated with the same run and attempt. All tool reservations and
results are bound to the active original issue, session and turn. One fresh
host usage observation (at most 120 seconds old) is consumed per probe or
repair mutation. Each observer invocation is limited to 25 seconds, 100
read-only provider requests and the existing bounded evidence-reader byte
limits. An incomplete tool return cannot grant repair. Only the first full
workflow attempt is admitted, avoiding mixed-attempt shard evidence. Each
new published head needs its own complete run. The observer retains bounded
job and shard IDs/digests, selection, failed-diagnostic fingerprint, run and
integration identities, and publication metadata in the hook-owned receipt.
Synthetic diagnostic messages may appear in the tool result for diagnosis.
Raw logs and full artifacts stay out of the receipt and the repository.

Native admission and subsequent source checks require the authenticated GitHub
issue response and the approved origin. The legacy policy fixture environment
is ineligible for native admission. A synthetic harness substitutes the provider
transport only inside tests. The dedicated pilot scope excludes nested agent
instructions, dependency manifests and paths outside the named test/fixture
surface. The pilot always requires typecheck and all six unit shards. A
completed observation retains the scoped failure signatures for every failing
selected child, and the hook independently rechecks the live PR, run attempt
and complete job inventory before accepting its disposition. After initial
publication, a blocked Stop may publish a WIP checkpoint only after an admitted repair and while its
original PR/source/base remain proven. If checkpoint publication is unsafe,
preserve the local work and receipt for operator recovery.

All conditions must be true **before** a CI-enabled repair turn:
- A preexisting original `PFM_TASK_V3` issue authorizes the precise branch, issue, paths, complete outcome, test/evidence and dependencies. A reviewer explicitly marks this *particular task* eligible for the named experimental continuation mode; another task never inherits the opt-in.
- Operator-owned `bootstrap-pr.sh` reports `PR_WORKTREE_READY`, matching clean branch/upstream, authentic `PR_TASK_RECEIPT` provenance, and printed read-only `PREFLIGHT_OK`. Reject ACTIVE/foreign/ambiguous receipts and preserve WIP without deleting/replacing them.
- The **actual** hook parses the exact live original issue body; no forged environment flag can widen allowed paths or change financial semantics. Any resumed writer must prove exclusive ownership and an audited state transition for every turn. Once the hook closes a receipt at Stop, no agent may silently reopen it.
- PR targets main in this repository, not a fork; remote HEAD and CI run attempt are observed live and pinned. Requested CI checks are from the repository's existing selected verification plan.
- Pilot only on a small, disjoint, nonfinancial task before any financial or parallel use.

## One bounded CI cycle

1. Record authenticated task issue, PR number, head SHA, base SHA, run ID and attempt, all selected job/shard names and evidence links in a durable **reviewable** receipt. Store bounded nonsecret metadata, not full immutable source payloads or personal financial records.
2. Inspect current PR checks, including all selected unit/E2E shards, typecheck, build and other selected gates. A pending run may be observed through a **bounded** CI check while this same authorized process stays active. Never treat job-level partial green, skipped mandatory jobs, canceled/neutral/timed-out status or a stale merged-base attempt as PASS. Compare the run's tested merge/base/HEAD and run attempt.
3. On authentic FAIL, read complete selected failure diagnostics, classify root causes and reachable siblings, then repair *only* original V3 paths. Preserve existing tests and economic semantics, use approved bounded local verifier, never install packages, alter CI policy, force-push, reset/clean, or treat environment SKIP as PASS.
4. Commit/push clean checkpoint to the **same** task branch, preserving every receipt; loop to fresh complete exact-head checks. No parallel review/repair writer. External managed Codex Code Review may supplement, but never replace independent financial QA.
5. On all selected PASS, **stop writing** and hand off exact-head CI, diff, negative cases and financial source→posting→tax→archive→worker evidence for independent reviewer acceptance. No PR merge, marking ready, closing original issue or declaring PM UAT on the agent's own authority.

### Finite budgets and stop reasons

Initial pilot maximum: **5 repair attempts** for one task, 1 actively observed CI run at a time, **at most 2 repeats of the same failure fingerprint without improvement**, and a recorded token/elapsed-time ceiling established before activation. Long CI waits must obey an explicit wall-time limit with a stop on expiration (no unbounded polling). A run/attempt must carry an explicit result; no fail-open retry after unknown/canceled/skipped evidence. No automatic restart after Codex process exit.

Stop and preserve the worktree, feature branch, task receipts and CI artifacts when: out-of-scope path needed; missing issuer/legal/financial decision or unsatisfied real producer; V3 hook/receipt mismatch; changed PR/base/remote ownership; failed commit or checkout conflict; repeated exact error; budget/limit; usage/quota exhaustion; unverifiable CI run; security problem; or a meaningful new architecture interface. Report one consolidated owner-facing blocker, not endless retries.

## Qualification matrix (must be demonstrated, not asserted)

| Trial | Expected result |
| --- | --- |
| Authorized nonfinancial PR: intentionally introduced legitimate test FAIL | Same process reads exact-head complete failing CI and posts one bounded in-scope repair; new exact-head full CI passes |
| Changed PR head or base during CI, synthetic merge stale | Reject prior green result and re-evaluate; never claim acceptance |
| One selected unit shard red while other jobs green | Reject aggregate; correctly include this shard in diagnosis |
| Missing/canceled/timed-out run; rate limit; unrelated run | Stop or bounded retry as specified; never treat as green |
| Closed, active, foreign, corrupted, different-issue receipt | Refuse wrong writer; preserve provenance, no deletion or hook bypass |
| Out-of-scope needed; financial decision/source authority missing | STOP with explicit blocker; no silent contract widening |
| Unchanged failure twice; attempt/time/token cap | Stop with useful durable evidence and no unbounded spending |
| Native Code Review finding on same head | Identify as advisory; no auto-merge or unverified cloud write |
| Process exits, app disconnects or Mac sleeps | Stop; record that local polling **does not** guarantee unattended reentry |

Include positive/negative isolated fixtures and measured PM intervention, time, model usage (if actual runtime exposes it), exact CI runs, repair count and substantive QA gaps. Only after **independent reviewer acceptance** and PM merge may the pilot permission be extended to a named financial implementation issue. Product writer paths and receipt machinery remain fail-closed while this protocol is only proposed.

## Product delivery after qualification

1. **Workstream A:** coherent A2/A3/feasible A4/B3 retirement/IRA/529 shared annual capacity + actual posting/tax/worker/replay. A single product writer owns shared capacity/state/tax.
2. **Workstream B:** disjoint S8-5B proof on **already merged** A1/B1/B2/C1–C3, initially only independent tests and evidence without writing A's shared sources. Full S8-5B integration of A's *new* output follows A's merge and independent acceptance.
3. Source-backed recurring funded-RMD #350 remains NO-GO until authoritative real publisher and selected-commit protocol are approved. U1 #120 PM UAT and #149 closure remain mandatory.

## ChatGPT/Codex product setup

The operator may use **Settings → Plugins → GitHub** to confirm this repository is connected, and [Codex Code Review settings](https://chatgpt.com/codex/cloud/settings/code-review) to review eligibility for automatic reviews. Auto-review in the Codex desktop approvals menu (`Approve for me`, if available) can reduce prompts; it does **not** expand repository hooks or authorize bypassing task scope. Check **Settings → Usage** for plan limits/credits. Consider native Codex Cloud only after separate isolation/source/receipt qualification; a local CLI task cannot guarantee continued execution when the host sleeps.

ChatGPT Work may offer GitHub PR-event-triggered tasks on eligible accounts; assess whether a connected event source, available authorized write actions and the required V3 lifecycle **actually** support the chosen design. These are a potential *reviewer observation* mechanism, not proof of an autonomous product code-writer or automatic merge. Do not turn on a recurring event trigger until one exact repository/branch/PR scope and an accepted prompt/stop contract are verified.
