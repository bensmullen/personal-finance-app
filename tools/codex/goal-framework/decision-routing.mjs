import { canonicalJson, digest, inspectV3Body, validatePath } from './contracts.mjs';
import { levelOneBody, sha256 } from './authorization.mjs';
import { handoffContext } from './context.mjs';
import { resourceAttest } from './resources.mjs';
import { fields, hash, inventory, key, positive, ref, repository, requireInput, sameRef, sha } from './scheduler.mjs';

export const decisionInvariants = Object.freeze(['economic_tax_legal', 'product_meaning', 'source_permission_trust',
  'controlled_public_contract', 'delivery_release_uat', 'budget_dependency_merge_activation']);
const technicalInvariants = ['source_owner', 'observable_contract', 'resource_order', 'verification', 'replay', 'negative_guarantees'];
const recordKinds = ['worker', 'reviewer', 'pm'];
const boundedText = (value) => typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 512;
const referenceList = (value) => inventory(value, ref, 16) && value.length > 0 && new Set(value.map(({ id }) => id)).size === value.length;
export const covers = (pattern, path) => path === pattern || (pattern.endsWith('/**') && path.startsWith(pattern.slice(0, -2)));

export function advisorySubject(issue, current, ports, { allowClosed = false } = {}) {
  requireInput(issue?.repository === repository && positive(issue.number) && issue.kind === 'issue' &&
    (issue.state === 'open' || allowClosed && issue.state === 'closed') &&
    ref(issue.evidence) && fields(current, ['repository', 'issue', 'revision', 'body', 'branch', 'head', 'goal']) &&
    current.repository === repository && current.issue === issue.number && positive(current.revision) && hash(current.body) &&
    sha(current.head) && fields(current.goal, ['issue', 'revision', 'control']) && positive(current.goal.issue) &&
    positive(current.goal.revision) && hash(current.goal.control), 'ADVISORY_SUBJECT');
  const offline = inspectV3Body(issue.body);
  const parsed = ports.parseSaved(issue);
  const { parser_digest, parser_revision, inline_identity, ...v3 } = parsed;
  requireInput(hash(parser_digest) && sha(parser_revision) && canonicalJson(v3) === canonicalJson(offline) &&
    offline.issueBodyDigest === current.body && offline.branch === current.branch, 'ADVISORY_STALE_OR_PARSER_MISMATCH');
  resourceAttest(ports.verify, 'advisory_live_subject', { current, state: issue.state, issue: issue.evidence, parser_digest, parser_revision });
  return parsed;
}

export function decisionRecordId(current, root, kind) {
  requireInput(key(root) && recordKinds.includes(kind), 'DECISION_IDENTITY');
  return 'gf07-' + digest({ current, root, kind });
}

export function checkStoppedCheckpoint(checkpoint, current, ports) {
  requireInput(fields(checkpoint, ['context', 'receipt', 'published', 'evidence']) && ref(checkpoint.evidence) &&
    fields(checkpoint.receipt, ['status', 'clean', 'stopped', 'owner', 'head', 'evidence']) && checkpoint.receipt.status === 'closed' &&
    checkpoint.receipt.clean === true && checkpoint.receipt.stopped === true && key(checkpoint.receipt.owner) &&
    checkpoint.receipt.head === current.head && ref(checkpoint.receipt.evidence) && ref(checkpoint.published), 'CORRECTION_STOPPED_RECEIPT_REQUIRED');
  const context = handoffContext({ ...checkpoint.context, verify: ports.verify,
    loadLive: () => ({ current: checkpoint.context.current, receipt: checkpoint.context.receipt }) });
  requireInput(context.repository === current.repository && context.task_issue === current.issue && context.task_revision === current.revision &&
    context.goal_issue === current.goal.issue && context.goal_revision === current.goal.revision &&
    context.goal_control_digest === current.goal.control && context.branch === current.branch && context.head_sha === current.head &&
    context.issue_body_digest === current.body && checkpoint.context.receipt.receipt_owner === checkpoint.receipt.owner,
  'CORRECTION_CHECKPOINT_STALE_OR_FOREIGN');
  resourceAttest(ports.verify, 'advisory_stopped_published_checkpoint', { current, context: context.checkpoint,
    receipt: checkpoint.receipt, published: checkpoint.published, evidence: checkpoint.evidence });
  return context;
}

