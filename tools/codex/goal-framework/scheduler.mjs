import { canonicalJson, digest, inspectV3Body, planAlignedTask, validatePath } from './contracts.mjs';
import { handoffContext } from './context.mjs';

export const repository = 'bensmullen/personal-finance-app';
export const maxRecords = 100;
export const positive = (value) => Number.isSafeInteger(value) && value > 0;
export const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const key = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(value);
export const ref = (value) => fields(value, ['id', 'digest']) && key(value.id) && hash(value.digest);
export const requireInput = (condition, code) => { if (!condition) throw new Error(code); };
export const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
export const inventory = (value, predicate, limit = maxRecords) => Array.isArray(value) &&
  value.length <= limit && value.every(predicate);
export const sameRef = (left, right) => ref(left) && ref(right) && left.id === right.id && left.digest === right.digest;

const ageLimit = 60 * 60 * 1000;
const fresh = (at, now) => positive(at) && at <= now && now - at <= ageLimit;
const bounded = (n, limit) => Number.isSafeInteger(n) && n >= 0 && n <= limit;
const distinct = (values) => new Set(values).size === values.length;
const risks = ['simple', 'standard', 'cross-cutting'];
export const reviewGates = Object.freeze(['integration_sha', 'selection_and_shard_receipts', 'plan',
  'traceability', 'engineering', 'financial', 'uat']);

// Gate dispositions and their references are independent reviewer inputs.
export function reviewComplete(gates) {
  return fields(gates, reviewGates) && reviewGates.every((gate) => {
    const record = gates[gate];
    if (!ref(record?.evidence)) return false;
    if (record.status === 'ACCEPTED') return fields(record, ['status', 'evidence']);
    if (record.status !== 'NOT_APPLICABLE') return false;
    if (['engineering', 'financial', 'uat'].includes(gate)) return fields(record, ['status', 'evidence']);
    return ['plan', 'traceability'].includes(gate) && fields(record, ['status', 'evidence', 'applicability']) &&
      fields(record.applicability, ['selected', 'independentlyRequired', 'selectionEvidence']) &&
      record.applicability.selected === false && record.applicability.independentlyRequired === false &&
      ref(record.applicability.selectionEvidence);
  });
}

const branchName = (branch) => typeof branch === 'string' && branch.length <= 200 &&
  /^(codex|agent)\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/.test(branch) &&
  !branch.includes('..') && !branch.split('/').some((part) => part.endsWith('.') || part.endsWith('.lock'));
const taskRef = (value) => fields(value, ['revision', 'body', 'base', 'candidate']) &&
  positive(value.revision) && hash(value.body) && sha(value.base) && (value.candidate === null || sha(value.candidate));
const sameTask = (a, b) => taskRef(a) && taskRef(b) && canonicalJson(a) === canonicalJson(b);
const covered = (pattern, path) => pattern === path || (pattern.endsWith('/**') && path.startsWith(pattern.slice(0, -2)));
const lowerPath = (path) => path.replace(/\/\*\*$/, '').toLowerCase();
const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function scope(value) {
  if (!fields(value, ['paths', 'resources', 'evidence']) || !ref(value.evidence) ||
      !inventory(value.paths, (path) => typeof path === 'string', 128) ||
      !inventory(value.resources, key, 64)) return false;
  try { value.paths.forEach((path) => validatePath(path, { pattern: true })); } catch { return false; }
  return value.paths.length > 0 && distinct(value.paths.map(lowerPath)) &&
    distinct(value.resources.map((resource) => resource.toLowerCase()));
}

function conflict(left, right) {
  return left.paths.some((a) => right.paths.some((b) => overlaps(lowerPath(a), lowerPath(b)))) ||
    left.resources.some((name) => right.resources.some((other) => name.toLowerCase() === other.toLowerCase()));
}

function capacity(value, now) {
  if (!value || !fresh(value.at, now) || !ref(value.evidence) ||
      !inventory(value.writers, (writer) => positive(writer?.issue) && branchName(writer.branch) && scope(writer.scope), 2) ||
      !distinct(value.writers.map((writer) => writer.issue)) || !distinct(value.writers.map((writer) => writer.branch)) ||
      !bounded(value.readers, 2) || !inventory(value.outcomes, (outcome) => positive(outcome?.issue) &&
        taskRef(outcome.current) && sha(outcome.current.candidate) &&
        ['review', 'failure', 'held'].includes(outcome.status) && ref(outcome.evidence), 2) ||
      !distinct(value.outcomes.map((outcome) => outcome.issue))) return null;
  return value;
}

