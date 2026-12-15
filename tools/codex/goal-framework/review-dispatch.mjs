import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isCliEntrypoint } from './cli-entrypoint.mjs';
import { parserPythonOptions, pinnedV3Parser, sha256 } from './authorization.mjs';
import { canonicalJson, digest } from './contracts.mjs';
import { reviewIntake } from './review-intake.mjs';
import { fields, hash, inventory, key, maxRecords, positive, ref, repository, reviewGates, sameRef, sha } from './scheduler.mjs';
import { buildSnapshot } from './snapshot-builder.mjs';

const snapshotBytes = 512 * 1024;
const inputBytes = 1024 * 1024;
const outputBytes = 16 * 1024 - 1;
const maxAge = 60 * 60 * 1000;
const web = 'https://github.com/' + repository;
const same = (a, b) => canonicalJson(a, snapshotBytes) === canonicalJson(b, snapshotBytes);
const distinct = (values) => new Set(values).size === values.length;
const fresh = (at, now) => positive(at) && positive(now) && at <= now && now - at < maxAge;
const held = (reason) => advisory('HELD', reason);

class DispatchError extends Error {}
function check(ok, code) {
  if (!ok) throw new DispatchError(code);
}

function advisory(status, reason, detail = {}) {
  return { status, reason, authority: 'NOT_AUTHORIZATION', delivery: 'UNAVAILABLE', ...detail };
}

function validateInput(input, verify, now) {
  const { intake, association, snapshot, roles, window } = input;
  const { subject, evidence } = association;
  check(fields(intake, ['issue', 'pr', 'publisher', 'preparation', 'issueDigest', 'parserDigest']) &&
    [intake.issue, intake.pr, intake.publisher].every(positive) && sha(intake.preparation) &&
    hash(intake.issueDigest) && hash(intake.parserDigest) &&
    fields(association, ['subject', 'evidence']) && ref(evidence) &&
    fields(subject, ['repository', 'repositoryId', 'workflowId', 'publisherWorkflowId', 'issue', 'pr', 'revision',
      'goal', 'branch', 'head', 'base', 'run', 'attempt', 'observation']) && subject.repository === repository &&
    subject.issue === intake.issue && subject.pr === intake.pr && hash(subject.observation?.id) &&
    fields(subject.observation, ['id', 'digest']) && hash(subject.observation.digest) &&
    [subject.repositoryId, subject.workflowId, subject.publisherWorkflowId, subject.revision, subject.run, subject.attempt].every(positive) &&
    sha(subject.head) && sha(subject.base) && typeof subject.branch === 'string' &&
    fields(subject.goal, ['issue', 'revision', 'control']) && positive(subject.goal.issue) &&
    positive(subject.goal.revision) && hash(subject.goal.control) &&
    verify('review_dispatch_association', { intake, association }), 'DISPATCH_ASSOCIATION_UNVERIFIED');
  canonicalJson(snapshot, snapshotBytes);
  const snapshotFields = ['now', 'main', 'issues', 'capacity', 'observations', 'reviews', 'retained', 'previous', 'usage'];
  check((fields(snapshot, snapshotFields) || fields(snapshot, [...snapshotFields, 'restartKeys'])) &&
    fresh(snapshot.now, now) && snapshot.main?.sha === subject.base &&
    inventory(snapshot.issues, (row) => positive(row?.issue?.number)) &&
    inventory(snapshot.observations, (row) => ref(row?.evidence)) &&
    inventory(snapshot.reviews, (row) => positive(row?.pr)) &&
    inventory(snapshot.retained, (row) => hash(row?.id)),
  'DISPATCH_SNAPSHOT_STALE_OR_UNKNOWN');
  const rows = snapshot.issues.filter(({ issue }) => issue.number === subject.issue);
  check(rows.length === 1 && !snapshot.issues.some(({ issue, pr }) => issue.number !== subject.issue && pr?.number === subject.pr),
    'DISPATCH_PULL_OR_ISSUE_CONFLICT');
  const [row] = rows;
  const { issue, revision, goal, branchRef, plan } = row;
  check(issue.repository === repository && issue.kind === 'issue' && issue.state === 'open' &&
    typeof issue.body === 'string' && sha256(issue.body) === intake.issueDigest &&
    revision === subject.revision && same(goal, subject.goal) && branchRef?.branch === subject.branch &&
    branchRef.base === subject.base && branchRef.candidate === subject.head &&
    plan?.independent === true && plan.coherent === true && plan.acceptance === null,
  'DISPATCH_TASK_MISMATCH');
  const principal = (value) => fields(value, ['id', 'evidence']) && key(value.id) && ref(value.evidence);
  check(fields(roles, ['reviewer', 'implementer', 'active', 'evidence']) && principal(roles.reviewer) &&
    principal(roles.implementer) && roles.reviewer.id !== roles.implementer.id && roles.active === false &&
    ref(roles.evidence) && verify('review_dispatch_roles', { subject, at: snapshot.now, capacity: snapshot.capacity?.evidence ?? null, roles }),
  'DISPATCH_INDEPENDENT_REVIEW_UNAVAILABLE');
  check(fields(window, ['intents', 'evidence']) && ref(window.evidence) &&
    inventory(window.intents, (record) => fields(record, ['key', 'evidence']) && hash(record.key) && ref(record.evidence)) &&
    distinct(window.intents.map((record) => record.key)) && distinct(window.intents.map(({ evidence: record }) => record.id)) &&
    verify('review_dispatch_retained_window', { repository, issue: subject.issue, pr: subject.pr, at: snapshot.now,
      reviews: snapshot.reviews, retained: snapshot.retained, previous: snapshot.previous, window }),
  'DISPATCH_RETAINED_WINDOW_UNVERIFIED');
  check(!snapshot.reviews.some((review) => review.pr === subject.pr || review.issue === subject.issue),
    'DISPATCH_DISPOSITION_EXISTS');
  return row;
}