function reviseAcceptance(body, paths, append) {
  const start = /\r?\nACCEPTANCE:\r?\n/.exec(body);
  requireInput(start, 'CORRECTION_ACCEPTANCE_BOUND');
  const tail = body.slice(start.index + start[0].length);
  const stop = /^(?:[A-Z][A-Z0-9_]*:[ \t]*\r?$|[ \t]*(?:<!--|#{1,6}[ \t]))/m.exec(tail);
  const acceptance = tail.slice(0, stop?.index ?? tail.length).trimEnd().replaceAll('\r\n', '\n');
  requireInput(Buffer.byteLength(acceptance) <= 16 * 1024, 'CORRECTION_ACCEPTANCE_BOUND');
  return levelOneBody(body, { paths, acceptance: append === undefined ? acceptance : acceptance + '\n\n' + append });
}

export function scopeOnlyBody(body, paths) {
  const next = reviseAcceptance(body, paths);
  requireInput(next.slice(next.indexOf('\nOBJECTIVE:')) === body.slice(body.indexOf('\nOBJECTIVE:')),
    'CORRECTION_ORIGINAL_CRITERIA_CHANGED');
  return next;
}

export function ciRepairBody(body, paths, criteria) {
  requireInput(inventory(criteria, boundedText, 16) && criteria.length > 0 &&
    new Set(criteria).size === criteria.length && criteria.every((line) => line === line.trim() && !/[\r\n\0]/.test(line)),
  'CI_REPAIR_CRITERIA');
  return reviseAcceptance(body, paths, criteria.map((line) => '- Reviewed CI repair: ' + line).join('\n'));
}

export function validCIBinding(ci) {
  return fields(ci, ['pr', 'base', 'run', 'attempt', 'repositoryId', 'workflowId', 'failure', 'closure', 'companion']) &&
    [ci.pr, ci.run, ci.attempt, ci.repositoryId, ci.workflowId].every(positive) && sha(ci.base) &&
    ref(ci.failure) && hash(ci.failure.id) && ref(ci.closure) && ref(ci.companion);
}

export function materializeAmendment(body, proposal) {
  requireInput(proposal?.status === 'AMENDMENT_PROPOSED' && sha256(body) === proposal.expected, 'CORRECTION_STALE_BODY');
  const next = proposal.ci === undefined ? scopeOnlyBody(body, proposal.paths) :
    ciRepairBody(body, proposal.paths, proposal.criteria);
  requireInput(sha256(next) === proposal.desired, 'CORRECTION_PROPOSAL_CHANGED');
  return next;
}

export function checkSavedCorrection(correction, checkpoint, entry, ports) {
  const { identity, parsed, row: { issue, plan } } = entry;
  requireInput(fields(correction, ['originalIssue', 'proposal', 'savedReview']) && ref(correction.savedReview),
    'CORRECTION_SAVED_REVIEW_REQUIRED');
  const { originalIssue, proposal, savedReview } = correction;
  const { status, authority, id, next: _next, ...binding } = proposal;
  const { current: original, expected, desired, paths, reviewed, root, count, history, gateDispositions, ci } = binding;
  const prior = advisorySubject(originalIssue, original, ports);
  const amendmentDigest = digest(binding);
  requireInput(issue.state === 'open' && status === 'AMENDMENT_PROPOSED' && id === 'gf07-' + amendmentDigest && authority === 'NOT_AUTHORIZATION' &&
    ref(reviewed) && ref(history) && key(root) && [0, 1].includes(count) && expected === original.body &&
    expected !== desired && desired === identity.body && original.revision + 1 === identity.revision &&
    canonicalJson({ ...original, revision: identity.revision, body: identity.body }) === canonicalJson(identity) &&
    prior.parser_revision === parsed.parser_revision && prior.parser_digest === parsed.parser_digest &&
    prior.dependencyPolicy === parsed.dependencyPolicy && prior.taskKind === parsed.taskKind &&
    canonicalJson(paths) === canonicalJson(parsed.allowedPaths) &&
    canonicalJson(paths.slice(0, prior.allowedPaths.length)) === canonicalJson(prior.allowedPaths) &&
    (ci !== undefined || paths.length > prior.allowedPaths.length) && materializeAmendment(originalIssue.body, proposal) === issue.body,
  'CORRECTION_SAVED_IDENTITY_OR_BODY');
  const context = checkStoppedCheckpoint(checkpoint, original, ports);
  requireInput(sameRef(context.checkpoint, binding.checkpoint) &&
    canonicalJson(context.unresolved_criteria) === canonicalJson(binding.acceptance) &&
    canonicalJson(context.settled_decisions) === canonicalJson(binding.settled) &&
    context.settled_decisions.every(({ id, digest }) => plan.approved.decisions.some((decision) => sameRef({ id, digest }, decision))) &&
    inventory(gateDispositions, (item) => item.status === 'retain' && ref(item.gate) && ref(item.evidence), 64) &&
    canonicalJson(context.open_gates.map(digest).sort()) === canonicalJson(gateDispositions.map(({ gate }) => digest(gate)).sort()) &&
    (plan.repair === null || plan.repair.root === root), 'CORRECTION_CHECKPOINT_OR_CRITERIA_CHANGED');
  if (ci !== undefined) {
    requireInput(validCIBinding(ci) && ci.base === entry.current.base && plan.repair?.root === root &&
      plan.repair.sameRootRepairs === count && sameRef(ci.failure, plan.repair.failure) && sameRef(ci.closure, plan.repair.closure) &&
      context.open_gates.length === 0, 'CI_REPAIR_CHECKPOINT_OR_CLOSURE');
  }
  resourceAttest(ports.verify, ci === undefined ? 'closed_turn_level_one_review' : 'closed_turn_ci_repair_review', binding);
  const amendment = { id, digest: amendmentDigest };
  resourceAttest(ports.verify, 'snapshot_saved_level_one_correction', { identity, savedIssue: issue.evidence, amendment,
    checkpoint: context.checkpoint, lineage: context.lineage_id, workspace: context.workspace_receipt,
    receipt: checkpoint.receipt, published: checkpoint.published, repair: plan.repair, savedReview });
  return { context, ci, link: { amendment, original: { revision: original.revision, body: original.body },
    workspace: context.workspace_receipt, receipt: checkpoint.receipt.evidence, evidence: savedReview } };
}

function inspectRecord(record, kind, current, root, taskKind) {
  requireInput(fields(record, ['id', 'kind', 'root', 'current', 'evidence', 'detail']) && record.kind === kind &&
    record.id === decisionRecordId(current, root, kind) && record.root === root &&
    canonicalJson(record.current) === canonicalJson(current) && ref(record.evidence), 'DECISION_STALE_OR_INVALID');
  const { detail } = record;
  if (kind === 'worker') {
    requireInput(fields(detail, ['summary', 'claims', 'calls', 'alternatives', 'paths', 'tests', 'residual', 'checkpoint']) &&
      boundedText(detail.summary) && ['technical', 'contract', 'controlled', 'unknown'].includes(detail.claims) &&
      referenceList(detail.calls) && referenceList(detail.alternatives) && referenceList(detail.tests) &&
      inventory(detail.paths, (path) => Boolean(validatePath(path, { pattern: true, taskKind })), 128) && detail.paths.length > 0 &&
      (detail.residual === null || boundedText(detail.residual)) && (detail.checkpoint === null || ref(detail.checkpoint)), 'WORKER_BLOCKER_SHAPE');
  } else if (kind === 'reviewer') {
    requireInput(fields(detail, ['finding', 'controlled', 'technical', 'owners', 'paths', 'authority', 'options']) &&
      ['compatible', 'contradiction', 'missing_path', 'shared_ambiguity', 'missing_evidence', 'operator_ambiguity', 'irreconcilable']
        .includes(detail.finding) && fields(detail.controlled, decisionInvariants) && fields(detail.technical, technicalInvariants) &&
      [...Object.values(detail.controlled), ...Object.values(detail.technical)].every((value) =>
        ['preserved', 'changed', 'unknown'].includes(value)) && referenceList(detail.owners) && referenceList(detail.authority) &&
      inventory(detail.paths, (path) => Boolean(validatePath(path, { pattern: true, taskKind })), 128) && detail.paths.length > 0 &&
      inventory(detail.options, boundedText, 4), 'REVIEWER_DISPOSITION_SHAPE');
  } else {
    requireInput(fields(detail, ['review', 'decision', 'selected']) && ref(detail.review) && ref(detail.decision) &&
      boundedText(detail.selected), 'PM_DECISION_SHAPE');
  }
  if (detail.paths) requireInput(new Set(detail.paths.map((path) => path.toLowerCase())).size === detail.paths.length, 'DECISION_PATH_CONFLICT');
}

// The caller retains the small reference window. IDs bind the current exact V3
// and reviewed head. A changed record under an existing ID requires review of
// the conflict instead of replacing the previous observation.
export function routeDecision({ issue, current, root, records, retained = [], reviewBudget = null }, ports) {
  const held = (reason) => ({ status: 'HELD', reason, ...(key(root) ? { root } : {}), records: [] });
  try {
    canonicalJson({ current, root, records, retained, reviewBudget }, 96 * 1024);
    const v3 = advisorySubject(issue, current, ports);
    requireInput(key(root) && inventory(records, (record) => recordKinds.includes(record?.kind), 12) &&
      inventory(retained, (record) => ref(record) && /^gf07-[a-f0-9]{64}$/.test(record.id), 100), 'DECISION_INVENTORY');
    const previous = new Map();
    for (const item of retained) {
      requireInput(!previous.has(item.id) || previous.get(item.id) === item.digest, 'DECISION_REPLAY_CONFLICT');
      previous.set(item.id, item.digest);
    }
    const unique = new Map();
    for (const record of records) {
      inspectRecord(record, record.kind, current, root, v3.taskKind);
      const checksum = digest(record);
      requireInput(!previous.has(record.id) || previous.get(record.id) === checksum, 'DECISION_REPLAY_CONFLICT');
      previous.set(record.id, checksum);
      unique.set(record.kind, record);
    }
    requireInput(recordKinds.every((kind) => unique.has(kind) || !previous.has(decisionRecordId(current, root, kind))),
      'DECISION_RETAINED_RECORD_MISSING');
    const references = recordKinds.filter((kind) => unique.has(kind)).map((kind) => {
      const { id } = unique.get(kind);
      return { id, digest: previous.get(id) };
    });
    const worker = unique.get('worker');
    const review = unique.get('reviewer');
    const pm = unique.get('pm');
    const result = (status, reason, extra = {}) => ({ status, reason, root, current, records: references, ...extra });
    const request = () => {
      requireInput(reviewBudget === null || ref(reviewBudget), 'REVIEW_BUDGET_REFERENCE');
      if (reviewBudget) resourceAttest(ports.verify, 'advisory_review_budget', { current, root, reviewBudget });
      return { subject: current, root, claim: references.find(({ id }) => id === worker.id),
        checkpoint: worker.detail.checkpoint, summary: worker.detail.summary, calls: worker.detail.calls,
        alternatives: worker.detail.alternatives, paths: worker.detail.paths, tests: worker.detail.tests,
        residual: worker.detail.residual, scope: 'affected-contract-and-siblings', budget: reviewBudget, modelCalls: 0 };
    };
    const stopped = () => {
      requireInput(worker?.detail.checkpoint, 'STOPPED_BLOCKER_REQUIRED');
      resourceAttest(ports.verify, 'technical_blocker_stopped_checkpoint', { current, root, checkpoint: worker.detail.checkpoint });
    };
    if (!review) {
      requireInput(!pm && worker, 'INDEPENDENT_EVIDENCE_MISSING');
      stopped();
      return result('HELD', 'INDEPENDENT_EVIDENCE_MISSING', { reviewRequest: request() });
    }
    resourceAttest(ports.verify, 'independent_technical_disposition', review);
    const { finding, controlled, technical, paths, options } = review.detail;
    const changed = decisionInvariants.filter((name) => controlled[name] === 'changed');
    const unknown = Object.values(controlled).includes('unknown');
    const outside = paths.some((path) => !v3.allowedPaths.some((pattern) => covers(pattern, path)));
    if (finding === 'operator_ambiguity' || unknown) {
      requireInput(!pm, 'PM_DECISION_UNBOUND');
      return result('HELD', finding === 'operator_ambiguity' ? 'OPERATOR_OWNERSHIP_OR_SAFETY' : 'CONTROLLED_EVIDENCE_UNKNOWN');
    }
    if (changed.length || finding === 'irreconcilable') {
      requireInput(finding !== 'compatible', 'CONTRADICTORY_CONTROLLED_EVIDENCE');
      requireInput(options.length >= 2, 'CONTROLLED_DECISION_OPTIONS_MISSING');
      if (pm) {
        const reviewRef = references.find(({ id }) => id === review.id);
        requireInput(pm.detail.review.id === reviewRef.id && pm.detail.review.digest === reviewRef.digest &&
          options.includes(pm.detail.selected), 'PM_DECISION_UNBOUND');
        resourceAttest(ports.verify, 'controlled_pm_decision', pm);
      }
      return result('PM_DECISION_REQUIRED', 'CONTROLLED_COMMITMENT', { changed, options,
        decision: pm?.detail.decision ?? null });
    }
    requireInput(!pm, 'PM_DECISION_UNBOUND');
    if (finding === 'compatible') {
      requireInput(!outside && Object.values(technical).every((value) => value === 'preserved'), 'CONTRADICTORY_TECHNICAL_EVIDENCE');
      requireInput(!worker?.detail.checkpoint && (!worker || worker.detail.paths.every((path) => paths.includes(path))),
        'WORKER_CHANGE_OR_CHECKPOINT_MISMATCH');
      return result('WORKER_CONTINUE', 'IN_GRANT_EQUIVALENT_TECHNICAL_CHOICE');
    }
    requireInput(finding !== 'missing_path' || outside, 'CONTRADICTORY_PATH_EVIDENCE');
    stopped();
    return result('REVIEWER_RESOLVE', finding.toUpperCase(), { checkpoint: worker.detail.checkpoint,
      paths: paths.slice().sort(), review: review.evidence,
      ...(finding === 'missing_evidence' ? { reviewRequest: request() } : {}) });
  } catch (error) {
    const reason = error?.message;
    return held(/^[A-Z][A-Z_]+$/.test(reason) ? reason : 'DECISION_AUTHORITY_OR_INPUT_REFUSED');
  }
}
