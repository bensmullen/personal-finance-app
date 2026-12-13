import { canonicalJson } from './contracts.mjs';
import { sha256 } from './authorization.mjs';
import { advisorySubject, checkSavedCorrection, checkStoppedCheckpoint, routeDecision } from './decision-routing.mjs';
import { reviewEvidenceBytes, reviewEvidenceSchema, validateObservation } from './events.mjs';
import { reconcile } from './orchestrator.mjs';
import { fields, hash, inventory, maxRecords, positive, ref, repository, requireInput, reviewComplete, sameRef, sha } from './scheduler.mjs';

const sizeLimit = 512 * 1024;
const restartLimit = 16 * 1024;
const maxAge = 60 * 60 * 1000;
const restartKeyFields = ['repository', 'issue', 'branch', 'head', 'base', 'pr', 'run', 'attempt', 'saved', 'receiptBytesDigest'];
const stableDigest = (value) => sha256(canonicalJson(value, sizeLimit));
const sorted = (map) => [...map].sort(([a], [b]) => a - b);
const taskPlanFields = ['risk', 'required', 'coherent', 'independent', 'priority', 'queuedAt', 'approved', 'steps', 'gates',
  'scopeEvidence', 'resources', 'requiredPaths', 'dependencies', 'acceptance', 'repair', 'evidence'];
const dispositions = {
  HELD: 'ADVISORY_EVIDENCE_HELD', REVIEWER_RESOLVE: 'TECHNICAL_REVIEW_REQUIRED', PM_DECISION_REQUIRED: 'CONTROLLED_DECISION_REQUIRED',
};

function authenticated(ports, boundary, binding) {
  return ports.verify?.(boundary, binding) === true;
}

// Compose existing snapshot rows from one retrieved artifact and independently
// verified references. The regular builder still authenticates each row.
export function projectReviewEvidence({ companionBytes, observation, current, references }, ports) {
  const observationDigest = validateObservation(observation);
  requireInput(typeof companionBytes === 'string' && Buffer.byteLength(companionBytes) <= reviewEvidenceBytes &&
    fields(references, ['companion', 'observation', 'pull']) && Object.values(references).every(ref) &&
    sha256(companionBytes) === references.companion.digest, 'REVIEW_EVIDENCE_DIGEST');
  const companion = JSON.parse(companionBytes);
  requireInput(canonicalJson(companion, reviewEvidenceBytes) === companionBytes && companion.schema === reviewEvidenceSchema &&
    ['PREPARED', 'PARTIAL', 'HELD'].includes(companion.status) && companion.observation?.id === observation.id &&
    companion.observation.digest === observationDigest, 'REVIEW_EVIDENCE_OBSERVATION');
  const { subject, preparation, status, resources: _resources, ...evidence } = companion;
  requireInput(fields(current, ['repository', 'pr', 'head', 'base', 'branch', 'run', 'attempt', 'at', 'preparation']) &&
    current.repository === repository && positive(current.at) && sha(current.preparation) &&
    positive(current.pr) && sha(current.head) && sha(current.base) && positive(current.run) && positive(current.attempt) &&
    typeof current.branch === 'string' && current.branch.length > 0 && preparation === current.preparation &&
    subject?.repository === current.repository && positive(subject.repository_id) && positive(subject.workflow_id) &&
    subject.pr === current.pr && subject.head === current.head &&
    subject.base === current.base && subject.branch === current.branch && subject.run === current.run &&
    subject.attempt === current.attempt && subject.workflow === observation.workflow &&
    subject.pr === observation.pr && subject.head === observation.head && subject.base === observation.base &&
    subject.run === observation.run_id && subject.attempt === observation.attempt, 'REVIEW_EVIDENCE_SUBJECT');
  requireInput(authenticated(ports, 'review_evidence_retrieval', { current, references, observationDigest }), 'REVIEW_EVIDENCE_RETRIEVAL');
  const pr = companion.rechecked === true && status !== 'HELD' ? { number: subject.pr, state: 'open', head: subject.head,
    base: subject.base, branch: subject.branch, run: subject.run, attempt: subject.attempt,
    at: current.at, evidence: references.pull } : null;
  return { pr, attachment: { observation, evidence: references.observation }, status, evidence: references.companion,
    provider: { repositoryId: subject.repository_id, workflowId: subject.workflow_id },
    summary: sha256(canonicalJson({ subject, preparation, status, ...evidence }, reviewEvidenceBytes)) };
}