function compose(input, row, result, ports) {
  const { association: { subject }, intake, snapshot } = input;
  const { pr, observations: [attachment] } = result.snapshot;
  const { saved, observation, publisher } = result.evidence;
  check(pr && attachment && result.snapshot.observations.length === 1 &&
    pr.number === subject.pr && pr.head === subject.head && pr.base === subject.base && pr.branch === subject.branch &&
    pr.run === subject.run && pr.attempt === subject.attempt && result.subject.pull.repositoryId === subject.repositoryId &&
    result.subject.run.workflowId === subject.workflowId && publisher.workflowId === subject.publisherWorkflowId &&
    publisher.id === intake.publisher && publisher.preparation === intake.preparation &&
    same(observation, subject.observation) && saved.body.digest === intake.issueDigest &&
    saved.branch === subject.branch && saved.revision === subject.base && saved.parser.digest === intake.parserDigest,
  'DISPATCH_INTAKE_SUBJECT_MISMATCH');
  check(result.proof && !result.proof.selectionConflict, 'DISPATCH_CONTRADICTORY_GATES');

  // Use the pinned snapshot time as a conservative timestamp for the new read.
  // It cannot extend the lifetime of the reviewer-supplied live facts.
  const pull = { ...pr, at: snapshot.now };
  const overlaps = snapshot.observations.filter(({ observation: event }) =>
    event?.pr === subject.pr && event.run_id === subject.run && event.attempt === subject.attempt ||
    event?.id === observation.id);
  check((row.pr === null || same(row.pr, pull)) &&
    (overlaps.length === 0 || overlaps.length === 1 && same(overlaps[0], attachment)) &&
    !snapshot.retained.some((old) => old.pr === subject.pr && old.run === subject.run &&
      (old.attempt > subject.attempt || old.attempt === subject.attempt && old.classification !== 'HELD' &&
        (old.id !== observation.id || old.digest !== observation.digest))),
  'DISPATCH_OBSERVATION_OR_PULL_CONFLICT');
  const identity = { repository, issue: subject.issue, revision: subject.revision, body: intake.issueDigest,
    branch: subject.branch, head: subject.head, goal: subject.goal };
  const pullBinding = { identity, pr: pull };
  const artifactBinding = { ...observation, evidence: attachment.evidence };
  const projected = { ...snapshot, issues: snapshot.issues.map((entry) => entry === row ? { ...row, pr: pull } : entry),
    observations: overlaps.length ? snapshot.observations : [...snapshot.observations, attachment] };
  return buildSnapshot(projected, {
    ...ports,
    parseSaved(issue) {
      const parsed = ports.parseSaved(issue);
      if (issue === row.issue) {
        check(parsed.parser_revision === saved.revision && parsed.parser_digest === saved.parser.digest,
          'DISPATCH_PARSER_MISMATCH');
      }
      return parsed;
    },
    verify(boundary, binding) {
      // Only these exact facts are derived from the in-process intake and
      // matched to the independently attested association. Other boundaries
      // still require the original independent verification port.
      if (boundary === 'snapshot_current_pull_attempt' && same(binding, pullBinding)) return true;
      if (boundary === 'snapshot_observer_artifact' && same(binding, artifactBinding)) return true;
      return ports.verify(boundary, binding);
    },
  });
}

