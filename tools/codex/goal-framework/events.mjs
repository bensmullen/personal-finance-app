import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isCliEntrypoint } from './cli-entrypoint.mjs';
import { canonicalJson, digest } from './contracts.mjs';

const repository = 'bensmullen/personal-finance-app';
const workflowPath = '.github/workflows/test.yml';
const workflowName = 'test-and-deploy';
const web = `https://github.com/${repository}`;
const api = `https://api.github.com/repos/${repository}`;
const limits = { calls: 20, response: 1024 ** 2, bytes: 8 * 1024 ** 2,
  requestMs: 10_000, totalMs: 60_000, page: 20, pages: 3, output: 16 * 1024 };
export const reviewEvidenceSchema = 'GF_CI_REVIEW_EVIDENCE_V1';
export const reviewEvidenceBytes = 64 * 1024;

const statuses = new Set(['completed', 'queued', 'in_progress', 'requested', 'waiting', 'pending']);
const failures = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);
const conclusions = new Set(['success', 'skipped', 'neutral', ...failures]);
const jobNames = new Set(['test', 'verification-plan', 'spec', 'architecture', 'codex-tooling', 'typecheck',
  'unit', 'unit (shard 1/3)', 'unit (shard 2/3)', 'unit (shard 3/3)', 'build', 'forecast-feasibility',
  'e2e', 'e2e (shard 1/4)', 'e2e (shard 2/4)', 'e2e (shard 3/4)', 'e2e (shard 4/4)', 'deploy',
  ...Array.from({ length: 6 }, (_, i) => `unit (shard ${i + 1}/6)`),
  ...Array.from({ length: 8 }, (_, i) => `e2e (shard ${i + 1}/8)`),
  'unit (shard /6)', 'unit (shard ${{ matrix.shard }}/6)',
  'e2e (shard /8)', 'e2e (shard ${{ matrix.shard }}/8)']);

class Held extends Error {}
function requireObservation(condition, reason) {
  if (!condition) throw new Held(reason);
}

const positive = (value) => Number.isSafeInteger(value) && value > 0;
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const knownState = ({ status, conclusion }) => statuses.has(status) &&
  (status === 'completed' ? conclusions.has(conclusion) : conclusion === null);
const isRepository = (repo) => positive(repo?.id) && repo.full_name === repository;

function currentPR(pr, number) {
  requireObservation(pr?.number === number && pr.state === 'open', 'PR_NOT_OPEN');
  const { head, base } = pr;
  requireObservation(isRepository(base?.repo) && isRepository(head?.repo) && head.repo.id === base.repo.id &&
    base.ref === 'main', 'PR_REPOSITORY_OR_TARGET');
  requireObservation(sha(head.sha) && sha(base.sha) && typeof head.ref === 'string' && head.ref.length > 0,
    'PR_REFS_UNKNOWN');
  return { number, repositoryId: base.repo.id, head: head.sha, base: base.sha, ref: head.ref };
}

function runMetadata(run, workflow, pr, path = workflowPath) {
  requireObservation(positive(run?.id) && positive(run.run_number) && positive(run.run_attempt), 'RUN_IDENTITY_UNKNOWN');
  requireObservation(run.workflow_id === workflow && run.path === path && run.event === 'pull_request',
    'WRONG_WORKFLOW_OR_EVENT');
  requireObservation(isRepository(run.repository) && isRepository(run.head_repository) &&
    run.repository.id === pr.repositoryId && run.head_repository.id === pr.repositoryId, 'RUN_REPOSITORY');
  requireObservation(run.head_sha === pr.head && run.head_branch === pr.ref, 'RUN_HEAD_MISMATCH');
  requireObservation(knownState(run), 'RUN_STATUS_UNKNOWN');
  return { id: run.id, number: run.run_number, attempt: run.run_attempt, event: run.event,
    status: run.status, conclusion: run.conclusion };
}

