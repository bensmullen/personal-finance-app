import { isCliEntrypoint } from './cli-entrypoint.mjs';
import { codeOf, githubEvidenceProvider, inspectEvidenceZip, pinContents, readCheckoutObservation } from '../../ci/goal-framework-evidence.mjs';
import { shardCounts } from '../../ci/test-shard-config.mjs';
import { defaultParserPython, mergedV3Parser, parserFailureCategory, parserPythonOptions, sha256 } from './authorization.mjs';
import { canonicalJson, digest } from './contracts.mjs';
import { associatedRun, reviewEvidenceBytes, reviewEvidenceSchema, validateObservation } from './events.mjs';
import { fields, hash, positive, repository, reviewGates, sha } from './scheduler.mjs';
import { projectReviewEvidence } from './snapshot-builder.mjs';

const mib = 1024 ** 2;
const requestBytes = 96 * 1024 - 1; // Leave room for the CLI's newline.
const budget = { deadlineMs: 90_000, requests: 40, apiBytes: 8 * mib, archiveBytes: mib };
const web = 'https://github.com/' + repository;
const repositoryApi = 'https://api.github.com/repos/' + repository;
const publisherPath = '.github/workflows/goal-framework-events.yml';
const ordinaryPath = '.github/workflows/test.yml';
const parserPath = '.codex/hooks/pfm-policy.py';
const artifactName = 'ordinary-ci-observation';
const observationFile = 'observation.json';
const companionFile = 'review-evidence.json';
const failedConclusions = ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'];
const completedConclusions = ['success', 'skipped', 'neutral', ...failedConclusions];
const pendingStatuses = ['queued', 'in_progress', 'requested', 'waiting', 'pending'];
const gateNames = ['spec', 'architecture', 'tooling', 'typecheck', 'unit', 'build', 'feasibility', 'e2e'];
const relatedNames = ['goal-framework-plan.yml', 'issue-milestone-traceability.yml'];

class IntakeError extends Error {}
function check(ok, code) {
  if (!ok) throw new IntakeError(code);
}
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const reference = (id, value) => ({ id, digest: digest(value) });
const repoMatches = (record, id) => record?.full_name === repository && record.id === id;

async function workflow(provider, path, name) {
  const record = await provider.json('/actions/workflows/' + path.split('/').at(-1));
  check(positive(record?.id) && record.path === path && record.name === name, 'WORKFLOW_IDENTITY');
  return record.id;
}

async function readSubject(provider, number, workflowId) {
  const pull = await provider.json('/pulls/' + number);
  const { head, base } = pull;
  const repoId = base?.repo?.id;
  check(pull.number === number && pull.state === 'open' && base?.ref === 'main' && positive(repoId) &&
    repoMatches(base.repo, repoId) && repoMatches(head?.repo, repoId) && sha(head.sha) && sha(base.sha) &&
    head.sha !== base.sha && typeof head.ref === 'string' && head.ref.length <= 200 &&
    /^(codex|agent)\/[A-Za-z0-9_./-]+$/.test(head.ref), 'PR_IDENTITY');
  const pr = { number, repositoryId: repoId, head: head.sha, base: base.sha, ref: head.ref };
  const runs = await provider.list(`/actions/workflows/${workflowId}/runs?event=pull_request&head_sha=${pr.head}`, 'workflow_runs');
  check(runs.every((run) => run?.head_sha === pr.head && typeof run.head_branch === 'string' && run.head_branch.length > 0),
    'RUN_LIST_UNBOUND');
  const branchRuns = runs.filter((run) => run.head_branch === pr.ref);
  check(branchRuns.length > 0, 'RUN_MISSING');
  // Match the observer's run metadata checks before ordering. The current
  // PR/base association applies to the selected run, which is read separately.
  check(branchRuns.every((run) => positive(run.id) && positive(run.run_number) && positive(run.run_attempt) &&
    run.path === ordinaryPath && run.event === 'pull_request' && run.workflow_id === workflowId &&
    repoMatches(run.repository, repoId) && repoMatches(run.head_repository, repoId) &&
    (run.status === 'completed' ? completedConclusions.includes(run.conclusion) :
      pendingStatuses.includes(run.status) && run.conclusion === null)), 'RUN_LIST_IDENTITY');
  check(new Set(branchRuns.map((run) => run.id)).size === branchRuns.length &&
    new Set(branchRuns.map((run) => run.run_number)).size === branchRuns.length, 'RUN_ORDER_UNKNOWN');
  const [latest] = branchRuns.sort((a, b) => b.run_number - a.run_number);
  const actual = await provider.json('/actions/runs/' + latest.id);
  let run;
  try { run = associatedRun(actual, workflowId, pr); }
  catch { throw new IntakeError('RUN_PR_ASSOCIATION'); }
  check(latest.id === run.id && latest.run_number === run.number && latest.run_attempt === run.attempt &&
    latest.status === run.status && latest.conclusion === run.conclusion &&
    positive(actual.check_suite_id) && latest.check_suite_id === actual.check_suite_id, 'RUN_CHANGED');
  return { pr, run: { ...run, workflowId, checkSuite: actual.check_suite_id } };
}