function subject(row, ports, now) {
  const { issue, revision, at, goal, branchRef } = row;
  requireInput(fields(branchRef, ['branch', 'base', 'candidate', 'evidence']) && sha(branchRef.base) &&
    (branchRef.candidate === null || sha(branchRef.candidate)) && ref(branchRef.evidence) && positive(at) &&
    at <= now && now - at <= 60 * 60 * 1000 && typeof issue.body === 'string', 'SNAPSHOT_REFS_STALE');
  const current = { revision, body: sha256(issue.body), base: branchRef.base, candidate: branchRef.candidate };
  const identity = { repository, issue: issue.number, revision, body: current.body, branch: branchRef.branch,
    head: current.candidate ?? current.base, goal };
  requireInput(authenticated(ports, 'snapshot_current_refs', { identity, at, branchRef }), 'SNAPSHOT_REF_AUTHORITY');
  const parsed = advisorySubject(issue, identity, ports, { allowClosed: true });
  const v3 = { evidence: { id: 'parser-' + parsed.parser_revision, digest: parsed.parser_digest }, body: current.body, branch: parsed.branch };
  return { row, identity, current, parsed, task: { repository, issue: issue.number, branch: parsed.branch, current, at,
    issueEvidence: issue.evidence, state: issue.state, goal, v3 } };
}

function taskAuthority(entry, subjects, ports) {
  const { row: { plan, routes, checkpoint, correction }, identity, current, parsed } = entry;
  requireInput(fields(plan, taskPlanFields) && ref(plan.evidence) && ref(plan.scopeEvidence) &&
    inventory(plan.dependencies, positive, 32) && new Set(plan.dependencies).size === plan.dependencies.length &&
    inventory(routes, (routing) => routing && typeof routing.root === 'string', 16) &&
    new Set(routes.map(({ root }) => root)).size === routes.length, 'SNAPSHOT_PLAN_OR_ROUTES');
  const dependencies = plan.dependencies.map((issue) => {
    requireInput(subjects.has(issue), 'SNAPSHOT_DEPENDENCY_UNKNOWN');
    return { issue, current: subjects.get(issue).current };
  });
  const scope = { paths: parsed.allowedPaths, resources: plan.resources, evidence: plan.scopeEvidence };
  requireInput(authenticated(ports, 'snapshot_task_plan', { identity, scope, dependencies, plan, routeRoots: routes.map(({ root }) => root).sort() }),
    'SNAPSHOT_PLAN_AUTHORITY');
  const results = routes.slice().sort((a, b) => a.root < b.root ? -1 : 1).map((routing) =>
    routeDecision({ ...routing, issue: entry.row.issue, current: identity }, ports));
  const { risk, required, coherent, independent, priority, queuedAt, approved, steps, gates, requiredPaths } = plan;
  const task = { ...entry.task, reviewed: current, risk, required, coherent, independent, priority, queuedAt, approved,
    steps, gates, scope, requiredPaths, dependencies };
  if (entry.task.state === 'closed' && plan.acceptance !== null) {
    requireInput(plan.acceptance?.status === 'ACCEPTED' && ref(plan.acceptance.evidence) && reviewComplete(plan.acceptance.gates) &&
      current.candidate !== null && authenticated(ports, 'snapshot_dependency_acceptance', { identity, current, acceptance: plan.acceptance }),
    'SNAPSHOT_CLOSED_ACCEPTANCE_UNKNOWN');
    task.acceptance = { ...plan.acceptance, current };
  }
  let ciCorrection;
  if (checkpoint !== null) {
    const corrected = correction == null ? null : checkSavedCorrection(correction, checkpoint, entry, ports);
    const context = corrected?.context ?? checkStoppedCheckpoint(checkpoint, identity, ports);
    requireInput(current.candidate !== null && canonicalJson(context.open_gates.map(stableDigest).sort()) ===
      canonicalJson(gates.map(stableDigest).sort()), 'SNAPSHOT_CHECKPOINT_GATES');
    const stopped = { current, checkpoint: context.checkpoint, lineage: { id: context.lineage_id, digest: stableDigest(context) },
      unresolved: context.unresolved_criteria.map((id) => ({ id, digest: stableDigest({ id, checkpoint: context.checkpoint }) })),
      clean: true, stopped: true, receipt: 'closed', ...(corrected ? { correction: corrected.link } : {}) };
    if (plan.repair === null) task.continuation = stopped;
    else task.repair = { ...stopped, ...Object.fromEntries(['root', 'sameRootRepairs', 'failure', 'closure'].map((name) => [name, plan.repair[name]])) };
    if (corrected?.ci) ciCorrection = { ci: corrected.ci, context };
  } else requireInput(plan.repair === null && correction == null, 'SNAPSHOT_REPAIR_WITHOUT_STOPPED_RECEIPT');
  return { task, results, ciCorrection };
}

