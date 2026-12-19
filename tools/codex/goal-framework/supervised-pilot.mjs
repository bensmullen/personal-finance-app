import { mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { githubEvidenceProvider, pinContents } from '../../ci/goal-framework-evidence.mjs';
import { pinnedV3Parser, sha256, verifyHostFile } from './authorization.mjs';
import { diagnosticReviewVersion, diagnosticReviewerOutputSchema, independentDispositionVersion,
  independentReviewerOutputSchema, executeSupervisedCodex,
  hasNativePilotSession, prepareSupervisedCodex, verifySupervisedRuntime } from './adapters/codex-exec.mjs';
import { canonicalJson, digest } from './contracts.mjs';
import { ciRepairBody, covers } from './decision-routing.mjs';
import { observeCI, validateObservation } from './events.mjs';
import { openResourceLedger } from './resources.mjs';
import { prepareReviewDispatch } from './review-dispatch.mjs';
import { fields, hash, key, positive, ref, repository, reviewComplete, sameRef, sha } from './scheduler.mjs';
import { materializeAmendment, proposeAmendment } from './scope-coordinator.mjs';
import { buildSnapshot } from './snapshot-builder.mjs';
import { bindLocalPilotInput, bindSavedLocalRepair, isLocalRoleSession, localPilotAuthority, localRepairNativeHost,
  isOfflineForegroundSession, pendingLocalBills, prepareLocalRepairCapability, readLocalNativePublication,
  verifyLocalIndependentReview, verifyOfflineFixtureBilling, verifyProspectiveLocalRepair } from './adapters/local-pilot-host.mjs';
import { appServerNativeHold } from './adapters/codex-app-server.mjs';

const api = 'https://api.github.com/repos/' + repository;
const publisherPath = '.github/workflows/goal-framework-events.yml';
const parserPath = '.codex/hooks/pfm-policy.py';
const inputLimit = 1024 ** 2;
const same = (a, b) => canonicalJson(a, inputLimit) === canonicalJson(b, inputLimit);
const copy = (value) => JSON.parse(canonicalJson(value, inputLimit));
const repo = (value, id) => positive(id) && value?.id === id && value.full_name === repository;
const token = (value) => typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value);
const pending = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);
const unsafeConclusions = new Set(['cancelled', 'stale', 'timed_out', 'action_required', 'startup_failure']);

class Hold extends Error {}
function check(condition, reason) {
  if (!condition) throw new Hold(reason);
}

// Every response is drained within the request's budget, including failures,
// redirects, and both hops of an existing evidence provider download.
function boundedTransport(fetcher, limits, stop, guard, costs) {
  return async (url, init = {}) => {
    guard();
    check(costs.requests < limits.requests && costs.bytes < limits.bytes, 'READ_BUDGET_EXHAUSTED');
    costs.requests++;
    const deadline = AbortSignal.timeout(limits.requestMs);
    const signal = AbortSignal.any([stop, deadline, ...(init.signal ? [init.signal] : [])]);
    const response = await fetcher(url, { ...init, signal, redirect: 'manual' });
    const reader = response.body?.getReader();
    const parts = [];
    const cap = Math.min(limits.bytes - costs.bytes, 2 * 1024 ** 2);
    let size = 0;
    try {
      if (reader) {
        const length = response.headers.get('content-length');
        check(length === null || /^\d+$/.test(length) && Number(length) <= cap, 'READ_BUDGET_EXHAUSTED');
        for (;;) {
          const { done, value } = await reader.read();
          check(!signal.aborted, 'READ_INTERRUPTED');
          if (done) break;
          costs.bytes += value.byteLength;
          size += value.byteLength;
          check(size <= cap, 'READ_BUDGET_EXHAUSTED');
          parts.push(value);
        }
      }
      guard();
      return new Response(reader ? Buffer.concat(parts, size) : null, {
        status: response.status, headers: response.headers,
      });
    } finally {
      if (reader) {
        await reader.cancel();
        reader.releaseLock();
      }
    }
  };
}

function currentRef(record, branch, commit) {
  return record.ref === 'refs/heads/' + branch && record.object?.type === 'commit' && record.object.sha === commit;
}

function publishedPull(pull, task, candidate) {
  const id = pull.base?.repo?.id;
  return pull.number === candidate.pr && pull.state === 'open' && pull.draft === true &&
    pull.base?.ref === 'main' && pull.base?.sha === task.base &&
    pull.head?.ref === task.branch && pull.head?.sha === candidate.head && repo(pull.base.repo, id) && repo(pull.head.repo, id);
}

async function discoverPublisher(provider, observation, repositoryId, workflowId) {
  const workflow = await provider.json('/actions/workflows/goal-framework-events.yml');
  check(workflow.id === workflowId && workflow.path === publisherPath && workflow.name === 'Ordinary CI review observation',
    'CALLBACK_WORKFLOW_CHANGED');
  const runs = await provider.list(`/actions/workflows/${workflowId}/runs?event=workflow_run&head_sha=${observation.base}`, 'workflow_runs');
  const title = `Ordinary CI source ${observation.run_id}/${observation.attempt}`;
  const matching = runs.filter((run) => run.display_title === title);
  if (!matching.length) return null;
  const [run] = matching;
  check(matching.length === 1 && positive(run.id) && run.run_attempt === 1 && run.workflow_id === workflowId &&
    run.path === publisherPath && run.event === 'workflow_run' && run.head_branch === 'main' &&
    run.head_sha === observation.base && repo(run.repository, repositoryId) && repo(run.head_repository, repositoryId),
  'CALLBACK_AMBIGUOUS_OR_UNBOUND');
  if (pending.has(run.status) && run.conclusion === null) return { id: run.id, ready: false };
  check(run.status === 'completed' && ['success', 'failure'].includes(run.conclusion), 'CALLBACK_UNSUCCESSFUL');
  return { id: run.id, ready: true };
}