function eligible(input, built, result, now) {
  const { association: { subject }, snapshot } = input;
  const { reconciliation, next } = built;
  check(built.status === 'ADVISORY', 'DISPATCH_SNAPSHOT_HELD');
  const task = built.snapshot.tasks.find(({ issue }) => issue === subject.issue);
  const capacity = built.snapshot.capacity;
  // Reconciliation can surface pending CI even when the scheduler has held
  // that task or has no live capacity. Review requires both views.
  check(task && capacity && reconciliation.capacity &&
    fresh(task.at, now) && fresh(snapshot.now, now) && fresh(capacity.at, now) &&
    reconciliation.capacity.readers < 2 && reconciliation.capacity.writers <= 1 &&
    reconciliation.capacity.writers + reconciliation.capacity.outcomes < 2 &&
    !capacity.writers.some(({ issue, branch }) => issue === subject.issue || branch === subject.branch) &&
    !capacity.outcomes.some(({ issue }) => issue === subject.issue), 'DISPATCH_CAPACITY_UNAVAILABLE');
  check(!reconciliation.held.some(({ issue, reason }) => issue === subject.issue && reason !== 'CURRENT_OUTCOME_AWAITS_DISPOSITION') &&
    !built.advisories.some(({ issue, status }) => issue === subject.issue && status !== 'WORKER_CONTINUE'),
  'DISPATCH_TASK_HELD');
  if (built.action === 'quiet') return null;
  check(built.action === 'review' && next.action === 'review' && next.issue === subject.issue && next.pr === subject.pr,
    'DISPATCH_NO_MATCHING_REVIEW');
  const selected = reconciliation.queue.find(({ pr }) => pr === subject.pr);
  const attachment = result.snapshot.observations[0];
  check(selected?.issue === task.issue && selected.review === 'NOT_REVIEWED' &&
    selected.head === subject.head && selected.base === subject.base &&
    selected.classification === attachment.observation.classification &&
    selected.reason === attachment.observation.reason &&
    selected.observation?.id === subject.observation.id && selected.observation.digest === subject.observation.digest &&
    sameRef(selected.observation.evidence, attachment.evidence) && sameRef(selected.current, result.snapshot.pr.evidence),
  'DISPATCH_REVIEW_UNBOUND');
  return { selected, task, capacity, reconciliation };
}

