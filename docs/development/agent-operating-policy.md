# Native Codex operating policy (effective 2026-12-26)

This replaces the former V3 issue-pointer, path allowlist, prepared/active/
closed receipt, one-publication Stop, approval-at-every-file and bespoke
CI-observer workflow. The historical implementation is kept in Git history and
dormant `.codex/hooks/` only. `.codex/config.toml` has `hooks = false`;
do not ask the PM to restart solely to bypass an old hook or expand a path.

## Start and responsibility

- Identify the live original issue, goal, existing PR, branch, dependencies and
  relevant financial/capability specs. Use one coherent product outcome. Reuse
  work and accepted tests; do not create a duplicate repair issue.
- Use the existing task worktree when safely identified; otherwise prepare a
  separate branch/worktree after checking Git identity, upstream and uncommitted
  work. Do not reset or discard work. No two writers on the same branch, shared
  scheduler, capacity, tax, canonical state or replay interface.
- Read only relevant root/nested AGENTS, navigation, specs, caller paths and
  current exact-head CI. Prior V3 `ALLOWED_PATHS` are not a hard gate;
  discovering another caller/test/file is not a reason to stop.
- Codex owns ordinary architecture, implementations, fixes, tests,
  documentation, technical choices and safe local branch publication.
  Reason across dependency boundaries; coordinate parallel ownership.
- Escalate PM-only decisions: product priority, changed financial/legal/tax
  meaning, unavailable authentic source/publisher or material security/privacy
  authority, incompatible shared writer, UAT or merge. For missing external
  evidence use truthful supported/INCOMPLETE branches and a precise handoff.
  Do not invent signed originals, silently widen tax law or accept modeled money
  as posted.

## Continue through CI feedback

While the supported Codex session remains active, implement → publish to the
same PR → inspect current exact-head GitHub Actions → diagnose ALL failing
selected jobs/shards → patch → republish → repeat to green. Model exploration,
source discoveries, changes to permitted architecture and review comments
are normal work, not a Stop condition. Favor fewer substantial coherent
commits; don't consume usage on unbounded polling. One relevant run at a time,
poll only every 1–2 minutes and apply a reasonable bounded time/usage limit.
A completed prior-head run is not evidence for a new commit. If CI or GitHub
permissions are unavailable, disclose the real access blocker; no invented
success, automatic process-exit restart or script/daemon.

For completion, verify supported source-to-ledger-to-tax-to-reference-to-replay-
to-final-worker behavior and independent literal financial oracles where
applicable, record nonposting negative cases and measured proportional growth.
Exact-head CI and independent reviewer acceptance remain necessary. Codex never
merges, deploys production or closes the original issue on its own.

## Safety and local-verification pause

Maintain standard native workspace-write sandbox/auto-approval; no force push,
reset/clean on ambiguous state, branch deletion, writes to `main`, hidden
credential access or security/control-plane changes without PM approval.
The repository's obsolete hook code and receipts are not workflow authority.
Do not edit historic receipt files; leave them intact.

**Local Codex software verification remains PAUSED_BY_PM** until expressly
reauthorized. No Node discovery, local tests/typecheck/build/benchmark,
installers, test servers or alternate verifier. Read-only Git/source checks
remain available. GitHub Actions owns ordinary verification. The PM owns
financial decisions, all merges and UAT.

Long-running Goal features help keep an objective visible, but do not
themselves prove automatic continuation after process exit or GitHub polling.
If the installed model/tool ends a turn, report actual state, not a fabricated
24/7 process. See [verification](verification-policy.md).
