# Outcome-oriented implementation and review handoff (2026-12-26)

This policy replaces the historical `PFM_TASK_V3` parser and
`ALLOWED_PATHS`-based dispatch. Historical issue bodies remain valuable as
requirements and financial decision records, but a missing filename, test
or ordinary architectural interface is **not** an escalation/Stop reason.

## Author an implementation goal

Use the existing original issue as the human-readable source of truth. State:
product/capability outcome, applicable authoritative specs, dependencies,
material decisions already approved, success criteria, and explicit exclusions
or actual external source/owner gaps. Specify ownership of concurrent work,
rather than enumerating all potential files. Codex decides implementation
sequence, supporting files, interfaces, ordinary refactoring and test additions.
Protect financial-source trust, exact Money/tax, security, nonposting paths,
determinism, archive/replay, last outward worker and bounded growth. Ask for
independent literal positive and negative acceptance, not green-CI-only proof.

No replacement issue or repeated PM per-file authorization is required.
Codex should resolve reachable sibling defects in one coherent effort. Do not
start a competing writer on shared state, payroll, tax or compiler interfaces.

## Git and execution

Use an existing dedicated feature worktree/PR; safely check correct Git
identity, remote upstream, branch and existing changes. Preserve dirty and
diverged work, never reset/clean/force-push to clear a refusal. Reviewer can
prepare worktrees; Codex may make ordinary in-branch changes and push its own
PR without stopping at publication. No more one-publication Stop or mandatory
hash-bound receipt/parser permission ceremony. A previously closed historic
receipt stays untouched and is not proof of a new active grant.

**Keep going while useful authorized engineering work remains.** Codex can
inspect CI, collect all failing shards, repair and re-run selected exact-head
GitHub checks in the same supported session. It should not demand a PM decision
for code-level design, missing tests, path expansions, type errors, usual
integration work or routine CI repair.

Ask PM only when real product/financial/tax/legal/security/source authority,
new priority/ownership or irreversible action is required. An unavailable
external provider must yield a truthful incomplete implementation and source
handoff, not a forged positive posting.

## Reviewer acceptance and process learning

Reviewer independently audits the original issue, exact PR head/diff and all
selected GitHub CI jobs/shards. Reconcile original source → settlement/BANK →
tax → optimized/reference → archive/replay → application and final-worker
release, plus negative cases, costs/growth and user experience where relevant.
Managed Code Review supplements this review. Green CI is a necessary gate
where selected, not financial acceptance. Reviewer records accepted work and
confirmed remaining defects on the original issue. PM alone merges/owns UAT.
Learning belongs in [agent-learning-policy.md](agent-learning-policy.md),
not as new hook markers, repeated user confirmations or arbitrary blockers.