function taskRationale(task) {
  if (!task.coherent) return { sizing: 'split', reason: 'OUTCOME_SCOPE_NOT_COHESIVE' };
  if (!task.independent) return { sizing: 'reuse', reason: 'EXISTING_OUTCOME_COVERS_WORK' };
  if (task.steps.length > 1) return { sizing: 'batch', reason: 'RELATED_APPROVED_STEPS_ONE_OUTCOME' };
  return { sizing: 'retain', reason: 'ONE_INDEPENDENT_OUTCOME' };
}

function checkAuthority(task, now, main, ports) {
  requireInput(task.repository === repository && taskRef(task.current) && sameTask(task.current, task.reviewed) &&
    fresh(task.at, now) && ref(task.issueEvidence) && branchName(task.branch) &&
    risks.includes(task.risk) && bounded(task.priority, 100) && positive(task.queuedAt) && task.queuedAt <= now &&
    typeof task.required === 'boolean' && typeof task.coherent === 'boolean' && typeof task.independent === 'boolean' &&
    inventory(task.steps, ref, 16) && distinct(task.steps.map((step) => step.id)) && task.steps.length > 0 &&
    inventory(task.gates, ref, 32) && distinct(task.gates.map((gate) => gate.id)), 'TASK_AUTHORITY_UNKNOWN_OR_STALE');
  const { goal, approved } = task;
  requireInput(fields(goal, ['issue', 'revision', 'control']) && positive(goal.issue) && positive(goal.revision) && hash(goal.control) &&
    approved?.goal === goal.issue && approved.revision === goal.revision && approved.control === goal.control &&
    ref(approved.decision) && ref(approved.plan) && inventory(approved.decisions, ref, 32) &&
    distinct(approved.decisions.map((decision) => decision.id)), 'GOAL_APPROVAL_UNKNOWN_OR_STALE');
  requireInput(ref(task.v3?.evidence) && task.v3.body === task.current.body && task.v3.branch === task.branch &&
    scope(task.scope) && inventory(task.requiredPaths, (path) => Boolean(validatePath(path)), 128) &&
    task.requiredPaths.length > 0 && task.requiredPaths.every((path) => task.scope.paths.some((pattern) => covered(pattern, path))),
  'V3_SCOPE_OR_OWNERSHIP_UNKNOWN');
  // Optional live material stays outside the snapshot. Missing material relies on
  // the reviewer's explicit references. A supplied source must agree exactly.
  const live = ports?.taskMaterial?.(task.issue);
  if (live) {
    const parsed = inspectV3Body(live.body);
    requireInput(parsed.issueBodyDigest === task.current.body && parsed.branch === task.branch &&
      task.scope.paths.every((path) => parsed.allowedPaths.some((pattern) => covered(pattern, path))), 'V3_MISMATCH');
    if (live.alignment) {
      const { goal: control, approval, task: alignment, authority } = live.alignment;
      requireInput(control.repository === repository && control.goal_issue === goal.issue &&
        alignment.approved_goal_revision === goal.revision && alignment.goal_control_digest === goal.control &&
        planAlignedTask(control, approval, alignment, authority).sizing === taskRationale(task).sizing, 'ALIGNMENT_MISMATCH');
    }
  }
  requireInput(task.current.base === main || task.state === 'closed', 'BASE_CHANGED');
}