export function associatedRun(run, workflow, pr, path = workflowPath) {
  const source = runMetadata(run, workflow, pr, path);
  requireObservation(Array.isArray(run.pull_requests) && run.pull_requests.length === 1, 'PR_ASSOCIATION_UNKNOWN');
  const [association] = run.pull_requests;
  // The REST association's abbreviated repo objects need only carry the repository ID.
  requireObservation(association?.number === pr.number && association.head?.repo?.id === pr.repositoryId &&
    association.base?.repo?.id === pr.repositoryId && association.head.sha === pr.head &&
    association.base.sha === pr.base && association.head.ref === pr.ref && association.base.ref === 'main',
  'PR_ASSOCIATION_MISMATCH');
  return source;
}

export function jobsForAttempt(jobs, source) {
  requireObservation(Array.isArray(jobs) && jobs.length > 0, 'JOBS_MISSING');
  requireObservation(jobs.length <= limits.page * limits.pages, 'PAGE_LIMIT');
  const seen = new Set();
  return jobs.map((job) => {
    requireObservation(positive(job?.id) && !seen.has(job.id) && job.run_id === source.id &&
      job.run_attempt === source.attempt && typeof job.name === 'string', 'JOB_IDENTITY_UNKNOWN');
    seen.add(job.id);
    requireObservation(knownState(job) && job.status === 'completed', 'JOB_STATUS_UNKNOWN');
    return { id: job.id, name: jobNames.has(job.name) ? job.name : 'unrecognized job', conclusion: job.conclusion,
      url: `${web}/actions/runs/${source.id}/job/${job.id}` };
  }).sort((a, b) => a.id - b.id);
}

// The reader supplies the association-checked, revalidated run and its complete attempt inventory.
export function classifyObservation(source, jobs) {
  if (source.status !== 'completed') return { classification: 'HELD', reason: 'CI_NOT_COMPLETE' };
  const inventory = jobsForAttempt(jobs, source);
  const aggregates = inventory.filter(({ name }) => name === 'test');
  const nonSuccess = inventory.filter(({ conclusion }) => conclusion !== 'success');
  const evidence = { job_count: inventory.length, aggregate: aggregates.length === 1 ? aggregates[0] : null,
    non_success: nonSuccess };
  if (failures.has(source.conclusion) || nonSuccess.some(({ conclusion }) => failures.has(conclusion))) {
    return { classification: 'REVIEW_FAILURE', reason: 'CI_OR_JOB_UNSUCCESSFUL', evidence };
  }
  if (source.conclusion !== 'success') return { classification: 'HELD', reason: 'RUN_NOT_SUCCESSFUL', evidence };
  if (aggregates.length !== 1 || aggregates[0].conclusion !== 'success') {
    return { classification: 'HELD', reason: 'AGGREGATE_NOT_SUCCESSFUL', evidence };
  }
  if (nonSuccess.some(({ conclusion }) => conclusion !== 'skipped')) {
    return { classification: 'HELD', reason: 'JOB_RESULT_INCONCLUSIVE', evidence };
  }
  return { classification: 'CI_REVIEW_CANDIDATE', reason: 'ORDINARY_AGGREGATE_SUCCESS', evidence };
}