async function readPublisher(provider, approved, workflowId, repoId) {
  const run = await provider.json('/actions/runs/' + approved.publisher);
  // Artifact metadata has no run_attempt. The fixed artifact name is
  // attributable only on the first publisher attempt.
  check(run?.id === approved.publisher && run.workflow_id === workflowId && run.path === publisherPath &&
    run.status === 'completed' && ['success', 'failure'].includes(run.conclusion) && run.run_attempt === 1 &&
    positive(run.check_suite_id) && repoMatches(run.repository, repoId) && repoMatches(run.head_repository, repoId) &&
    ['workflow_run', 'workflow_dispatch'].includes(run.event) && run.head_branch === 'main' &&
    run.head_sha === approved.preparation,
  'PUBLISHER_IDENTITY_OR_ATTEMPT');
  return { id: run.id, workflowId, path: publisherPath, checkSuite: run.check_suite_id, event: run.event,
    status: run.status, conclusion: run.conclusion, head: run.head_sha, attempt: run.run_attempt };
}

async function publisherCheckout(provider, publisher, preparation) {
  const jobs = await provider.list(`/actions/runs/${publisher.id}/attempts/${publisher.attempt}/jobs`, 'jobs');
  const [job] = jobs;
  check(jobs.length === 1 && positive(job?.id) && job.name === 'observe' && job.run_id === publisher.id &&
    job.run_attempt === publisher.attempt && job.head_sha === publisher.head && job.status === 'completed' &&
    job.conclusion === publisher.conclusion && Array.isArray(job.steps) && job.steps.length <= 64, 'PUBLISHER_JOB');
  const upload = job.steps.filter((step) => step?.name === 'Run actions/upload-artifact@v4');
  check(upload.length === 1 && upload[0].status === 'completed' && upload[0].conclusion === 'success', 'PUBLISHER_UPLOAD');
  const checkout = await readCheckoutObservation(provider, job, job.steps);
  check(checkout.sha === preparation && positive(checkout.step), 'PUBLISHER_CHECKOUT');
  const [observe, duplicate] = job.steps.filter((step) => step?.name === 'Observe current ordinary CI');
  check(observe && !duplicate && observe.status === 'completed' && ['success', 'failure'].includes(observe.conclusion) &&
    positive(observe.number) && positive(upload[0].number) && checkout.step < observe.number &&
    observe.number < upload[0].number, 'PUBLISHER_RECONCILIATION_STEP');
  return { job: job.id, ...checkout };
}

