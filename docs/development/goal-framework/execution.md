# Supervised task lifecycle

> **Current delivery decision (2026-12-08):** The PM paused further Darwin/custom VM, Alpine and guest-build qualification. This document preserves historical technical procedures and their evidence. Full GF-06 certification remains required for full GF-07 pilot/closure and P3 exit. The separately approved single-writer foreground qualification canary requires independent exact-head review, merge, effective host enforcement and task-specific live admission. See [delivery reset](README.md#supervised-operational-mvp-delivery-reset).

## Manual V3 kickoff

Run the kickoff from outside an active implementation turn. Select the clean canonical source at the reviewed current `main` SHA. Use physical absolute paths with no symlink components for the source, target, installed CLI and `gh`. Obtain the SHA-256 of the exact saved UTF-8 issue body and the installed CLI from the reviewed inputs. Use `--prior-writer-stopped` after positively establishing that any prior writer has stopped. On a new attempt after squash, use a separate clean clone with its own Git directory and a new target path. Preserve the old checkout, branch and receipts. A new kickoff requires an unused local and remote branch and the `--isolated-source` confirmation. Use a standard Git clone of the canonical origin without local config rewrites or shared object storage.

Manual kickoff, including supervised restart, requires Python 3.9 or newer. Set `installed_python` to the absolute path of an already installed compatible interpreter. An `UNSUPPORTED_PYTHON_RUNTIME` refusal occurs before host preparation or bootstrap. Check the selected interpreter before invoking kickoff again. The V3 hook keeps its own Python compatibility.

Set `reviewed_source`, `target_worktree`, `installed_cli`, `installed_gh`, `issue_number`, `body_sha256`, `cli_sha256`, `planned_branch` and `main_sha` to the reviewed values. A typical preparation uses one command.

```bash
cd -- "$reviewed_source" &&
"$installed_python" tools/codex/goal-framework/manual-kickoff.py new \
  --source "$reviewed_source" --target "$target_worktree" \
  --cli "$installed_cli" --cli-sha256 "$cli_sha256" --gh "$installed_gh" \
  --issue "$issue_number" --body-sha256 "$body_sha256" --branch "$planned_branch" \
  --main "$main_sha" --isolated-source --prior-writer-stopped
```

For a published candidate select `resume`, omit `--isolated-source`, and pass `--head` with the exact reviewed remote feature SHA. If the worktree has a closed receipt, pass `--receipt` with its independently observed SHA-256. An existing target must already be clean, linked, on the exact published head and tracking the same origin feature branch. A fresh resume target must have no prior local branch, registered owner or receipt. The helper preserves existing state on refusal. Diagnose mismatches using the existing operator workflow and keep the stopped checkpoint intact.

The report binds bootstrap and read-only preflight by digest. The default profile is `gpt-6.2-sol`, medium reasoning, `auto_review`, `workspace-write`, `on-request`, `no-daemon`, and `--transport pointer`. The operator can explicitly select `--reasoning low` or `--reasoning high`. `--launch` requests one foreground execution. For either transport, kickoff performs one final bounded saved-body lookup and verifies the exact digest and paths with the actual hook parser. Then it rechecks the executable, reviewed source and controls, pinned remote and tracking refs, exact clean linked target and upstream, and receipt and lock state before exec. These observations are non-atomic and state can change before exec. The V3 hook owns write admission and fetches the issue in pointer mode.

For `LOCAL_INPUT_OR_PROCESS_UNAVAILABLE`, the `GF_KICKOFF_DIAGNOSTIC` line identifies the phase and a fixed error category. `REQUEST_VALIDATION` is before bootstrap. `BOOTSTRAP` means the helper was attempted and its result is uncertain, including when helper output could not be read. At `POST_BOOTSTRAP_VALIDATION`, `READ_ONLY_PREFLIGHT`, `PREPARED_REPORT`, or `FINAL_RECHECK`, bootstrap has already returned matching evidence and may have created the target. `FOREGROUND_EXEC` can fail after a `PREPARED` report was printed. Treat a nonzero exit or missing output as unresolved and require independent evidence of readiness and stopped ownership before continuing. Preserve the target, refs, and receipts. Use the existing read-only operator diagnosis to inspect the exact linked worktree, refs, locks, and receipt state before choosing a recovery path.

For a known runtime issue-lookup DNS failure, add `--transport inline` to the same invocation. The host fetches the same saved issue and supplies the exact UTF‑8 body, including line endings, as one argument. The report identifies the profile, transport, body digest and task identity, with the body omitted. Inline receipts use the actual hook's contract identity. A prior closed pointer receipt, or a different inline contract identity, requires operator diagnosis and separately validated preparation. Keep old receipt history intact.

If foreground launch is unavailable or the OS argument-size limit is insufficient, use the prepared worktree. In pointer mode use the printed command or submit the original issue pointer in Codex. In inline mode open that worktree and submit only the separately obtained exact body matching `body_sha256`. Use the ordinary trust prompts and verify fresh hook admission. Confirm any changed issue with the reviewer before submission. These options affect manual preparation only.

## Read-only scope and decision advisory

Run the reviewed coordinator from a trusted installation separate from the analyzed object store. Use the exact reviewed merged baseline and published candidate commits and trees. Node 22 and the existing TypeScript installation are optional for starting the worker. If discovery is unavailable, supply independent manual census evidence. Discovery reads tracked regular Git blobs using fixed local commands. It rejects unsafe paths and bounds files, bytes, edges, elapsed time and query output. It inspects syntax and NodeNext module references using a virtual tracked-file host. It records unresolved, unsupported and dynamic references, and keeps partial status even when a reviewer supplies semantic closure. Review explicit registry, dispatch and alternative roots alongside imports, re-exports, workers and fixture URLs. Reuse one index on a meaningful reviewed tree change. The reviewer process caches syntax extraction for unchanged blobs and rebuilds resolution from the new tracked tree.

`queryScope` gives roots round-robin turns at each breadth-first layer. It visits each distinct neighbor with one original edge before spending remaining capacity on repeated occurrences and unresolved edges. When occurrences are omitted, `PARTIAL` includes `query_limit`. Each `omitted` row identifies a root or discovered path by its zero-based `pathIndex` in `paths` and counts occurrences excluded by edge capacity, path capacity, or oversized evidence. Use focused queries or `edgesAt` on those paths to inspect the original occurrences. A representative edge establishes adjacency. The independent census still needs evidence for each relevant branch and symbol.

The coordinator has four stdin JSON modes. For example, prepare a scope proposal with the following reviewed pins. Use `amend`, `route` or `snapshot` in place of `plan` for those requests.

```bash
cd -- "$reviewed_source" &&
node tools/codex/goal-framework/scope-coordinator.mjs plan \
  "$private_reviewer_evidence" "$reviewer_evidence_sha256" \
  "$merged_hook_source" "$merged_hook_sha256" "$merged_hook_commit" \
  "$analyzed_git_checkout" < "$private_request"
```

The evidence bundle contains `attestations` (an object keyed by verification boundary with arrays of canonical binding digests), `now` in UTC, and `consumedNonces`. Pin it independently of the request. Each attestation must come from the human or host that can independently authenticate the corresponding full binding. The CLI checks the pins and uses the reviewed hook bytes with `/usr/bin/python3`. Trusted reviewer integrations can supply `verify`, `parseSaved` and `approvalAuthority` ports directly. The JSON request carries data and references. The reviewer establishes the authority for each attestation before exporting it. Keep files private and omit raw financial data, source contents and prior transcripts.

| Mode | Request and result |
| --- | --- |
| `plan` | Supply the saved `issue`, exact `current` subject, `baseline` and optional `candidate` pins, GF‑01 `alignment`, `census`, independent `routes` and `requiredCases`, path `locations`, optional reviewed `subtrees`, and discovery `queries`. Provide `implementer` and `reviewed` evidence, or leave `reviewed` null for a draft. For manual discovery omit the last CLI argument and supply `manual` census evidence. Each route binds independent owners, resources and proof through configured-set/run clocks, freshness and cost, actual writes, replay and late release. Each proposed write records reason and tests. Use `queryScope` in a reviewer process for bounded path, symbol, line and blob witnesses without copying the graph into each record. |
| `route` | Supply `issue`, `current`, blocker `root`, bounded `records` and prior `retained` record references. Include a verified existing `reviewBudget` reference when available. Worker claim, independent technical disposition and PM decision keep separate identities and bindings. An unresolved technical review produces at most one focused request and zero model invocations. |
| `amend` | Supply `plan`, `decision`, previously reviewed `census` and `routes` under `previous`, actual GF‑05 `checkpoint` and closed receipt, `history`, `gateDispositions` and `amendmentReview`. The proposal binds exact before/after digests, retained acceptance, changed paths and review references. `materializeAmendment` reconstructs the reviewed proposal from the original saved bytes. The reviewer edits the original issue in sequence, re-fetches and parser-validates it. The operator prepares the current stopped worktree and obtains a fresh hook grant. |
| `snapshot` | Supply `now`, pinned `main`, `issues` with saved issue, revision, time, goal, `branchRef`, plan, routes, optional current `pr` and independent stopped `checkpoint`, plus `capacity`, observer `observations`, `reviews`, prior `retained` and `previous` summary, and `usage` or null. The builder derives existing scheduler and reconcile inputs. A published no-PR checkpoint has no CI observation. Review priority, manual writer and review capacity, exact dependencies and same-root limits still apply. |

Each result is advisory. Report references retain exact evidence identity without embedding the graph or issue history. A stopped technical blocker is distinct from a CI failure. The coordinator performs no polling, notifications, model calls, issue edits, bootstrap or continuation.

### Retrieve and project ordinary CI review evidence

Use the trusted reviewer checkout and the existing injected GitHub read credentials in `GITHUB_TOKEN`. Supply the approved original issue and PR numbers, the **Ordinary CI review observation** publisher run ID, its independently reviewed default-branch preparation SHA, the SHA-256 of the approved saved issue body, and the SHA-256 of the reviewed merged V3 parser at the PR base. Obtain these pins from the reviewer’s approved evidence. The ordinary CI run and attempt are resolved from GitHub.

```bash
cd -- "$trusted_reviewer_checkout" &&
node tools/codex/goal-framework/review-intake.mjs \
  "$original_issue" "$approved_pr" "$observer_run" "$reviewed_preparation_sha" \
  "$saved_issue_body_sha256" "$reviewed_base_parser_sha256"
```

The command writes a single `GF_CI_REVIEW_REQUEST_V1` JSON record to stdout and an action summary to stderr. A held request exits with status 1. The reusable `reviewIntake` function accepts the same approved pins and credential injection. Intake verifies the completed publisher and its actual checkout, then checks the provider digest, size, CRC, file inventory and subject of one `ordinary-ci-observation` archive. It reads the live original issue once, runs the pinned merged parser, and rechecks the current PR and ordinary attempt. The publisher's fixed artifact name supports attribution on its first attempt. If a publisher rerun leaves attribution ambiguous, use the manual route.

Apply `snapshot.pr` and `snapshot.observations` as matching inputs to the separately authenticated snapshot. Retain the exact V3, pull, run, artifact and file references. Use the semantic `key` for quiet comparisons and retain old failure references in the existing bounded review window. Each failure entry gives the run, attempt, attempt URL and job IDs for use with `jobUrlTemplate`. Older attempts can still retain failure references when legacy shard archives have been overwritten.

`PARTIAL` flags evidence for independent resolution. `HELD` supplies no current pull row. If the archive or its authority is unavailable, use the existing Actions run summary, independently verify the exact ordinary CI attempt and gather the usual manual snapshot inputs. When a callback is missing, the existing observer can reconcile the open PR once via **Run workflow** on `main`. The reviewer still supplies goal and scope authority, current ref and checkpoint ownership attestations, capacity, applicable gate dispositions, sibling-failure and affected-contract closure, and any saved amendment or PM decision. The snapshot and supervised kickoff own restart and launch. Reviewer delivery remains `UNAVAILABLE`.

A failed ordinary attempt can have `PREPARED` evidence when the pinned aggregate gate step failed because a selected non-shard job failed, and the exact integration, planner selection, aggregate log and job inventory corroborate that failure. The companion retains the aggregate job, step, log digest and failed gate/job identity. Other evidence gaps, including unresolved shard receipts or missing related workflows, still produce `PARTIAL`. `PREPARED` for a failed attempt permits independent repair review while all acceptance and merge gates remain subject to their existing dispositions.

A saved parser refusal holds reviewer intake with `SAVED_V3_PARSER`. Restrictive inspection and the pinned merged parser keep their existing refusal codes for callers that use the parser directly. The separate `parserDiagnostic` on the advisory carries a fixed category without interpreter output, saved issue text or local paths.

The read is bounded to 90 seconds, 40 provider requests including redirects, 8 MiB of API data, 1 MiB compressed and 2 MiB unpacked for the observer ZIP, and 96 KiB of output. The observation and companion keep their individual caps. The reviewer can inspect their referenced artifact when detailed gate, assignment or receipt evidence is needed. Shard archives are inspected by the publisher and remain available through the manual review route.

Preparation runs once inside the existing three-minute job. It preserves the original observation before enrichment, allows at most 120 seconds combined and 90 seconds for enrichment, and uses at most 120 read requests, 16 MiB API data, 32 MiB job logs, 64 MiB compressed archives and 128 MiB unpacked data under the stricter per-file limits. The companion is capped at 64 KiB and the artifact expires after seven days. The workflow uses its existing read permissions. Independent check-run and live issue authority are unavailable in the companion.

For an issue saved after a scope-only amendment, supply `correction` on the snapshot issue row with `originalIssue` (the archived original saved issue evidence and body), `proposal` (the reviewed `amend` output) and `savedReview` (an independent reference to the re-fetched correction). Use the next task revision on the same issue, branch, head and goal control. The reviewer attests `snapshot_saved_level_one_correction` after verifying the exact saved bytes, original checkpoint and lineage, closed receipt and owner, and retained criteria, decisions and gates. The earlier subject and `closed_turn_level_one_review` attestations stay bound to the original bytes and amendment. For a PR, the saved review also binds the repair record, and reconciliation still requires the exact failed attempt, independent closure, and released review slot. The recommendation references the current V3 and original checkpoint. Fresh hook admission is required, including separately reviewed manual preparation if the transport identity disagrees with the prior receipt.

### Prepare one independent review handoff

From the trusted reviewer checkout, prepare an advisory for the approved original issue and PR using the publisher run selected by the operator. Supply one private canonical JSON file and its independently obtained SHA-256. Use existing read-only GitHub credentials in `GITHUB_TOKEN`. The checkout and file must be outside worker control.

```bash
cd -- "$trusted_reviewer_checkout" &&
node tools/codex/goal-framework/review-dispatch.mjs prepare \
  "$absolute_pinned_reviewer_input" "$reviewer_input_sha256"
```

Encode the file with `canonicalJson(value, 1024 * 1024)` without a trailing newline. Its four fields are `input`, `attestations`, `parser` (reviewed merged V3 parser `source` and commit `revision` at the PR base), and `consumedNonces` from the existing approval authority. Use the same attestation map as snapshot mode. Each key is a verification boundary and each value is an array of SHA-256 digests of canonical bindings established by the independent authority. The file pin protects the export in transit. The reviewer must establish the facts before attesting them.

| Field of `input` | Reviewer-owned evidence |
| --- | --- |
| `intake` | The `reviewIntake` pins `issue`, `pr`, `publisher`, `preparation`, `issueDigest` and `parserDigest`. |
| `association` | `{ subject, evidence }`. Bind the original issue and PR to the exact `repository`, `repositoryId`, ordinary `workflowId`, `publisherWorkflowId`, task `revision`, `goal` (issue, revision and control digest), `branch`, `head`, `base`, `run`, `attempt` and canonical `observation` reference (ID and semantic digest). Get the observation identity from the reviewed publisher evidence. Attest `review_dispatch_association` over `{ intake, association }`. |
| `snapshot` | The usual snapshot-mode data and verification ports, including independently observed current `main`, branch refs, exact saved V3 bytes, approved task plan, routes, applicable gates, current capacity and dispositions. Set the selected issue row's `pr` to null and omit the selected observation from `observations` so the driver can attach its one live read. Leave unrelated rows and prior retained observations intact. Set `now` from the current reviewer evidence. |
| `roles` | `{ reviewer, implementer, active, evidence }`, with each principal a stable `{ id, evidence }` from the same independently authenticated identity namespace. Verify the independent review assignment and confirm that no review of this subject is active. Attest `review_dispatch_roles` over `{ subject, at, capacity, roles }`, using snapshot `now` for `at` and the capacity evidence reference for `capacity`. |
| `window` | `{ intents, evidence }` for this original issue and PR. Each intent is an existing reviewer-owned `{ key, evidence }` reference to a prior delivery intent. Authenticate each reference and the completeness of the finite window, including an explicitly observed empty window. Attest `review_dispatch_retained_window` over `{ repository, issue, pr, at, reviews, retained, previous, window }` using the exact snapshot inventory and time. Preserve prior failed observations. A missing or full window requires reviewer resolution. |

The driver calls the existing intake once and supplies its matching pull and observation to the authenticated snapshot. It uses the intake read budget and the snapshot's current-ref, scope, capacity, dependency and reconciliation rules. The CLI emits one JSON result of at most 16 KiB. `READY` includes a human-readable next action, the exact CI attempt and task pins, evidence references and open obligations. Treat partial evidence as unresolved and verify every applicable gate separately. `HELD` exits with status 1 and `QUIET` exits successfully without a work item. Delivery remains `UNAVAILABLE` in each case.

Read the work item in the existing independent review process. Its semantic key is stable across equivalent publisher artifacts and reviewer conversations. When the operator records an actual intent to hand off the item, retain the key and authenticated intent reference in the existing reviewer window and add the item's observation reference alongside the previous observations. Retain the original artifacts by reference. The CLI writes only to stdout and supplies no reservation, acknowledgement, reviewer disposition, slot release or execution grant. The saved V3 and supervised repair restart continue through [manual kickoff](#manual-v3-kickoff) and the [existing restart procedure](#supervised-ci-repair-restart).

### Verify CLI output before operator handoff

For intake, dispatch preparation, scope coordination, reconciliation, event publication and CI evidence collection, use the canonical physical script path in independently reviewed trusted source as the operational fallback. These six entrypoints resolve symlinks for direct invocation. Source, subject and permission checks still use their existing authorities and pins.

Before treating exit success as completion, require the exact expected nonempty result for the selected mode and validate its schema, subject and disposition against the approved inputs. For event publication, check for both `observation.json` and `review-evidence.json` and verify the companion's observation ID and digest. Include the expected summary when `GITHUB_STEP_SUMMARY` is configured. For file-producing evidence modes, check their expected file inventory and contents. A held result or controlled refusal retains its existing disposition.

If an invocation silently returns without its result, preserve the exit status, stdout, stderr and actual output inventory, including empty output. Retain the invoked and resolved paths, installed Node version, reviewed source revision and approved subject pins. Keep private inputs and credentials out of the record. Report the invocation as unresolved and have the reviewer reconcile it against the reviewed source before any retry.

The next naturally eligible open PR supplies the reviewer-owned live intake and authenticated dispatch-preparation witness. PR #431 has already merged. Avoid repeat provider reads or workflow dispatch for demonstration. Retain only evidence of the actual read, subject and resulting disposition.

### Select the saved-V3 parser interpreter

Intake, dispatch preparation and scope coordination accept a trailing `--python-pin ABSOLUTE_PATH SHA256`. Use the canonical executable path and digest from an independent host review of an installed compatible Python 3.9 or newer. Scope coordination accepts the flag after the optional discovery directory. The legacy forms use `/usr/bin/python3`. For a selected interpreter, the dispatch and coordinator `merged_v3_parser` attestation covers `{ revision, digest, python, python_digest }`, where `digest` is the reviewed hook source digest and `python_digest` is the interpreter digest. Dispatch uses the same selection for internal intake and snapshot parsing. Establish the executable and runtime trust from outside the candidate tree and use the reviewed hook source for the exact subject.

`SAVED_V3_PARSER` remains a hold. The bounded `parserDiagnostic` distinguishes restrictive inspection, interpreter pin or compatibility, spawn, timeout, output limit, process failure, invalid response and parser disagreement. The archived #432 contract is exercised offline against its exact source and body digests. Host-specific cause remains unconfirmed. Use the next ordinary eligible outcome for the reviewer-owned live intake witness.

### Run one foreground supervised exec

`adapters/codex-exec.mjs` exposes `executeSupervisedCodex(request, host, signal)` to trusted host code. Run it from the operator's foreground supervisor in reviewed source using the independently authenticated request and ports assembled on that host. The supervisor can use the following invocation from its own module after the operator has approved a single start.

```js
import { executeSupervisedCodex } from './tools/codex/goal-framework/adapters/codex-exec.mjs';

const result = await executeSupervisedCodex(reviewedRequest, trustedHost, operatorStop.signal);
```

The host supplies these inputs before activation.

- Set `mode` to `SUPERVISED_PILOT` and `role` to `implementation` or `review`. Supply the operator's stop signal, independently verified controlling-terminal evidence, PM approval reference, and finite `wallMs`, `cleanupMs` and `preflightMs`. Feed host signals and operator cancellation into the same stop path.
- Pin Codex 0.172.0, the reviewed model and reasoning profile, the effective config and hooks, and the runtime and tool installations. Set `runtime.source`, `cwd`, `home`, `codexHome` and `tools` to canonical reviewed paths. Supply the independently authenticated `worker`, `reviewer` and selected `principal`. Verify separate OS/workspace access and credential storage, including existing auth files, sockets, network credentials and Git config. The reviewer uses the trusted source root and a private read-only review identity. Give it access to pinned evidence through approved read-only sources. Fix the schema at `reviewerOutputSchema` and pin its file through `runtime.schema`. The worker uses the exact prepared linked worktree and a scoped GitHub credential that can publish only as permitted by the live V3 policy.
- For the implementer, run normal manual kickoff first and authenticate its bootstrap and read-only preflight evidence. Pass `workerTask` with issue, saved-body and parser pins, goal control, task revision and lineage, branch, head, base, prior receipt, preparation reference and config pin. Pin the merged kickoff script, Python, Git and GitHub CLI in `runtime`. The bridge runs kickoff's `--verify-prepared` operation on that worktree. For repair also supply the authenticated `GF_MANUAL_CI_RESTART_V1` descriptor file, digest and key, failed run and attempt, original closed receipt and saved amendment. The live V3 hook must still admit the fresh issue pointer. For review supply the authenticated `READY` advisory, its current subject, and the lineage used for the resource reservation.
- Open the one operator-owned pilot ledger with its existing GF-05 policy and a reviewed role-appropriate profile registry. Supply `ledger` and a GF-05 `allocation` with `pilot: true`, `parent: null`, `fence: 'gf-supervised-exec'` and the correct operation and attempt. Reserve finite cumulative account, goal and task allowance and positive cleanup liability. The resource verifier applies the existing budget, capacity, profile and lineage controls. For review, the ledger reserves one execution slot per repository name and ID, ordinary workflow ID, PR, head, base, run and attempt. A refreshed advisory and a new reservation cannot reopen a settled slot. The advisory key identifies the current recommendation subject, and the approved intent binds the full work item by digest.
- Implement bounded host evidence ports. `foreground()` returns the controlling-terminal reference and `verify(boundary, binding)` authenticates exact live evidence for host, runtime, V3, review and resource boundaries. `start({ binding, pid, thread })` confirms the actual child/provider link and observed profile, or returns null. `reconcile({ binding, facts, start })` supplies independently verified terminal or no-start evidence, a usage observation when available, and final canonical settlement. Supply the fresh provider turn ID for a started run. For the implementer, `checkpoint({ binding, observation, proof })` authenticates the GitHub ref and closure for the actual read-back receipt and clean publication or stopped checkpoint. `workerGitHubToken()` is available only to the implementation transport. Keep these ports, pins and credentials outside worker control.

A `READY` review can carry a `PREPARED` companion or a `PARTIAL` companion with a matching `companionPartial` flag. For `PARTIAL`, also supply `partialReviewAuthority` as a `{ id, digest }` reference from the independent reviewer. The host verifies `supervised_exec_partial_review` before reservation and again before launch. Authenticate the exact work-item digest, pinned companion and unresolved gate facts against the current subject, reviewer, reservation, runtime and pilot approval in that binding. Keep unknown gate applicability unresolved. A partial invocation yields only a `HUMAN_REVIEW` recommendation with a diagnostic reference to the retained work item. Keep one copy of that item and its pinned evidence for follow-up. Acceptance, repair authorization and slot release each require separate evidence. Missing or mismatched authority holds the launch.

Each admitted intent can create one Codex process. The bridge bounds output bytes, events, stderr, wall time and cleanup and retains only compact references and observations. TERM and KILL require a live, owned group leader. After leader exit the bridge waits for bounded pipe closure and checks for group absence without delivering a signal. If the pipes remain open or the group cannot be established as absent, the attempt stays held with its fence and liability. A missing start, terminal, final usage, fresh closed receipt, or ledger acknowledgement also holds the attempt for independent reconciliation. Preserve the ledger and its lock for operator diagnosis after an interruption. Use the existing resource reconciliation and manual V3 checkpoint routes.

One exec turn can incur several provider calls. The reservation is an approved allowance, JSONL usage is an observation, and final billing requires independent evidence. This foreground PM-approved exception leaves GF-A01 hard enforcement for unattended use in force. A `RECOMMENDATION` is advisory evidence for independent review. A `CHECKPOINT` records validated V3 closure and publication or a preserved block. PM approval, slot release, CI acceptance, native activation and merge follow their existing authorities. The native qualification work on #368 stays paused.

Keep live supervised implementation on hold until the host can independently authenticate pre-effect writer admission for the pinned runtime, effective hooks, workspace, profile and current task. The witness must cover the actual first-write tool event and show that a missing hook, a timeout or error, and an explicit refusal each prevent the write. Manual V3 work requires a matching `ACTIVE` receipt after the first scoped edit. If admission cannot be confirmed, preserve the worktree and receipt for diagnosis.

For implementation only, the bridge calls `writerAdmission(target)` before opening a reservation. The target contains the role, pinned runtime, exact prepared task and finite preflight, execution and cleanup limits. The witness binds the target digest, effective hook digest, independent evidence reference, expiry, and each required pre-effect outcome. The bridge requests the witness again after final preflight, independently verifies it, and requires it to match the reserved witness before spawning the paid child. Absent, expired or mismatched evidence yields `WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE`. A valid replacement for the reserved witness yields `WRITER_ADMISSION_ENFORCEMENT_CHANGED` and leaves any durable intent for reconciliation. Independent review uses its existing read-only role and authority checks.

The bridge also requires a distinct `publicationEvidence` reference. The host verifies it with `supervised_exec_publication_enforcement` against the exact runtime, task and bounded attempt before reservation and again before model execution. `NATIVE_PUBLICATION_UNSUPPORTED` holds implementation when the host cannot authenticate a supported pre-effect publication path without prompts. Manual stage and commit still use the normal native permission flow after the V3 policy admits the command. Offline fixtures exercise the real hooks with disposable Git and simulated provider transports. Native evidence comes from the approved runtime witness.

Routine stage, commit and feature push check the active grant, live issue, effective Git configuration, index, scoped cumulative history, tracking and live origin ref. Creating a PR requires the approved repository, explicit main base and exact task head already published at origin. A push with uncertain effects leaves the local commit and grant available for exact-ref reconciliation. Stop verifies the non-WIP implementation head against the live origin and seals the head and disposition into the closed receipt. `checkpoint({ binding, observation, proof, closure })` authenticates the closed receipt, its first-write tool-use ID and the live remote ref. The bridge compares the returned `firstWrite`, disposition, head and receipt to the observed closure and reads the published Git commit itself.

### Offline app-server mutation mediator

The Codex 0.172.0 fixture drives the reviewed stdio profile through initialize, thread start, turn start, dynamic tool calls and matching terminal events. The host supplies the task, cwd and model. The worker requests six operations through the single `pfm` namespace. The profile checks a read-only sandbox and approval policy `never`, correlates server-issued thread, turn, request and call IDs, and bounds messages, bytes, calls and elapsed time. An item ID retains its type across RPCs, lifecycle events, message deltas and terminal snapshots. A type change holds the attempt, as does unrecognized activity, including native commands and approval requests. The app-server selection holds before the supervised bridge can reserve usage or request worker credentials. [Protocol evidence](https://github.com/bensmullen/personal-finance-app/issues/369#issuecomment-7762354426)

The offline mediator runs with a pinned external policy in a private disposable fixture directory. It uses a linked target, a local bare origin, fixture issue and draft records, and a fixed credential-free environment. Its trusted host entry uses the existing V3 lock, receipt storage and Git predicates. It records the first accepted patch call in an active receipt, reads back the receipt and pointer before the effect, and tracks one pending operation until the effect has been observed. The patch planner requires direct paths, exact unambiguous context, and compatible dependency declarations before claiming ownership. Staging names exactly the changed paths. Publication verifies the live feature ref and the draft association for the approved repository, base and head branch.

Finish requests closure after the host observes matching terminal, cleanup and settlement evidence. The host attempts closure once, joins the underlying close work and requires a fresh observation of mediator process and group drainage before accepting the close result. A lost close acknowledgement holds for receipt reconciliation. Missing post-close drainage evidence leaves cleanup unverified. A clean unwritten receipt can close as blocked. An active partial or uncertain effect retains its receipt and Git state for reconciliation. A fresh repair verifies the closed receipt digest and head, an amended body on the same issue, and fresh transport identity. The draft association follows the same published branch.

The fixture exercises protocol and policy behavior without invoking a provider. Native qualification still requires independent evidence for the installed executable and effective configuration, separate worker and host OS principals, isolation of credentials and control files, actual first-write denial and admission, and prompt-free publication and repair. The separate holds remain `WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE` and `NATIVE_PUBLICATION_UNSUPPORTED`. Retain the existing manual V3 and independent review routes while these holds are in effect.

For the dedicated-account role runner and native mediator, the reviewer public
key is independently provisioned at `/private/etc/pfm-goal-framework/reviewer.pem`.
The file and its canonical ancestors must be root-owned and protected from
group and other writes. The task activation and mediator configuration pin the
digest of those public key bytes. Neither configuration can select another
signer. Provisioning and revocation of that independent trust root belong to
the operator and reviewer before qualification.

The app-server terminal events and CLI JSONL token counts establish protocol
observations. GF-05 settlement requires an independently authenticated account,
epoch, canonical unit, final billed total and binding to the reservation and
actual native run. In the bounded foreground canary, a positively reconciled
terminal run with a matching observed profile may retain its pending bill at
the original conservative liability. The same signed foreground session may
recognize those exact completed reservations when checking readiness for another
approved turn. Each subsequent reservation still passes the existing GF-05
capacity and cumulative liability checks. A new session, changed epoch, unknown
start, active or ambiguous run, or unrelated unsettled reservation holds.
Qualification consumption remains 0/2.

Keep credential helpers out of the isolated repository configuration. After
shared policy admits the exact branch push, the native mediator supplies the
pinned GitHub helper using Git's per-command configuration, with the publication
token scoped to that subprocess. The mediator restores its observer token
before subsequent policy and remote checks. The disposable file-origin fixture
exercises the same Git command shape without credentials.

The native mediator also uses the separate read-only observer credential to
read the pinned repository and its exact `main` and task-branch REST refs.
These observations must agree with the shared policy's bounded Git ref
observations before and after each effect. A feature-ref 404 is admissible
only while the unpublished bootstrap branch is independently absent from Git.
The mediator requires the approved repository ID, exact ref names, commit
object types and expected SHAs. It refuses redirects, ambiguous responses,
changed refs and missing authentication. The first preparation binds fresh
observations to the actual preflight and receipt. The closed receipt retains
the compact before/after evidence for each call, including the transition to
the pushed commit. Publication and a derived repair consume this history and
recheck the current exact remote head. A failed post-effect verification
keeps the pending operation for reconciliation.

`GF_LOCAL_NATIVE_ADMISSION_V3` is the required native qualification envelope.
It retains the exact original issue binding and explicit signed
`delegation` with `inputDigest`, `activationBinding`, `controlRoot`, the two
dedicated `implementationUid` and `reviewUid`, original `revision`, `goal`,
`lineage`, exact `paths`, `dependencyPolicy`, `taskKind`, `maxRepairs: 1` and
`maxWorkerTurns: 2`. Its `hostFiles` map uses repository-relative paths and
SHA-256 digests for the closed executable dependency set declared in
`local-pilot.mjs` and mirrored by the mediator. This includes the transitive
ES modules under `tools/ci`, the schema and event modules, the role runner,
mediator, kickoff, bootstrap, hook entry and policy, and the protected config.
The earlier V1 and V2 native envelopes lack this complete code authority and
are refused. The outer signed admission retains the original issue,
repository ID, original body digest, branch, base, target, enforcement evidence,
qualification approval and expiry. The canonical original pilot input is held
as a private digest-pinned file in `controlRoot`. The input binds the runtime
profiles, ledger, parser, workflow identities and cumulative limits. The
original signature is required throughout the lineage.

The independent reviewer invocation retains a bounded `GF_LOCAL_REVIEW_DISPOSITION_V1`
record of the actual role child, prompt and stdout digests, exact work item,
terminal resource evidence and explicit disposition. A reviewed repair derives
`GF_LOCAL_REPAIR_ADMISSION_V1` only after checking that record and the actual
published, closed first-write receipt. Its exclusive file name includes the
original signed admission digest. It binds the original scope and lineage,
prior pointer and receipt, first-write identity, exact failed CI and publisher
attempt, companion, reviewer principal, repair ordinal and prospective issue
body digest. Before PATCH, both the supervisor and native mediator check the
proposed bytes with the pinned V3 parser. After PATCH, the supervisor independently
fetches and parses the exact saved bytes. The native mediator repeats live-issue,
archived receipt, signed delegation, role and CI checks at the repaired turn's
admission and effects. An uncertain PATCH is reconciled through a bounded read
of the original issue and preserved for recovery without repeating the write.
No second signature or additional worker turn is authorized by this derivation.

The delegated admission implementation remains subject to the integrated
foreground host and disposable-policy acceptance gates described in the pilot.
Provisioning and live qualification remain pending. Preserve private review,
capability, prospective body and configuration files on holds, including an
uncertain effect. A missing original signed delegation or independently bound
record holds before amendment with the prior published receipt and conservative
liabilities preserved.

### Native hook and Git evidence

Preparation, closed-checkpoint reconciliation and the first write require a complete bounded index inventory. Hidden flags or an unreadable or conflicted index require operator diagnosis even if `git status` appears clean. The hooks reject configuration redirected through `GIT_CONFIG` and inspect effective settings before status, diff and publication. A locked task checks manifest presence and dependency declarations in the worktree, index and every task commit that touched `package.json`. A later revert still leaves the original commit subject to the lock.

Codex 0.172.0 delivers `apply_patch` with canonical tool name `apply_patch` and raw patch text under `tool_input.command`. Bash also uses `tool_input.command`. The policy accepts one local worktree, rejects alternate patch directives and shell-mediated writes, and seals the first eligible tool-use identity into the `ACTIVE` receipt. The PreToolUse entry uses a single 7.5-second monotonic budget inside the native 10-second hook window, reserving the final 0.5 seconds for cleanup. Git shares the work deadline with lock acquisition, credentialed reads, durable writes and receipt readback. The entry bounds the hook envelope and Git output, checks the receipt acknowledgement, and refuses if process group drainage cannot be established. It probes for a residual group after reaping the leader without delivering a signal to a potentially reused group ID. A missing or hard-killed entry and a native dispatcher that reports a failed hook can still leave the tool unblocked. Stock Codex hook execution alone leaves supervised write enforcement unavailable. [Pinned patch handler](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/tools/handlers/apply_patch.rs) · [Pinned pre-tool dispatcher](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/events/pre_tool_use.rs)

### Run one foreground supervised pilot

The local foreground entrypoint is `tools/codex/goal-framework/local-pilot.mjs` in the reviewed, merged source checkout. It uses the existing supervisor and native mediator. The approved canary has one initial implementation turn and at most one independently reviewed repair. Provisioning and activation are separate operator and reviewer actions after exact-head acceptance and merge.

#### One-time dedicated-account provisioning

1. In macOS System Settings, Users & Groups, create two dedicated **Standard** accounts, one for implementation and one for review. Record their exact account names and numeric UIDs using `/usr/bin/id`. Neither account belongs to `admin` or group 0. Keep the existing operator account as the only supervisor and Git owner. Log out of both dedicated GUI sessions before starting the supervisor. Check `/bin/ps` for residual processes with either UID and resolve them with their owner before admission.
2. Give each dedicated account a private mode-0700 home and CODEX_HOME. Configure the approved file-based provider login and sign in independently as each account. Pin each account's effective Codex configuration, including its provider, model and reasoning, as an operator-owned regular file readable by that account. Give the reviewer a pinned file with the exact `independentReviewerOutputSchema` bytes exported from `adapters/codex-exec.mjs`. Keep each account's `CODEX_HOME/auth.json` private (mode 0600) to that account. The independently reviewed role-session record binds the provider principal and exact auth-file digest; the runner checks the private pin at startup and before every model admission. For the single-account exception, independently witness successful ChatGPT file-based login in each effective UID, with separate provisioning-session evidence and exact config/auth pins. `codex login status` supplies login mode evidence only. Changed authentication requires independent revalidation.
3. Install the reviewed executable, interpreter and runner at canonical absolute paths the roles cannot replace. The approved inventory is Node 22.23.3, Git 2.43.0, gh 2.101.0 and pinned Codex 0.172.0 (Intel macOS package). Use a pinned Python 3.9 or newer for kickoff and the runner. Record each installed file's SHA-256. An independent reviewer must establish any changed executable pin, effective permissions, provider role and cleanup witness before activation.
4. Create an operator-owned isolated source checkout at the reviewed merged SHA and an adjacent target location, with traversable ancestors, readable review/implementation source files and no write permission for either role. The target is initially absent. The reviewer requires read access to the candidate checkout when it exists. Keep source and target Git administration, index, policy, receipts and controls operator-owned. Give both roles zero access to the other role's private directory. Use a separate private mode-0700 operator control directory outside both checkouts with mode-0600 signed records, credentials and retained evidence. The existing GF-05 ledger is operator-private. Confirm effective access as each actual role and verify the existing role-enforcement witness, including denied native writes, missing/refused/timed-out policy and process drainage. File mode alone is insufficient on macOS where ACLs can grant additional access.
5. Independently provision the public reviewer key at `/private/etc/pfm-goal-framework/reviewer.pem`, with the directory and key root-owned and free of group/other write permission. The signer retains the private key independently. Use separate repository-scoped credentials for the read-only observer, limited contents/pull-request publication and serialized issues-write operation. Store only their exact raw token bytes in separate private files and pin their SHA-256 values. Verify their scopes and independence from the provider role accounts and administrator/merge credentials. The publication credential must produce ordinary `pull_request` CI on actual publication.
6. Prepare the canonical signed `GF_LOCAL_ROLE_ACTIVATION_V1` and `GF_LOCAL_NATIVE_ADMISSION_V3` records described above, plus the foreground manifest below. Authenticate sudo once in the operator's foreground terminal using `/usr/bin/sudo -v`. The entrypoint starts the two fixed `/usr/bin/sudo -n -u ACCOUNT -- PINNED_PYTHON -I -B PINNED_RUNNER` processes and retains them for the session. Use ordinary macOS sudo policy and the bounded runner protocol.

#### Private foreground manifest

The independent reviewer signs the exact canonical JSON bytes of `GF_LOCAL_FOREGROUND_V1`. Its fields are `schema`, `expiresAt` (epoch milliseconds), `node` (the installed Node 22.23.3 executable pin), `roles`, `input`, `inputFile`, `mediator`, `credentials`, `credentialAuthorities`, `allocations`, `taskPlan`, `scope`, `attestations` and `goalBodyDigest`. The goal-body digest pins the current saved goal issue and is rechecked using the observer credential before admission and review/repair.

- `roles` is the fixed role launch configuration with `implementation`, `review`, `python`, `runner`, `controlRoot`, `activation` and `pilot`. Each role has `account`, `uid`, `runtime`, `expiresAt` and `providerSession` (`principal`, `provider`, `authDigest`, `evidence`). Each executable, activation record, signature and reviewer key pin is `{path, digest}`. `pilot` binds the exact canonical input digest and the three distinct credential digests. Save the same canonical `input` bytes at its private `inputFile` pin. The native admission binds the approved paths, both UIDs, one-use repair delegation and exact host-file pins to this input.
- For the PM-approved single-provider nonfinancial foreground qualification only, include `roles.sharedProvider` with exactly `{schema: "GF_SHARED_PROVIDER_USER_ASSERTION_V1", purpose: "nonfinancial-foreground-qualification", accountScope, declaration}`. The declaration reference `{id, digest}` identifies the PM's actual one-account assertion. Use one canonical, nonsecret account scope also used by GF-05. Each `providerSession` must bind that scope as its `principal`, provider `openai`, its own private `authDigest` and independent login witness `{id, digest}` in `evidence`, plus `role` (the corresponding runtime principal), `uid`, distinct provisioning `sessionId`, `configDigest` and `loginMode: "chatgpt-file"`. The signer must independently witness each login and bind the witness to the actual UID, private auth/config pins and separately established local session before signing. Include `sharedProvider` alongside the other role configuration fields in the existing role activation binding digest. Both the foreground manifest and role activation are independently signed, and native admission pins that same digest. The ordinary two-provider role record retains its distinct provider-principal requirement.
- The reviewed Codex 0.172.0 surface provides no established, authenticated provider-account identity API without paid calls. The signed declaration is a user assertion of the account scope. File hashes, login mode, unverified JWT claims and provisioning-session IDs cannot establish provider-account equality or independence. If either independently witnessed login or the local pin/isolation evidence cannot be established, refuse activation. Provider-side account identity remains unverified; the common account can correlate or share provider-side state, quotas, outages and compromise across roles. Independent code/CI review still requires the separately authenticated read-only reviewer execution and host-owned disposition.
- `mediator` contains the pinned `entry`, `admission`, `admissionSignature`, `enforcement` files, the numeric `repositoryId`, the standard absolute `gh` installation alias resolving to the pinned runtime executable, and positive `wallMs` and `cleanupMs` bounds within the existing mediator and pilot limits. The entrypoint constructs the per-session mediator config from these files and independently observed runner identity.
- `credentials` contains `observer`, `publication`, `issueWriter` file pins and the independently approved serialized issues-writer `principal`. `credentialAuthorities` contains an independently reviewed `{principal, repositoryId, credential, permissions, evidence}` record for each credential. `credential` is the token-file digest. Permissions are metadata, contents, issues, pull requests, actions and checks read for the observer, metadata read and contents/pull requests write for publication, and metadata read and issues write for the serialized issue writer. Use GitHub permission keys `metadata`, `contents`, `issues`, `pull_requests`, `actions` and `checks`. Provider authentication stays in the respective dedicated accounts.
- `allocations` contains four independent `{role, ordinal, approval, allocation}` records for the initial and prospective repair worker/reviewer pairs. Each reservation covers one model admission, zero continuations, the exact task revision, common lineage and conservative liability. The existing GF-05 ledger must already be initialized with independently verified profile, pool and capacity records. The supervisor checks all four planned liabilities using the existing replayed ledger and reserves each actual intent atomically before launch.
- `taskPlan` is the signed existing scheduler plan for this isolated canary. `scope` contains the independently reviewed existing scope `plan`, `unresolvedCriteria` IDs and `writerFence`. Its exact original census, goal approval and paths remain in force. The host rebinds a prospective repair to the actual closed receipt, actual candidate tree, independently recorded reviewer criteria and exact CI outcome. `attestations` supplies exact binding digests for the static goal, human approval and dependency authorities, with an array of digests per boundary name.

The independently reviewed bootstrap is `tools/codex/goal-framework/local-pilot.mjs` itself. Before invoking it, the operator verifies its SHA-256 and the installed Node executable against the independent reviewer pins, and verifies the reviewed source checkout and its ancestors are owned by the operator or root, without group or other write access, symlink aliases or role write access. Use a clean environment without Node startup options or injected loader code. From the exact reviewed source checkout, invoke `/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C ABSOLUTE_PINNED_NODE ABSOLUTE_SOURCE/tools/codex/goal-framework/local-pilot.mjs ABSOLUTE_MANIFEST MANIFEST_SHA256 ABSOLUTE_SIGNATURE SIGNATURE_SHA256 REVIEWER_KEY_SHA256`. The manifest and signature paths must resolve to the private operator-owned files. The bootstrap checks both signed records, every exact source path and digest, and installs the closed module resolver before importing the supervisor or host adapter. The resolver serves the authenticated module bytes and rejects any unlisted dynamic import. Live scope discovery using a TypeScript package is outside the foreground path, which consumes the signed scope census. This is a single foreground invocation. The operator can stop it with Ctrl-C, SIGTERM, SIGHUP or EOF. Keep the machine active throughout. A used activation marker is durable and prevents an accidental second invocation of the same signed admission.

The composed offline fixture uses a separate signed `GF_OFFLINE_FOREGROUND_FIXTURE_V1` record and disposable file-origin Git operations. Its foreground host has the same allocation, retention, CI association, review, scope and snapshot ports. Fixture process observations and independent review records have explicit offline identities. The fixture can authenticate only the actual running Node executable by its signed digest, canonical path and stable descriptor identity, including on CI tool caches whose file ownership, mode or link count differs from the provisioned host. It retains those observed attributes in the offline launch record. All native executable and source pins continue to require the independently reviewed host ownership, single-link and permission checks. The pinned fixture executable receives dummy credential bindings and cannot create a native role session, native mediator grant or native publication witness. These tests exercise the shared contracts in ordinary CI. The authentic Darwin account, privilege, provider session and publication evidence remain separate requirements for post-merge qualification.

Assemble these inputs from the independently admitted goal, live saved issue and approved activation record.

| Input | Required data |
| --- | --- |
| `task` | Issue and revision, approved `goal` with issue, revision and control digest, fixed `lineage` and `branch`, pinned `base` and same initial `head`, `mode: 'new'`, `receipt: 'absent'`, exact body and parser references, kickoff `configDigest`, model and reasoning. Kickoff supplies the preparation reference. |
| `runtimes` | `implementation` and `review` descriptors from the one-shot bridge. Use separate principals and homes. The worker's target is initially absent. The reviewer reads from the reviewed source and candidate and uses a pinned file containing the exact bytes of the bridge's `independentReviewerOutputSchema`. |
| `approval`, `ledger`, `pythonPin`, `workflows` | Independent activation reference, one existing operator-owned GF-05 ledger with policy and profile registry, the reviewed parser interpreter path and digest, and the live numeric `ordinary` and `publisher` workflow IDs. |
| `limits` | Positive integer milliseconds for `wallMs`, `requestMs`, `intervalMs`, `workerMs`, `reviewMs`, `prepareMs` and `cleanupMs`. Set cumulative numeric limits for `ciPolls`, `callbackPolls`, `requests` and `bytes`. These limits cover one invocation across the initial turn and one approved repair. Each admitted turn has its own GF-05 reservation and retains its conservative liability until independent billing is available. |

The local host supplies bounded synchronous facts. `verify` authenticates bindings using the signed static authority and independently observed records. `foreground` identifies the signed foreground grant. `start` and `reconcile` bind the actual dedicated-role process and its observed protocol lifecycle. `allocation` returns the independently approved `{ approval, allocation }` for the exact role, task revision and same ledger lineage. `preparationState` records `armed`, `started` and `drained` alongside the operator process census. An inconclusive process census or cleanup leaves the session held, with the preparation and resource records preserved.

`readCredential` supplies the host's read credential. The native mediator and supervisor verify the exact draft PR association against the closed V3 receipt and authenticated GitHub refs. `reviewContext` supplies the current snapshot, association and role references and retained window. `retainReview` records the retrieved observation and companion and binds the later recommendation to that retrieval. The dedicated reviewer receives the exact saved task body, bounded companion and scope evidence, and read-only candidate location.

`disposition` supplies the independently authenticated outcome for the actual recommendation and current work item. It may return no record when human review is pending. A partial-companion review is diagnostic. A disposition that resolves missing companion evidence needs independent evidence for each gap, in addition to affected-contract and sibling-failure closure and applicable gate dispositions. A red repair requires `REPAIR_REVIEWED`, slot-release evidence, reviewed scope and acceptance inputs for `proposeAmendment`, and saved-correction and stopped-receipt review references. `snapshot` supplies the current task, plan, checkpoint and capacity facts for acceptance or repair. The supervisor binds the retrieved PR, observation, disposition and saved body into that snapshot and uses its reconciliation result.

`issueWriter` supplies the independently authorized serialized control-plane principal, credential and evidence for one exact materialized correction on the original issue. The supervisor rechecks the issue, main, draft PR, refs and exact ordinary attempt before the PATCH and independently fetches and parses the saved bytes after acknowledgement. The GitHub write is non-atomic with those reads. Keep the write credential outside both model environments. Scope changes that need any new grant, controlled decision or unresolved gate go to the reviewer or PM.

The ordinary observer waits only while the exact source run is pending or absent. The callback title locates the publisher for that run and attempt. Intake separately verifies the current subject, publisher job and checkout, and archive bytes. A completed ordinary success stops repairs. `CI_GREEN_REVIEW_PENDING` retains the observed outcome and reason for a hold. `PM_MERGE_HANDOFF` records the exact independently accepted reconciliation for the PM's merge decision. Merge, issue closure and native activation remain separately controlled.

GF-07 evidence for this route is **modeled event-triggered observation + deterministic foreground wait**. GitHub Actions runs `events.mjs` on ordinary CI completion using the source run ID and attempt, and publishes the two read-only evidence files. The still-running local supervisor uses bounded GitHub reads in `waitForCI()` and `callback()` to discover those results. These waits consume the signed request, byte, poll and wall-time budgets without invoking a model. The dedicated reviewer independently evaluates each retrieved exact-head outcome; the separate issue writer may save one reviewed in-grant correction on the original issue. A repair gets a fresh closed-receipt lineage checkpoint and its own ordinary CI run. The PM alone decides merge.

The offline composed fixture in `test/goalFrameworkScopeCoordinator.test.ts` exercises the native publisher's run/attempt input, an absent-then-present ordinary run and publisher on both heads, the signed shared-account foreground admission, retained red and green observations, two separate reviewer turns, one original-issue write and a fresh repair receipt. Its ledger retains pending billing liability for the four verified fixture terminals. `test/goalFrameworkReviewDispatch.test.ts` checks rejection of stale and missing/ambiguous archives before a review work item can be issued. This is evidence for independent CI/source review (`EVIDENCE_READY` when the selected checks pass). Live activation remains `NOT_QUALIFIED`.

Native Codex `/goal` provides thread-local continuation. GitHub completion reaches this foreground session through the bounded read path above. True push delivery to the Mac would require a separately authenticated receiver or provider integration with verified event delivery, rights and any applicable entitlement. No such receiver is qualified in this pilot. Keep the foreground session alive during the bounded wait and stop for manual reconciliation if its deadline or evidence checks fail. No live paid execution is authorized by the offline fixture.

On any hold, preserve the exact issue, PR, ordinary attempt, ledger intent, used activation marker and closed receipt shown by the available references. Treat an uncertain issue write as potentially applied and independently re-fetch the original issue before doing anything else. Treat unknown start, usage, cleanup or publication as unresolved and reconcile it with the existing GF-05 and V3 procedures. A retained temporary restart descriptor is a pinned recovery witness. Resume via the reviewed [manual restart](#supervised-ci-repair-restart) after the operator verifies the current saved issue, receipt, capacity and exact CI attempt. A fresh automated admission requires separate independent authorization. For rollback, stop and independently confirm both dedicated-account process censuses are empty, invalidate the sudo cache in the operator terminal with `/usr/bin/sudo -k`, revoke the repository and role provider credentials as independently approved, and return to the manual V3 route. Preserve records and worktrees until the reviewer has reconciled all receipts and liabilities. Account removal belongs to the operator after reconciliation.

### Supervised CI repair restart

1. The reviewer retrieves and projects the failed attempt and companion. Review all known sibling failures and the reachable contract independently, including any missing evidence from a partial companion. Record the exact `REPAIR_REVIEWED` disposition when the closure is complete. Verify the original saved issue and published stopped checkpoint, authenticate same-root history, and establish that the original objective, decisions and unfinished criteria can carry forward coherently. Refer stale readiness, contradictory requirements and unresolved gates to the existing reviewer rewrite process.
2. In `amend` mode, use `ciRepair` with `ci`, `criteria` and `additions`. The `ci` record binds `pr`, `base`, `run`, `attempt`, `repositoryId`, `workflowId`, and the `failure`, `closure` and `companion` references. Use the canonical observation ID and digest for `failure`. Supply independent repair criteria as individual lines and explicit necessary path additions, or an empty list when the reviewed scope already covers the repair. Use the existing scope plan and stopped checkpoint. The independent `closed_turn_ci_repair_review` attestation covers the full before/after proposal, including original text coherence. Save the materialized amendment on the same issue, then independently re-fetch the exact bytes and run the pinned V3 parser before issuing the `snapshot_saved_level_one_correction` attestation.
3. Submit the usual `correction`, exact observation, current PR and current capacity to `snapshot`. For this revision also supply `restart` with the retrieved `companionBytes`, retrieval `references`, `preparation` revision, `reviewedAt` in epoch milliseconds, `receiptBytesDigest` and `hostReview`. The `snapshot_ci_restart_failure_closure` verifier binds independent completion to the projected companion summary and the amendment. The `snapshot_ci_restart_host_receipt` verifier links the actual latest closed hook receipt byte digest to the original checkpoint, lineage and published head. The digest of a generic receipt evidence reference cannot stand in for the hook receipt byte digest. The coordinator recommends a restart only after reconciliation selects this repair and the capacity evidence confirms the review slot was released.
4. Export the `restart` descriptor as canonical JSON using `canonicalJson` from `contracts.mjs`. Obtain the exact exported file's SHA-256 through the reviewer handoff independently of the file. Retain its semantic `key` in the existing bounded review window. Pass prior keys as `restartKeys` authenticated under `snapshot_retained_restart_keys` and preserve the previous snapshot summary for quiet comparisons. Keep this review history across operator conversations. The descriptor expires within one hour of the oldest bound live observation and contains compact references and digests.
5. The operator confirms the previous writer stopped and selects the verified source and existing target. Use the actual closed receipt SHA-256 as `--receipt` and pass the independently pinned descriptor. The default is preparation. For supervised launch, repeat the same invocation with explicit `--launch` from the foreground terminal. Kickoff checks the current same-repository PR, branch, base and latest ordinary failed attempt before preparation and again before launch. A newer or unknown attempt requires fresh review. The live V3 hook still re-fetches the issue and controls write admission.

```bash
cd -- "$reviewed_source" &&
"$installed_python" tools/codex/goal-framework/manual-kickoff.py resume \
  --issue "$task_issue" --body-sha256 "$saved_body_sha256" \
  --branch "$target_branch" --head "$published_head" --main "$reviewed_main" \
  --source "$reviewed_source" --target "$stopped_worktree" \
  --cli "$installed_codex" --cli-sha256 "$codex_sha256" --gh "$installed_gh" \
  --receipt "$closed_receipt_sha256" --prior-writer-stopped \
  --restart-descriptor "$restart_file" --restart-sha256 "$reviewer_file_sha256"
```

Prepare and launch checks are non-atomic with hook admission. A fresh receipt or changed head invalidates the old descriptor. Until admission changes state, the same preflight could be repeated. Supervised one-writer confirmation remains required. For unchanged-body repairs, scope-only continuations or unavailable descriptor evidence, use the existing independently reviewed manual V3 path. No descriptor or restart key is required on that path.

Discovery keeps exact names for tracked regular non-code entries with interior spaces in the pinned inventory. They stay out of module resolution and write grants, and their presence can disqualify a whole-subtree grant. Unsafe paths or aliases and unaddressable source or configuration entries hold discovery. Indexed edges remain static syntax evidence.

## Manual coordinator snapshot

`scheduler.mjs` consumes `GF_SCHEDULER_V1`. Supply `repository`, `now` in epoch milliseconds, exact `main`, `tasks`, and `capacity`. Observation freshness is one hour before `now`. References are `{id, digest}` with a SHA-256 digest. Use references to existing plan, register or live metadata and reviewer records, with the original documents outside the snapshot. The scheduler uses these as supplied evidence. Callers with real goal approval and V3 material can supply `taskMaterial(issue)` for the GF-01 validators. The validator accepts its normal live authority port.

| Input | Required reviewer evidence |
| --- | --- |
| Task identity and control | `repository`, `issue`, `branch`, `state`, `at`, `issueEvidence`, `current` and `reviewed`. Each checkpoint has `revision`, `body` (saved-body SHA-256), `base`, `candidate` (use null before publication). `goal` binds `issue`, `revision`, `control`. `approved` binds `goal`, `revision`, `control`, `decision`, `plan`, and `decisions`. |
| Scope and sizing | `v3` binds `body`, `branch`, `evidence`. Provide `scope` with `paths`, logical `resources` and ownership `evidence`, plus exact `requiredPaths`. Resource IDs cover shared interfaces, state and fixtures even across disjoint files. Provide `steps`, `coherent`, `independent`, `risk`, `required`, `priority`, `queuedAt`, `gates` and `dependencies`. Use an empty inventory only when absence is known. |
| Predecessors and capacity | Each dependency binds `issue` and exact `current`. Explicit closed-task `acceptance` binds `status`, `current`, reviewed gates and `evidence`. `capacity` binds `at`, `evidence`, `writers` with issue/branch/scope, `readers` count and `outcomes` with issue/current/status/evidence. `outcomes` lists actual outstanding independent-review slots. Use null for unknown capacity. Global shadow ceilings are two writers, two readers and two outstanding review slots. An existing active writer holds the sole manual slot. |
| Repair and continuation | `continuation` binds `checkpoint`, `lineage`, `unresolved`, `current`, `clean`, `stopped` and `receipt`. `repair` also binds `root`, `sameRootRepairs`, `failure` and reviewer `closure`. Use actual GF-05 context material via `checkpointMaterial(issue)` when available. Feed corrected work through snapshot mode, which validates the correction link before scheduling. Preserve each unresolved acceptance criterion and the original lineage across compaction. Unknown actual usage and budget stay null. |

For one local reconciliation, prepare `GF_RECONCILE_V1` with the same repository and `snapshot`. Include `current` entries with repository, issue, PR, state, branch, exact head/base, run/attempt, time `at`, and evidence. Represent missing run/attempt with null. Supply `observations` as `{observation, digest, evidence}` using the existing `GF_CI_OBSERVATION_V1` artifact and the GF-01 `digest` of its canonical JSON. The digest detects semantic changes and the evidence reference identifies the actual retrieved artifact. Each `reviews` entry binds issue, PR, head, base, run, attempt, observation digest, disposition `status`, `evidence`, and `gates`. An `ACCEPTED` disposition requires all separate gate records. `REPAIR_REVIEWED`, `DECISION_NEEDED` and `HELD` use null gates. Pass prior `retained` references and the prior `summary` as `previous` for the same finite window. Start with empty arrays and null `previous` when there is no prior evidence.

A reviewed failure can proceed to repair when the independent capacity record confirms release and omits that issue from `capacity.outcomes`. If the slot remains listed, reconciliation reports `REVIEWED_FAILURE_SLOT_STILL_OUTSTANDING`. Keep the failure observation and its reference in the reconciliation history after release. For `REPAIR_REVIEWED`, `evidence` references the reviewer disposition that records completed same-issue affected-contract and sibling-failure closure. Set `repair.closure` to that exact reference and `repair.failure.digest` to the selected failure observation's canonical digest. Reconcile with the current observation, reviewer disposition and stopped closed checkpoint for the same candidate. CI supplies the failure observation. The independent capacity record supplies the slot release.

```bash
cd -- "$reviewed_source" &&
node tools/codex/goal-framework/orchestrator.mjs < "$reviewed_snapshot"
```

Read `action`, `text`, the selected attempt links, and any held reasons. The reviewer supplies a record for each gate when recording acceptance. `integration_sha` and `selection_and_shard_receipts` always require `{status: "ACCEPTED", evidence}`. Use that same shape and status for every applicable gate, with evidence of actual acceptance for the reviewed candidate. For `engineering`, `financial` and `uat`, `NOT_APPLICABLE` requires a reviewer evidence reference explaining why the gate does not apply.

For a separate `plan` or `traceability` gate, `NOT_APPLICABLE` requires `{status, evidence, applicability}`. The `applicability` object must contain `selected: false`, `independentlyRequired: false`, and `selectionEvidence`, a reference to the workflow selection proof for the exact reviewed subject. The gate's `evidence` references the independent review establishing that no separate obligation applies. A selected or independently required gate needs actual acceptance evidence. An unknown selection or a skipped job from the ordinary CI observer cannot establish nonapplicability.

Retained entries contain a semantic ID, digest and attempt identity. Preserve the original artifacts outside the window and reconcile from current real evidence if the window fills. The reducer has no side effects. The scheduler and reconciler each accept up to 100 tasks or records per inventory, within the aggregate payload and canonical JSON bounds. A quiet repeat describes the same queue. GitHub Actions supplies pull retrieval and delivery remains `UNAVAILABLE`.

GF-03 implements the shadow lifecycle for [#365](https://github.com/bensmullen/personal-finance-app/issues/365). The existing V3 hook, bootstrap and interrupted-task recovery remain the operator path. The controller records authenticated observations and conditional intents. It has no transport that launches a runner, updates an issue, pushes Git, requests CI or merges.

## Start with read-only checks

1. Use an existing approved goal and open V3 issue. Use the actual `PR_WORKTREE_READY` and `PR_TASK_RECEIPT` output from operator bootstrap, followed by the printed read-only preflight in that exact directory. Keep the worktree selected for the conversation. A ready Git worktree and a prepared receipt confer no writer ownership.
2. From a supervisor-controlled installation, read the saved issue and live remote branch with protocol, size and timeout limits. Bind their evidence to the canonical repository, issue and exact branch. Give `pinnedV3Parser` the approved merged hook bytes, commit and interpreter. It runs the hook's actual `validate_task` in isolation and requires agreement with the stricter GF-01 parser. Pin the supervisor modules and the hook source independently from the worker checkout before loading either. An implementation branch's changed hook cannot supply the parser authority.
3. Call `reviewPreparation` with the approved goal, independent route inventory, complete census and evidence of satisfied dependencies. Call `inspectWorkspace` and `reviewWorkspace` to check the corresponding worktree and compare it to the live remote evidence. The Git reader requires an attested read-only environment and uses separate Git time and output limits. Supply ignored generated changes from the trusted mutation monitor through `additionalPaths`. Filesystem and Git observations require an independent authenticated host, including stable directory ownership while checking paths.
4. Record the operator's disposition in the original issue or review evidence. Continue the approved manual V3 turn using its issue pointer after a successful read-only comparison. For dirty, unpushed, divergent, conflicted, foreign or ambiguous state, keep the work and receipts intact and perform operator read-only diagnosis. An elapsed lease, absent notification, cached tracking ref or network error provides no stopped-writer evidence.

Shadow comparison is read-only and confers no lifecycle writer authority. Continue using the existing manual V3 workflow while live human and host authentication or native integration remain unverified. Supervised activation needs an independently accepted control increment and a bounded resource reservation from the merged GF-05 ledger. An external trust implementation must supply each named attestation and authenticate its full binding. A shared GitHub login, worker role string, copied receipt or file checksum cannot satisfy a human approval or reviewer boundary. Keep a single durable supervisor journal and GF-05 ledger across participating environments, outside worker-writable locations. Trust and credential separation must exist before use. Synthetic start acknowledgements and verifier callbacks belong only in offline fixtures.

When the supervised gate is approved, the operator orders the lifecycle as follows.

1. Reserve budget in GF-05 and bind the eligible `reserved` record during `prepare` or `resume`. A prepared receipt holds neither writer ownership nor an outcome slot.
2. The authorized GF-05 integration persists `begin` before launch. Treat the run as ambiguous until GF-05 records an authenticated `started` acknowledgement with the matching actual profile. Reconcile uncertain starts under the existing resource controls.
3. At first mutation, `claim` must use that same reservation and native run ID. The host must authenticate the current admission and bind the run to the exact workspace, session and writer fence via `lifecycle_active_run_binding`. `assertWriter` rechecks these conditions at every scoped mutation boundary. Integration must serialize the check and real mutation with stop, revocation and ownership changes. A reserved, ambiguous, mismatched, expired, revoked, stopping or terminal run confers no write authority.
4. Keep the writer fence and resource reference when mutation authority ends. Reconcile the exact checkpoint or positively prove the owner stopped without publication. GF-05 handles authenticated terminal and billing evidence separately from lifecycle checkpoint reconciliation. A checkpoint or stop replay cannot release GF-05 liability.

## Journal and operator effects

`openLifecycle` uses an explicitly initialized private journal. `submit` takes an authenticated event and its bounded data. The event binds repository, goal and task issue, current goal revision, expected task revision, exact base head, observation time and a payload evidence reference. The payload reference digest is SHA-256 of the canonical JSON input. Persist external evidence in immutable storage outside the worktree. Issue bodies and observations appear in the operation input and the journal retains their identity and evidence references.

| Operation | Checks and effect |
| --- | --- |
| `prepare` / `resume` | Verify current authority, exact issue bytes, scope, readiness and the reservation in the GF-05 ledger. A resume uses a clean, remote-synchronized checkpoint and fresh-turn proof. Explicit prepared supersession requires evidence that the old receipt cannot claim. |
| `claim` | Compare the freshly observed prepared V3 receipt, authorization, exact paths and head. Recheck capacity and the authenticated GF-05 start under the journal lock. Serialize across canonical remote branch and shared logical resource, even for different worktrees or environments. Integration must use the same supervisor fence at the real publication boundary. |
| `begin-checkpoint` | Bind the observed clean candidate and its exact owning receipt before returning an operator permit. The existing human-controlled V3 workflow handles checkpoint publication. Keep the fence and reservation reference through lost or failed acknowledgements. |
| `observe-intent` / `reconcile` | Acquire a bounded read permit and reconcile provider evidence by intent identity. A checkpoint result needs the exact remote branch head, matching local upstream, a clean scoped worktree and acknowledged stopped owner. The GF-01 context checkpoint preserves current decisions, blockers and unresolved criteria. Late authenticated results can settle uncertainty after a pause. An unpublished stop needs positive evidence that both the writer and any outstanding effect are over. |
| `begin-correction` / `retry-correction` | Between safely closed turns, propose a Level-1 change to `ALLOWED_PATHS` and `ACCEPTANCE` in the same issue. Preserve unrelated bytes and archive the prior body by reference. Require independent review of unchanged material meaning and an effective exact-body compare-and-set boundary. Re-fetch and run the pinned parser on the saved result. Retry once only after proving the original request is terminal and that the expected body is still current. |
| `record-blocker` | Bind the first blocker and canonical root. Review the complete reachable contract and siblings before repair. Two repairs at the same root permit one separately budgeted read-only reassessment. A new label, chat or branch cannot reset the cumulative resource lineage. |
| `review-disposition` | Record independent review against an exact published head. Verification, merge and milestone acceptance use their separate evidence gates. |

An exact event replay returns its prior revision without returning a second permit. A reused identifier with different bytes, stale control revision or wrong head fails. Status observations produce no grants or control revision changes. A metadata cutover can freeze admissions using `lifecycle_admissions_open`. Reconciliation remains available for previously admitted work. If the issue adapter cannot provide effective compare-and-set protection against conflicting editors, keep the change proposal in shadow mode and use the existing human issue correction procedure. A GET followed by a blind PATCH does not provide the required boundary.

The journal allows two outcome slots globally and honors any tighter approved per-goal review limit. A claimed or checkpoint-pending writer occupies one slot, as does a published outcome awaiting review. Publication uses the slot already held by the writer, even when all slots are occupied. Independent review or an acknowledged unpublished stop releases the slot. The journal has finite task, event and byte capacity. It retains tombstones for its entire lifetime and rejects events older than 24 hours. Each intent permits four reads over 15 minutes, with a minimum 30-second interval and provider backoff capped at two minutes. Permission failure, outage and conflict pause the intent. A retry or status notice consumes no model call in this controller. The host must enforce request timeouts and response and page limits on its external reads and send any pause notice once.

The journal syncs a private temporary file before atomic replacement, then syncs the directory before issuing any permit. Disk-full before replacement preserves the last committed revision. Lost acknowledgement after replacement requires read-only reconciliation. A process crash may leave the transaction lock. Preserve the lock, committed snapshot and any pending file for diagnosis. A trusted operator must establish the prior lock owner's termination and reconcile any effect before restoring write access. No worker should remove a task receipt, reset, stash, clean, force-push or start a fallback writer. GF-05 retains and settles the associated liability using authenticated terminal and billing evidence.

## External supervised Git preparation

The offline #368 controller is installed outside the worker worktree.
Continue ordinary operator-owned bootstrap and V3 until the external trust
and host gates are independently accepted. The controller needs private,
authenticated provider observations, a PM signature verifier and revocation
source, a shared global gate, and an isolated effect port. The repository
contains no production installation for those services.

1. Re-fetch the live authorization, independently approved scope and current
   host/remote state. Use the actual merged parser for saved V3 and bind the
   census baseline to expected main for new, or the exact published head for
   resume. Resolve source and target in the trusted host.
2. Hold the global writer/capacity fence and persist one intent under a
   separate OS-backed journal lock in a private host directory. The intent
   consumes the exact request. A signed snapshot stores at most 100
   reference-only records, including tombstones. A synced staging file,
   atomic replacement and directory sync precede advancement of the
   independently authenticated generation and digest. Dispatch and readiness
   require a matching current-state witness. Preserve staging or unconfirmed
   visible state after failure for operator diagnosis.
3. Re-fetch authority before effect. Pass reviewed helper bytes on stdin
   to pinned absolute Bash with fixed mode, branch and explicit absolute
   target arguments. Use `PFM_SUPERVISOR_BOOTSTRAP=1`,
   `PFM_RECOVERY_MAIN_SHA`, `PFM_SUPERVISOR_EXPECTED_HEAD` (empty for new),
   `PFM_SUPERVISOR_GIT`, `PFM_SUPERVISOR_PYTHON` and
   `PFM_SUPERVISOR_LOCAL_HEAD` (absent or the exact observed local SHA), plus
   `PFM_SUPERVISOR_RECEIPT` (absent or exact closed receipt SHA-256). These
   are conditions supplied by the trusted host, not credentials. The port
   attests isolation and repo configuration, uses bounded output and a
   monotonic deadline, and proves terminal cleanup for the process group.
   The strict helper rejects stale refs, existing new targets, ambiguous
   ownership and unsafe resume. After fetch it rechecks the registered
   owner, configuration, operation state, clean index and receipt before
   advancing the branch. Ordinary manual and recovery mode keep
   their existing invocation.
4. Independently re-fetch the issue and remote refs, match the three
   bootstrap stdout fields, and inspect the exact linked worktree, scoped
   paths, head/upstream, index and actual receipt. Treat printed shell text
   as data. Git readiness can have an absent receipt or a hash-bound closed
   receipt. Every resume also requires independent evidence of the previous
   stopped owner and exact published checkpoint, including at a fresh target
   with no local receipt. Revalidate again before creating the manual handoff.
   A timeout, missing response or
   partial effect holds the intent until bounded read-only reconciliation
   proves nonstart or terminal cleanup. The journal allows up to four
   reconciliation reads per intent, each capped at two seconds and within the
   cleanup deadline. After that, resolution needs externally
   recorded evidence authenticated by the same capacity-release verifier.
   Never dispatch the same bootstrap
   again or switch to another executor because the response was lost.
5. If authenticated inventory shows project or hook trust review pending,
   return a manual approval-required disposition and preserve the prepared
   worktree. Continue in that worktree after operator review where required.
   The independently verified nonwriting handshake must still authenticate
   SessionStart and the actual UserPromptSubmit receipt before runner admission.
   The offline fixture uses the real hook and parser on disposable Git
   repositories. It exercises GF-03 and GF-05 with synthetic native
   acknowledgements and an external test barrier. Manual V3 remains
   available through the exact worktree and issue pointer.

## Manual V3 handoff through Remote

1. Run the already reviewed, merged Git bootstrap outside Codex for the exact
   authorized branch. Select the path printed by `PR_WORKTREE_READY`, verify
   the branch, head and expected state reported by `PR_TASK_RECEIPT`, and
   run the printed preflight to obtain `PREFLIGHT_OK`.
2. Register or select that exact prepared folder in the existing Desktop or
   first-party Remote project UI. Check the selected workspace, branch and
   thread. Complete genuine human review of the hook definitions and config
   in Codex if prompted. The observed phone UI exposed approval controls.
   Actual hook trust and pre-turn setup order still require direct evidence.
3. Submit the exact issue pointer for manual V3 and confirm a fresh accepted
   `UserPromptSubmit` in the prepared worktree before implementation. Git
   readiness and manual V3 handoff do not establish native certification.
   Keep the supervised result `PREPARATION_ONLY` while the independent
   pre-write and pre-charge handshake is unresolved.

## Staged local initial admission (offline)

The stage starts from a fresh, issue-backed `new` handoff on the global
supervisor gate. Read the actual GF-05 reservation and verify the underlying
initial implementation record with a separate authority. Confirm that the
branch has no remote feature ref, the worktree has no receipt, and the
reviewed runtime and resource profile match the reservation. Before any
envelope, authenticate a current external policy and enforcement witness
covering both model egress and repository writes for the full native process
tree. Persist the reference-bound intent and confirm its journal generation.
GF-05 stays reserved throughout. The offline adapter emits no envelope.

The disposable composition supplies the actual merged `UserPromptSubmit`
hook only after observing that durable intent. It prepares GF-03 from the
non-owning PREPARED receipt while GF-05 remains reserved. A single fresh
gate checks actual Git and hook observations, the same stage and reservation,
the current process/session/turn-bound external witness, GF-03 prepared
state and the ordinary runner's grant, runtime, profile and context checks.
The result is `NON_RELEASING`. No writer claim, GF-05 begin/start, native
effect or model request occurs. Resume, steer, fork and cloud are outside
this stage. Manual operator task start remains independent.

An unresolved intent fences new bootstrap and other staged admissions.
Expiry, conflicting evidence, failed durability readback and lost or late
replies leave the journal and accounting available for reconciliation.
Explicit nonstart reconciliation takes the same global gate with separate,
short-lived cleanup-only authority. It compares the immutable Git-ready
binding with a fresh read-only bootstrap inspection that sees an absent or
valid closed receipt. It requires independent proof of no envelope or a
stopped process, with no possible future writer, and a matching GF-05
`terminal`/`not_started` observation with null native run ID. Cleanup works
after the original admission expires or is revoked. It records a tombstone
and leaves settlement in GF-05. Prepared, active or ambiguous receipts,
unexpected Git drift, and incomplete proof keep the fence.

## External operator task start (bounded GF-06 increment)

`tools/codex/goal-framework/adapters/operator-task-start.mjs` consolidates the
manual exact-input CLI route. Run it **outside an implementation turn**, using
Node 22 from independently reviewed merged source. It is a human operator tool,
not the supervised runner. Do not run a model turn or canary in implementation
or CI. Full GF-06/P3 and #368 remain open; #369 remains blocked.

Independently review the open task issue, its full saved-body SHA-256, exact
branch, current live main SHA, source checkout, approved manual launch profile
and complete installed runtime package provenance/version/manifest/member hashes.
Keep these dispatch pins in a private JSON request outside the checkout. A
fetch by this tool does not approve its own inputs. Any changed pin needs
renewed review. The dependency endpoint must report no declared blockers;
unavailable/ambiguous dependency authority is a refusal, not inferred approval.
Review dependencies described in the task as well before approving its digest.

First use the canonical checkout's `git worktree list --porcelain` to discover
the exact unique registered owner of the reviewed target branch. Select the
literal registered `worktree` path paired with its exact `branch refs/heads/...`
line; never transcribe a generated slug or search home directories. If there
is no owner, select an explicit new absolute target with an existing canonical
parent. The entrypoint repeats this discovery in the approved source roots.
The source must be clean, at the reviewed current main, and contain this merged
entrypoint. Use a fresh isolated canonical source if a historical squashed
feature worktree/receipt is retained. Never delete historical evidence to fit
this route, and do not use #148 or its worktrees.

The following is one preparation invocation. Set each variable to its
independently reviewed value first. `PFM_CANONICAL_SOURCE` is the verified
absolute source checkout, `PFM_OPERATOR_NODE` the installed absolute Node 22,
and `PFM_OPERATOR_REQUEST` an absolute private JSON file. The request itself
uses **no** environment variables, substitutions, or relative paths.

```bash
cd -- "${PFM_CANONICAL_SOURCE:?set the verified absolute merged source checkout}" &&
git worktree list --porcelain &&
"${PFM_OPERATOR_NODE:?set the reviewed absolute Node 22 path}" \
  tools/codex/goal-framework/adapters/operator-task-start.mjs \
  --request "${PFM_OPERATOR_REQUEST:?set the private absolute reviewed request file}"
```

Request schema (replace every bracketed value; this is a template, not dispatch
approval). All fields are required, including explicit nulls. Paths identify
already installed executables, resolved to their real absolute paths. No tool
is installed or discovered through PATH. `source_roots` lists only additional
explicitly approved canonical repositories when needed, otherwise `[]`.

```json
{
  "issue": 400,
  "body_sha256": "<reviewed full UTF8 saved-body SHA256>",
  "branch": "codex/<reviewed task branch>",
  "main": "<reviewed live main SHA>",
  "source": "<verified canonical merged source absolute path>",
  "source_roots": [],
  "target": "<exact registered owner, or null for discovery, or explicit new absolute path>",
  "mode": "new",
  "head": null,
  "prior_base": null,
  "prior_owner": null,
  "cli": "<private pinned separately managed first-party CLI absolute path>",
  "cli_version": "<reviewed numeric executable version>",
  "cli_sha256": "<reviewed executable SHA256>",
  "profile": {
    "model": "gpt-6.2-sol",
    "model_reasoning_effort": "medium",
    "approvals_reviewer": "auto_review",
    "sandbox": "workspace-write",
    "approval_policy": "on-request",
    "no_daemon": true,
    "config_blob": "2c9b22ce427970a043a82cf60bda0400beebc0d6"
  },
  "runtime": {
    "root": "<reviewed canonical private complete package root>",
    "target": "<reviewed host-compatible official target triple>",
    "manifest_sha256": "<reviewed codex-package.json SHA256>",
    "members": {
      "bin/codex": "<same reviewed main executable SHA256>",
      "bin/codex-code-mode-host": "<reviewed companion SHA256>",
      "bin/codex-exec-server": "<reviewed companion SHA256>",
      "codex-path/rg": "<reviewed ripgrep SHA256>"
    }
  },
  "git": "<reviewed real absolute Git path>",
  "bash": "<reviewed real absolute Bash path>",
  "python": "<reviewed compatible real absolute Python path>",
  "gh": "<reviewed real absolute authenticated GitHub CLI path>"
}
```

For resume, set `mode` to `resume`, `head` to the exact independently approved
published feature SHA, and `prior_owner` to an operator-confirmed object:
`{"stopped":true,"published_head":"<same head>","local_head":"<observed old local head>",
"receipt_sha256":"<observed closed receipt SHA256 or absent>","owner":"<prior session identity>",
"authorization_id":"<prior authorization identity>","contract_identity":"<exact prior TASK_IDENTITY>"}`.
The old writer must actually have stopped, including when the target receipt
is absent. Inline receipts identify `contract:<hash>`, not an issue number.
For a closed receipt the pointer/state hash and all listed identities must
match the actual state. An absent/deleted remote branch is never stopped-owner
proof. No automatic supersession, receipt edits or stale-lock recovery occur.
For a genuinely absent receipt use the literal `"receipt_sha256":"absent"`
and `null` for `owner`, `authorization_id`, and `contract_identity`. Do not
invent session or authorization IDs. The stopped statement and exact published
and observed local checkpoints remain mandatory. A closed inline receipt needs
the actual old `contract:<hash>` approved by the reviewer, even when the new
repair body has a different hash. Its recorded base must be an ancestor of the
reviewed prior local checkpoint. Runtime history requires consistent closed
inline records, a valid current pointer and an unheld regular policy lock.
Issue-backed and attachment-backed receipts are outside this route.

`target: null` discovers an existing unique owner only. Without an owner a new
absolute target is required. All named roots are validated; duplicate common
directories, duplicate owners, ambiguous refs, and unowned local branches
refuse. An owner in a different approved source is a finite
`FOREIGN_OWNER_SELECT_SOURCE` refusal: select and independently requalify that
source for a fresh independent review. The closed `profile` object requires
every field and exact value shown. Its config blob is the reviewed config from
#389. The adapter checks the actual blob at pinned live main, then checks that
the merged source and target config, policy hook and bootstrap bytes match the
pinned Git objects and their required on-disk counterparts. A profile or config
change requires separate review before this route can support it.

An existing clean unpublished linked branch with no upstream and absent receipt
can be reobserved at the same main. A compatible descendant main requires
independent compatibility review of both exact commits and `prior_base` equal
to that branch's exact old base. Only this reviewed unpublished case may fast
forward. Published resume uses the exact approved remote head, allowing only
a proven behind fast-forward. Unique/unpushed/diverged work, unexpected remote
refs, dirty state, locked/duplicate/foreign registrations and unreviewed drift
are refusals. Old worktrees, branches, receipts and commits survive unchanged.

Host Git runs with system/global config disabled, no prompting, fixed safety
overrides and the strict helper's local-config allowlist. Existing SSH host
authentication can be used; HTTPS requiring an excluded credential helper
can refuse. GitHub reads use the explicitly selected `gh` and existing host
authentication. Unsupported strict host transport is a finite refusal; do not
enable supervisor variables, add a production fixture override or fall back to
ordinary bootstrap. Python must provide `fcntl.flock` and no-follow reads.
The supported runtime is the complete `codex` variant of layout version 1 from
[official tagged layout.py](https://github.com/openai/codex/blob/rust-v0.172.0/scripts/codex_package/layout.py)
and [install.sh](https://github.com/openai/codex/blob/rust-v0.172.0/scripts/install/install.sh),
version `0.172.0`. Only matching x86-64/arm64 Darwin and Linux GNU/musl target
triples are accepted. The manifest must declare the exact `entrypoint`,
`execServer`, `resourcesDir`, and `pathDir` from that tag, with no extra fields.
The root contains only `codex-package.json`, `bin`, `codex-path`, and
`codex-resources`; on Linux add `"codex-resources/bwrap":"<reviewed SHA256>"`
to `members`. Darwin's resources directory is empty. Other variants, legacy
standalone/npm layouts and installer selection symlinks are unsupported.
Select the real complete release directory; the adapter installs nothing.

Review package provenance and all pins independently before creating the
request; hashes freshly computed from an unknown binary are not approval.
The package root is canonical, owned by the operator and private (no group or
other access); members and their ancestry must be nonaliased and not writable
by another user. The main executable maximum is 512 MiB, each companion
256 MiB, manifest 64 KiB, and aggregate 1 GiB. Reads stream through a 64 KiB
buffer with finite bounds; raw binaries are never retained. Whole-package
hashes precede CLI execution/preparation and repeat at delivery. Consecutive
read-only checks use stable metadata witnesses to avoid redundant large reads;
changed identity/metadata refuses. Device/inode/link count, owner, mode, size,
mtime and ctime matter; harmless atime changes do not. Concurrent installers
and other writers to the selected paths must be excluded by the operator.
The pinned numeric `cli_version` must match the executable's exact
`codex-cli <version>` version line; unknown output formats refuse.

Preparation runs only reviewed Git preparation and read-only preflight. It
returns compact digest/disposition evidence. `readiness=helper-prepared` means
new strict helper output was parsed; `readiness=reobserved` means an existing
workspace passed actual read-only helper reobservation. Both carry real helper
`PR_WORKTREE_READY`, `PR_TASK_RECEIPT` and `PREFLIGHT_OK` output digests.
Read-only readiness requires the actual tracked `origin/main` to equal live
reviewed main, plus exact local head and upstream/tracking feature head. Stale
tracking data takes strict pinned preparation when eligible, or refuses;
live remote equality alone never supplies `PREFLIGHT_OK`.
Neither creates a task receipt or launches a model. Keep hook trust
`unknown/approval-required` and acceptance `unobserved`.

Only a separately approved foreground manual session may add `--launch`:

```bash
cd -- "${PFM_CANONICAL_SOURCE:?set the verified absolute merged source checkout}" &&
"${PFM_OPERATOR_NODE:?set the reviewed absolute Node 22 path}" \
  tools/codex/goal-framework/adapters/operator-task-start.mjs \
  --request "${PFM_OPERATOR_REQUEST:?set the private absolute reviewed request file}" --launch
```

All inherited stdin/stdout/stderr descriptors must be TTYs on the same terminal
and in its controlling foreground process group, checked with the pinned
Python stdlib before confirmation and immediately before launch. Pipes,
heredocs, background groups and a noncontrolling PTY refuse; no redirection
fabricates a terminal. The controlling interactive terminal must type the fresh
exact confirmation within 55 seconds. The digest binds the complete resolved
request, delivery head and fixed argument prefix. The request includes the
exact body digest, profile, package pins and stopped-owner statement. The
summary reports the requested profile. The pinned CLI receives the exact
target cwd and the following arguments in order.

```text
--no-daemon --model gpt-6.2-sol -c model_reasoning_effort="medium" -c approvals_reviewer="auto_review" --sandbox workspace-write --ask-for-approval on-request
```

Each `-c` value is one argument including the literal double quotes. The
untrimmed UTF-8 issue body is one final positional argument. Auto-review is
risk-based and may incur usage charges. Product-manager authorization and PFM
scope remain separate. The requested flags describe launch inputs. Effective
native model and policy, trust, budget/resource enforcement, approval cost
and authenticated intervention are evidence for later staged admission.
Issue bodies over 96 KiB and unsupported argv/process primitives refuse.
SessionStart, UserPromptSubmit and first mutation hooks remain authoritative.
Human project and hook trust choices remain required. `MANUAL_CLI_RETURNED`
requires zero exit and a fresh hash-verified closed inline receipt matching the
contract identity computed by the merged hook and the starting base. For
published work, it checks the clean branch, allowed paths, exact upstream,
tracking head and live feature head. For a clean unchanged starting base,
it requires the original tracking and live
feature state, including absence for new work. Both paths reobserve pinned
live and tracked main and verify receipt and runtime history stability across
the checkpoint observations. An absent, unchanged, active, prepared, foreign,
partial or malformed receipt retains coordination evidence and refuses another start.
Nonzero/signal/lost outcomes and the finite 24-hour interactive process bound
do likewise. No automatic retry, cleanup or receipt mutation occurs; explicit
operator reconciliation is outside this turn. This observation is still not
native approval, resource settlement, or global writer fencing.

The issue is delivered inline: there is no pointer-bound live issue recheck
during the model turn. **Keep the approved issue frozen for the whole turn.**
The tool re-fetches the issue and main/feature refs before preparation and
immediately before delivery. Its common-directory `pfm-operator-task-start.lock`
serializes its own starts on this host; it is neither global fencing nor the
hook's policy lock. A crash/partial result preserves that directory for
read-only operator reconciliation. Never delete it or rerun automatically.
The policy lock is tested nonblocking and is never held across launch.

Normal first-party Remote remains available for human project selection and
pointer submission where supported; no third-party remote app is introduced.
The #148 reported CLI publication is manual evidence only. Runtime DNS can
prevent live issue lookup, and Desktop paste can rewrite/truncate exact input.
The earlier path typo reinforces using Git registration and exact printed
worktree selection. None of those observations verifies native trust, a
prepared native receipt, pre-write/pre-charge/budget/stop controls or actual
provider settlement. The fixtures exercise the real parser, bootstrap and hooks
with synthetic GitHub, CLI and human transport. The hook witness checks nested
denial and permission decisions, writer receipt transitions, exact patch scope,
publication through disposable Git, and Stop closure.
The reported terminal panic, atime-only false refusal, missing
`codex-code-mode-host`, and later manual publication using a complete package
are historical manual evidence; CLI/first-party Desktop/Remote session
visibility remains unverified. After independent acceptance and merge,
evaluate supported authenticated app-server/Remote inspection and steering
during actual staged admission qualification only. A Desktop chat mirror is
not required, and no speculative separate sync phase or remote app is added.
Preserve accepted #380/#383/#384/#385 increments. After merge, a separately approved
local native canary, then a separately approved cloud canary, are still needed
before GF-07. AL-002 keeps task authority compact; AL-003 means publish the
draft linked to #368, then stop without CI polling.

## Post-merge local capability observation

Collect one static advisory observation after merge with the reviewed probe.
Independently verify the merged checkout, full head and reviewed control
commit, then set `PFM_REVIEWED_CHECKOUT`, `PFM_REVIEWED_HEAD` and
`PFM_REVIEWED_CONTROL` to those values. On the reviewed Mac, the already
installed Apple CLT Python 3.9.6 provided descriptor-relative stat/open and
descriptor path checks. PATH Python 3.8.5 raised `NotImplementedError` for
descriptor-relative stat. The probe uses Python 3.8-compatible syntax and
requires working OS primitives and timers. Use the exact CLT interpreter
when it is already present and compatible. The command runs only the
default bundle plist and bundled executable metadata reads, with no child
process from the probe.

```bash
cd -- "${PFM_REVIEWED_CHECKOUT:?set the verified absolute checkout path}" &&
test "$(git rev-parse --verify HEAD)" = "${PFM_REVIEWED_HEAD:?set the reviewed merged head}" &&
/Library/Developer/CommandLineTools/usr/bin/python3 tools/codex/goal-framework/local-capability-probe.py \
  --head "$PFM_REVIEWED_HEAD" --control-revision "${PFM_REVIEWED_CONTROL:?set the reviewed control SHA}" \
  --allow-macos-applications-advisory
```

On Darwin this opt-in accepts group write at the exact real `/Applications`
directory for these two paths when UID is 0, GID is the built-in local admin
group (80), and world write is absent. Those ownership conditions have yet to
be confirmed on the reviewed host. Record the finite result and stop if the
interpreter or any path gate fails. Leave installation permissions and
ownership untouched. The report is marked advisory even when the path would
pass strict checks. Its metadata and digest carry no execution or hook trust.
Protocol is always unobserved with `not-selected` in this mode. After the
observation, select the smallest supported supervised local approach or
record an explicit refusal. Any live canary or staged admission design
requires separate review and PM approval.

Omit the flag for strict collection. For a strict nondefault installation add an operator-approved `--app-root` ending
in `Codex.app` or `--cli-path` ending in `codex`. Use their exact canonical
absolute paths on a local disk. The probe rejects symlinks, aliases,
nonregular files, shared-writable locations outside standard sticky temp
ancestors, and unsafe owners. It reads at most one 128 KiB plist, one 256 MiB
thin Mach-O or ELF executable and two 1 MiB JSON schemas. It applies a
7.5-second collection deadline and a ceiling of 2.5 seconds per observation.
Unsupported binary headers or layouts remain unobserved. Capture the
finite failure reason without broadening the path search.

An optional strict-mode export requires independent confirmation of the installed
executable, version, SHA-256 and version-specific support for offline
`app-server generate-json-schema --out`. Verify the canonical path and trusted
ownership through the full path. Establish that the verified executable is
the same one selected for execution and that the path remains stable throughout.
Exclude concurrent installers, updates and other writers to the executable
or its ancestors. [App-server documentation](https://learn.chatgpt.com/docs/app-server)

Use an independently established offline boundary that confines all writes to
a fresh private scratch directory and enforces a file count, per-file size,
total byte and wall-time limit for the entire export, including any descendants.
The boundary must exclude network and credential access, login, listeners,
sessions, threads, turns and command RPC. If executable identity or any output
limit cannot be established, omit the export and record the protocol as
unobserved. The default static inventory remains available.

For an eligible bounded export, pass the selected canonical executable,
exact version, SHA-256 and private export directory to `--cli-path`,
`--cli-version`, `--cli-sha256` and `--schema-root`. The probe recognizes
only the bounded `ClientRequest.json` and `ServerNotification.json` Draft 7
Schemars unions and specific declaration shapes. Unknown layouts and
unresolved or contradictory shapes leave the affected evidence unobserved.
Keep only the sanitized summary and references. Clean up only the verified
private directory created for that export.

Use one compact reviewer entry per actual observation.

| Report field | Record |
| --- | --- |
| Checked scope | UTC time, reviewed head/control SHA, and sanitized report reference |
| Installed facts | Desktop version/build and metadata ref, CLI version source and binary ref, binary platform/architecture, or each finite unknown reason |
| Static protocol | Layout, compact file refs and observed features, or the bounded export/recognition refusal |
| Phone and trust | Whether the phone offers exact workspace/environment setup without submission, independently reviewed branch/path identity, and pending/observed/unknown project or hook trust |
| Admission and follow-up | Prepared receipt/session evidence, pre-write and pre-charge barrier, enforceable stop and late accounting, or explicit unknowns and manual V3 refusal disposition |

After that entry, select the smallest evidenced native control option or
keep preparation-only. Before a separately scoped PM-approved local canary,
prove external authority, exact new/resumed receipt and session binding,
safe refusal and replay, one writer, GF-03 prepared lifecycle, GF-05
admission and cleanup budget, and real host isolation. Verify stop,
terminal ownership and publication, artifact survival, and late usage and
settlement during actual certification. Cloud needs its own later canary.

## Separate Darwin synthetic host qualification

This feasibility probe isolates a fixed Linux workload from the Mac using
Virtualization.framework. Its only host directory contains a freshly created
synthetic sentinel. The other guest attachment is an output-only serial pipe.
The helper stages kernel and initramfs copies privately and uses no guest disk.
The prototype has an explicit macOS 13–14 device inventory and accepts native
arm64 or x86_64 only if the framework reports support. Treat other hosts as
unsupported and bring any tooling, provisioning or separate OS runtime
requirement to the PM.

Only an independent operator/reviewer runs the following procedure. Native
compilation and configuration review require an approved Mac and inputs.
Starting the synthetic VM requires a separate, fresh authorization for the
exact host, helper, control, guest artifacts and allowances below. Conduct the
run on a trusted idle host with a non-root account, a known local filesystem,
and exclusive control of the account, files and working session. Keep provider
credentials, user data, the repository, active automation and network-connected
inherited descriptors out of the invocation. Use a local terminal, a clean
environment, and standard streams directed to the local null device.

1. For any PR that changes the Swift helper, require the independent
   [exact-head full native compile-only check](#full-native-helper-compile-only-merge-gate)
   before the PM merge verdict. After merge and independent acceptance of
   exact-main CI and tree identity, obtain separate operator authorization to
   compile/sign from accepted main or explicitly review reuse as described below.
   From the accepted main source, use the installed native SDK and Swift compiler
   to build only `tools/codex/goal-framework/host-qualification/darwin-isolation.swift`
   into a private absolute output path named `darwin-isolation`.
   Use `xcrun --sdk macosx swiftc -swift-version 5 -target <arch>-apple-macos12.0 -o <private-output> <swift-source>`
   with the reviewed `arm64` or `x86_64` literal. Sign only that helper under
   the separately approved local signing procedure. An approved ad hoc form
   is `codesign --force --sign - --entitlements <reviewed-entitlements> <private-output>`.
   Inspect the signed helper with `codesign -d --entitlements :- <private-output>`
   and verify it with `codesign --verify --strict <private-output>`. Require
   exactly the virtualization entitlement and pin the **signed** bytes. Retain
   the compile command, SDK/OS/architecture and signature verification result.
   A compiler, signer or entitlement refusal ends that attempt.
2. Independently review an architecture-matched synthetic Linux boot kernel
   (arm64 Image or x86 bzImage) and a single uncompressed `newc` initramfs.
   Audit their provenance, contents and reproducible pins. Require an executable
   regular `/init` byte-identical to the reviewed `guest-probe.sh`, an audited
   minimal BusyBox with the required `sh`, `mount` and `poweroff` applets,
   and Python 3.11+ with the probe's standard-library imports and necessary
   runtime libraries. Include the empty `/dev`, `/proc`, `/scratch` and
   `/canary` mount points. Use built-in initramfs, proc, devtmpfs, tmpfs,
   virtio PCI/MMIO, virtiofs/FUSE, virtio console (`hvc0`), null TTY and IPv4
   support. Disable IPv6 and exclude extra workloads, credentials, network
   services, remote tooling, additional init stages and signing material.
   Confirm the archive's relative names, unique entries and single trailer
   conform to the helper's archive reader. Artifact pins alone cannot audit
   the guest runtime. Stop if compatible reviewed artifacts are unavailable.
3. Reserve a fresh random 32-lowercase-hex run ID and create
   `/private/tmp/pfm-host-input-<id>` as a new local mode-0700 directory.
   Put only `darwin-isolation`, `darwin-isolation.entitlements`, `guest-probe.sh`,
   `kernel`, `initramfs` and `request.json` in it. Use owner-only permissions,
   with execute permission on the signed helper. Collect the host pin as the
   SHA-256 of the ASCII `IOPlatformUUID` property from
   `ioreg -rd1 -c IOPlatformExpertDevice`, with original case and no newline.
   Keep the raw UUID private. Write `request.json` as compact UTF-8 JSON with
   sorted keys and no trailing newline. Include the exact request fields in
   [interfaces](interfaces.md#darwin-host-isolation-evidence). The integer
   `boot_ms` and `cleanup_ms` allowances are independently approved and
   capped at 60,000 and 30,000 respectively. Set a UTC issue/expiry window
   of at most five minutes with room for staging and both allowances. Pin the
   request bytes independently after reviewing the full binding.
4. For configuration-only review, use a request with `purpose` set to
   `check` and invoke the absolute helper path with three arguments
   `check <id> <request-sha256>`. Review its private `report.json` for the
   inspected device inventory and `configuration-only` refusal. This path
   calls framework validation and exits before constructing a VM. Record
   any unsupported result and stop. Follow the additional review and
   authorization steps below for the boot diagnostic variant. For a separately
   authorized probe use a **new** ID, fresh request and `purpose` set to `run`. Invoke the absolute
   helper path once with `run <id> <request-sha256>`. The single-use output
   root `/private/tmp/pfm-host-run-<id>` must be absent before invocation.
5. Independently record the host and reviewed pins, inspected configuration,
   serial framing and times, pre/post sentinel identity and contents, and
   observed framework terminal state for that VM. Retain the report and exact
   `serial.capture` bytes privately. Use the reader with a trusted independent
   observation verifier and replay state. A zero exit or matching guest frame
   alone supplies no host proof. A pending uncertainty report, nonterminal
   state, inability to seal the capture, or hard deadline without confirmed
   stop requires operator reconciliation. Preserve the evidence and keep the
   host out of further probes while stop remains uncertain. Every outcome is
   single-use. Retire the private synthetic files only after evidence retention
   and terminal review.

Ordinary CI owns selected plan, tooling, typecheck, unit shards, aggregate and
plan integrity. The offline parser tests exercise a fixed serial fixture on
any CI host. The reviewer separately verifies native compile, configuration
and the bounded synthetic probe on approved inputs. Full GF-06/P3 stays open
on #368. Separately approved local then cloud native qualification precedes
#369. Native or paid execution each requires its own authorization.

### Intel Mac admission repair and native path regression for #368

On the reviewed Intel Mac (macOS 13.7.8 build 22H730, SDK 13.3, Swift
5.8.1), the configuration-only invocation exited 2 before creating an
output root or report. Foundation returned `/tmp` for
`URL(fileURLWithPath: "/private/tmp").resolvingSymlinksInPath().path`.
POSIX `realpath("/private/tmp", nil)` returned exactly `/private/tmp`.
The private input directory, signed helper and request path showed the same
prefix discrepancy. The operator checked the canonical request bytes and
digest, request fields, historical 300-second window and IOKit host digest.
The initial Foundation equality was the first failing predicate. That
invocation consumed its request and nonce, even with no output root. Retain
its signed helper and request privately for review and leave the retained
invocation untouched. [Operator evidence](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7493765426)

The accepted x86-64 guest candidate remains build #4, run `47720372063`,
artifact `16017876953`. The reviewed base was protected main
`f312df9c604845faa18c9d6bd3ca7abd8787b3fb`, tree
`b60eef3278b6de2c2bd5b7bc6c32032b36621b4a`. Ordinary CI
`47719055835` passed 4563/4563 unit tests and the guest build passed
87/87 checks. Reuse the accepted candidate and its pins for the later
native check. A new guest build is outside this repair.
[Independent acceptance](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7493354028)

With all standard streams directed to the local null device, record the
process exit status immediately. Codes 10–16 are redacted exceptional
failures. Inspect the indicated stage offline with the retained evidence.

| Exit | Stage to inspect |
| --- | --- |
| 10 | Argument count, purpose and hex arguments, or non-root matching real/effective user IDs |
| 11 | Root-owned sticky `/private/tmp` directory metadata and exact POSIX spelling |
| 12 | Fixed private input directory type, owner, 0700 mode and exact POSIX spelling |
| 13 | Request read, file metadata and stable identity, size, digest, JSON decode or canonical JSON bytes |
| 14 | Request schema, field bindings and bounds, UTC window or host digest |
| 15 | Exclusive creation of the output directory or run-only serial capture |
| 16 | Preboot report encoding, bounded size, exclusive `report.next` creation and sync, rename or output-directory sync |

An exit 16 can leave `report.next` or `report.json` depending on the
publication step reached. Preserve every partial file and the signed helper,
request, report and capture when present. Inspect them in place after the
attempt ends. A published normal unsupported or refused report still exits
2, except the configuration-only result which exits 0 with
`refused` / `configuration-only` / `not-started`. Its success condition
includes the inspected inventory and the absence of a serial capture.
The existing terminal uncertainty and cleanup rules still apply to runs.

The operator ran the standalone regression against merged PR #407 on the
reviewed Intel Mac and recorded exit 0 and `native path fixture passed`.
That evidence still applies to the unchanged extracted functions and fixture.
For the standalone regression, set `reviewed_checkout` to the verified
absolute checkout path for that commit. On the reviewed Mac as the non-root
operator, extract only the two marked sections from the committed Swift source
and append the fixture in a fresh private build directory. Use the same
installed SDK and Swift version as the helper. The fixture links no
Virtualization framework, requires no entitlement, and exercises no helper or VM.

```bash
cd -- "${reviewed_checkout:?Set the verified absolute checkout path}" && (
  set -eu
  umask 077
  scratch=$(mktemp -d /private/tmp/pfm-native-path-build.XXXXXXXX)
  trap 'rm -f -- "$scratch/main.swift" "$scratch/native-paths"; rmdir -- "$scratch"' EXIT
  source=tools/codex/goal-framework/host-qualification/darwin-isolation.swift
  fixture=test/fixtures/goalFramework/hostIsolation/native-paths.swift
  printf 'import Darwin\nimport Foundation\nimport CryptoKit\n' > "$scratch/main.swift"
  awk '
    $0 == "// BEGIN HOST ISOLATION NATIVE PATH FIXTURE" {
      if (inside || ++begins > 2) { bad = 1; exit }
      inside = 1; next
    }
    $0 == "// END HOST ISOLATION NATIVE PATH FIXTURE" {
      if (!inside) { bad = 1; exit }
      inside = 0; ++ends; next
    }
    inside {
      if (++lines > 110) { bad = 1; exit }
      print
    }
    END { if (bad || inside || begins != 2 || ends != 2) exit 1 }
  ' "$source" >> "$scratch/main.swift"
  cat "$fixture" >> "$scratch/main.swift"
  xcrun --sdk macosx swiftc -swift-version 5 -target x86_64-apple-macos12.0 \
    -o "$scratch/native-paths" "$scratch/main.swift"
  "$scratch/native-paths"
)
```

Require exit 0 and `native path fixture passed`. The fixture checks the
same production predicate on `/private/tmp` and on fresh private input and
share directories and an executable-shaped file. It rejects alias spellings,
parent and final symlinks, a wrong expected executable path, and missing,
relative, oversized and embedded-NUL paths. It exercises production
directory and file metadata and pin checks with wrong modes, wrong types,
a hardlink, a wrong pin and a root-owned sticky directory that fails both
private ownership and mode. Ordinary Linux CI asserts the production call
sites and control flow and exercises the authenticated reader. The native
fixture does not induce invalid UTF-8 from the OS, race file identity, change
ownership on private files, or exercise Mach-O, IOKit, VZ or the report writer.

On protected main `b04b7e1abf95cdc23c8e6f8fca7fe210baca09d8`, tree
`ed78c7286cb94657902b6ef8b78ed5a5c0c70925`, independent review accepted CI
`47913306851` (4566/4566 unit tests across 207 files, including 48 host
isolation tests, and 87 guest build checks). On the same reviewed Mac, the
full helper compile failed at the request-binding guard's trailing closure on
line 475, with six cascading parser errors. The attempt produced no new
signed binary and made no configuration invocation. The correction passes
the predicate as `.allSatisfy({ hex($0, 64) })` inside the guard, preserving
the request checks, their short-circuit order and redacted exit 14. The
platform-neutral source-contract test checks that syntax and ordering.
[Independent review and operator evidence](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7502597480)

### Full native helper compile-only merge gate

For changes to the Swift helper, the independent operator must record a full
native compile-only PASS for both the normal and `PFM_BOOT_DIAGNOSTIC`
builds at the exact reviewed PR head before the PM merge verdict. The reviewer independently audits the
full diff, exact-head ordinary selected CI, all unit shards and aggregate,
and plan integrity. The native path fixture and Linux source checks cover
their respective source contracts. The compile-only gate covers the entire
production file with the installed native SDK and compiler.

On the reviewed non-root Mac, use the verified absolute repository checkout
with the reviewed PR commit object available locally. Set `reviewed_pr_head`
and `reviewed_swift_blob` to the independently pinned full PR commit and Git
blob IDs. For this Intel repair, confirm macOS 13.7.8 build 22H730, SDK 13.3
and Swift 5.8.1 on x86_64. Use the reviewed host, SDK, compiler and architecture
target for future changes. Compile the pinned blob into a fresh private
directory and retain the log, exact compiler status and output SHA-256 on
success. Keep the evidence private and record its association with the PR
head, source blob, host, toolchain and command.

```bash
cd -- "${reviewed_checkout:?Set the verified absolute repository checkout path}" && (
  set -eu
  umask 077
  source=tools/codex/goal-framework/host-qualification/darwin-isolation.swift
  head=${reviewed_pr_head:?Set the independently reviewed full PR head SHA}
  blob=${reviewed_swift_blob:?Set the independently reviewed full Swift blob ID}
  test "$(git rev-parse --verify "${head}^{commit}")" = "$head"
  test "$(git rev-parse --verify "$head:$source")" = "$blob"
  scratch=$(mktemp -d /private/tmp/pfm-native-helper-build.XXXXXXXX)
  printf 'Private compile evidence directory: %s\n' "$scratch"
  git cat-file blob "$blob" > "$scratch/darwin-isolation.swift"
  test "$(git hash-object "$scratch/darwin-isolation.swift")" = "$blob"
  failed=0
  for variant in normal diagnostic; do
    out="$scratch/$variant"
    mkdir "$out"
    flags=()
    if [ "$variant" = diagnostic ]; then flags=(-D PFM_BOOT_DIAGNOSTIC); fi
    status=0
    xcrun --sdk macosx swiftc -swift-version 5 -target x86_64-apple-macos12.0 \
      "${flags[@]}" -o "$out/darwin-isolation" "$scratch/darwin-isolation.swift" \
      > "$out/compile.log" 2>&1 || status=$?
    printf '%s\n' "$status" > "$out/compile.status"
    if [ "$status" -eq 0 ]; then
      shasum -a 256 "$out/darwin-isolation" > "$out/output.sha256"
    else
      failed=1
    fi
  done
  exit "$failed"
)
```

End the premerge check at compilation and evidence capture. Signing, helper
execution, guest builds, VM activity, provider activity and certification are
outside that check. A compiler failure blocks the merge verdict.

After PM merge, independently accept ordinary CI for the exact protected-main
commit and confirm its tree is identical to the reviewed PR tree. Only then
may the operator, under separate authorization, compile and sign the exact
accepted main source. Reuse of the exact premerge compiled bytes for signing
requires explicit review of the retained output SHA-256 and exact source,
host and toolchain evidence. Verify the signature and pin the signed bytes
before preparing the request.

### First actual boot and diagnostic-only follow-up for #368

The operator invoked the first actual boot of the signed #409 helper with
original guest candidate #4 before independent configuration acceptance and
fresh boot authorization were recorded. Independent review later accepted the
configuration-only result. The boot ended at 60,013 ms with exit 2,
`refused` / `probe-failed` / `stopped`. Serial capture was zero bytes and
independent inspection found the synthetic sentinel unchanged. There was no external timeout or meaningful
unified-log phase evidence. Preserve the original results and both consumed
nonces. The silent kernel command line and redirected guest output left no
evidence to distinguish kernel startup, `/init`, mounts, Python or a later
probe phase. The cause remains unlocalized.
[Configuration and run evidence](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7508177743)
[Independent follow-up](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7508412013)

The diagnostic helper uses the existing output-only `hvc0` port with fixed
`loglevel=5`. It keeps the existing device inventory, request/report formats,
60-second boot ceiling, 30-second cleanup ceiling and 16 KiB capture cap. The
start callback describes the framework start request. Guest execution needs
separate phase evidence. The diagnostic run always refuses a positively
stopped result with exit 2, including when the capture happens to match the
normal success frame. A framework error or a process exit provides no stop
witness. Where the existing stop predicate remains unproved, retain the
provisional `cleanup_uncertain` report and reconcile the host independently.
[Apple Linux VM configuration](https://developer.apple.com/documentation/virtualization/running-linux-in-a-virtual-machine)
[Apple VM delegate](https://developer.apple.com/documentation/virtualization/vzvirtualmachinedelegate)

Keep `boot-diagnostic.jsonl`, `serial.capture`, the exact request and the
report private, even if incomplete. The diagnostic sidecar binds its fixed
variant, nonce and request digest to bounded host lifecycle events with
monotonic elapsed milliseconds. The header records provisional terminal
uncertainty. The helper requires a synchronized `startRequested` record before
calling the framework. If the write or sync fails, it exits with the
provisional report. Later sidecar write failures leave cleanup and the
watchdog in effect. `stoppedWithError` records the framework delegate error
callback. Terminal proof still requires the existing stop predicate.
An independent watchdog exit can leave only that header and
a durable event prefix. A partial final line, missing event or absent
phase marker cannot establish what happened. Share only reviewed, redacted
stage and outcome summaries. The sidecar and guest phase markers carry no
admission or certification authority.

1. Open the diagnostic PR as a draft and end implementation without polling
   CI (AL-003). Independently review the exact-head selected jobs, every unit
   shard and aggregate, plan integrity and the semantic diff. Require both
   full native compile-only witnesses above before PM merge. Accept the exact
   protected-main ref, CI and reviewed tree before derivation, signing or
   configuration checks. Use the independent operator for those actions.
2. Use the retained original #4 GitHub artifact ZIP from build `47720372063`,
   artifact `16017876953`, and a private byte-for-byte copy of the committed
   original `guest-probe.sh`. With POSIX Python 3.10 or later, run
   `python3 -IB tools/codex/goal-framework/host-qualification/diagnostic-candidate.py ORIGINAL_ZIP PRIVATE_ORIGINAL_PROBE NEW_DIRECTORY`
   from the accepted checkout. Supply canonical absolute paths under
   owner-owned mode-0700 parents and owner-only regular input files. The
   destination must be absent. Retain the original ZIP and any partial output
   privately. The builder verifies the exact original ZIP, kernel, initramfs,
   manifest and probe hashes and writes a separate diagnostic-only manifest.
   No kernel rebuild, package installation or guest execution is involved.
3. Independently recalculate all pins and review the transformation source
   identities and strict phase edits. Reparse both archives and verify the
   complete ordered inventory, including unchanged non-init raw records and
   trailer, unchanged `/init` metadata other than size, and unchanged kernel.
   Check that the original isolation and shutdown checks are preserved and
   that the derived probe can emit only its diagnostic nonce-bound completion
   marker. Keep the derivative outside the standard candidate channel.
4. Use a separately authorized build of the accepted Swift source with
   `-D PFM_BOOT_DIAGNOSTIC`. Review the exact binary and sign it with the
   existing entitlement under separate operator authorization. Pin the
   signed diagnostic binary and the exact derived probe and initramfs. Use
   a fresh nonce for the separately authorized configuration-only request
   and independently accept the exact configuration report and its binding
   to the reviewed host, signed helper, control and derived artifact pins.
5. Record the accepted configuration digest and the explicit PM approval
   for one diagnostic boot outside the worker and session. Obtain fresh
   independent review of the exact boot request against that accepted
   configuration, including unchanged host/helper/control/artifact pins,
   finite budgets and a fresh, unused nonce. Issue the single bound
   invocation only after the external approval and review have been recorded.
   A command or session cannot attest its own acceptance. Preserve the
   outcome and stop without retry.

GF-06 remains open on #368 and #369 remains blocked. A later normal boot
requires a separately reviewed corrected original-path candidate and the
exact normal witness under fresh authorization. D2 remains independent.

### Manual x86-64 guest candidate build for #368

The [manual workflow](../../../.github/workflows/gf06-synthetic-guest.yml)
and [guest recipe](../../../tools/codex/goal-framework/host-qualification/guest-build/)
produce an x86-64 candidate for the existing Darwin feasibility probe. After
merge and selected CI, the independent reviewer verifies the exact protected
`main` commit and its tree, the workflow, the reviewed source pins and the
package and guest allowlists. Only the independent operator dispatches the
workflow, on `main`, with that exact 40-character commit as `reviewed_commit`.
The approval covers one dispatch on the standard Ubuntu 24.04 x86-64 runner
for at most 90 runner minutes. Dispatch consumes approval even if the job is
skipped, fails or times out. The attempt and concurrency guards cannot prevent
a second manual dispatch across runs. A rerun or new dispatch requires fresh
PM approval. Ordinary CI exercises offline fixtures, including real GPG and
ELF inspection on Linux.

Buildroot 2025.02.20 comes from the reviewed release archive and its exact
clear-signed checksum message. The recipe verifies the SHA512 OpenPGP signature
with the independently pinned public key and checks the authenticated SHA256
record against the downloaded archive before extraction. Linux 6.12.117,
Bootlin x86-64 glibc stable 2024.05-1, Python 3.12.16 and BusyBox 1.37.0 are
matched to release metadata. Every source must have a strong digest in that
authenticated metadata. Before package source admission, the recipe checks
Buildroot's effective and persisted `BR2_WGET` binding, host prerequisites and
resolved package download metadata. Buildroot's native hash check and the
bounded HTTPS receipt check both apply to fresh downloads and cache hits. An
absent pin, hash exemption, unsupported source, missing host prerequisite or
mismatch ends the attempt without a candidate. A failure may expose a bounded
diagnostic tail in the workflow log.

Run 47156215626 attempt 1 reached the patched BusyBox configuration producer
and consumed its build approval. BusyBox 1.37.0's seeded `allnoconfig` dropped
required options because the all-no mode forces changeable booleans and
tristates off. The recipe now generates an unseeded baseline in the admitted,
patched tree, replaces symbol records with the reviewed seed and uses BusyBox
`oldconfig` (conf `-o`) with finite default input to resolve dependencies.
The pre-fixup result becomes Buildroot's configuration input. The recipe
compares configuration values after Buildroot's fixups and uses BusyBox's
host applet table producer on both configurations before guest compilation.
The generated table must list exactly `ash`, `mount`, `poweroff` and `sh`.
The final audit also checks the build-generated table and the compiled
dispatch table. The archive includes only the probe's Python 3.12 modules and
the audited ELF dependency closure. Both reviewed ELF interpreter paths
resolve to the executable `/lib64/ld-linux-x86-64.so.2` through the fixed
`/lib` alias or directly.

Full-build run 47536042953 attempt 1, job 145723589061, passed real source
admission and both four-applet BusyBox checks. It reached Python installation
and Linux compilation, then exited 1 while compiling objtool because
`libelf.h` and `gelf.h` were missing. It produced no candidate. The pinned
kernel's default retpoline option can select objtool. The failed run did
not retain a final kernel configuration, so the actual selecting setting
remains unobserved. [Exact-run and upstream dependency audit](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7440651944)

The recipe requires Buildroot's host libelf option in the resolved
configuration. Linux then depends on host elfutils 0.193 and host pkgconf.
The package-plan check verifies their Buildroot graph before package source
admission, including host zlib's libzlib provider, bzip2, xz, zstd, the
autoreconf tools, and m4. Each reviewed archive must appear with its pinned
version, HTTPS source and authenticated hash metadata. Elfutils and bzip2 use
the release's SHA512 entries. The final candidate audit resolves the package
plan again and matches the host source closure to the admission receipts.

In Buildroot 2025.02.20, `pkg-virtual.mk` (blob
`05bd63eb18c0d44509e28bdb99132400f4b87153`) adds the selected provider before
calling the generic package code. `zlib/Config.in` (blob
`3a486376ac9789ce373b92e47680aa234830deb1`) fixes the host provider to
`host-libzlib`. `pkg-generic.mk` (blob `e6116df39724d4910ac9e44a4982dd2e125fe590`,
line 777) adds `host-skeleton`, and `pkg-utils.mk` (blob
`17b0aa176045c91343b1d6104071da4f4d94e0cb`) reports the sorted
`FINAL_ALL_DEPENDENCIES` in `show-info`. For this profile, `host-skeleton`
is a nonvirtual host package with no downloads or dependencies
(`skeleton.mk` blob `fd606c8085fe31d553d2c3afc60659b221239f10`). The reviewed
profile uses the runner's suitable host tar and has ccache and reproducibility
disabled. [Upstream producer review](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7461451880)

The initial synthetic graph omitted the generic skeleton edge, and the
plan checker required only the provider edge on virtual `host-zlib`. In
ordinary CI run 47543071829, the substituted-provider fixture was refused
before admission, but the generic required-edge error masked the expected
provider diagnostic. The shared plan checker now requires a source-free,
virtual host record with exactly the two unique edges to `host-libzlib` and
`host-skeleton` in either order. It verifies the skeleton record and retains
the host closure, dependency and archive checks. The offline fixtures cover
this graph through both recipe modes and retain the ten expected host
archives.

Full-build dispatch 3, run 47709512081 attempt 1, passed authenticated
source and host graph admission, the private host libelf compile and link
witness, the kernel configuration check and the complete upstream build.
The final runtime audit refused `ld-linux-x86-64.so.2` with
`unsupported ELF`. The loader bytes and report were unavailable, so the
exact failed predicate remains unknown. An independent inert ELF and
`readelf` reproduction confirmed that the broad ISA text check could
reject a baseline requirement when the object reported optional higher ISA
usage. The glibc 2.39 property definitions distinguish required
`GNU_PROPERTY_X86_ISA_1_NEEDED` from optional
`GNU_PROPERTY_X86_ISA_1_USED`. The audit decodes the bounded GNU note
records directly. A baseline requirement may coexist with optional
v2, v3 or v4 usage. An absent ISA requirement follows the existing pinned
baseline toolchain policy. Actual CPU compatibility remains pending
native observation. [Exact-run and pinned source review](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7466553260)

The review also traced CPython 3.12.16's `socket.py` import through
`selectors.py` to `collections.abc`, which reexports the frozen
`_collections_abc` module. CPython does not freeze `collections.abc`
itself. The closed inventory now also requires `collections/abc.py` in
the target and the archive. [CPython source evidence](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7466553260)

After BusyBox configuration and fixups, the full recipe checks the loader
and libc already installed in the private Buildroot target. The same
architecture, ELF role, ISA, interpreter and dependency checks apply at
preflight, staging and archive inspection. Preflight reports RPATH and
RUNPATH as pending checks because Buildroot target finalization can remove
them. Final staging and archive inspection refuse either tag, as well as
AUDIT, DEPAUDIT, FILTER and AUXILIARY. An early refusal leaves the later
host, kernel, build and candidate checks unexecuted.

After toolchain preflight, the full recipe builds the guarded
`host-elfutils` target. A bounded preflight checks the headers, pkg-config
metadata and shared library under the private Buildroot host output. It uses
Buildroot's host pkg-config environment and compiles and links a fixed
witness. The linker trace must identify the private library. The recipe
discards the witness without executing it, then runs `linux-configure` and
checks the resolved kernel configuration before the full build. The final
candidate audit repeats the configuration and source admission checks,
checks the kernel header and closed runtime, and verifies the archive roundtrip,
license evidence, compiler identity and manifest before publication. Offline
fixtures exercise this path with inert ELF bytes and synthetic build artifacts.
The later #4 full-build result supplied the original candidate for the
accepted configuration check and first actual boot described above.

Configuration-only run 47534980837 (dispatch 4) was accepted for the
unchanged BusyBox component. That witness remains accepted. The full build
repeats the BusyBox checks. Configuration-only
admission remains limited to BusyBox and ends after the post-fixup checks. The
prior full-build and configuration-only approvals were consumed. After
independent review of the selected gates and plan integrity on the PR's
exact head, PM merge, and independent acceptance of the exact protected
`main` CI, ref and tree, obtain fresh PM approval for one full-build
dispatch capped at 90 runner minutes. No automatic retry is authorized.
#368 remains open and #369 remains blocked. D2 remains independent.

On success, the three-day artifact is named for the exact commit, run and
attempt. It contains `kernel`, `initramfs` and `manifest.json`. Independently
inspect the manifest's commit, tree, runner, action revisions, source and
license evidence, final configurations and member inventory. Recalculate the
two boot files' sizes and SHA256 values and verify the archived `/init` against
the exact probe bytes. Independently review the closed runtime on the host
before privately transferring the exact reviewed files. Preserve evidence for
review before retention expires. Follow the existing procedure for a separately
approved configuration-only check, followed by a fresh, separately approved
finite synthetic boot. Static ELF, configuration and archive checks leave
native device compatibility, syscall behavior and isolation unobserved.
The candidate carries no release or native admission authority.

### Manual BusyBox configuration-only witness for #368

Both previous configuration-only dispatch allowances were consumed. Run
47393126107 attempt 1, job 145251503061, passed release authentication,
package-plan and empty-dependency checks, pinned BusyBox source admission,
and actual patch application. BusyBox completed `allnoconfig` before the
recipe rejected baseline line 13. The baseline SHA256 was
`86f8463896d583f7e3a31a0248bf3a66230288c14878bc020f3f80d56210d4e4`, and
incomplete artifact 15871052171 was independently verified. The artifact
did not retain the raw failed line. Pinned source strongly identifies line
13 as `# CONFIG_INCLUDE_SUSv2 is not set`. The synthetic fixtures
reconstruct that prefix from source and carry their own fixture bytes and
hashes.

At BusyBox 1.37.0 commit `be7d1b7b1701d225379bc1665487ed0871b592a5`,
`Config.in` blob `ad0cd1e26f01fe5ea919ed1a488e96cf0e24a182` declares
`INCLUDE_SUSv2`, `scripts/kconfig/confdata.c` blob
`249a3195e84f2bffa0257a1573dd99c637ab36ca` preserves symbol spelling, and
`scripts/kconfig/zconf.l` blob `6a58b80d360dfe829e29b84c298ddc7dbf0b232f`
admits ASCII letters of both cases, digits and underscore. The shared audit
uses `CONFIG_[A-Za-z0-9_]{1,96}` for both assigned and disabled records.
Malformed-record errors include the line number and an escaped excerpt of
at most 160 input characters. [Source review and line reconstruction](https://github.com/bensmullen/personal-finance-app/issues/368#issuecomment-7420207165)

Before PM merge of the grammar repair, independently verify the selected
ordinary CI on the draft PR's exact head, including all selected unit shards,
the other required gates and verification-plan integrity. After PM merge,
independently accept the exact protected `main` ref, tree and selected
ordinary CI, and obtain fresh explicit PM approval for one configuration-only
dispatch. In GitHub Actions, open **GF-06 BusyBox configuration-only
witness**, choose **Run
workflow**, select the `main` branch, and enter that exact 40-character
lowercase commit in `reviewed_commit`. If `main` advances, review the new
commit, tree and exact-head CI before dispatch. The allowance covers one
dispatch on the standard Ubuntu 24.04 x86-64 runner for at most ten runner
minutes, including checkout and upload. Dispatch consumes it even if the
job skips, refuses, fails or times out. The attempt guard excludes reruns,
and a new dispatch requires fresh PM approval.

The shared recipe authenticates the signed Buildroot 2025.02.20 release,
validates the full package plan, checks the available host tools and runs
Buildroot's host prerequisite checks. Before BusyBox source admission or
patching, it verifies the exact private `BUSYBOX_DIR` and empty effective
expansions of `BUSYBOX_FINAL_DOWNLOAD_DEPENDENCIES`,
`BUSYBOX_FINAL_EXTRACT_DEPENDENCIES`, `BUSYBOX_FINAL_PATCH_DEPENDENCIES`
and `BUSYBOX_KCONFIG_DEPENDENCIES`. The three final dependency records
must be present. The optional Kconfig record can be omitted when undefined.
The recipe admits only the pinned BusyBox 1.37.0 archive in this mode.
It uses Buildroot's actual patch sequence and checks
the applied entries against the authenticated release bytes. The recipe
captures the unseeded baseline, seed overlay and `oldconfig` result, then
invokes the absolute `output/build/busybox-1.37.0/.stamp_kconfig_fixup_done`
target with the guarded Make arguments. Buildroot produces the
configuration and fixup stamps. The recipe checks for guest build and
installation outputs and stops after validating the post-fixup
configuration and its host-generated applet table. Each host command has
a 60-second cap and runs in the recipe's private process group. Public-key
verification uses GnuPG with agent autostart disabled. The Linux configuration
supervisor runs outside the recipe group and adopts orphaned descendants. The
unreaped recipe leader anchors group signals, including after an early exit.
Once the leader is reaped, the supervisor signals only verified, unreaped
direct children and rechecks for descendants as they are adopted. The proc
children list helps discover them. Only `waitpid` returning `ECHILD` confirms
that all children are gone.

The recipe has a fixed 450-second monotonic deadline. The supervisor responds
to that deadline or to TERM, INT or HUP delivered to it by beginning group
termination. Its five-second grace includes TERM, KILL escalation halfway
through the grace if processes remain, and the final child drain. A drain that
continues after the leader is reaped uses the same grace deadline. A verified
timeout or cancellation returns 124 without escalation, and forced escalation returns
137. A successful recipe that leaves live children is refused even if TERM
cleans them up. Unverified cleanup also fails. The supervisor releases the
complete witness from private staging only after clean recipe completion and
reaping. Cancellation before that final decision suppresses or withdraws the
owned witness. An uncatchable kill of the supervisor or a process stuck in
uninterruptible kernel sleep can prevent cleanup. The ten-minute job ceiling
remains the last resort.

Retrieve `gf06-config-only-<commit>-<run>-<attempt>` within three days.
Review the commit, tree, run, attempt and runner image in
`config-witness.json`. Verify the signed release and archive identities
against `source.py`, and the BusyBox archive against the admission record
and authenticated `package/busybox/busybox.hash`. Compare the ordered applied
patch entries and digests to the authenticated release and Buildroot's
patch rules. Confirm the BusyBox upstream release commit
`be7d1b7b1701d225379bc1665487ed0871b592a5` and
`scripts/kconfig/conf.c` blob `39ec1cdb63ecb9232cfc1647d1d836b6d57e1835`.
Recompute the hashes of the four configurations and both pairs of generated
headers. Inspect the symbol transitions, each `NUM_APPLETS.h`, and the
exact `ash`, `mount`, `poweroff` and `sh` applet names before and after
fixups. Check the guarded target, effective dependency records, stage exits,
both stamps and the absence of guest build effects. An incomplete attempt can retain
`gf06-config-incomplete-<commit>-<run>-<attempt>` with its stage and refusal
or timeout status.

Ordinary CI uses bounded synthetic fixtures. Dispatch 4 supplied the accepted
upstream configuration witness for the BusyBox component. The full-build
approval follows the exact-head and protected-main reviews described above.
Candidate artifact audit, Mac configuration and VM probing, and local then cloud
qualification retain their separate review and authorization gates.
#368 stays open and GF-07 #369 stays blocked. D2 remains independent.

## Evidence and rollout

Use the offline witnesses in `goalFrameworkLifecycle.test.ts` and the existing tooling self-test for GF-V03, GF-V04, GF-V05, GF-V07, GF-V14 and GF-V23. The tests exercise the pinned parser, a temporary linked worktree and fake remote, prospective review slots, and a temporary GF-05 ledger driven by synthetic supervisor and provider evidence. Live rollout requirements and safety controls are defined in [interfaces](interfaces.md), [requirements](requirements.md), [verification and metrics](verification-and-metrics.md) and [safety and rollout](safety-and-rollout.md).

The #365 implementation turn began on the exact clean linked `codex/goal-framework-03-lifecycle` branch at `d65ecf323b2b9237de78b4b5d4dcb0e9d3da612d`, with the merged GF-05 baseline. The existing hook accepted the saved #365 contract through its issue pointer. The implementation session did not receive the operator's bootstrap and preflight transcript. Record that evidence from the actual operator output when available. No supervisor pilot ran in this implementation turn.

After independent acceptance of the requisite controls, start with a shadow comparison on one already approved manual V3 task. Record bootstrap/preflight and recovery wall time when observed, branch/receipt dispositions, and the retained checkpoint SHA or explicit absence of a recovery event. Use the existing GF-05 baseline event inventory and classify the outcome after execution. Keep unavailable provider usage and PM time unknown. Record the actual proof in the reviewed increment on #365 before considering any broader use. Unattended execution remains outside this increment.