function stoppedCheckpoint(task, record, ports) {
  requireInput(ref(record.checkpoint) && ref(record.lineage) &&
    inventory(record.unresolved, ref, 32) && record.unresolved.length > 0 &&
    distinct(record.unresolved.map((entry) => entry.id)) &&
    sameTask(record.current, task.current) && record.clean === true && record.stopped === true &&
    record.receipt === 'closed', 'STOPPED_CHECKPOINT_UNKNOWN');
  const correction = record.correction;
  if (correction !== undefined) {
    requireInput(fields(correction, ['amendment', 'original', 'workspace', 'receipt', 'evidence']) &&
      ref(correction.amendment) && fields(correction.original, ['revision', 'body']) && positive(correction.original.revision) &&
      correction.original.revision + 1 === task.current.revision && hash(correction.original.body) &&
      correction.original.body !== task.current.body && ref(correction.workspace) && ref(correction.receipt) &&
      ref(correction.evidence) && ports?.verifiedCorrection?.(task, record) === true, 'SAVED_CORRECTION_UNVERIFIED');
  }
  const original = correction?.original ?? task.current;
  const live = ports?.checkpointMaterial?.(task.issue);
  if (live) {
    const context = handoffContext(live);
    requireInput(context.task_issue === task.issue && context.goal_issue === task.goal.issue &&
      context.goal_revision === task.goal.revision && context.goal_control_digest === task.goal.control &&
      context.task_revision === original.revision && context.branch === task.branch &&
      context.head_sha === (task.current.candidate ?? task.current.base) &&
      context.issue_body_digest === original.body && sameRef(context.checkpoint, record.checkpoint) &&
      (!correction || sameRef(context.workspace_receipt, correction.workspace)) &&
      context.lineage_id === record.lineage.id &&
      canonicalJson(context.open_gates.map(digest).sort()) === canonicalJson(task.gates.map(digest).sort()) &&
      canonicalJson(context.unresolved_criteria.slice().sort()) === canonicalJson(record.unresolved.map(({ id }) => id).sort()),
    'CHECKPOINT_MISMATCH');
  }
}

function repair(task, ports, reviewedFailure) {
  const record = task.repair;
  if (!record) {
    requireInput(!reviewedFailure, 'REPAIR_RECORD_MISSING');
    if (task.continuation) stoppedCheckpoint(task, task.continuation, ports);
    return null;
  }
  requireInput(key(record.root) && bounded(record.sameRootRepairs, 100) && ref(record.failure), 'REPAIR_EVIDENCE_UNKNOWN');
  requireInput(ref(record.closure), 'REVIEW_CONTRACT_AND_SIBLING_FAILURES');
  requireInput(reviewedFailure, 'REPAIR_REVIEW_REQUIRED');
  requireInput(record.failure.digest === reviewedFailure.digest && sameRef(record.closure, reviewedFailure.closure),
    'REPAIR_FAILURE_OR_CLOSURE_MISMATCH');
  if (record.sameRootRepairs >= 2) return 'REASSESS_SAME_ROOT';
  stoppedCheckpoint(task, record, ports);
  return 'SAME_ISSUE_REPAIR';
}