function workItem(input, result, { task, selected, capacity, reconciliation }, requestKey) {
  const { association, roles, snapshot } = input;
  const { subject } = association;
  const { run, files, artifact, saved, publisher } = result.evidence;
  const { proof } = result;
  const red = selected.classification === 'REVIEW_FAILURE';
  const history = new Map();
  for (const prior of snapshot.retained) {
    if (prior.pr === subject.pr && prior.classification === 'REVIEW_FAILURE' &&
        (prior.run !== subject.run || prior.attempt < subject.attempt)) {
      history.set(prior.run + ':' + prior.attempt, { run: prior.run, attempt: prior.attempt,
        url: `${web}/actions/runs/${prior.run}/attempts/${prior.attempt}`,
        observation: { id: prior.id, digest: prior.digest } });
    }
  }
  for (const prior of result.failures.filter(({ run, attempt }) => run !== subject.run || attempt !== subject.attempt)) {
    const id = prior.run + ':' + prior.attempt;
    history.set(id, { ...history.get(id), run: prior.run, attempt: prior.attempt, url: prior.url, conclusion: prior.conclusion });
  }
  return {
    schema: 'GF_REVIEW_WORK_ITEM_V1', key: requestKey,
    subject: { ...subject, body: task.current.body, parser: task.v3.evidence },
    reviewer: roles.reviewer,
    evidence: { association: association.evidence, roles: roles.evidence, capacity: capacity.evidence,
      issue: saved.body, goalApproval: task.approved.decision, plan: task.approved.plan, pull: selected.current,
      run, artifact, files, publisher: { run: publisher.id, attempt: publisher.attempt, preparation: publisher.preparation } },
    ci: { disposition: selected.classification, reason: selected.reason, conclusion: result.subject.run.conclusion,
      evidenceStatus: result.status, attempt: selected.links.attempt, integration: proof.integration },
    unresolved: { acceptanceGates: reviewGates, taskGates: task.gates, ordinaryGates: proof.unresolvedGates,
      related: { plan: proof.plan, traceability: proof.traceability }, companionPartial: result.status === 'PARTIAL' },
    historicalFailures: [...history.values()].sort((a, b) => a.run - b.run || a.attempt - b.attempt),
    retain: reconciliation.retained.find(({ id }) => id === subject.observation.id),
    next: red ? 'Independently review the affected contract and all sibling failures.' :
      'Independently review this exact candidate and each applicable acceptance gate.',
    obligations: [
      'Verify the exact integration SHA, selected gates, shard receipts, and separate plan and traceability dispositions.',
      'Review applicable engineering, financial and UAT gates. Resolve missing or partial evidence before acceptance.',
      'Record the independent disposition in the existing review process. PM approval and review-slot release require separate evidence.',
    ],
    expiresAt: Math.min(task.at, snapshot.now, capacity.at) + maxAge,
  };
}

// Trusted callers supply verification and read-only intake ports. There is no
// port for a serialized intake result, queue, launch, reservation or delivery.
export async function prepareReviewDispatch(rawInput, ports, { token, fetcher, now = Date.now, clock, pythonPin, capture, signal } = {}) {
  let resources;
  try {
    const input = JSON.parse(canonicalJson(rawInput, inputBytes));
    check(fields(input, ['intake', 'association', 'snapshot', 'roles', 'window']), 'DISPATCH_INPUT');
    const verify = (boundary, binding) => ports.verify(boundary, binding) === true;
    const row = validateInput(input, verify, now());
    let retrieved;
    const result = await reviewIntake(input.intake, { token, fetcher, now, clock, pythonPin, signal,
      capture: capture && ((value) => { retrieved = value; }) });
    resources = result.resources;
    if (!['PREPARED', 'PARTIAL'].includes(result.status)) {
      return advisory('HELD', 'DISPATCH_INTAKE_HELD', { intakeIssues: result.issues, resources,
        ...(result.parserDiagnostic && { parserDiagnostic: result.parserDiagnostic }) });
    }
    const buildPorts = pythonPin === undefined ? ports : {
      ...ports, parseSaved: boundParser(pinnedV3Parser({ ...ports.parser, verify, pythonPin }), signal),
    };
    const built = compose(input, row, result, buildPorts);
    const matched = eligible(input, built, result, now());
    if (!matched) return advisory('QUIET', 'DISPATCH_RECONCILIATION_UNCHANGED', { resources });
    const { repository: repo, issue, pr, repositoryId, workflowId, revision, branch, head, base, run, attempt, observation, goal } =
      input.association.subject;
    const requestKey = digest({ repository: repo, repositoryId, workflowId, issue, pr, revision, branch, head, base, run, attempt,
      observation, goal, body: input.intake.issueDigest, parser: input.intake.parserDigest });
    if (input.window.intents.some((intent) => intent.key === requestKey)) {
      return advisory('QUIET', 'DISPATCH_INTENT_EXISTS', { resources });
    }
    check(input.window.intents.length < maxRecords && input.snapshot.retained.length < maxRecords,
      'DISPATCH_RETAINED_WINDOW_FULL');
    const item = workItem(input, result, matched, requestKey);
    const ready = advisory('READY', 'DISPATCH_MANUAL_REVIEW', { item, resources });
    canonicalJson(ready, outputBytes);
    capture?.({ ...retrieved, pr: { ...retrieved.pr, at: input.snapshot.now } });
    return ready;
  } catch (error) {
    const reason = error instanceof DispatchError ? error.message : 'DISPATCH_INPUT_BOUND_OR_AUTHORITY';
    return resources ? advisory('HELD', reason, { resources }) : held(reason);
  }
}