async function readArchive(provider, publisher, repoId, at) {
  const records = await provider.list(`/actions/runs/${publisher.id}/artifacts`, 'artifacts');
  const matching = records.filter((record) => record?.name === artifactName);
  check(matching.length === 1 && new Set(records.map((record) => record?.id)).size === records.length, 'OBSERVATION_ARCHIVE_MISSING_OR_DUPLICATE');
  const [artifact] = matching;
  const identity = artifact.workflow_run;
  const created = Date.parse(artifact.created_at), expires = Date.parse(artifact.expires_at);
  check(artifact.expired === false && created <= at && expires > at && expires - created <= 7 * 86_400_000 + 1000,
    'OBSERVATION_ARCHIVE_EXPIRED_OR_DATES');
  check(positive(artifact.id) && positive(artifact.size_in_bytes) && artifact.size_in_bytes <= budget.archiveBytes &&
    typeof artifact.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(artifact.digest) && identity?.id === publisher.id &&
    identity.repository_id === repoId && identity.head_repository_id === repoId && identity.head_sha === publisher.head,
  'OBSERVATION_ARCHIVE_PROVENANCE');
  const zip = await provider.download(artifact.id);
  const checksum = sha256(zip);
  check(zip.length === artifact.size_in_bytes && artifact.digest === 'sha256:' + checksum, 'OBSERVATION_ARCHIVE_DIGEST');
  const id = 'github-artifact:' + artifact.id;
  const parsed = new Map();
  let observationBytes, companionBytes;
  const { files, unpacked } = inspectEvidenceZip(zip, 2 * mib, (name, value) => parsed.set(name, value), (name, bytes) => {
    const cap = name === observationFile ? 16 * 1024 : name === companionFile ? reviewEvidenceBytes : 0;
    check(cap > 0 && bytes.length > 0 && bytes.length <= cap, 'OBSERVATION_ARCHIVE_FILES');
    if (name === companionFile) companionBytes = bytes.toString('utf8');
    else observationBytes = bytes.toString('utf8');
  });
  check(parsed.has(observationFile), 'OBSERVATION_FILE_MISSING');
  return { artifact: { id, digest: checksum }, unpacked, expires, observation: parsed.get(observationFile),
    companion: parsed.get(companionFile), observationBytes, companionBytes,
    refs: Object.fromEntries(files.map((file) => [file.name, { id: id + ':' + file.name, digest: file.digest }])) };
}

function currentObservation(observation, { pr, run }) {
  let identity;
  try { identity = validateObservation(observation); }
  catch { throw new IntakeError('OBSERVATION_INVALID'); }
  check(observation.pr === pr.number && observation.head === pr.head && observation.base === pr.base &&
    observation.run_id === run.id && observation.attempt === run.attempt &&
    observation.source.event === run.event && observation.source.status === run.status &&
    observation.source.conclusion === run.conclusion, 'OBSERVATION_SUBJECT');
  return { id: observation.id, digest: identity };
}

function companionHistory(archive, publisher, subject, observationRef) {
  const { companion, companionBytes } = archive;
  const { pr, run } = subject;
  check(companion?.schema === reviewEvidenceSchema && canonicalJson(companion, reviewEvidenceBytes) === companionBytes &&
    companion.preparation === publisher.preparation && fields(companion.observation, ['id', 'digest']) &&
    same(companion.observation, observationRef) &&
    ['PREPARED', 'PARTIAL', 'HELD'].includes(companion.status) &&
    typeof companion.rechecked === 'boolean' && companion.rechecked === (companion.status !== 'HELD') &&
    Array.isArray(companion.issues) && Array.isArray(companion.prior), 'COMPANION_INVALID');
  if (companion.subject === null && companion.status === 'HELD') {
    check(companion.prior.length === 0, 'COMPANION_HISTORY');
    return [];
  }
  check(companion.subject && same(companion.subject, { repository, repository_id: pr.repositoryId, pr: pr.number, head: pr.head,
    base: pr.base, branch: pr.ref, workflow: ordinaryPath, workflow_id: run.workflowId, run: run.id,
    attempt: run.attempt }), 'COMPANION_SUBJECT');
  check(companion.prior.length <= 7 && companion.prior.every((row, index, rows) =>
    fields(row, ['number', 'conclusion', 'adverse']) && positive(row.number) && row.number < Math.min(run.attempt, 8) &&
    (index === 0 || rows[index - 1].number < row.number) &&
    completedConclusions.includes(row.conclusion) &&
    Array.isArray(row.adverse) && row.adverse.length <= 200 &&
    new Set(row.adverse.map((job) => job?.id)).size === row.adverse.length &&
    row.adverse.every((job) => fields(job, ['id', 'conclusion']) && positive(job.id) &&
      ['neutral', ...failedConclusions].includes(job.conclusion))), 'COMPANION_HISTORY');
  return companion.prior.filter((row) => row.conclusion !== 'success' || row.adverse.length).map((row) => ({
    run: run.id, attempt: row.number, conclusion: row.conclusion, jobs: row.adverse.map(({ id }) => id),
    url: `${web}/actions/runs/${run.id}/attempts/${row.number}`,
  }));
}