// Advisory snapshot only. Closed state is scheduling input, never acceptance.
export function schedule(snapshot, ports, reconciliation = null) {
  canonicalJson(snapshot, 512 * 1024);
  requireInput(snapshot.schema === 'GF_SCHEDULER_V1' && snapshot.repository === repository &&
    positive(snapshot.now) && sha(snapshot.main) && inventory(snapshot.tasks, (task) => positive(task?.issue)), 'SNAPSHOT_INVALID');
  const { now, main } = snapshot;
  const groups = Map.groupBy(snapshot.tasks, (task) => task.issue);
  const branches = Map.groupBy(snapshot.tasks, (task) => task.branch);
  const tasks = new Map([...groups].filter(([, rows]) => rows.length === 1).map(([issue, [task]]) => [issue, task]));
  let available;
  try { available = capacity(snapshot.capacity, now); } catch { available = null; }
  // Only current, independently recorded outstanding review slots consume capacity.
  const outcomes = [...(available?.outcomes ?? [])].sort((a, b) => a.issue - b.issue);
  const outcomeIssues = new Set(outcomes.map((outcome) => outcome.issue));
  const held = new Map([...groups].filter(([, rows]) => rows.length > 1).map(([issue]) => [issue, 'AMBIGUOUS_TASK']));
  const dependencies = new Map();
  const repairs = new Map();
  const accepted = new Set();
  for (const [issue, task] of tasks) {
    try {
      requireInput(branches.get(task.branch).length === 1, 'AMBIGUOUS_BRANCH');
      checkAuthority(task, now, main, ports);
      requireInput(inventory(task.dependencies, (item) => positive(item?.issue) && taskRef(item.current), 32) &&
        distinct(task.dependencies.map((item) => item.issue)), 'DEPENDENCY_INVENTORY');
      dependencies.set(issue, [...task.dependencies].sort((a, b) => a.issue - b.issue));
      if (task.state === 'closed') {
        requireInput(sha(task.current.candidate) && task.acceptance?.status === 'ACCEPTED' &&
          sameTask(task.acceptance.current, task.current) && ref(task.acceptance.evidence) &&
          task.gates.length === 0 && reviewComplete(task.acceptance.gates), 'DEPENDENCY_ACCEPTANCE_UNKNOWN');
        accepted.add(issue);
      } else {
        requireInput(task.state === 'open', 'TASK_STATE_UNKNOWN');
        const failure = reconciliation?.failures.get(issue);
        requireInput(!failure || !outcomeIssues.has(issue), 'REVIEWED_FAILURE_SLOT_STILL_OUTSTANDING');
        repairs.set(issue, repair(task, ports, failure));
      }
    } catch (error) {
      const safe = ['AMBIGUOUS_BRANCH', 'TASK_AUTHORITY_UNKNOWN_OR_STALE', 'GOAL_APPROVAL_UNKNOWN_OR_STALE',
        'V3_SCOPE_OR_OWNERSHIP_UNKNOWN', 'V3_MISMATCH', 'ALIGNMENT_MISMATCH', 'BASE_CHANGED', 'DEPENDENCY_INVENTORY',
        'DEPENDENCY_ACCEPTANCE_UNKNOWN', 'TASK_STATE_UNKNOWN', 'REPAIR_EVIDENCE_UNKNOWN',
        'REVIEW_CONTRACT_AND_SIBLING_FAILURES', 'CHECKPOINT_MISMATCH', 'STOPPED_CHECKPOINT_UNKNOWN',
        'REPAIR_RECORD_MISSING', 'REPAIR_REVIEW_REQUIRED', 'REPAIR_FAILURE_OR_CLOSURE_MISMATCH',
        'REVIEWED_FAILURE_SLOT_STILL_OUTSTANDING', 'SAVED_CORRECTION_UNVERIFIED'];
      held.set(issue, safe.includes(error?.message) ? error.message : 'VALIDATION_REFUSED');
    }
  }
  const visited = new Set();
  function checkDependencies(issue, ancestors = new Set()) {
    if (ancestors.has(issue)) { held.set(issue, 'CYCLIC_DEPENDENCY'); return false; }
    if (visited.has(issue) || held.has(issue)) return !held.has(issue);
    ancestors.add(issue);
    for (const dep of dependencies.get(issue) ?? []) {
      if (!tasks.has(dep.issue)) held.set(issue, 'DEPENDENCY_MISSING_OR_AMBIGUOUS');
      else if (!sameTask(dep.current, tasks.get(dep.issue).current)) held.set(issue, 'PREDECESSOR_CHANGED');
      else if (!checkDependencies(dep.issue, ancestors) || !accepted.has(dep.issue)) {
        if (!held.has(issue)) held.set(issue, 'DEPENDENCY_NOT_ACCEPTED');
      }
    }
    ancestors.delete(issue);
    visited.add(issue);
    return !held.has(issue);
  }
  [...tasks.keys()].sort((a, b) => a - b).forEach((issue) => checkDependencies(issue));

  // Longest downstream required chain, then explicit priority, age and issue number.
  const dependents = new Map();
  for (const [issue, deps] of dependencies) {
    if (accepted.has(issue) || ![undefined, 'DEPENDENCY_NOT_ACCEPTED'].includes(held.get(issue))) continue;
    for (const dep of deps) {
      if (!dependents.has(dep.issue)) dependents.set(dep.issue, []);
      dependents.get(dep.issue).push(issue);
    }
  }
  const depths = new Map();
  function requiredDepth(issue) {
    if (!depths.has(issue)) depths.set(issue, Number(tasks.get(issue).required) +
      Math.max(0, ...(dependents.get(issue) ?? []).map(requiredDepth)));
    return depths.get(issue);
  }
  const candidates = [];
  for (const [issue, task] of tasks) {
    if (held.has(issue) || accepted.has(issue) || outcomeIssues.has(issue)) continue;
    const sizing = taskRationale(task);
    const remedy = repairs.get(issue);
    let reason;
    const advisory = ports?.technicalDisposition?.(task);
    if (reconciliation?.issues.has(issue) && !reconciliation.failures.has(issue)) reason = 'CURRENT_OUTCOME_AWAITS_DISPOSITION';
    else if (['TECHNICAL_REVIEW_REQUIRED', 'CONTROLLED_DECISION_REQUIRED', 'ADVISORY_EVIDENCE_HELD'].includes(advisory)) reason = advisory;
    else if (task.gates.length) reason = 'UNRESOLVED_GATES';
    else if (remedy === 'REASSESS_SAME_ROOT' || ['reuse', 'split'].includes(sizing.sizing)) reason = remedy ?? sizing.reason;
    else if (task.current.candidate !== null && !remedy && !task.continuation) reason = 'STOPPED_CHECKPOINT_UNKNOWN';
    else if (!available) reason = 'CAPACITY_UNKNOWN';
    else if (available.writers.some((writer) => writer.issue === issue || writer.branch === task.branch || conflict(task.scope, writer.scope))) reason = 'WRITER_CONFLICT';
    else if (available.writers.length) reason = 'MANUAL_WRITER_OCCUPIED';
    else if (outcomes.length + available.writers.length >= 2) reason = 'REVIEW_BACKLOG';
    else if (outcomes.some((outcome) => {
      const owner = tasks.get(outcome.issue);
      return !owner || !sameTask(outcome.current, owner.current) || !scope(owner.scope) || conflict(task.scope, owner.scope);
    })) reason = 'OUTCOME_SCOPE_CONFLICT_OR_UNKNOWN';
    if (reason) held.set(issue, reason);
    else candidates.push({ task, sizing, remedy });
  }
  const agedPriority = (task) => task.priority + Math.floor((now - task.queuedAt) / 86_400_000);
  candidates.sort((a, b) => Number(Boolean(b.remedy)) - Number(Boolean(a.remedy)) ||
    requiredDepth(b.task.issue) - requiredDepth(a.task.issue) || agedPriority(b.task) - agedPriority(a.task) ||
    a.task.queuedAt - b.task.queuedAt || a.task.issue - b.task.issue);
  const review = outcomes.find((outcome) => (!reconciliation || (!reconciliation.issues.has(outcome.issue) &&
    outcome.status === 'review' && ports?.manualCheckpointReview?.(outcome.issue) === true)) && ['review', 'failure'].includes(outcome.status) &&
    !held.has(outcome.issue) && sameTask(outcome.current, tasks.get(outcome.issue)?.current));
  for (const outcome of outcomes) if (!held.has(outcome.issue) && !sameTask(outcome.current, tasks.get(outcome.issue)?.current)) {
    held.set(outcome.issue, 'OUTCOME_EVIDENCE_STALE_OR_UNKNOWN');
  }
  const best = candidates[0];
  const checkpoint = best?.task.repair ?? best?.task.continuation;
  const next = review ? { action: 'review', issue: review.issue, current: review.current, evidence: review.evidence }
    : best ? { action: best.remedy ? 'repair' : 'prepare', issue: best.task.issue,
      branch: best.task.branch, current: best.task.current, goal: best.task.goal, decision: best.task.approved.decision,
      decisions: best.task.approved.decisions, scope: best.task.scope.evidence, v3: best.task.v3.evidence,
      ...best.sizing, ...(checkpoint ? { checkpoint: checkpoint.checkpoint, lineage: checkpoint.lineage,
        receipt: checkpoint.receipt, unresolved: checkpoint.unresolved, actual_budget: null, telemetry: null,
        ...(checkpoint.correction ? { correction: checkpoint.correction } : {}) } : {}),
      ...(best.remedy ? { closure: best.task.repair.closure, failure: best.task.repair.failure } : {}) }
    : { action: held.size || outcomes.length || !available ? 'hold' : 'quiet' };
  return { schema: 'GF_SCHEDULE_V1', next, held: [...held].sort(([a], [b]) => a - b)
    .map(([issue, reason]) => ({ issue, reason })), capacity: available ? { writers: available.writers.length,
    readers: available.readers, outcomes: outcomes.length } : null };
}