function restartMaterial(entry, planned, pull, observations, now, ports) {
  const { ci, context } = planned.ciCorrection;
  const { row: { restart, pr, checkpoint }, identity } = entry;
  requireInput(fields(restart, ['companionBytes', 'references', 'preparation', 'receiptBytesDigest', 'hostReview', 'reviewedAt']) &&
    hash(restart.receiptBytesDigest) && ref(restart.hostReview) &&
    entry.parsed.parser_revision === ci.base &&
    positive(restart.reviewedAt) && restart.reviewedAt <= now && now - restart.reviewedAt < maxAge &&
    pull && pull.pr === ci.pr && pull.base === ci.base && pull.run === ci.run && pull.attempt === ci.attempt &&
    sameRef(restart.references?.companion, ci.companion) && sameRef(restart.references?.pull, pr.evidence), 'CI_RESTART_SUBJECT');
  const sources = observations.filter(({ observation, evidence }) =>
    observation?.id === ci.failure.id && sameRef(evidence, restart.references.observation));
  requireInput(sources.length === 1, 'CI_RESTART_OBSERVATION');
  const [{ observation }] = sources;
  const projected = projectReviewEvidence({ companionBytes: restart.companionBytes, observation,
    current: { repository, pr: pull.pr, head: pull.head, base: pull.base, branch: pull.branch,
      run: pull.run, attempt: pull.attempt, at: pull.at, preparation: restart.preparation },
    references: restart.references }, ports);
  requireInput(projected.pr && canonicalJson(projected.pr) === canonicalJson(pr) &&
    projected.provider.repositoryId === ci.repositoryId && projected.provider.workflowId === ci.workflowId &&
    observation.classification === 'REVIEW_FAILURE' && validateObservation(observation) === ci.failure.digest,
  'CI_RESTART_OBSERVATION');
  requireInput(authenticated(ports, 'snapshot_ci_restart_failure_closure', { identity, ci, checkpoint: context.checkpoint,
    amendment: planned.task.repair.correction.amendment, companionStatus: projected.status, companionSummary: projected.summary,
    reviewedAt: restart.reviewedAt }), 'CI_RESTART_FAILURE_CLOSURE');
  const host = { identity, original: planned.task.repair.correction.original, checkpoint: context.checkpoint,
    lineage: planned.task.repair.lineage, receipt: checkpoint.receipt.evidence, workspace: context.workspace_receipt,
    published: checkpoint.published, ci, receiptBytesDigest: restart.receiptBytesDigest, reviewedAt: restart.reviewedAt,
    evidence: restart.hostReview };
  requireInput(authenticated(ports, 'snapshot_ci_restart_host_receipt', host), 'CI_RESTART_HOST_RECEIPT');
  return { ci, host, pr, sourceConclusion: observation.source.conclusion };
}

function restartDescriptor(task, material, capacity, now) {
  const { ci, host, pr, sourceConclusion } = material;
  const { repair, current } = task;
  const expiresAt = Math.min(task.at, pr.at, host.reviewedAt, capacity.at) + maxAge;
  if (expiresAt <= now) return null;
  const subject = { repository, issue: task.issue, goal: task.goal, branch: task.branch, head: current.candidate, base: current.base,
    pr: ci.pr, repositoryId: ci.repositoryId, workflowId: ci.workflowId, run: ci.run, attempt: ci.attempt, sourceConclusion,
    failure: ci.failure, closure: ci.closure, original: repair.correction.original, saved: { revision: current.revision, body: current.body },
    scopeDigest: stableDigest(task.scope.paths), parser: task.v3.evidence, checkpoint: repair.checkpoint, lineage: repair.lineage,
    receiptBytesDigest: host.receiptBytesDigest };
  const payload = { schema: 'GF_MANUAL_CI_RESTART_V1', key: stableDigest(Object.fromEntries(
    restartKeyFields.map((name) => [name, subject[name]]))),
    ...subject, companion: ci.companion, amendment: repair.correction.amendment, receipt: host.receipt,
    workspace: host.workspace, published: host.published, savedReview: repair.correction.evidence,
    capacity: capacity.evidence, hostReview: host.evidence, reviewedAt: host.reviewedAt, capacityAt: capacity.at,
    issuedAt: now, expiresAt };
  const descriptor = { ...payload, digest: sha256(canonicalJson(payload, restartLimit)) };
  canonicalJson(descriptor, restartLimit);
  return descriptor;
}