function makeReader(token, fetcher, now, stop) {
  requireObservation(typeof token === 'string' && token.length > 0 && !/\s/.test(token), 'TOKEN_UNAVAILABLE');
  const deadline = now() + limits.totalMs;
  let calls = 0;
  let bytes = 0;

  async function json(route) {
    const remaining = deadline - now();
    requireObservation(remaining > 0, 'TIMEOUT');
    requireObservation(++calls <= limits.calls, 'REQUEST_LIMIT');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(remaining, limits.requestMs));
    const started = now();
    const signal = stop ? AbortSignal.any([stop, controller.signal]) : controller.signal;
    const expired = () => signal.aborted || now() >= deadline || now() - started >= limits.requestMs;
    const abort = stop ? null : new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Held('TIMEOUT')), { once: true });
    });
    async function read() {
      const response = await fetcher(api + route, { method: 'GET', redirect: 'manual', cache: 'no-store',
        signal, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28' } });
      if (response.status === 429 || (response.status === 403 &&
          (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
        throw new Held('RATE_LIMITED');
      }
      if (response.status === 401 || response.status === 403) throw new Held('AUTH_OR_PERMISSION');
      requireObservation(response.status < 300 || response.status >= 400, 'REDIRECT_REFUSED');
      requireObservation(response.status === 200, 'API_UNAVAILABLE');
      const cap = Math.min(limits.response, limits.bytes - bytes);
      const length = response.headers.get('content-length');
      requireObservation(length === null || (/^\d+$/.test(length) && Number(length) <= cap), 'BYTE_LIMIT');
      requireObservation(response.body, 'MALFORMED_RESPONSE');
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        requireObservation(!expired(), 'TIMEOUT');
        if (done) break;
        bytes += Math.min(value.byteLength, cap - size);
        size += value.byteLength;
        requireObservation(size <= cap, 'BYTE_LIMIT');
        chunks.push(value);
      }
      let data;
      try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
      catch { throw new Held('MALFORMED_RESPONSE'); }
      requireObservation(data && typeof data === 'object' && !Array.isArray(data), 'MALFORMED_RESPONSE');
      return { data, hasNext: /;\s*rel="next"/.test(response.headers.get('link') ?? '') };
    }
    try {
      const result = await (stop ? read() : Promise.race([abort, read()]));
      requireObservation(!expired(), 'TIMEOUT');
      return result;
    } catch (error) {
      if (expired()) throw new Held('TIMEOUT');
      throw error instanceof Held ? error : new Held('API_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }

  async function list(route, field) {
    const items = [];
    const seen = new Set();
    const separator = route.includes('?') ? '&' : '?';
    let total;
    for (let page = 1; page <= limits.pages; page++) {
      const { data, hasNext } = await json(`${route}${separator}per_page=${limits.page}&page=${page}`);
      const count = data.total_count;
      requireObservation(Number.isSafeInteger(count) && count >= 0 && Array.isArray(data[field]), 'PAGE_INCOMPLETE');
      requireObservation(count <= limits.page * limits.pages, 'PAGE_LIMIT');
      total ??= count;
      requireObservation(count === total && data[field].length === Math.min(limits.page, total - items.length),
        'PAGE_INCOMPLETE');
      for (const item of data[field]) {
        requireObservation(positive(item?.id) && !seen.has(item.id), 'PAGE_INCOMPLETE');
        seen.add(item.id);
        items.push(item);
      }
      if (items.length === total) {
        requireObservation(!hasNext, 'PAGE_INCOMPLETE');
        return items;
      }
    }
    throw new Held('PAGE_LIMIT');
  }

  return { get: async (route) => (await json(route)).data, list, measurements: () => ({ calls, bytes }) };
}

async function latestRun(reader, workflow, pr) {
  const runs = await reader.list(`/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${pr.head}`,
    'workflow_runs');
  requireObservation(runs.length > 0, 'RUN_MISSING');
  requireObservation(runs.every((run) => run.head_sha === pr.head && typeof run.head_branch === 'string' &&
    run.head_branch.length > 0), 'RUN_LIST_UNBOUND');
  // A different branch may also point at this SHA. A newer unbound run on this branch
  // cannot prove it is irrelevant to this PR, so it must prevent an older candidate.
  const matching = runs.filter((run) => run.head_sha === pr.head && run.head_branch === pr.ref)
    .map((run) => runMetadata(run, workflow, pr));
  requireObservation(matching.length > 0, 'RUN_MISSING');
  requireObservation(new Set(matching.map(({ number }) => number)).size === matching.length, 'RUN_ORDER_UNKNOWN');
  return matching.sort((a, b) => b.number - a.number)[0];
}

function observation(prNumber, pr, source, runIdentity, result) {
  const identity = { repository, pr: prNumber, head: pr?.head ?? null, base: pr?.base ?? null,
    run_id: runIdentity?.id ?? null, attempt: runIdentity?.attempt ?? null, classification: result.classification };
  return { schema: 'GF_CI_OBSERVATION_V1', id: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    ...identity, reason: result.reason, workflow: workflowPath,
    source: runIdentity ? { event: source?.event ?? null, status: source?.status ?? null,
      conclusion: source?.conclusion ?? null, url: `${web}/actions/runs/${runIdentity.id}/attempts/${runIdentity.attempt}` } : null,
    pr_url: prNumber ? `${web}/pull/${prNumber}` : null, evidence: result.evidence ?? null,
    review: { integration_sha: 'NOT_REVIEWED', selection_and_shard_receipts: 'NOT_REVIEWED',
      plan: 'NOT_REVIEWED', traceability: 'NOT_REVIEWED', engineering_and_other_applicable_evidence: 'NOT_REVIEWED' },
    delivery: 'UNAVAILABLE' };
}

const exactKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every((key) => Object.hasOwn(obj, key));
const classifiedReasons = new Set(['CI_NOT_COMPLETE', 'CI_OR_JOB_UNSUCCESSFUL', 'RUN_NOT_SUCCESSFUL',
  'AGGREGATE_NOT_SUCCESSFUL', 'JOB_RESULT_INCONCLUSIVE', 'ORDINARY_AGGREGATE_SUCCESS']);
const heldReasons = new Set(['INVALID_INPUT', 'TOKEN_UNAVAILABLE', 'TIMEOUT', 'REQUEST_LIMIT', 'RATE_LIMITED',
  'AUTH_OR_PERMISSION', 'REDIRECT_REFUSED', 'API_UNAVAILABLE', 'BYTE_LIMIT', 'MALFORMED_RESPONSE', 'PAGE_INCOMPLETE',
  'PAGE_LIMIT', 'PR_NOT_OPEN', 'PR_REPOSITORY_OR_TARGET', 'PR_REFS_UNKNOWN', 'RUN_IDENTITY_UNKNOWN',
  'WRONG_WORKFLOW_OR_EVENT', 'RUN_REPOSITORY', 'RUN_HEAD_MISMATCH', 'RUN_STATUS_UNKNOWN', 'PR_ASSOCIATION_UNKNOWN',
  'PR_ASSOCIATION_MISMATCH', 'JOBS_MISSING', 'JOB_IDENTITY_UNKNOWN', 'JOB_STATUS_UNKNOWN', 'RUN_MISSING',
  'RUN_LIST_UNBOUND', 'RUN_ORDER_UNKNOWN', 'CALLBACK_SUPERSEDED', 'CI_CHANGED', 'PR_CHANGED', 'OBSERVATION_UNAVAILABLE']);

// Validate the versioned artifact independently of local provider reads. The
// existing ID identifies a disposition. This digest binds all its semantics.
export function validateObservation(value) {
  canonicalJson(value, limits.output);
  const check = (ok) => requireObservation(ok, 'OBSERVATION_INVALID');
  const { schema, repository: repo, id, pr, head, base, run_id, attempt, classification, workflow,
    reason, pr_url, source, evidence, review, delivery } = value;
  check(exactKeys(value, ['schema', 'repository', 'id', 'pr', 'head', 'base', 'run_id', 'attempt', 'classification',
    'workflow', 'reason', 'pr_url', 'source', 'evidence', 'review', 'delivery']) &&
    schema === 'GF_CI_OBSERVATION_V1' && repo === repository && workflow === workflowPath && delivery === 'UNAVAILABLE' &&
    (pr === null || positive(pr)) && ((head === null && base === null) || (positive(pr) && sha(head) && sha(base))) &&
    ((run_id === null && attempt === null) || (positive(run_id) && positive(attempt))) &&
    pr_url === (pr === null ? null : `${web}/pull/${pr}`));
  const identity = { repository, pr, head, base, run_id, attempt, classification };
  check(id === createHash('sha256').update(JSON.stringify(identity)).digest('hex'));
  check(exactKeys(review, ['integration_sha', 'selection_and_shard_receipts', 'plan', 'traceability',
    'engineering_and_other_applicable_evidence']) && Object.values(review).every((gate) => gate === 'NOT_REVIEWED'));
  check(run_id === null ? source === null : exactKeys(source, ['event', 'status', 'conclusion', 'url']) &&
    source.url === `${web}/actions/runs/${run_id}/attempts/${attempt}` &&
    ((source.event === null && source.status === null && source.conclusion === null) ||
      (source.event === 'pull_request' && knownState(source))));
  if (!classifiedReasons.has(reason)) {
    check(classification === 'HELD' && heldReasons.has(reason) && evidence === null);
    return digest(value);
  }
  check(positive(pr) && sha(head) && sha(base) && source?.event === 'pull_request');
  if (reason === 'CI_NOT_COMPLETE') {
    check(classification === 'HELD' && source.status !== 'completed' && evidence === null);
    return digest(value);
  }
  const validJob = (job) => exactKeys(job, ['id', 'name', 'conclusion', 'url']) && positive(job.id) &&
    (jobNames.has(job.name) || job.name === 'unrecognized job') && conclusions.has(job.conclusion) &&
    job.url === `${web}/actions/runs/${run_id}/job/${job.id}`;
  check(source.status === 'completed' && exactKeys(evidence, ['job_count', 'aggregate', 'non_success']));
  const { job_count, aggregate, non_success } = evidence;
  check(positive(job_count) && job_count <= limits.page * limits.pages && Array.isArray(non_success) &&
    non_success.length <= job_count && non_success.every((job, i) => validJob(job) && job.conclusion !== 'success' &&
      (i === 0 || job.id > non_success[i - 1].id)) &&
    (aggregate === null || (validJob(aggregate) && aggregate.name === 'test')));
  if (aggregate) {
    const job = non_success.find(({ id: jobId }) => jobId === aggregate.id);
    check(aggregate.conclusion === 'success' ? !job && non_success.length < job_count :
      Boolean(job && canonicalJson(job) === canonicalJson(aggregate)));
    check(non_success.filter(({ name }) => name === 'test').length === Number(aggregate.conclusion !== 'success'));
  }
  const failed = failures.has(source.conclusion) || non_success.some(({ conclusion }) => failures.has(conclusion));
  const expected = failed ? 'CI_OR_JOB_UNSUCCESSFUL' : source.conclusion !== 'success' ? 'RUN_NOT_SUCCESSFUL' :
    aggregate?.conclusion !== 'success' ? 'AGGREGATE_NOT_SUCCESSFUL' :
    non_success.some(({ conclusion }) => conclusion !== 'skipped') ? 'JOB_RESULT_INCONCLUSIVE' : 'ORDINARY_AGGREGATE_SUCCESS';
  check(reason === expected && classification === (failed ? 'REVIEW_FAILURE' :
    expected === 'ORDINARY_AGGREGATE_SUCCESS' ? 'CI_REVIEW_CANDIDATE' : 'HELD'));
  return digest(value);
}

export async function observeCI(input, { token, fetcher = fetch, now = () => performance.now(), capture, signal } = {}) {
  let prNumber = null;
  let pr = null;
  let source = null;
  let runIdentity = null;
  try {
    const callback = input?.mode === 'run';
    requireObservation(callback ? positive(input.run) && positive(input.attempt) :
      input?.mode === 'pr' && positive(input.pr), 'INVALID_INPUT');
    if (callback) runIdentity = { id: input.run, attempt: input.attempt };
    else prNumber = input.pr;
    const reader = makeReader(token, fetcher, now, signal);
    const runRoute = (id) => `/actions/runs/${id}`;
    const initial = callback ? await reader.get(runRoute(input.run)) : null;
    if (callback) {
      requireObservation(initial.id === input.run && initial.run_attempt === input.attempt &&
        initial.status === 'completed', 'CALLBACK_SUPERSEDED');
      requireObservation(initial.path === workflowPath && initial.event === 'pull_request', 'WRONG_WORKFLOW_OR_EVENT');
      requireObservation(isRepository(initial.repository) && isRepository(initial.head_repository) &&
        initial.repository.id === initial.head_repository.id, 'RUN_REPOSITORY');
      requireObservation(Array.isArray(initial.pull_requests) && initial.pull_requests.length === 1 &&
        positive(initial.pull_requests[0]?.number), 'PR_ASSOCIATION_UNKNOWN');
      prNumber = initial.pull_requests[0].number;
    }
    const prRoute = `/pulls/${prNumber}`;
    pr = currentPR(await reader.get(prRoute), prNumber);
    const workflow = await reader.get('/actions/workflows/test.yml');
    requireObservation(positive(workflow.id) && workflow.path === workflowPath && workflow.name === workflowName,
      'WRONG_WORKFLOW_OR_EVENT');
    if (callback) source = associatedRun(initial, workflow.id, pr);
    const latest = await latestRun(reader, workflow.id, pr);
    requireObservation(!callback || same(source, latest), 'CALLBACK_SUPERSEDED');
    runIdentity = latest;
    source = associatedRun(initial ?? await reader.get(runRoute(latest.id)), workflow.id, pr);
    requireObservation(same(source, latest), 'CI_CHANGED');
    const jobs = source.status === 'completed' ?
      await reader.list(`${runRoute(source.id)}/attempts/${source.attempt}/jobs`, 'jobs') : [];
    const observedPR = pr;
    async function recheck(read, recordDrift = false) {
      requireObservation(same(await latestRun(read, workflow.id, observedPR), source), 'CI_CHANGED');
      const finalRun = await read.get(runRoute(source.id));
      const finalPR = currentPR(await read.get(prRoute), prNumber);
      if (recordDrift) pr = finalPR;
      requireObservation(same(observedPR, finalPR), 'PR_CHANGED');
      requireObservation(same(associatedRun(finalRun, workflow.id, finalPR), source), 'CI_CHANGED');
      return finalRun;
    }
    const run = await recheck(reader, true);
    const result = observation(prNumber, pr, source, runIdentity, classifyObservation(source, jobs));
    capture?.({ pr, workflow, run, jobs, recheck, cost: reader.measurements() });
    return result;
  } catch (error) {
    return observation(prNumber, pr, source, runIdentity, { classification: 'HELD',
      reason: error instanceof Held ? error.message : 'OBSERVATION_UNAVAILABLE' });
  }
}

export function renderObservation(result) {
  const lines = [`### Ordinary CI · ${result.classification}`, '', `Reason \`${result.reason}\``];
  if (result.pr_url) lines.push(`[PR #${result.pr}](${result.pr_url})`);
  if (result.head) lines.push(`Source head [\`${result.head}\`](${web}/commit/${result.head}) · base \`${result.base}\``);
  if (result.source) lines.push(`[Run ${result.run_id}, attempt ${result.attempt}](${result.source.url}) · ` +
    `${result.source.status ?? 'unknown'} / ${result.source.conclusion ?? (result.source.status ? 'pending' : 'unknown')}`);
  if (result.evidence) {
    const { job_count, aggregate, non_success } = result.evidence;
    const jobLink = (job) => `[${job.name}](${job.url})`;
    lines.push('', `Jobs observed ${job_count} · aggregate ${aggregate ? `${jobLink(aggregate)} (${aggregate.conclusion})` : 'missing or ambiguous'}`);
    for (const job of non_success) lines.push(`- ${jobLink(job)} · ${job.conclusion}`);
  }
  lines.push('', result.classification === 'HELD' ? 'Open the PR checks or reconcile once CI settles.' :
    'Open the exact run attempt for independent review.',
  'Tested integration SHA, gate selection, shard receipts, plan, traceability and applicable engineering evidence await review.',
  'Reviewer delivery unavailable. This summary is available in GitHub Actions.', '', `Observation \`${result.id}\``, '');
  return lines.join('\n');
}

function decimal(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : NaN;
}

async function main() {
  const env = process.env;
  const input = env.GITHUB_EVENT_NAME === 'workflow_run' ?
    { mode: 'run', run: decimal(env.SOURCE_RUN), attempt: decimal(env.SOURCE_ATTEMPT) } :
    { mode: env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? 'pr' : null, pr: decimal(env.SOURCE_PR) };
  const publishObservation = (result) => {
    const json = JSON.stringify(result) + '\n';
    if (Buffer.byteLength(json) > limits.output) throw new Error('Observation size limit exceeded');
    writeFileSync('observation.json', json);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, renderObservation(result));
  };
  let reviewer;
  try { reviewer = await import('./review-evidence.mjs'); }
  catch (error) {
    publishObservation(await observeCI(input, { token: env.GITHUB_TOKEN }));
    throw error;
  }
  const { prepareReviewEvidence, renderReviewEvidence } = reviewer;
  const { companionBytes, companion } = await prepareReviewEvidence(input, {
    token: env.GITHUB_TOKEN, revision: env.GITHUB_SHA, publishObservation,
  });
  writeFileSync('review-evidence.json', companionBytes);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, renderReviewEvidence(companion));
}

if (isCliEntrypoint(import.meta.url)) {
  main().catch(() => {
    process.stderr.write('Ordinary CI observation or companion publication failed.\n');
    process.exitCode = 1;
  });
}