function descriptorFile(descriptor) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gf-restart-'));
  const path = join(directory, 'restart.json');
  const bytes = canonicalJson(descriptor, 16 * 1024);
  try {
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  } catch {
    throw new Hold('DESCRIPTOR_WRITE_UNKNOWN');
  }
  return { path, directory, digest: sha256(bytes), key: descriptor.key, run: descriptor.run,
    attempt: descriptor.attempt, amendment: descriptor.amendment };
}

// Host functions supply authenticated live facts, approvals, and credentials.
// The fixed sequence, all provider routes, the parser, effect slots, workspace
// preparation and both execution roles are owned by the in-process modules.
export async function runSupervisedPilot(input, host, stop, { fetcher = fetch } = {}) {
  const costs = { requests: 0, bytes: 0, ciPolls: 0, callbackPolls: 0 };
  let phase = 'ADMISSION', repairs = 0, candidate, ordinary, recommendation, retained, restartFile, lastTurn, deadline, issueSave, green = false;
  let result;
  try {
    check(stop instanceof AbortSignal && !stop.aborted, 'OPERATOR_STOP');
    const { task: initial, runtimes, ledger, limits, approval, workflows, pythonPin } = copy(input);
    // Native publication remains gated before the legacy host credential
    // ports are consulted. A profile selection alone cannot admit a worker.
    const nativeHold = appServerNativeHold(runtimes?.implementation);
    const mediated = hasNativePilotSession(runtimes?.implementation, host);
    if (nativeHold && !mediated) return { ...nativeHold, phase, repairs, costs, candidate: null, ordinary: null,
      recommendation: null, retained: null, lastTurn: null };
    const localRoles = host?.localRoles;
    const independent = localRoles !== undefined;
    const foregroundFixture = isOfflineForegroundSession(host?.offlineBilling);
    const controlled = mediated || foregroundFixture;
    check(!independent || isLocalRoleSession(localRoles), 'LOCAL_ROLE_SESSION_UNVERIFIED');
    check(['verify', 'foreground', ...(mediated ? ['nativeMediator', 'publicationCredentialDigest'] : ['workerGitHubToken', 'publication', 'checkpoint']),
      'start', 'reconcile', 'readCredential',
      'allocation', 'reviewContext', 'retainReview', 'disposition', 'issueWriter', 'snapshot', 'preparationState']
      .every((name) => typeof host?.[name] === 'function'), 'PILOT_HOST_UNAVAILABLE');
    check(!controlled || ['observePilot', 'reviewMaterial', 'prepared', 'lineageAllocations'].every((name) => typeof host[name] === 'function'), 'PILOT_HOST_UNAVAILABLE');
    const verify = (boundary, binding) => host.verify(boundary, binding) === true;
    const attest = (boundary, binding, reason = 'PILOT_AUTHORITY_REQUIRED') => check(verify(boundary, binding), reason);
    const requestLimits = ['wallMs', 'requestMs', 'intervalMs', 'ciPolls', 'callbackPolls', 'requests', 'bytes',
      'workerMs', 'reviewMs', 'prepareMs', 'cleanupMs'];
    check(fields(limits, requestLimits) && requestLimits.every((name) => positive(limits[name])) &&
      limits.wallMs <= 2 ** 31 - 1 && limits.requestMs <= 90_000 && limits.workerMs <= 3_600_000 &&
      limits.reviewMs <= 3_600_000 && limits.prepareMs <= 120_000 && limits.cleanupMs <= 10_000 &&
      limits.intervalMs < limits.wallMs, 'PILOT_FINITE_LIMITS_REQUIRED');
    const expires = performance.now() + limits.wallMs;
    deadline = AbortSignal.timeout(limits.wallMs);
    const signal = AbortSignal.any([stop, deadline]);
    const guard = (reserve = 0) => {
      check(!stop.aborted, 'OPERATOR_STOP');
      check(!signal.aborted && performance.now() + reserve < expires, 'PILOT_DEADLINE');
    };
    const { implementation, review } = runtimes;
    const explicitDisposition = independent || review?.schema?.digest === sha256(independentReviewerOutputSchema);
    check(positive(initial.issue) && positive(initial.revision) && positive(initial.goal?.issue) &&
      positive(initial.goal?.revision) && hash(initial.goal?.control) && key(initial.lineage) &&
      initial.mode === 'new' && initial.receipt === 'absent' && !initial.preparation && !initial.restart &&
      sha(initial.base) && initial.head === initial.base && ref(initial.body) && ref(initial.parser) &&
      initial.body.id === 'github-issue:' + initial.issue && initial.parser.id === 'parser-' + initial.base &&
      ref(approval) && positive(workflows.ordinary) && positive(workflows.publisher) && workflows.ordinary !== workflows.publisher &&
      implementation.worker === review.worker && implementation.reviewer === review.reviewer &&
      implementation.principal === implementation.worker && review.principal === review.reviewer &&
      implementation.worker !== review.reviewer && implementation.source === review.source && review.cwd === review.source &&
      implementation.home !== review.home && implementation.codexHome !== review.codexHome &&
      review.schema.digest === sha256(explicitDisposition ? independentReviewerOutputSchema : diagnosticReviewerOutputSchema),
    'PILOT_SUBJECT_OR_ROLES');
    verifyHostFile(review.schema.path, review.schema.digest, { maxBytes: 4096 });
    verifyHostFile(pythonPin.path, pythonPin.digest, { executable: true });
    const foreground = host.foreground();
    const readToken = host.readCredential();
    const workerToken = mediated ? null : host.workerGitHubToken();
    check(ref(foreground) && token(readToken) && (mediated || token(workerToken)), 'PILOT_CREDENTIALS');
    const publicationCredential = mediated ? host.publicationCredentialDigest() : sha256(workerToken);
    check(hash(publicationCredential) && sha256(readToken) !== publicationCredential, 'PILOT_CREDENTIALS');
    const pilotAuthority = mediated ? localPilotAuthority(localRoles) : null;
    const billingSession = localRoles ?? host.offlineBilling;
    if (host.offlineBilling !== undefined) {
      check(!independent && fetcher !== fetch && readToken === 'fixture-read' && workerToken === 'fixture-credential', 'OFFLINE_FIXTURE_CREDENTIAL');
      verifyOfflineFixtureBilling(host.offlineBilling, implementation, ledger.directory);
      verifyOfflineFixtureBilling(host.offlineBilling, review, ledger.directory);
    }
    if (mediated) check(pilotAuthority?.inputDigest === sha256(canonicalJson(input, inputLimit)) &&
      pilotAuthority.observerDigest === sha256(readToken) && pilotAuthority.publicationDigest === publicationCredential,
    'PILOT_ACTIVATION_REQUIRED');
    if (mediated) bindLocalPilotInput(localRoles, input);
    const fixed = { issue: initial.issue, goal: initial.goal, lineage: initial.lineage, branch: initial.branch, base: initial.base };
    attest('supervised_pilot_activation', { task: initial, runtimes, ledger, limits, approval, workflows, pythonPin,
      foreground, repository }, 'PILOT_ACTIVATION_REQUIRED');
    attest('supervised_pilot_live_adapters', { fixed, foreground, workflows }, 'PILOT_LIVE_ADAPTERS_REQUIRED');
    const execHost = {
      verify, foreground: () => host.foreground(),
      ...(mediated ? { localRoles, readCredential: () => readToken, prepared: (binding) => host.prepared(binding), nativeMediator: (binding) =>
        binding.task.mode === 'resume' ? localRepairNativeHost(localRoles, binding.task) : host.nativeMediator(binding) } :
        { workerGitHubToken: () => workerToken }),
      ...(host.offlineBilling !== undefined && { offlineBilling: host.offlineBilling }),
      ...(foregroundFixture && { prepared: (binding) => host.prepared(binding), fixtureProcessStart: (binding) => host.fixtureProcessStart(binding) }),
      writerAdmission: (binding) => host.writerAdmission?.(binding),
      start: (input) => host.start(input), reconcile: (input) => host.reconcile(input),
      checkpoint: (input) => host.checkpoint(input), preparationState: (input) => host.preparationState(input),
    };
    verifySupervisedRuntime(implementation, 'implementation', execHost);
    verifySupervisedRuntime(review, 'review', execHost);
    const meter = openResourceLedger({ ...ledger, verify });
    const readyLedger = () => check(meter.supervisedReady({ pendingTerminalIds: pendingLocalBills(billingSession),
      subject: { ...fixed, repository } }), 'PILOT_LEDGER_NOT_SETTLED');
    readyLedger();
    if (mediated || host.offlineBilling !== undefined) {
      try {
        check(typeof host.lineageAllocations === 'function' && meter.previewSupervisedLineage(host.lineageAllocations()) === true,
          'PILOT_LINEAGE_CAPACITY_REQUIRED');
      } catch {
        throw new Hold('PILOT_LINEAGE_CAPACITY_REQUIRED');
      }
    }
    const metered = boundedTransport(fetcher, limits, signal, guard, costs);
    const provider = githubEvidenceProvider(readToken, metered, {
      deadlineMs: limits.wallMs, requests: limits.requests, apiBytes: limits.bytes, expired: () => signal.aborted,
    });

    const liveMain = async () => check(currentRef(await provider.json('/git/ref/heads/main'), 'main', fixed.base), 'MAIN_CHANGED');
    const liveGoal = async () => {
      if (controlled) host.observePilot({ stage: 'goal', issue: await provider.json('/issues/' + initial.goal.issue) });
    };
    const liveIssue = async (expected) => {
      const raw = await provider.json('/issues/' + fixed.issue);
      check(raw.number === fixed.issue && raw.state === 'open' && !raw.pull_request && raw.repository_url === api &&
        typeof raw.body === 'string' && Buffer.byteLength(raw.body) <= 256 * 1024 && sha256(raw.body) === expected,
      'ISSUE_CHANGED');
      const issue = { repository, number: raw.number, state: raw.state, kind: 'issue', body: raw.body,
        evidence: { id: 'github-issue:' + raw.number, digest: expected } };
      if (controlled) host.observePilot({ stage: 'saved', issue });
      return issue;
    };
    await liveMain();
    await liveGoal();
    let saved = await liveIssue(initial.body.digest);
    const parserBytes = await pinContents(provider, fixed.base, { path: parserPath, digest: initial.parser.digest });
    const parser = { source: new TextDecoder('utf-8', { fatal: true }).decode(parserBytes), revision: fixed.base };
    const pinnedParse = pinnedV3Parser({ ...parser, pythonPin, verify });
    const parseSaved = (issue) => {
      guard(2000);
      return pinnedParse(issue);
    };
    const v3 = parseSaved(saved);
    check(v3.branch === fixed.branch && v3.issueBodyDigest === initial.body.digest, 'PILOT_V3_CHANGED');
    if (controlled) host.observePilot({ stage: 'parsed', parsed: v3 });
    attest('supervised_pilot_initial_task', { task: initial, saved, v3, foreground });
    const approvalAuthority = { get now() { guard(); return new Date().toISOString(); }, verify, consumedNonces: new Set() };
    const ports = { verify, parser, parseSaved, approvalAuthority };
    let task = initial;
    let prNumber = null;
    let lastHead = null;
    const observed = [];
    const seen = new Set();

    const turnRequest = (role, extra) => {
      guard();
      const runtime = runtimes[role];
      const wallMs = role === 'review' ? limits.reviewMs : limits.workerMs;
      const subject = role === 'review' ? extra.advisory.item.subject : task;
      const permitted = copy(host.allocation({ role, fixed, subject, repairs, wallMs }));
      check(positive(permitted.allocation?.reservation?.max_admitted_model_calls) &&
        permitted.allocation.reservation.lineage_id === fixed.lineage && !Object.hasOwn(permitted.allocation, 'budget_revision'),
      'PILOT_ALLOCATION_REQUIRED');
      return { ...extra, role, runtime, mode: 'SUPERVISED_PILOT', ledger, lineage: fixed.lineage,
        approval: permitted.approval, allocation: permitted.allocation, wallMs,
        preflightMs: limits.prepareMs, cleanupMs: limits.cleanupMs };
    };

    const settle = (turn) => {
      lastTurn = { status: turn.status, reason: turn.reason, intent: turn.intent ?? null, reservationId: turn.reservationId ?? null };
      check(['CHECKPOINT', 'RECOMMENDATION'].includes(turn.status), turn.reason ?? 'TURN_HELD');
      const charge = meter.lookup(turn.reservationId);
      const pendingBill = charge.billed === null && turn.billing === 'PENDING' &&
        pendingLocalBills(billingSession).includes(turn.reservationId);
      check(charge.status === 'terminal' && charge.actual_profile_status === 'matches' &&
        (pendingBill || Number.isSafeInteger(charge.billed) && charge.billed >= 0), 'PILOT_USAGE_UNSETTLED');
      check(charge.liability <= charge.reservation.estimated_ceiling + charge.reservation.limits.cleanup_reserve,
        'PILOT_BILLING_EXCEEDED_RESERVATION');
      readyLedger();
      guard();
    };
    const livePull = async () => {
      await liveMain();
      const pull = await provider.json('/pulls/' + candidate.pr);
      check(publishedPull(pull, task, candidate) &&
        currentRef(await provider.json('/git/ref/heads/' + fixed.branch), fixed.branch, candidate.head), 'DRAFT_PR_CHANGED');
      if (mediated) check(candidate.nativeRefs?.repositoryId === pull.base.repo.id &&
        candidate.nativeRefs.main === fixed.base && candidate.nativeRefs.feature === candidate.head &&
        hash(candidate.nativeRefs.evidence), 'MEDIATOR_REMOTE_REF_UNVERIFIED');
      if (controlled) host.observePilot({ stage: 'publication', candidate, pull });
      attest('supervised_pilot_publication', { fixed, body: task.body, candidate, pull }, 'DRAFT_PR_ASSOCIATION_REQUIRED');
      return pull.base.repo.id;
    };

    async function waitForCI() {
      let pendingAttempt;
      for (;;) {
        check(costs.ciPolls < limits.ciPolls, 'ORDINARY_CI_DEADLINE');
        costs.ciPolls++;
        const id = await livePull();
        let captured;
        const event = await observeCI({ mode: 'pr', pr: candidate.pr },
          { token: readToken, fetcher: metered, signal, capture: (facts) => { captured = facts; } });
        guard();
        check(event.pr === candidate.pr && event.head === candidate.head && event.base === fixed.base &&
          (!captured || captured.workflow.id === workflows.ordinary && captured.pr.repositoryId === id &&
            captured.pr.ref === fixed.branch), 'ORDINARY_SUBJECT_CHANGED');
        if (event.run_id !== null) {
          const identity = [event.run_id, event.attempt];
          check(event.attempt === 1 && (!pendingAttempt || same(identity, pendingAttempt)), 'ORDINARY_ATTEMPT_CHANGED');
          pendingAttempt = identity;
        }
        if (event.classification !== 'HELD') {
          check(positive(captured?.run?.check_suite_id) && !unsafeConclusions.has(event.source.conclusion) &&
            !event.evidence.non_success.some(({ conclusion }) => unsafeConclusions.has(conclusion)), 'ORDINARY_CI_INTERRUPTED');
          return { event, digest: validateObservation(event), id, recheck: captured.recheck, checkSuite: captured.run.check_suite_id };
        }
        check(event.reason === 'CI_NOT_COMPLETE' && captured || event.reason === 'RUN_MISSING' && !pendingAttempt,
          event.reason);
        guard(limits.intervalMs);
        await delay(limits.intervalMs, undefined, { signal });
      }
    }

    async function recheck(ci, body = task.body.digest) {
      check(await livePull() === ci.id, 'ORDINARY_REPOSITORY_CHANGED');
      await liveGoal();
      await liveIssue(body);
      const run = await ci.recheck({ get: provider.json, list: provider.list });
      check(run.check_suite_id === ci.checkSuite, 'ORDINARY_ATTEMPT_CHANGED');
      guard();
    }

    async function callback(ci) {
      let pinnedPublisher;
      for (;;) {
        check(costs.callbackPolls < limits.callbackPolls, 'HOSTED_CALLBACK_DEADLINE');
        costs.callbackPolls++;
        await recheck(ci);
        const publisher = await discoverPublisher(provider, ci.event, ci.id, workflows.publisher);
        check(!pinnedPublisher || publisher?.id === pinnedPublisher, 'CALLBACK_SUBJECT_CHANGED');
        if (publisher?.ready) return publisher.id;
        pinnedPublisher = publisher?.id;
        guard(limits.intervalMs);
        await delay(limits.intervalMs, undefined, { signal });
      }
    }

    async function recheckPublisher(ci, expected) {
      const current = await discoverPublisher(provider, ci.event, ci.id, workflows.publisher);
      check(current?.ready && current.id === expected, 'CALLBACK_SUBJECT_CHANGED');
    }

    const exactSnapshot = (supplied, issue, disposition, evidence, correction, restart) => {
      const snapshot = copy(supplied);
      const rows = snapshot.issues.filter((row) => row.issue?.number === fixed.issue);
      const row = rows[0];
      const now = Date.now();
      check(rows.length === 1 && positive(snapshot.now) && evidence.pr.at <= snapshot.now &&
        snapshot.now <= now && now - snapshot.now < 3_600_000 &&
        snapshot.main?.sha === fixed.base && (row.pr === null || same(row.pr, evidence.pr)) && row.revision ===
        (correction ? task.revision + 1 : task.revision) && same(row.goal, fixed.goal) &&
        row.branchRef?.candidate === candidate.head && row.branchRef?.branch === fixed.branch &&
        row.branchRef?.base === fixed.base && sha256(row.issue.body) === issue.evidence.digest &&
        !snapshot.reviews.some((review) => review.issue === fixed.issue || review.pr === candidate.pr) &&
        !snapshot.observations.some(({ observation }) => observation?.id === evidence.attachment.observation.id),
      'PILOT_SNAPSHOT_SUBJECT_CHANGED');
      row.pr = evidence.pr;
      row.issue = { ...row.issue, body: issue.body };
      if (correction) {
        row.correction = correction;
        row.restart = restart;
      }
      snapshot.observations.push(evidence.attachment);
      snapshot.reviews.push(disposition);
      for (const entry of observed) {
        if (!snapshot.retained.some(({ id }) => id === entry.id)) snapshot.retained.push(entry);
      }
      return snapshot;
    };

    for (;;) {
      phase = 'PREPARE';
      await liveGoal();
      const request = turnRequest('implementation', { workerTask: task });
      guard(limits.prepareMs + limits.cleanupMs);
      const preparation = await prepareSupervisedCodex(request, execHost, signal);
      task = { ...task, preparation };
      phase = 'IMPLEMENTATION';
      guard(limits.prepareMs + limits.workerMs + limits.cleanupMs);
      const implementationTurn = await executeSupervisedCodex({ ...request, workerTask: task,
        ...(mediated && { workerTaskBody: saved.body }) }, execHost, signal);
      settle(implementationTurn);
      if (restartFile) {
        unlinkSync(restartFile.path);
        rmdirSync(restartFile.directory);
        restartFile = null;
      }
      check(implementationTurn.outcome?.disposition === 'published' &&
        sha(implementationTurn.outcome.head) && implementationTurn.outcome.head !== lastHead &&
        hash(implementationTurn.outcome.receipt), 'IMPLEMENTATION_NOT_PUBLISHED');
      phase = 'PUBLICATION';
      let publication;
      if (mediated) {
        try { publication = readLocalNativePublication(localRoles, task, implementationTurn.outcome); }
        catch { throw new Hold('LOCAL_NATIVE_PUBLICATION_UNVERIFIED'); }
      } else publication = copy(host.publication({ fixed, task, checkpoint: implementationTurn.outcome }));
      check(positive(publication.pr) && (prNumber === null || prNumber === publication.pr) &&
        ref(publication.evidence), 'DRAFT_PR_UNBOUND');
      prNumber = publication.pr;
      candidate = { ...implementationTurn.outcome, pr: prNumber, publication: publication.evidence };
      recommendation = null;
      retained = null;
      ordinary = null;
      green = false;
      lastHead = candidate.head;
      phase = 'ORDINARY_CI';
      const ci = await waitForCI();
      const { event } = ci;
      green = event.classification === 'CI_REVIEW_CANDIDATE';
      ordinary = { id: event.id, digest: ci.digest, run: event.run_id, attempt: event.attempt, classification: event.classification };
      phase = 'HOSTED_CALLBACK';
      const publisher = await callback(ci);
      if (controlled) host.observePilot({ stage: 'ci', candidate, observation: event, publisher });
      phase = 'REVIEW_DISPATCH';
      const context = copy(host.reviewContext({ fixed, task, candidate, observation: event, publisher, previous: observed }));
      for (const entry of observed) {
        const prior = context.snapshot.retained.find(({ id }) => id === entry.id);
        if (prior) check(same(prior, entry), 'RETAINED_OBSERVATION_CHANGED');
        else context.snapshot.retained.push(entry);
      }
      const subject = { repository, issue: fixed.issue, pr: prNumber, repositoryId: ci.id,
        workflowId: workflows.ordinary, publisherWorkflowId: workflows.publisher, revision: task.revision,
        goal: fixed.goal, branch: fixed.branch, head: candidate.head, base: fixed.base, run: event.run_id,
        attempt: event.attempt, observation: { id: event.id, digest: ci.digest } };
      const intake = { issue: fixed.issue, pr: prNumber, publisher, preparation: fixed.base,
        issueDigest: task.body.digest, parserDigest: task.parser.digest };
      check(context.roles?.reviewer?.id === review.reviewer && context.roles?.implementer?.id === implementation.worker,
        'INDEPENDENT_REVIEW_ROLE_REQUIRED');
      let evidence;
      const advisory = await prepareReviewDispatch({ intake, association: { subject, evidence: context.association },
        snapshot: context.snapshot, roles: context.roles, window: context.window }, ports,
      { token: readToken, fetcher: metered, pythonPin, signal, capture: (value) => { evidence = value; } });
      check(advisory.status === 'READY' && evidence && !seen.has(event.id), advisory.reason ?? 'REVIEW_NOT_READY');
      check(evidence.publisher?.id === publisher && evidence.publisher.event === 'workflow_run', 'CALLBACK_SUBJECT_CHANGED');
      seen.add(event.id);
      retained = { subject, evidence: evidence.references };
      await recheck(ci);
      await recheckPublisher(ci, publisher);
      // Retention writes through the existing reviewer evidence owner. The
      // closure is independently authenticated against the actual recommendation.
      const retention = host.retainReview({ stage: 'evidence', subject, ...evidence });
      check(ref(retention), 'REVIEW_EVIDENCE_RETENTION_UNKNOWN');
      retained = { ...retained, retention };
      phase = 'INDEPENDENT_REVIEW';
      const reviewerTurn = await executeSupervisedCodex(turnRequest('review', {
        advisory, diagnosticProposal: { version: diagnosticReviewVersion, taskKind: v3.taskKind },
        ...(explicitDisposition && { independentDisposition: independentDispositionVersion }),
        ...(controlled && { reviewMaterial: host.reviewMaterial({ item: advisory.item, retention }) }),
        partialReviewAuthority: context.partialReviewAuthority,
      }), independent ? { ...execHost, localRoles } : execHost, signal);
      settle(reviewerTurn);
      recommendation = { authority: 'NOT_AUTHORIZATION', outcome: reviewerTurn.outcome, intent: reviewerTurn.intent };
      if (controlled) {
        retained = { ...retained, independent: verifyLocalIndependentReview(billingSession, {
          item: advisory.item, recommendation, ref: reviewerTurn.independentEvidence,
        }) };
      }
      const recommendationRef = host.retainReview({ stage: 'recommendation', subject, retention, recommendation });
      check(ref(recommendationRef), 'REVIEW_RECOMMENDATION_RETENTION_UNKNOWN');
      retained = { ...retained, recommendation: recommendationRef };
      const pendingReview = green ? 'CI_GREEN_REVIEW_PENDING' : 'INDEPENDENT_REPAIR_REVIEW_REQUIRED';
      phase = 'REVIEW_CLOSURE';
      const response = host.disposition({ item: advisory.item, recommendation, retained, repairs });
      check(response, pendingReview);
      const closure = copy(response);
      const binding = { subject: advisory.item.subject,
        workItem: { id: 'gf-review-item-' + advisory.item.key, digest: digest(advisory.item) }, recommendation,
        retention, recommendationRef, closure, candidate, reviewer: review.reviewer,
        ...(controlled && { independent: retained.independent }) };
      attest('supervised_pilot_independent_review_closure', binding, pendingReview);
      if (advisory.item.ci.evidenceStatus === 'PARTIAL') {
        check(ref(closure.partialResolution), pendingReview);
        attest('supervised_pilot_resolved_companion_gaps', { ...binding, unresolved: advisory.item.unresolved }, pendingReview);
      }
      const disposition = closure.disposition;
      check(disposition?.issue === fixed.issue && disposition.pr === prNumber && disposition.head === candidate.head &&
        disposition.base === fixed.base && disposition.run === event.run_id && disposition.attempt === event.attempt &&
        disposition.observation === ci.digest && ref(disposition.evidence), 'REVIEW_CLOSURE_SUBJECT_CHANGED');
      if (explicitDisposition) {
        const explicit = reviewerTurn.outcome?.closure;
        check(explicit?.version === independentDispositionVersion && explicit.status === disposition.status &&
          (explicit.status !== 'ACCEPTED' || same(explicit.gates, disposition.gates)) &&
          (!['ACCEPTED', 'REPAIR_REVIEWED'].includes(explicit.status) || explicit.contractAndSiblings.length > 0) &&
          (explicit.status !== 'REPAIR_REVIEWED' || closure.gateFacts?.digest === digest(explicit.gates) &&
            closure.contractAndSiblings?.digest === digest(explicit.contractAndSiblings)),
        pendingReview);
      }
      if (disposition.status === 'DECISION_NEEDED') throw new Hold('PM_DECISION_REQUIRED');
      await recheck(ci);
      await recheckPublisher(ci, publisher);
      if (green) {
        check(disposition.status === 'ACCEPTED' && reviewComplete(disposition.gates), pendingReview);
        const supplied = host.snapshot({ stage: 'acceptance', fixed, task, candidate, retained, disposition });
        const snapshot = exactSnapshot(supplied, saved, disposition, evidence);
        const built = buildSnapshot(snapshot, ports);
        const accepted = built.reconciliation?.queue.find(({ pr }) => pr === prNumber);
        check(built.status === 'ADVISORY' && accepted?.review === 'ACCEPTED' &&
          built.reconciliation.capacity && !built.reconciliation.held.some(({ issue, reason }) =>
            issue === fixed.issue && reason !== 'CURRENT_OUTCOME_AWAITS_DISPOSITION') &&
          !built.snapshot.capacity.writers.some(({ issue, branch }) => issue === fixed.issue || branch === fixed.branch) &&
          !built.snapshot.capacity.outcomes.some(({ issue }) => issue === fixed.issue) &&
          !built.advisories.some((entry) => entry.issue === fixed.issue && entry.status !== 'WORKER_CONTINUE'), pendingReview);
        await recheck(ci);
        result = { status: 'PM_MERGE_HANDOFF', disposition: disposition.evidence, reconciliation: built.summary,
          ...(meter.summary().pools.some((pool) => pool.unsettled_terminal > 0) && { billing: 'PENDING' }) };
        break;
      }

      phase = 'REPAIR_ADMISSION';
      check(repairs < (controlled ? 1 : 2), 'CUMULATIVE_REPAIRS_EXHAUSTED');
      check(disposition.status === 'REPAIR_REVIEWED' && disposition.gates === null && ref(closure.slotRelease) &&
        ref(closure.contractAndSiblings) && ref(closure.gateFacts),
        pendingReview);
      attest('supervised_pilot_review_slot_released', binding, 'REVIEW_SLOT_OUTSTANDING');
      const change = closure.amendmentInput;
      const original = change?.plan?.issue;
      const current = change?.plan?.current;
      const ciBinding = change?.ciRepair?.ci;
      check(original?.number === fixed.issue && original.body === saved.body && current?.head === candidate.head &&
        current?.revision === task.revision && current?.body === task.body.digest && current?.branch === fixed.branch &&
        same(current.goal, fixed.goal) && change?.history?.lineage === fixed.lineage &&
        change.history.count <= repairs && change.ciRepair?.additions?.length === 0 &&
        ciBinding?.pr === prNumber && ciBinding.base === fixed.base && ciBinding.run === event.run_id &&
        ciBinding.attempt === event.attempt && ciBinding.repositoryId === ci.id && ciBinding.workflowId === workflows.ordinary &&
        sameRef(ciBinding.failure, subject.observation) && sameRef(ciBinding.closure, disposition.evidence) &&
        sameRef(ciBinding.companion, evidence.references.companion), 'REPAIR_SCOPE_OR_CLOSURE_CHANGED');
      const proposedPaths = recommendation.outcome.proposal.paths;
      check(proposedPaths.every((path) => v3.allowedPaths.some((pattern) => covers(pattern, path))),
        'REPAIR_PATH_REVIEW_REQUIRED');
      if (explicitDisposition) {
        check(same(change.ciRepair.criteria, recommendation.outcome.proposal.criteria),
          'REPAIR_CRITERIA_REVIEW_REQUIRED');
      }
      if (recommendation.outcome.proposal.criteria.length) {
        ciRepairBody(saved.body, v3.allowedPaths, recommendation.outcome.proposal.criteria);
      }
      const proposal = proposeAmendment(change, ports);
      check(proposal.status === 'AMENDMENT_PROPOSED' && same(proposal.paths, v3.allowedPaths) &&
        same(proposal.ci, ciBinding) && ref(closure.savedReview) && ref(closure.hostReview) && positive(closure.reviewedAt),
      proposal.reason ?? 'REPAIR_AMENDMENT_REVIEW_REQUIRED');
      const desired = materializeAmendment(saved.body, proposal);
      // Validate the prospective bytes with the same pinned parser used for
      // the original authorization and the eventual saved-body readback.
      const validateCorrection = (issue) => {
        const parsed = parseSaved(issue);
        check(issue.body === desired && parsed.branch === fixed.branch && parsed.issueBodyDigest === proposal.desired &&
          parsed.dependencyPolicy === v3.dependencyPolicy && parsed.taskKind === v3.taskKind &&
          same(parsed.allowedPaths, v3.allowedPaths), 'SAVED_CORRECTION_CHANGED');
      };
      validateCorrection({ ...saved, body: desired, evidence: { ...saved.evidence, digest: proposal.desired } });
      if (mediated) {
        // Verify the prospective attenuation before the issue writer may
        // change the original signed body. Legacy exact-body grants hold here.
        const next = { ...task, mode: 'resume', head: candidate.head, receipt: candidate.receipt,
          revision: task.revision + 1, body: { id: task.body.id, digest: proposal.desired } };
        try {
          const repairHost = prepareLocalRepairCapability(localRoles, { task, candidate, priorTurn: implementationTurn, item: advisory.item,
            recommendation, review: retained.independent, closure, proposal, desired });
          await verifyProspectiveLocalRepair(localRoles, { task: next, runtime: implementation, host: repairHost }, signal);
        } catch {
          throw new Hold('NATIVE_REPAIR_ADMISSION_UNAVAILABLE');
        }
      }
      if (foregroundFixture) host.prepareFixtureRepair({ candidate, priorTurn: implementationTurn, item: advisory.item,
        recommendation, retained, proposal, desired });
      phase = 'ISSUE_SAVE';
      const writer = host.issueWriter({ fixed, subject, proposal: proposal.id, desired: proposal.desired });
      check(key(writer?.principal) && writer.principal !== implementation.worker && writer.principal !== review.reviewer &&
        token(writer.token) && sha256(writer.token) !== publicationCredential && writer.token !== readToken && ref(writer.evidence),
      'SERIALIZED_ISSUE_WRITER_REQUIRED');
      if (mediated) check(sha256(writer.token) === pilotAuthority.issueWriterDigest, 'SERIALIZED_ISSUE_WRITER_REQUIRED');
      if (host.offlineBilling !== undefined) check(writer.token === 'fixture-issue-control', 'OFFLINE_FIXTURE_CREDENTIAL');
      await recheck(ci);
      await recheckPublisher(ci, publisher);
      attest('supervised_pilot_serialized_issue_writer', { fixed, subject, proposal, receipt: candidate.receipt,
        writer: { principal: writer.principal, evidence: writer.evidence } }, 'SERIALIZED_ISSUE_WRITER_REQUIRED');
      guard();
      try {
        const responseSave = await metered(api + '/issues/' + fixed.issue, { method: 'PATCH', cache: 'no-store',
          headers: { authorization: 'Bearer ' + writer.token, accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28', 'content-type': 'application/json' }, body: JSON.stringify({ body: desired }) });
        check(responseSave.status === 200, 'ISSUE_WRITE_ACK_UNKNOWN');
        const acknowledgement = await responseSave.json();
        check(acknowledgement.number === fixed.issue && acknowledgement.state === 'open' &&
          acknowledgement.body === desired, 'ISSUE_WRITE_ACK_UNKNOWN');
      } catch {
        // An uncertain effect is never repeated. Attempt only independent
        // bounded reconciliation of the exact proposed bytes and CI subject.
        // Preserve the result for recovery without starting another worker.
        issueSave = { status: 'UNKNOWN', issue: fixed.issue, proposedBody: proposal.desired };
        try {
          const readback = await liveIssue(proposal.desired);
          validateCorrection(readback);
          await recheck(ci, readback.evidence.digest);
          issueSave = { ...issueSave, status: 'EXACT_SAVED_BODY_OBSERVED', body: readback.evidence };
        } catch { /* The original uncertain effect remains outstanding. */ }
        throw new Hold('ISSUE_WRITE_ACK_UNKNOWN');
      }
      phase = 'SAVED_CORRECTION';
      const corrected = await liveIssue(proposal.desired);
      validateCorrection(corrected);
      await recheck(ci, corrected.evidence.digest);
      await recheckPublisher(ci, publisher);
      if (mediated) bindSavedLocalRepair(localRoles, corrected);
      if (foregroundFixture) host.savedFixtureRepair(corrected);
      const correction = { originalIssue: original, proposal, savedReview: closure.savedReview };
      const restart = { companionBytes: evidence.companionBytes, references: evidence.references,
        preparation: evidence.preparation, receiptBytesDigest: candidate.receipt,
        hostReview: closure.hostReview, reviewedAt: closure.reviewedAt };
      const supplied = host.snapshot({ stage: 'repair', fixed, task, candidate, retained, disposition, correction });
      const built = buildSnapshot(exactSnapshot(supplied, corrected, disposition, evidence, correction, restart), ports);
      const descriptor = built.restart;
      check(built.status === 'ADVISORY' && built.action === 'repair' && descriptor?.schema === 'GF_MANUAL_CI_RESTART_V1' &&
        descriptor.issue === fixed.issue && descriptor.branch === fixed.branch && descriptor.head === candidate.head &&
        descriptor.base === fixed.base && same(descriptor.goal, fixed.goal) && descriptor.lineage.id === fixed.lineage &&
        descriptor.receiptBytesDigest === candidate.receipt && descriptor.saved.body === proposal.desired &&
        descriptor.saved.revision === task.revision + 1 && descriptor.run === event.run_id && descriptor.attempt === event.attempt &&
        sameRef(descriptor.closure, disposition.evidence), 'RESTART_NOT_AUTHORIZED');
      phase = 'RESTART_DESCRIPTOR';
      guard();
      restartFile = descriptorFile(descriptor);
      observed.push(advisory.item.retain);
      saved = corrected;
      task = { ...initial, mode: 'resume', head: candidate.head, revision: descriptor.saved.revision,
        body: corrected.evidence, receipt: candidate.receipt,
        restart: { path: restartFile.path, digest: restartFile.digest, key: restartFile.key,
          run: restartFile.run, attempt: restartFile.attempt, amendment: restartFile.amendment } };
      repairs++;
    }
  } catch (error) {
    const reason = phase === 'ISSUE_SAVE' && !(error instanceof Hold) ? 'ISSUE_WRITE_ACK_UNKNOWN' :
      stop?.aborted ? 'OPERATOR_STOP' : deadline?.aborted ? 'PILOT_DEADLINE' :
        error instanceof Hold ? error.message : 'PILOT_EVIDENCE_OR_ACK_UNKNOWN';
    result = { status: green && reason !== 'OPERATOR_STOP' ? 'CI_GREEN_REVIEW_PENDING' : 'HELD', reason, phase };
  }
  return { ...result, repairs, costs, candidate: candidate ?? null, ordinary: ordinary ?? null,
    recommendation: recommendation ?? null, retained: retained ?? null, lastTurn: lastTurn ?? null,
    ...(issueSave && { issueSave }),
    ...(restartFile && { restart: { path: restartFile.path, digest: restartFile.digest, key: restartFile.key } }) };
}