function currentPull(entry, ports) {
  const { row: { pr }, task } = entry;
  if (pr === null) return null;
  requireInput(fields(pr, ['number', 'state', 'head', 'base', 'branch', 'run', 'attempt', 'at', 'evidence']) &&
    positive(pr.number) && pr.state === 'open' && pr.head === task.current.candidate && pr.base === task.current.base &&
    pr.branch === task.branch && sha(pr.head) && ref(pr.evidence) &&
    (pr.run === null && pr.attempt === null || positive(pr.run) && positive(pr.attempt)) &&
    authenticated(ports, 'snapshot_current_pull_attempt', { identity: entry.identity, pr }), 'SNAPSHOT_PULL_STALE');
  return { repository, issue: task.issue, pr: pr.number, state: pr.state, branch: pr.branch, head: pr.head,
    base: pr.base, run: pr.run, attempt: pr.attempt, at: pr.at, evidence: pr.evidence };
}

function capacityFrom(capacity, subjects, main, now, ports) {
  if (capacity === null) return null;
  if (!ref(capacity?.evidence) || !inventory(capacity.outcomes, (entry) => positive(entry?.issue) &&
    subjects.has(entry.issue) && ref(entry.evidence), 2)) return null;
  const outcomes = capacity.outcomes.map((entry) => {
    const current = subjects.get(entry.issue).current;
    return { issue: entry.issue, status: entry.status, evidence: entry.evidence, current };
  });
  const result = { at: capacity.at, evidence: capacity.evidence, writers: capacity.writers, readers: capacity.readers, outcomes };
  return authenticated(ports, 'snapshot_manual_capacity', { main, now, capacity: result }) ? result : null;
}

