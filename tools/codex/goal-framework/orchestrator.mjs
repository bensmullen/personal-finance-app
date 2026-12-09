import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from './contracts.mjs';
import { validateObservation } from './events.mjs';
import { fields, hash, inventory, maxRecords, positive, ref, repository, requireInput, reviewComplete,
  reviewGates, schedule, sha } from './scheduler.mjs';

const cap = 512 * 1024;
const classifications = ['CI_REVIEW_CANDIDATE', 'REVIEW_FAILURE', 'HELD'];
const maxAge = 60 * 60 * 1000;
const dispositions = ['ACCEPTED', 'REPAIR_REVIEWED', 'DECISION_NEEDED', 'HELD'];
const web = `https://github.com/${repository}`;
const menu = {
  review: 'Review the exact CI attempt and each applicable acceptance gate.',
  repair: 'Use the reviewed closure and stopped checkpoint for one repair on the original issue.',
  prepare: 'Prepare the selected issue with the manual V3 kickoff.',
  decision: 'Resolve the referenced acceptance or scope decision before continuing this issue.',
  hold: 'Resolve the indicated missing, stale or blocked evidence.',
  quiet: 'No change in the current recommendations and referenced evidence.',
};

function latest(entry, now) {
  return fields(entry, ['repository', 'issue', 'pr', 'state', 'branch', 'head', 'base', 'run', 'attempt', 'at', 'evidence']) &&
    entry.repository === repository && entry.state === 'open' && positive(entry.issue) && positive(entry.pr) &&
    sha(entry.head) && sha(entry.base) &&
    ((entry.run === null && entry.attempt === null) || (positive(entry.run) && positive(entry.attempt))) &&
    positive(entry.at) && entry.at <= now && now - entry.at <= maxAge && ref(entry.evidence);
}

const applies = (entry, event) => entry.head === event.head && entry.base === event.base &&
  entry.run !== null && entry.run === event.run_id && entry.attempt === event.attempt;
const indexed = (rows, by) => Map.groupBy(rows, by);
const comparable = (event) => ({ pr: event.pr, run: event.run_id, attempt: event.attempt, classification: event.classification });
const retainedRef = (entry) => fields(entry, ['id', 'digest', 'pr', 'run', 'attempt', 'classification']) &&
  hash(entry.id) && hash(entry.digest) && positive(entry.pr) && positive(entry.run) && positive(entry.attempt) &&
  classifications.includes(entry.classification);

function evidenceLinks(event) {
  const jobs = [...(event.evidence?.non_success ?? [])];
  const aggregate = event.evidence?.aggregate;
  if (aggregate && aggregate.conclusion === 'success') jobs.push(aggregate);
  return { pr: event.pr_url, attempt: event.source.url,
    jobs: jobs.sort((a, b) => a.id - b.id).map(({ name, conclusion, url }) => ({ name, conclusion, url })) };
}

function reviewer(entry, event, attachment, rows) {
  if (!rows?.length) return null;
  if (rows.length !== 1) return { error: 'REVIEW_AMBIGUOUS' };
  const [review] = rows;
  if (!fields(review, ['issue', 'pr', 'head', 'base', 'run', 'attempt', 'observation', 'status', 'evidence', 'gates']) ||
      review.issue !== entry.issue || review.head !== entry.head || review.base !== entry.base ||
      review.run !== entry.run || review.attempt !== entry.attempt || review.observation !== attachment.digest ||
      !ref(review.evidence) || !dispositions.includes(review.status) ||
      (review.status === 'ACCEPTED' ? event.classification !== 'CI_REVIEW_CANDIDATE' || !reviewComplete(review.gates) :
        review.gates !== null || (review.status === 'REPAIR_REVIEWED' && event.classification !== 'REVIEW_FAILURE'))) {
    return { error: 'REVIEW_EVIDENCE_UNKNOWN_OR_STALE' };
  }
  return review;
}