function companionProof(companion, { pr }, observation) {
  check(fields(companion.gates, gateNames) && fields(companion.related, relatedNames) &&
    gateNames.every((name) => Array.isArray(companion.gates[name]) &&
      (companion.status === 'HELD' ? companion.gates[name].length <= (shardCounts[name] ?? 1) :
        companion.gates[name].length === (shardCounts[name] ?? 1)) &&
      companion.gates[name].every((row) => row && typeof row === 'object' && !Array.isArray(row))) &&
    relatedNames.every((name) => ['MISSING', 'COMPLETED', 'PENDING', 'UNAVAILABLE'].includes(companion.related[name]?.status)) &&
    (companion.selection === null || (fields(companion.selection?.flags, gateNames) &&
      gateNames.every((name) => typeof companion.selection.flags[name] === 'boolean'))) &&
    (companion.integration === null || (sha(companion.integration?.sha) && positive(companion.integration.job) &&
      same(companion.integration.parents ?? null, [pr.base, pr.head]))), 'COMPANION_PROOF_SHAPE');
  const unresolvedGates = gateNames.filter((name) => companion.gates[name].some((row) => row.issue || row.receipt_issue));
  const aggregate = observation.evidence?.aggregate;
  const explanation = companion.aggregate_failure;
  if (explanation !== undefined) {
    const { job, step, log_digest, gate, failed_job } = explanation;
    const rows = companion.gates[gate];
    check(fields(explanation, ['job', 'step', 'log_digest', 'gate', 'failed_job']) &&
      gateNames.includes(gate) && !['unit', 'e2e'].includes(gate) && positive(step) && hash(log_digest) &&
      observation.classification === 'REVIEW_FAILURE' && observation.source.conclusion === 'failure' &&
      aggregate?.id === job && aggregate.conclusion === 'failure' && positive(failed_job) &&
      companion.selection?.flags[gate] === true && rows?.length === 1 && rows[0].jobs?.length === 1 &&
      rows[0].jobs[0].id === failed_job && rows[0].jobs[0].conclusion === 'failure' &&
      !unresolvedGates.includes(gate) && observation.evidence.non_success.some((entry) =>
        entry.id === failed_job && entry.name === rows[0].name && entry.conclusion === 'failure'), 'COMPANION_AGGREGATE_FAILURE');
  }
  check(companion.status !== 'PREPARED' || aggregate?.conclusion === 'success' || explanation !== undefined,
    'COMPANION_AGGREGATE_FAILURE');
  const partial = companion.issues.length > 0 || unresolvedGates.length > 0 ||
    relatedNames.some((name) => companion.related[name].status !== 'COMPLETED');
  check(companion.status === 'HELD' || companion.status === (partial ? 'PARTIAL' : 'PREPARED'), 'COMPANION_STATUS');
  return { integration: companion.integration?.sha ?? null, selection: companion.selection?.flags ?? null, unresolvedGates,
    plan: companion.related[relatedNames[0]].status, traceability: companion.related[relatedNames[1]].status,
    issues: companion.issues.length, selectionConflict: companion.issues.includes('GATE_SELECTION_CONFLICT') };
}

async function savedIssue(provider, approved, pr, { python, pythonPin }, checkTime) {
  const issue = await provider.json('/issues/' + approved.issue);
  check(issue?.number === approved.issue && issue.state === 'open' && !issue.pull_request &&
    issue.repository_url === repositoryApi && typeof issue.body === 'string' &&
    Buffer.byteLength(issue.body) <= 256 * 1024 && sha256(issue.body) === approved.issueDigest, 'SAVED_ISSUE_IDENTITY_OR_DIGEST');
  const source = await pinContents(provider, pr.base, { path: parserPath, digest: approved.parserDigest });
  checkTime(2000);
  if (python !== defaultParserPython && python !== pythonPin?.path) {
    throw Object.assign(new IntakeError('SAVED_V3_PARSER'), { parserDiagnostic: 'PYTHON_PIN' });
  }
  let parsed;
  try {
    const parseSaved = mergedV3Parser({ source: new TextDecoder('utf-8', { fatal: true }).decode(source),
      revision: pr.base, pythonPin });
    parsed = parseSaved(issue);
  } catch (error) {
    throw Object.assign(new IntakeError('SAVED_V3_PARSER'), { parserDiagnostic: parserFailureCategory(error) });
  }
  check(parsed.issueBodyDigest === approved.issueDigest && parsed.parser_digest === approved.parserDigest &&
    parsed.parser_revision === pr.base && parsed.branch === pr.ref, 'SAVED_V3_BRANCH_OR_PIN');
  return { body: { id: 'github-issue:' + issue.number, digest: parsed.issueBodyDigest }, branch: parsed.branch,
    parser: { id: 'parser-' + parsed.parser_revision, digest: parsed.parser_digest },
    revision: parsed.parser_revision, taskKind: parsed.taskKind, dependencyPolicy: parsed.dependencyPolicy };
}

