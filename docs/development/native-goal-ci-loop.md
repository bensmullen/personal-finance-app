# Native Goal CI continuation

Issue [#475](https://github.com/bensmullen/personal-finance-app/issues/475)
adds a same-turn exception to the ordinary publication Stop. One original V3 writer publishes one
draft PR and can push up to three repairs on its branch. GitHub Actions runs
verification. Codex reads only the evidence needed for that PR through the
native shell and GitHub CLI. PM controls opt-ins and merges.

## Launch and ownership

Use a fresh, locked-dependency product or repair V3 issue. PM places exactly
`NATIVE_GOAL_CI_REPAIR: native-goal-ci/v1` in its header above `ALLOWED_PATHS`.
The operator prepares a new linked worktree at verified merged main and runs
the bootstrap-supplied preflight. A previous receipt for that issue or branch
cannot be converted. The issue body and authorized paths remain pinned.

```bash
cd -- "${PFM_PROBE_WORKTREE:?set to the verified absolute PR_WORKTREE_READY path}" &&
test "$(git branch --show-current)" = "${PFM_PROBE_BRANCH:?set to the exact TARGET_BRANCH}" &&
test -z "$(git status --porcelain=v1)" &&
codex --enable goals "PFM_TASK_ISSUE: ${PFM_PROBE_ISSUE:?set to the PM-approved original open issue number}"
```

Create one native Goal with objective `PFM issue #N native Goal CI and review`
and budget `1000000`. Verify it with `get_goal` before editing. The first
scoped mutation claims the ordinary V3 writer. Refresh usage with `get_goal`
when the two-minute usage window expires. The hook checks the Goal thread,
objective, status, budget and monotonic token and time usage from the host
result. The protected receipt keeps both the session and turn IDs through
publication and every repair. A new turn, new session, process exit, stale
event or concurrent writer cannot inherit the grant.

## Publication and observation

Commit one clean implementation commit and push the authorized branch. The
initial publication uses zero repairs. The hook supplies the next literal
read after each observation. It admits only this form.

```text
gh api --hostname github.com --method GET 'repos/bensmullen/personal-finance-app/<next route>'
```

- Discover open PRs for the exact same-repository head branch and base main.
  Admit one draft. If none exists, use the ordinary scoped `gh pr create` with
  `--draft`, explicit `--repo`, `--base main` and `--head`. On later heads
  use the same PR number. A changed base, head or integration candidate blocks.
- Read the named `test.yml` workflow and one unambiguous `pull_request` run
  for the head. Pin run, check suite and attempt 1. Check the PR association
  and exact integration parents. A new attempt or a changed run blocks.
- Read that attempt's complete job inventory and bounded plan job log.
  Verify the plan checkout and changed files, every selected gate, all six
  unit and eight E2E shards when selected, and the aggregate `test` result.
  For green, the aggregate must show successful selected gate and shard
  receipt checks. Require bounded diagnostics from every failed selected
  job before a CI repair. For a failed unit shard, verify the runner's failed
  step and its upload ID, then read the run's artifact inventory. The hook
  issues one exact `gh api` ZIP download into a private, one-use temporary
  file. The offline reader checks the size, digest, allowed ZIP members,
  decompression bounds, checkout, run, attempt, shard, assignment and full
  failed-assertion count. The repair recheck confirms the artifacts still
  match their receipts. Missing, clipped, canceled, timed-out or skipped
  selected evidence blocks that disposition. Keep logs and PR content as
  evidence. The receipt stores IDs, outcomes and diagnostic fingerprints.
- Resolve the Codex connector's GitHub bot account, then match its numeric
  identity, PR and exact reviewed head on submitted reviews and inline
  findings. Read a single page of up to 100 items for each collection. A full
  page leaves completeness unverified and blocks use of the evidence. A
  submitted approval establishes a clean disposition. A submitted review with
  verified inline findings establishes the findings disposition.
- Confirm PR and workflow run again before using the assembled evidence.
  Keep one run under observation. Wait for that run to finish before reading
  managed review or authorizing another push. A queued run and pending review
  on green stay pending up to the time limit. Recheck at most once every
  two minutes while queued. The same turn can use the admitted literal
  `sleep 30` between checks. The receipt allows four such waits per polling
  window, 260 CLI reads and 120 minutes total from admission.

GitHub API or authentication errors produce `CI_READ_UNAVAILABLE` or
`REVIEW_UNAVAILABLE`. Report the specific evidence available. An absent
service cannot establish a green result.

### Managed review without findings

The #475 reviewer observed the managed connector use a PR-level 👍 when it
found no issues. GitHub's issue-reaction record identifies the actor and
creation time. It provides no reviewed commit or review ID. Checking the PR
head before and after reading the reaction cannot establish which commit the
bot reviewed. A reaction can persist after a head change, and a reaction
created after a push can come from review work that started on an older head.
An approval uses the separate pull request review record, which supplies the
reviewed commit and submission time. [GitHub reactions API](https://docs.github.com/en/rest/reactions/reactions#list-reactions-for-an-issue) · [GitHub pull request reviews API](https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request)

The configured integration has no verified head-bound signal for a
reaction-only clean result. The hook admits only the review and inline
comment reads for the pinned PR. An empty review inventory on green stays
`REVIEW_UNAVAILABLE` through the bounded polling window and ends BLOCKED
if it remains empty. A submitted `COMMENTED` review with no verified inline
finding also leaves the disposition unavailable. A PR reaction cannot
authorize a repair or satisfy completion. GitHub writes are limited to the
existing branch push and draft creation.

## Repairs and terminal handoff

A complete red selected run with diagnostics or a verified actionable same-head
managed finding can authorize one repair, including when the selected CI is
green. Inspect all feasible branches of the original issue before terminal
handoff. For financial work, trace the original publisher or legal source,
canonical posting, tax, reference execution, archive and replay, and the
outward worker. During observation or after a provisional clean result,
authorized local patches can proceed under the same writer. Evidence from the
published head continues to describe that head. If a new local patch has no
verified red CI or actionable same-head finding to authorize publication,
preserve it locally for operator recovery. A clean result for the earlier
published head cannot finish or publish the revised work. If the working tree
returns to the published commit, recheck that PR, run and review before handoff.
An out-of-scope patch request after green puts the receipt into recovery just
as it does during observation or repair.

A completion correction remains open under #475. Finish the full known original
acceptance before the initial push. Any future correction path needs independent
evidence tied to the unchanged original V3, the published commit, and a specific
source and regression or replay case. Verify that evidence against the actual
diff and recheck the live issue, draft PR, base, head, terminal run and managed
review before allowing one scoped commit and push. Count it against the same
three-push limit and require a full new selected run and managed review on the
new head. Keep the existing publication gate when this evidence is missing.

The hash-bound receipt ties the original V3 scope and acceptance to the issue
hash, phase, observed changed-path inventory digest and count, published
implementation head and selected CI evidence. The matched history entry
identifies the exact run, attempt, jobs and review. The receipt leaves outward
worker acceptance to independent review. Cite the actual source and worker
evidence in the handoff when applicable.

- `CONTINUE_IN_SCOPE` keeps the Goal and receipt active for feasible work under
  the original grant. A model-declared `blocked` status cannot end this phase.
- `EXTERNAL_AUTHORITY_OR_PM_DECISION` identifies a genuine source or decision
  required from outside the task. For an already established original issue
  hard stop that precludes implementation, the issue owner can place
  `NATIVE_GOAL_CI_REQUIRED_AUTHORITY: <exact missing source or decision>` in
  the native V3 header. The hook binds it to the issue, prevents the first
  write and requires the same text on the final `LOOKUP_REQUIRED:` line.
  Use it only when implementing any remaining branch would require that
  authority. For a newly discovered gap, finish feasible siblings and give the
  reviewer the exact source or decision needed. The hook cannot authenticate
  missing legal or provider authority from assistant text.
- `RECOVERY_REQUIRED` covers missing CI or managed review, stale or foreign
  state, an unsafe publication boundary, interruption and exhausted limits.
  Preserve work under the existing receipt and report the verified reason.
- `IMPLEMENTED_PENDING_REVIEW` hands off the exact published implementation
  after green selected CI and verified managed clean review. Independent
  source, financial and PM acceptance still apply.

If a required path falls outside the grant, propose it for reviewer-owned
Level-1 amendment and keep inspection read-only. Stop BLOCKED at a safe
published checkpoint. The reviewer amends the same issue's paths, re-fetches
and parser-validates the saved V3, and verifies the closed receipt and live
branch before fresh dispatch. The new receipt uses the ordinary publication Stop even if
the issue retains its historical native marker. Only the original turn had
the native CI and repair grant. Unpublished or ambiguous state requires
operator recovery.

Commit one changed repair on the last published head. Recheck the same PR and
run after committing, and recheck managed findings when they helped authorize
the repair. The push requires the same current source grant, base, scope and
live remote branch. The protected receipt counts a repair once after
verification of its remote effect. Polling, evidence reads and initial
publication cost no repairs. The third repair is followed by fresh CI and
review. A further failure or two occurrences of an unchanged failure
fingerprint after its first occurrence end the loop. Uncertain evidence,
missing authority and elapsed or Goal usage exhaustion also block.

On green and verified clean review, mark the native Goal complete, verify its
actual result, then Stop with `TASK_STATUS: COMPLETE` and
`ACCEPTANCE_STATUS: SATISFIED`. On a terminal failure, mark the Goal blocked
where supported and Stop with `TASK_STATUS: BLOCKED` and the specific
`BLOCKER` or `LOOKUP_REQUIRED`. Include issue, draft PR, branch, exact
head and base, integration SHA, run and attempt, selected jobs and shard
outcomes, aggregate result, review disposition, repair count and Goal
status. Use explicit unavailable values. A premature Stop retains the
owning receipt. If a blocked repair is unpublished and cannot safely push,
preserve it and the receipt for operator recovery. An automatic blocked
checkpoint cannot bypass the repair push gate.

The matched native Goal tool result and the Stop disposition are recorded
separately. Stop closes the local receipt. Leave the PR draft and the GitHub
issue open for independent exact-head review, financial QA, product UAT and
PM merge.

## Qualification and rollout

- The native Goal tools in the #475 Work session accepted and returned an
  active Goal at the requested million-token budget before repository edits.
  That observation establishes Goal creation and retrieval in that session.
- The repository config matches merged main byte-for-byte. A comments-only
  change broke the GF-06 `PROFILE_CONFIG_PIN` and independently failed 45
  operator-profile tests in unit shard 3 at the old #477 head. Explicit CLI
  `--enable goals` keeps the pinned config intact. CLI auto-review governs
  permission requests. Managed Code Review is GitHub review evidence.
- The #475 reviewer verified selected green CI at `d288292` in run
  `51637620689/1`, including all six selected unit shards and the aggregate.
  The eight E2E shards were outside that verification plan. Run the full
  selected plan again at the repaired head and obtain fresh independent
  managed review evidence there.
- The #475 publication uses the ordinary one-publication Stop. Its grant denied the bounded
  GitHub CLI review and artifact ZIP evidence reads before execution. The
  offline protocol exercises synthetic tool results and one session and turn
  through three repairs and Stop. Live sandbox access, ZIP delivery, native
  hook result envelopes, queue waits, the installed review disposition and
  same-turn repair through terminal Stop still require the post-merge probe.
- The operator and PM first review exact-head selected CI and merge #477.
  Use one approved nonfinancial original V3 issue to exercise same-turn
  initial push, a complete CI/read and review disposition, an authorized
  repair and terminal Stop under the installed CLI. Capture event identities,
  queue duration and permission results without secrets. Stop on unavailable
  service or unsupported evidence. Check the current [CLI features](https://developers.openai.com/codex/cli/features),
  [hooks](https://developers.openai.com/codex/hooks) and
  [GitHub integration](https://developers.openai.com/codex/integrations/github)
  against those observations. Goal persistence alone establishes neither a CI
  trigger nor recovery after process exit. If the connector supplies only a
  PR-level reaction on the otherwise green probe, record `REVIEW_UNAVAILABLE`
  and withhold production opt-ins pending a verified head-bound signal.
- The reviewer recorded unit shard 3 red in run `51854020387/1` at `afc8b8ff`
  for the legacy foreground pilot. The failing test and its goal-framework
  source paths match the pinned main revision `6492801a`. The historical
  failure still needs independent exact-head CI evidence. Its test is outside
  #475's write scope. Local verification is paused by the PM.
- At `2b816e5`, selected CI run `51886013378/1` failed Codex tooling and unit
  shard 3 on the same two `continue_local` admission acknowledgement errors.
  The verification plan, architecture, typecheck and the other five unit
  shards passed. The aggregate test failed. Build, feasibility, spec, E2E
  and deploy were plan-skipped. Goal plan integrity run `51886013377` passed.
  The reviewer independently inspected unit diagnostic artifact `17887832576`.
  Re-run the selected plan on the repaired head and verify the installed
  continuation and managed review separately.
- Only a successful probe and PM acceptance permit later changes to the
  original #469 or #470 issue bodies between sessions. GF-06–09, #466 and
  #467 remain dormant. #475 itself publishes only one update to draft #477.

### Conditional local verifier qualification

Local verification and Node discovery remain paused. If PM explicitly approves
a separate operator qualification, first record whether the actual constrained
host has Node 22, existing locked dependencies, and enough CPU and memory for
the smallest useful run. Missing capability yields a qualification skip.

Use a single 120–180 second foreground budget for the qualification. Time the
typed build under a strict sub-budget and measure only directly affected unit
files. Run disjoint unit shards in parallel only where measured CPU and memory
allow it. Confirm timeout handling kills and reaps the whole process group, and
capture the exact failure fingerprint, elapsed time and peak memory. Avoid
repeating large suites. If the host exceeds the cap or teardown cannot be
verified, end the trial and retain native GitHub CI. The selected six unit and
eight E2E shards, heavy financial growth checks and independent exact-head
review stay on GitHub CI and the existing QA workflows.