// One pull reconciliation. This reducer never claims to have delivered or
// executed an action. If the retained window is lost, retrieve current facts.
export function reconcile(input, ports) {
  canonicalJson(input, cap);
  requireInput(input.schema === 'GF_RECONCILE_V1' && input.repository === repository &&
    inventory(input.current, (entry) => positive(entry?.pr)) &&
    inventory(input.observations, () => true) && inventory(input.reviews, (entry) => positive(entry?.pr)) &&
    inventory(input.retained, retainedRef) && (input.previous === null || hash(input.previous)), 'RECONCILIATION_INVALID');
  requireInput(input.snapshot?.schema === 'GF_SCHEDULER_V1' && inventory(input.snapshot.tasks, (entry) => positive(entry?.issue)),
    'SNAPSHOT_INVALID');
  const current = indexed(input.current, (entry) => entry.pr);
  const currentByIssue = indexed(input.current, (entry) => entry.issue);
  const tasks = indexed(input.snapshot.tasks, (entry) => entry.issue);
  const reviews = indexed(input.reviews, (entry) => entry.pr);
  const previous = indexed(input.retained, (entry) => entry.id);
  const attachments = new Map();
  const invalid = new Set();
  let unbound = 0;
  for (const envelope of input.observations) {
    const event = envelope?.observation;
    const pr = event?.pr;
    if (!positive(pr) || !current.has(pr)) { unbound++; continue; }
    try {
      requireInput(fields(envelope, ['observation', 'digest', 'evidence']) && hash(envelope.digest) &&
        ref(envelope.evidence) && envelope.digest === validateObservation(event), 'OBSERVATION_INVALID');
      const earlier = previous.get(event.id) ?? [];
      requireInput(earlier.every((entry) => entry.digest === envelope.digest && entry.pr === pr &&
        entry.run === event.run_id && entry.attempt === event.attempt && entry.classification === event.classification), 'OBSERVATION_CONFLICT');
      if (!attachments.has(pr)) attachments.set(pr, new Map());
      const bucket = attachments.get(pr);
      const existing = bucket.get(event.id);
      requireInput(!existing || existing.digest === envelope.digest, 'OBSERVATION_CONFLICT');
      // Equivalent pulls may have multiple retrieval references. Choose a stable one.
      if (!existing || canonicalJson(envelope.evidence) < canonicalJson(existing.evidence)) bucket.set(event.id, envelope);
    } catch { invalid.add(pr); }
  }
  const queue = [];
  const retained = [];
  const detail = new Map();
  let superseded = 0;
  for (const [pr, entries] of [...current].sort(([a], [b]) => a - b)) {
    const [entry] = entries;
    const [task] = tasks.get(entry.issue) ?? [];
    const hold = (reason) => queue.push({ pr, reason, classification: 'HELD', review: 'NOT_REVIEWED' });
    if (entries.length !== 1 || !latest(entry, input.snapshot.now) || currentByIssue.get(entry.issue).length !== 1 ||
        tasks.get(entry.issue)?.length !== 1 || task.repository !== repository || task.branch !== entry.branch ||
        task.current?.candidate !== entry.head || task.current?.base !== entry.base || entry.base !== input.snapshot.main) {
      hold('CURRENT_SUBJECT_UNKNOWN_OR_STALE');
      continue;
    }
    if (invalid.has(pr)) { hold('OBSERVATION_INVALID_OR_CONFLICTING'); continue; }
    const supplied = [...(attachments.get(pr)?.values() ?? [])];
    const matching = supplied.filter(({ observation }) => applies(entry, observation));
    superseded += supplied.length - matching.length;
    // A classified terminal observation supersedes an earlier pending/partial
    // read on the same attempt. Two different terminal conclusions are ambiguous.
    const classified = matching.filter(({ observation }) => observation.evidence !== null);
    const selected = classified.length ? classified : matching;
    if (selected.length !== 1) {
      hold(selected.length > 1 ? 'OBSERVATION_AMBIGUOUS' : supplied.length ? 'OBSERVATION_SUPERSEDED_OR_PARTIAL' : 'CALLBACK_OR_PULL_MISSING');
      continue;
    }
    const [attachment] = selected;
    const event = attachment.observation;
    if (classified.length === 0 && input.retained.some((old) => old.pr === pr && old.run === entry.run &&
        old.attempt === entry.attempt && old.classification !== 'HELD')) {
      hold('OBSERVATION_SUPERSEDED_OR_PARTIAL');
      continue;
    }
    if (classified.length && input.retained.some((old) => old.pr === pr && old.run === entry.run && old.attempt === entry.attempt &&
        old.classification !== 'HELD' && old.classification !== event.classification)) {
      hold('OBSERVATION_INVALID_OR_CONFLICTING');
      continue;
    }
    retained.push({ id: event.id, digest: attachment.digest, ...comparable(event) });
    const disposition = reviewer(entry, event, attachment, reviews.get(pr));
    detail.set(pr, event);
    queue.push({ pr, issue: entry.issue, head: entry.head, base: entry.base, classification: event.classification,
      reason: disposition?.error ?? event.reason, observation: { id: event.id, digest: attachment.digest,
        evidence: attachment.evidence }, current: entry.evidence,
      links: { pr: event.pr_url, attempt: event.source.url }, review: disposition?.status ?? 'NOT_REVIEWED',
      ...(disposition?.status ? { reviewer: disposition.evidence } : {}) });
  }
  // Keep conflict witnesses across missing input inside the finite window.
  // Explicitly refuse saturation instead of evicting observations on pressure.
  const window = new Map();
  for (const entry of [...input.retained, ...retained]) {
    const old = window.get(entry.id);
    requireInput(!old || canonicalJson(old) === canonicalJson(entry), 'RETAINED_REFERENCE_CONFLICT');
    window.set(entry.id, entry);
  }
  requireInput(window.size <= maxRecords, 'RETAINED_WINDOW_FULL');
  const pendingIssues = new Set(input.current.filter((entry) => !queue.some((row) => row.pr === entry.pr &&
    row.issue === entry.issue && row.review === 'REPAIR_REVIEWED')).map((entry) => entry.issue));
  const plan = schedule(input.snapshot, ports, pendingIssues);
  const pending = queue.find((row) => row.review === 'NOT_REVIEWED' && row.classification !== 'HELD');
  const decision = queue.find((row) => row.review === 'DECISION_NEEDED');
  let next = pending ? { action: 'review', pr: pending.pr, issue: pending.issue } :
    decision ? { action: 'decision', pr: decision.pr, issue: decision.issue } : plan.next;
  const subject = queue.find((row) => row.issue === next.issue || current.get(row.pr)?.some((entry) => entry.issue === next.issue));
  if ((next.action === 'repair' && subject && subject.review !== 'REPAIR_REVIEWED') ||
      (next.action === 'prepare' && subject) || (next.action === 'review' && !pending)) next = { action: 'hold' };
  if (next.action === 'hold' && plan.held.some(({ reason }) => ['UNRESOLVED_GATES', 'REASSESS_SAME_ROOT',
    'REVIEW_CONTRACT_AND_SIBLING_FAILURES', 'OUTCOME_SCOPE_NOT_COHESIVE'].includes(reason))) next = { action: 'decision' };
  if (next.action === 'quiet' && (unbound || queue.some((row) => row.review !== 'ACCEPTED'))) next = { action: 'hold' };
  const selectedEvent = detail.get(next.pr ?? subject?.pr);
  const state = { next, queue, held: plan.held, capacity: plan.capacity, unbound,
    selected_links: selectedEvent ? evidenceLinks(selectedEvent) : null };
  const summary = createHash('sha256').update(canonicalJson(state, cap)).digest('hex');
  const action = summary === input.previous ? 'quiet' : next.action;
  return { schema: 'GF_RECONCILIATION_V1', summary, action, ...state, delivery: 'UNAVAILABLE',
    applicable_gates: reviewGates, superseded,
    retained: [...window.values()].sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id)),
    text: menu[action] + (action !== 'quiet' && next.pr ? ` ${web}/pull/${next.pr}` :
      action !== 'quiet' && next.issue ? ` ${web}/issues/${next.issue}` : '') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      requireInput(bytes <= cap, 'RECONCILIATION_INPUT_LIMIT');
      chunks.push(chunk);
    }
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    process.stdout.write(JSON.stringify(reconcile(input)) + '\n');
  } catch {
    process.stderr.write('GF_RECONCILIATION_REFUSED Inspect the bounded input and retained references.\n');
    process.exitCode = 1;
  }
}