// All provider and local observations are already collected. This builder has
// no fetch, process launch, issue edit, or continuation effect.
export function buildSnapshot(input, ports) {
  try {
    canonicalJson(input, sizeLimit);
    const { now, main, issues, capacity, observations, reviews, retained, previous, usage, restartKeys = [] } = input;
    requireInput(positive(now) && fields(main, ['sha', 'evidence']) && sha(main.sha) && ref(main.evidence) &&
      authenticated(ports, 'snapshot_current_main', { main, now }) && inventory(issues, (row) => positive(row?.issue?.number)) &&
      inventory(observations, (row) => row && ref(row.evidence)) && inventory(reviews, (row) => positive(row?.pr)) &&
      inventory(retained, (row) => typeof row?.id === 'string') && (previous === null || hash(previous)), 'SNAPSHOT_INPUT_OR_MAIN');
    requireInput(inventory(restartKeys, hash) && new Set(restartKeys).size === restartKeys.length &&
      (restartKeys.length === 0 || authenticated(ports, 'snapshot_retained_restart_keys', restartKeys)), 'SNAPSHOT_RESTART_WINDOW');
    const subjects = new Map();
    const incomplete = new Map();
    const groups = Map.groupBy(issues, ({ issue }) => issue.number);
    for (const [number, rows] of sorted(groups)) {
      if (rows.length > 1) { incomplete.set(number, 'SNAPSHOT_AMBIGUOUS_ISSUE'); continue; }
      try { subjects.set(number, subject(rows[0], ports, now)); }
      catch { incomplete.set(number, 'SNAPSHOT_CURRENT_SUBJECT_UNVERIFIED'); }
    }
    const tasks = [];
    const technical = new Map();
    const advisories = [];
    const current = [];
    const restart = new Map();
    for (const [number, entry] of subjects) {
      let task = entry.task;
      try {
        const pull = currentPull(entry, ports);
        if (pull) current.push(pull);
        const planned = taskAuthority(entry, subjects, ports);
        if (planned.ciCorrection) restart.set(number, restartMaterial(entry, planned, pull, observations, now, ports));
        task = planned.task;
        const result = planned.results.find(({ status }) => status === 'HELD') ??
          planned.results.find(({ status }) => status === 'PM_DECISION_REQUIRED') ??
          planned.results.find(({ status }) => status === 'REVIEWER_RESOLVE');
        for (const disposition of planned.results) advisories.push({ issue: number, ...disposition });
        if (result) technical.set(number, dispositions[result.status]);
      } catch { incomplete.set(number, 'SNAPSHOT_PLAN_PULL_OR_CHECKPOINT_UNVERIFIED'); }
      tasks.push(task);
    }
    const snapshot = { schema: 'GF_SCHEDULER_V1', repository, now, main: main.sha, tasks,
      capacity: capacityFrom(capacity, subjects, main, now, ports) };
    const attachments = observations.map(({ observation, evidence }) => {
      try {
        const digest = validateObservation(observation);
        requireInput(authenticated(ports, 'snapshot_observer_artifact', { id: observation.id, digest, evidence }), 'SNAPSHOT_OBSERVER_UNVERIFIED');
        return { observation, digest, evidence };
      } catch { return { observation: { pr: observation?.pr ?? null }, digest: null, evidence }; }
    });
    const reviewer = reviews.filter((entry) => ref(entry.evidence) && authenticated(ports, 'snapshot_ci_reviewer_disposition', entry));
    requireInput(retained.length === 0 || authenticated(ports, 'snapshot_retained_observations', retained), 'SNAPSHOT_RETAINED_UNVERIFIED');
    requireInput(advisories.length <= maxRecords, 'SNAPSHOT_ADVISORY_LIMIT');
    const inputToReconcile = { schema: 'GF_RECONCILE_V1', repository, current, snapshot, observations: attachments,
      reviews: reviewer, retained, previous: null };
    const reviewableCheckpoints = new Set(tasks.filter((task) => task.continuation).map(({ issue }) => issue));
    const result = reconcile(inputToReconcile, { technicalDisposition: (task) => technical.get(task.issue),
      // This scheduler call consumes the same records validated above in this build.
      verifiedCorrection: (task, record) => tasks.includes(task) && record === (task.repair ?? task.continuation),
      manualCheckpointReview: (issue) => reviewableCheckpoints.has(issue) });
    const observedUsage = ref(usage) && authenticated(ports, 'snapshot_usage', { now, usage }) ? usage : null;
    const held = new Map(result.held.map((entry) => [entry.issue, entry.reason]));
    for (const [issue, reason] of incomplete) held.set(issue, reason);
    const state = { snapshot, reconciliation: { ...result, held: sorted(held).map(([issue, reason]) => ({ issue, reason })) },
      advisories, usage: observedUsage };
    const selected = result.next.action === 'repair' ? restart.get(result.next.issue) : null;
    const selectedTask = selected && tasks.find(({ issue }) => issue === result.next.issue);
    const descriptor = selectedTask && restartDescriptor(selectedTask, selected, snapshot.capacity, now);
    const summary = stableDigest({ tasks: tasks.map(({ issue, current: pin }) => ({ issue, pin })),
      reconciliation: { ...state.reconciliation, superseded: 0 }, advisories, usage: observedUsage,
      ...(descriptor ? { restart: descriptor.key } : {}) });
    const next = result.next.action === 'quiet' && held.size ? { action: 'hold' } : result.next;
    const action = summary === previous || descriptor && restartKeys.includes(descriptor.key) ? 'quiet' : next.action;
    const windowFull = descriptor && action !== 'quiet' && restartKeys.length === maxRecords;
    if (windowFull) return { status: 'HELD', authority: 'NOT_AUTHORIZATION', reason: 'SNAPSHOT_RESTART_WINDOW_FULL',
      text: 'Review the retained restart keys before issuing another recommendation.' };
    const matches = advisories.filter(({ status }) => status !== 'WORKER_CONTINUE');
    const text = action === 'quiet' ? 'No change in the current recommendations.' :
      action === 'hold' && matches.length ? 'Review the affected contract or controlled decision in the advisory records.' :
      action === 'hold' && result.next.action === 'quiet' ? 'Resolve the missing or stale evidence.' : result.text;
    const output = { status: 'ADVISORY', authority: 'NOT_AUTHORIZATION', summary, action, next, text, ...state,
      ...(descriptor && action === 'repair' ? { restart: descriptor } : {}) };
    canonicalJson(output, sizeLimit);
    return output;
  } catch {
    return { status: 'HELD', authority: 'NOT_AUTHORIZATION', reason: 'SNAPSHOT_INPUT_BOUND_OR_AUTHORITY',
      text: 'Review the current evidence and bounds before using a scheduler recommendation.' };
  }
}