export async function reviewIntake(approved, { token, fetcher = fetch, python = defaultParserPython, pythonPin,
  now = Date.now, clock = () => performance.now(), capture, signal } = {}) {
  check(fields(approved, ['issue', 'pr', 'publisher', 'preparation', 'issueDigest', 'parserDigest']) &&
    [approved.issue, approved.pr, approved.publisher].every(positive) && sha(approved.preparation) &&
    hash(approved.issueDigest) && hash(approved.parserDigest), 'APPROVED_INTAKE_INPUT');
  const started = clock();
  const expired = () => signal?.aborted || clock() - started >= budget.deadlineMs;
  const checkTime = (reserve = 0) => check(!expired() && clock() - started + reserve < budget.deadlineMs, 'TIMEOUT');
  const provider = githubEvidenceProvider(token, fetcher, { ...budget, expired });
  let subject, saved, publisher, archive, observationRef, projected, proof, companionSummary, timer;
  let status = 'HELD', parserDiagnostic;
  let historical = [];
  const issues = [];
  // Return facts accumulated in this invocation. Only the final projection can
  // supply current snapshot rows, after both provider rechecks finish.
  const retrieve = async () => {
    const workflowId = await workflow(provider, ordinaryPath, 'test-and-deploy');
    subject = await readSubject(provider, approved.pr, workflowId);
    check(subject.run.status === 'completed', 'ORDINARY_ATTEMPT_PENDING');
    const publisherId = await workflow(provider, publisherPath, 'Ordinary CI review observation');
    const pub = await readPublisher(provider, approved, publisherId, subject.pr.repositoryId);
    const checkout = await publisherCheckout(provider, pub, approved.preparation);
    publisher = { ...pub, preparation: approved.preparation, checkout };
    archive = await readArchive(provider, pub, subject.pr.repositoryId, now());
    check(same(pub, await readPublisher(provider, approved, publisherId, subject.pr.repositoryId)), 'PUBLISHER_CHANGED');
    observationRef = currentObservation(archive.observation, subject);
    if (archive.companionBytes !== undefined) {
      historical = companionHistory(archive, publisher, subject, observationRef);
      proof = companionProof(archive.companion, subject, archive.observation);
    }
    saved = await savedIssue(provider, approved, subject.pr, { python, pythonPin }, checkTime);
    let final;
    try { final = await readSubject(provider, approved.pr, workflowId); }
    catch (error) {
      if (error instanceof IntakeError && error.message !== 'TIMEOUT') throw new IntakeError('CURRENT_PR_OR_RUN_CHANGED');
      throw error;
    }
    check(same(final, subject), 'CURRENT_PR_OR_RUN_CHANGED');
    const at = now();
    check(positive(at) && at < archive.expires, 'OBSERVATION_ARCHIVE_EXPIRED_OR_DATES');
    checkTime();
    check(archive.companionBytes !== undefined, 'COMPANION_MISSING');
    check(archive.companion.subject !== null, 'COMPANION_SUBJECT_UNAVAILABLE');
    const { pr, run } = subject;
    const current = { repository, pr: pr.number, head: pr.head, base: pr.base, branch: pr.ref,
      run: run.id, attempt: run.attempt, at, preparation: publisher.preparation };
    const references = { pull: reference('github-pr:' + pr.number, subject),
      observation: archive.refs[observationFile], companion: archive.refs[companionFile] };
    // The verifier is private to this retrieval. Its inputs come from the
    // provider and verified archive bytes, with the artifact's assertions
    // bound to those inputs by the projection.
    const binding = { current, references, observationDigest: observationRef.digest };
    try {
      projected = projectReviewEvidence({ companionBytes: archive.companionBytes, observation: archive.observation,
        current, references }, { verify: (boundary, value) => boundary === 'review_evidence_retrieval' && same(value, binding) });
    } catch { throw new IntakeError('COMPANION_PROJECTION'); }
    companionSummary = projected.summary;
    status = projected.status;
    if (status !== 'PREPARED') issues.push('COMPANION_' + status);
    if (archive.observation.classification === 'HELD') {
      status = 'HELD';
      issues.push('OBSERVATION_HELD');
    }
  };
  try {
    if (signal) await retrieve();
    else await Promise.race([retrieve(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new IntakeError('TIMEOUT')), budget.deadlineMs);
    })]);
  } catch (error) {
    if (error instanceof IntakeError && error.message === 'SAVED_V3_PARSER') parserDiagnostic = error.parserDiagnostic;
    issues.push(clock() - started >= budget.deadlineMs ? 'TIMEOUT' :
      error instanceof IntakeError ? error.message : codeOf(error));
  } finally { clearTimeout(timer); }

  const observation = observationRef ? archive.observation : null;
  const failures = historical.slice();
  if (observation?.classification === 'REVIEW_FAILURE') {
    failures.push({ run: observation.run_id, attempt: observation.attempt, conclusion: observation.source.conclusion,
      jobs: observation.evidence.non_success.filter((job) => failedConclusions.includes(job.conclusion)).map(({ id }) => id),
      url: observation.source.url });
  }
  const semantic = { repository, issue: approved.issue, pr: approved.pr, preparation: approved.preparation,
    issueDigest: approved.issueDigest, parserDigest: approved.parserDigest,
    subject: subject ?? null, saved: saved ?? null, observation: observationRef ?? null,
    companion: companionSummary ?? null, status, issues, failures };
  const action = status === 'HELD' ? 'Resolve the held evidence using the manual review route.' :
    observation.classification === 'REVIEW_FAILURE' ? 'Review the affected contract and all sibling failures for this attempt.' :
    'Review this exact attempt and each applicable acceptance gate.';
  const summary = `Issue #${approved.issue}, PR #${approved.pr}${subject ? `, run ${subject.run.id} attempt ${subject.run.attempt}` : ''}. ` +
    `${status}${issues.length ? ' (' + issues.join(', ') + ')' : ''}. ${action}`;
  const request = { schema: 'GF_CI_REVIEW_REQUEST_V1', key: digest(semantic), status, summary, next: action,
    delivery: 'UNAVAILABLE', review: 'NOT_REVIEWED', applicableGates: reviewGates, issues, failures,
    ...(parserDiagnostic && { parserDiagnostic }),
    jobUrlTemplate: web + '/actions/runs/{run}/job/{job}',
    subject: { repository, issue: approved.issue, pr: approved.pr, preparation: approved.preparation,
      pull: subject?.pr ?? null, run: subject?.run ?? null },
    evidence: { saved: saved ?? null, publisher: publisher ?? null, artifact: archive?.artifact ?? null,
      files: archive?.refs ?? null, observation: observationRef ?? null, projection: companionSummary ?? null,
      run: subject ? reference(`github-run:${subject.run.id}:${subject.run.attempt}`, subject.run) : null },
    proof: proof ?? null,
    snapshot: { pr: status === 'HELD' ? null : projected.pr, observations: projected ? [projected.attachment] : [] },
    resources: { ...provider.measurements(), unpacked_bytes: archive?.unpacked ?? 0,
      elapsed_ms: Math.max(0, Math.round(clock() - started)) } };
  canonicalJson(request, requestBytes);
  if (status !== 'HELD') capture?.({ attachment: projected.attachment, observationBytes: archive.observationBytes,
    companionBytes: archive.companionBytes,
    references: { observation: archive.refs[observationFile], companion: archive.refs[companionFile], pull: projected.pr.evidence },
    pr: projected.pr, preparation: publisher.preparation, publisher: { id: publisher.id, event: publisher.event } });
  return request;
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const [issue, pr, publisher, preparation, issueDigest, parserDigest, ...options] = process.argv.slice(2);
    const id = (value) => /^[1-9]\d{0,15}$/.test(value ?? '') ? Number(value) : null;
    check(parserDigest, 'APPROVED_INTAKE_INPUT');
    const result = await reviewIntake({ issue: id(issue), pr: id(pr), publisher: id(publisher), preparation,
      issueDigest, parserDigest }, { token: process.env.GITHUB_TOKEN, ...parserPythonOptions(options) });
    process.stdout.write(canonicalJson(result, requestBytes) + '\n');
    process.stderr.write(result.summary + '\n');
    if (result.status === 'HELD') process.exitCode = 1;
  } catch (error) {
    process.stderr.write('Review intake unavailable (' + (error instanceof IntakeError ? error.message : codeOf(error)) + ').\n');
    process.exitCode = 1;
  }
}