function readPinned(path, expected) {
  check(isAbsolute(path) && hash(expected), 'DISPATCH_FILE_PIN');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size <= inputBytes, 'DISPATCH_FILE_BOUND');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    const bytes = buffer.subarray(0, length);
    check(length === stat.size && sha256(bytes) === expected, 'DISPATCH_FILE_PIN');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    // Canonical encoding makes duplicate object keys impossible.
    check(canonicalJson(value, inputBytes) === text, 'DISPATCH_FILE_ENCODING');
    return value;
  } finally {
    closeSync(fd);
  }
}

function boundParser(parse, signal) {
  let parseDeadline;
  return (issue) => {
    parseDeadline ??= performance.now() + 30_000;
    check(!signal?.aborted && performance.now() + 2000 <= parseDeadline, 'DISPATCH_PARSER_DEADLINE');
    return parse(issue);
  };
}

async function cli([mode, path, pin, ...extra]) {
  check(mode === 'prepare' && path && (!extra.length || extra[0] === '--python-pin'), 'DISPATCH_PREPARE_ONLY');
  const options = parserPythonOptions(extra);
  const bundle = readPinned(path, pin);
  const { input, attestations, parser, consumedNonces } = bundle;
  check(fields(bundle, ['input', 'attestations', 'parser', 'consumedNonces']) &&
    inventory(consumedNonces, key, 128) && distinct(consumedNonces) &&
    fields(parser, ['source', 'revision']) && typeof parser.source === 'string' &&
    parser.revision === input.association.subject.base && sha256(parser.source) === input.intake.parserDigest &&
    attestations && typeof attestations === 'object' && !Array.isArray(attestations) &&
    inventory(Object.entries(attestations), ([boundary, entries]) =>
      key(boundary) && inventory(entries, hash, 128) && distinct(entries), 32), 'DISPATCH_FILE_AUTHORITY');
  const bindings = new Map(Object.entries(attestations).map(([boundary, entries]) => [boundary, new Set(entries)]));
  const verify = (boundary, binding) => bindings.get(boundary)?.has(sha256(canonicalJson(binding, snapshotBytes))) === true;
  const parseSaved = boundParser(pinnedV3Parser({ ...parser, verify }));
  return prepareReviewDispatch(input, { verify, parseSaved, parser,
    approvalAuthority: { now: new Date(input.snapshot.now).toISOString(), verify, consumedNonces: new Set(consumedNonces) } },
  { token: process.env.GITHUB_TOKEN, ...options });
}

if (isCliEntrypoint(import.meta.url)) {
  let result;
  try {
    result = await cli(process.argv.slice(2));
  } catch (error) {
    result = held(error instanceof DispatchError ? error.message : 'DISPATCH_FILE_BOUND_OR_AUTHORITY');
  }
  process.stdout.write(canonicalJson(result, outputBytes) + '\n');
  if (result.status === 'HELD') process.exitCode = 1;
}
