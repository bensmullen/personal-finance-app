import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { artifactEvidence, codeOf, githubEvidenceProvider, integrationParents,
  parseEvidenceJson, pinContents, readCheckoutObservation, validateRun } from '../../ci/goal-framework-evidence.mjs';
import { shardArtifact, shardJobs } from '../../ci/test-shard-config.mjs';
import { sha256 } from './authorization.mjs';
import { canonicalJson } from './contracts.mjs';
import { associatedRun, jobsForAttempt, observeCI, reviewEvidenceBytes, reviewEvidenceSchema, validateObservation } from './events.mjs';

const mib = 1024 ** 2;
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const safeBranch = (value) => typeof value === 'string' && /^[A-Za-z0-9_.\/-]{1,240}$/.test(value);
const workflowFile = '.github/workflows/test.yml';
const plannerFile = 'tools/ci/verification-plan.mjs';
const related = ['goal-framework-plan.yml', 'issue-milestone-traceability.yml'];
const gates = { spec: ['spec'], architecture: ['architecture'], tooling: ['codex-tooling'],
  typecheck: ['typecheck'], unit: shardJobs('unit'), build: ['build'],
  feasibility: ['forecast-feasibility'], e2e: shardJobs('e2e') };
const gateNames = Object.keys(gates);
const gateJobs = new Set(Object.values(gates).flat());
const pass = (job) => job?.status === 'completed' && job.conclusion === 'success';
const unique = (rows) => new Set(rows).size === rows.length;
const exactJob = (jobs, name) => {
  const matches = jobs.filter((job) => job.name === name);
  return matches.length === 1 ? matches[0] : null;
};

function fixedCode(error, codes) {
  return codes.includes(error?.message) ? error.message : codeOf(error);
}

function commandLines(bytes, job, stepName, marker) {
  const steps = (job.steps ?? []).filter(({ name }) => name === stepName);
  if (steps.length !== 1 || steps[0].status !== 'completed' || steps[0].conclusion === 'skipped') return null;
  const start = Date.parse(steps[0].started_at), end = Date.parse(steps[0].completed_at);
  if (!Number.isFinite(start) || !(end >= start)) return null;
  // GitHub job logs prefix every stdout line with a runner timestamp. Read
  // only the pinned command's step. Store the booleans and a log digest.
  const lines = [];
  let group = false;
  let commands = 0;
  for (const line of bytes.toString('utf8').split('\n')) {
    const match = /^(\S{20,40}) (.*)\r?$/.exec(line);
    if (!match) continue;
    const time = Date.parse(match[1]);
    const message = match[2].replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
    if (!(time >= start && time < end + 1000)) continue;
    if (message.startsWith('##[group]Run ')) {
      group = message.startsWith(marker);
      if (group) commands++;
      else if (lines.length) break;
    }
    if (group) lines.push(message);
  }
  return commands === 1 ? { lines, step: steps[0].number } : null;
}

function selectionFromLog(bytes, job) {
  const parsed = commandLines(bytes, job, 'Select verification gates from changed surface',
    '##[group]Run node tools/ci/verification-plan.mjs ');
  if (!parsed) return null;
  const { lines, step } = parsed;
  const first = lines.indexOf('{'), last = lines.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  const value = parseEvidenceJson(Buffer.from(lines.slice(first, last + 1).join('\n')));
  if (Object.keys(value?.gates ?? {}).length !== gateNames.length ||
    !gateNames.every((name) => typeof value.gates[name] === 'boolean')) return null;
  return { job: job.id, step, source: 'PINNED_PLANNER_STDOUT', flags: Object.fromEntries(gateNames.map((name) => [name, value.gates[name]])) };
}

function selectionFromAggregate(bytes, job) {
  const parsed = commandLines(bytes, job, 'Require every selected gate', '##[group]Run test "$PLAN" = success');
  if (!parsed || !parsed.lines.includes('    PLAN: success')) return null;
  const flags = {};
  for (const name of gateNames) {
    const key = name === 'architecture' ? 'ARCH' : name.toUpperCase();
    const matches = parsed.lines.filter((line) => line.startsWith(`    ${key}_ENABLED: `));
    const enabled = matches[0]?.slice(`    ${key}_ENABLED: `.length);
    if (matches.length !== 1 || !['true', 'false'].includes(enabled)) return null;
    flags[name] = enabled === 'true';
  }
  return { job: job.id, step: parsed.step, log_digest: sha256(bytes), source: 'PROVIDER_REPORTED_AGGREGATE_ENV', flags };
}

// A failed aggregate can be fully explained by an observed selected gate.
// Require the pinned workflow's failing gate step and its own log, in addition
// to the independently collected planner, integration and job evidence. Shard
// failures still require their separate receipts; other gaps remain partial.
function explainedAggregateFailure(state, data, aggregate, bytes) {
  if (!bytes || data.run.conclusion !== 'failure' || aggregate?.conclusion !== 'failure' ||
    !exactJobProvenance(aggregate, data.run) || !state.integration || !state.selection) return null;
  const parsed = commandLines(bytes, aggregate, 'Require every selected gate', '##[group]Run test "$PLAN" = success');
  const selection = selectionFromAggregate(bytes, aggregate);
  if (!parsed || !selection || gateNames.some((name) => selection.flags[name] !== state.selection.flags[name]) ||
    aggregate.steps.find(({ number }) => number === parsed.step)?.conclusion !== 'failure') return null;
  const failures = gateNames.filter((name) => state.selection.flags[name] && name !== 'unit' && name !== 'e2e' &&
    parsed.lines.includes(`Selected gate ${name} did not succeed (failure). Browser shards require selected typecheck/build/feasibility success.`));
  if (failures.length !== 1) return null;
  const [gate] = failures;
  const [row] = state.gates[gate];
  const job = row?.jobs[0];
  const key = gate === 'architecture' ? 'ARCH' : gate.toUpperCase();
  if (row?.issue || row?.jobs.length !== 1 || job?.conclusion !== 'failure' ||
    !parsed.lines.includes(`    ${key}: failure`)) return null;
  return { job: aggregate.id, step: parsed.step, log_digest: selection.log_digest, gate, failed_job: job.id };
}

function exactJobProvenance(job, run) {
  return job.head_sha === run.head_sha && Array.isArray(job.steps) && job.steps.length <= 64 &&
    job.steps.every((step) => positive(step?.number)) && unique(job.steps.map(({ number }) => number));
}

async function inspectIntegration(provider, state, data) {
  const plan = exactJob(data.jobs, 'verification-plan');
  const aggregate = exactJob(data.jobs, 'test');
  const witnesses = [plan, aggregate, ...data.jobs.filter((job) => gateJobs.has(job.name))];
  for (const job of witnesses) {
    if (!job || (await data.checkout(job)) === null) continue;
    const observed = state.checkouts[job.id];
    try {
      const parents = await integrationParents(provider, observed.sha, data.pr.base, data.pr.head);
      // Trust the log layout and the producer of the selection only when the
      // corresponding tested files match this trusted checkout byte for byte.
      await pinContents(provider, observed.sha, { path: workflowFile,
        digest: sha256(readFileSync(new URL('../../../' + workflowFile, import.meta.url))) });
      state.integration = { sha: observed.sha, parents, job: job.id };
    } catch (error) {
      state.issues.push(codeOf(error));
    }
    // A second checkout cannot undo a contradictory first checkout.
    break;
  }
  if (!state.integration) state.issues.push('INTEGRATION_UNAVAILABLE');
  if (plan && pass(plan) && state.integration && (await data.checkout(plan))?.sha === state.integration.sha) {
    try {
      await pinContents(provider, state.integration.sha, { path: plannerFile,
        digest: sha256(readFileSync(new URL('../../../' + plannerFile, import.meta.url))) });
      state.selection = selectionFromLog(data.planLog(), plan);
    } catch (error) {
      state.issues.push(codeOf(error));
    }
  }
  if (state.integration && aggregate && exactJobProvenance(aggregate, data.run)) {
    try {
      const bytes = await data.aggregateLog(aggregate.id);
      const observed = selectionFromAggregate(bytes, aggregate);
      if (observed && !state.selection) {
        state.selection = observed;
        state.issues.push('PLANNER_SELECTION_UNAVAILABLE');
      } else if (observed && gateNames.some((name) => observed.flags[name] !== state.selection.flags[name])) {
        state.selection = null;
        state.issues.push('GATE_SELECTION_CONFLICT');
      }
    } catch (error) {
      state.issues.push(codeOf(error));
    }
  }
  if (!state.selection) state.issues.push('GATE_SELECTION_UNAVAILABLE');
}

async function priorAttempts(provider, state, { pr, run, workflow }) {
  if (run.run_attempt > 8) state.issues.push('HISTORICAL_ATTEMPT_LIMIT');
  for (let number = 1; number < Math.min(run.run_attempt, 8); number++) {
    const route = `/actions/runs/${run.id}/attempts/${number}`;
    try {
      const attempt = await provider.json(route);
      validateRun(attempt, run, workflow, { pr: pr.number, head_sha: pr.head, base_sha: pr.base },
        { repoId: pr.repositoryId, branch: pr.ref });
      const identity = associatedRun(attempt, workflow.id, pr);
      if (identity.attempt !== number) throw new Error();
      const prior = { number, conclusion: identity.conclusion, adverse: [] };
      state.prior.push(prior);
      const inventory = await provider.list(route + '/jobs', 'jobs');
      const jobs = jobsForAttempt(inventory.filter((job) => {
        const known = job.head_sha === run.head_sha;
        if (!known && !state.issues.includes('HISTORICAL_JOB_PROVENANCE')) state.issues.push('HISTORICAL_JOB_PROVENANCE');
        return known;
      }), identity);
      prior.adverse = jobs.filter((job) => !['success', 'skipped'].includes(job.conclusion))
        .map(({ id, conclusion }) => ({ id, conclusion }));
    } catch (error) {
      state.issues.push(fixedCode(error, ['JOBS_MISSING', 'JOB_IDENTITY_UNKNOWN', 'JOB_STATUS_UNKNOWN']));
    }
  }
}

async function inspectShards(provider, state, { pr, run, jobs, checkout, now, unpacked }) {
  let artifacts;
  for (const [gate, names] of Object.entries(gates)) {
    const selected = state.selection?.flags[gate] ?? null;
    for (const name of names) {
      const matches = jobs.filter((job) => job.name === name);
      const row = { name, jobs: matches.map(({ id, conclusion }) => ({ id, conclusion })) };
      state.gates[gate].push(row);
      if (matches.length !== 1) {
        if (selected === true || matches.length > 1) row.issue = 'MISSING_OR_AMBIGUOUS_JOB';
        continue;
      }
      const job = matches[0];
      if (!exactJobProvenance(job, run)) row.issue = 'JOB_PROVENANCE';
      if (job.conclusion === 'skipped') {
        if (selected === true) row.issue ??= 'SELECTED_JOB_SKIPPED';
        continue;
      }
      if (selected === false) row.issue ??= 'EXCLUDED_JOB_EXECUTED';
      const actual = await checkout(job);
      if (!state.integration || actual?.sha !== state.integration.sha) row.issue ??= 'JOB_CHECKOUT_UNVERIFIED';
      if (gate !== 'unit' && gate !== 'e2e') continue;
      if (run.run_attempt !== 1) { row.receipt_issue = 'ARTIFACT_ATTEMPT_UNKNOWN'; continue; }
      // The checked-out integration, not the current mutable PR merge ref,
      // determines the name. Keep inspecting siblings after any one fails.
      if (!state.integration) { row.receipt_issue = 'INTEGRATION_UNAVAILABLE'; continue; }
      try {
        artifacts ??= await provider.list(`/actions/runs/${run.id}/artifacts`, 'artifacts').then(
          (items) => unique(items.map(({ id }) => id)) ? { items } : { issue: 'DUPLICATE_ARTIFACT_ID' },
          (error) => ({ issue: codeOf(error) }));
        if (artifacts.issue) { row.receipt_issue = artifacts.issue; continue; }
        const index = names.indexOf(name) + 1;
        const artifactName = shardArtifact(gate, index, state.integration.sha);
        row.artifacts = artifacts.items.filter((item) => item.name === artifactName && positive(item.id))
          .slice(0, 4).map(({ id }) => id).sort((a, b) => a - b);
        if (row.artifacts.length > 1) { row.receipt_issue = 'ARTIFACT_MISSING_OR_DUPLICATE'; continue; }
        const result = await artifactEvidence(provider, artifacts.items, artifactName, run, pr.repositoryId,
          now, unpacked, { job: name, files: ['execution.json', 'assignment.json', 'report.json'] },
          { merge_candidate_sha: state.integration.sha }, new Set(), null, true);
        const { id, digest, bytes, assignment_digest, assigned, inventory, report_valid, cases, execution, failures, failure_count } = result;
        row.receipt = { id, digest, bytes, assignment_digest, assigned, inventory, report_valid, cases, execution,
          outcome: result.outcome, failures, failure_count };
        if (failure_count > failures.length) row.receipt_issue = 'FAILURE_DETAILS_TRUNCATED';
        else if (!report_valid || !execution.passed) row.receipt_issue = 'SHARD_REPORT_OR_EXECUTION_UNSUCCESSFUL';
      } catch (error) {
        row.receipt_issue = codeOf(error);
      }
    }
    if (gate !== 'unit' && gate !== 'e2e') continue;
    const receipts = state.gates[gate].flatMap(({ receipt }) => receipt ? [receipt] : []);
    const assignments = new Set(receipts.map(({ assignment_digest }) => assignment_digest));
    state.assignments[gate] = { checked: receipts.length, expected: names.length,
      complete: receipts.length === names.length && assignments.size === 1 };
    if (assignments.size > 1) state.issues.push('SHARD_ASSIGNMENT_DRIFT_' + gate.toUpperCase());
  }
}

async function relatedWorkflow(provider, file, pr) {
  try {
    const route = `/actions/workflows/${file}/runs?event=pull_request&head_sha=${pr.head}`;
    const runs = await provider.list(route, 'workflow_runs');
    if (!unique(runs.map(({ id }) => id))) throw new Error();
    const matching = runs.filter((run) => run.head_sha === pr.head && run.head_branch === pr.ref);
    if (!matching.length) return { status: 'MISSING', applicability: 'UNKNOWN' };
    if (!positive(matching[0].workflow_id) || !unique(matching.map(({ run_number }) => run_number))) throw new Error();
    const [latest] = matching.map((run) => associatedRun(run, matching[0].workflow_id, pr, '.github/workflows/' + file))
      .sort((a, b) => b.number - a.number);
    return { authority: 'PROVIDER_REPORTED', status: latest.status === 'completed' ? 'COMPLETED' : 'PENDING',
      run: latest.id, attempt: latest.attempt, conclusion: latest.conclusion, applicability: 'UNKNOWN' };
  } catch (error) {
    return { status: 'UNAVAILABLE', applicability: 'UNKNOWN', reason: codeOf(error) };
  }
}

async function collect(provider, state, data) {
  const { pr, run, jobs, recheck } = data;
  let planLog;
  let aggregateLog;
  const attempted = new Set();
  const checkout = async (job) => {
    if (!attempted.has(job.id)) {
      attempted.add(job.id);
      try {
        if (!exactJobProvenance(job, run)) throw new Error('JOB_PROVENANCE');
        const logs = { async jobLog(id) {
          const bytes = job.name === 'test' ? await readAggregate(id) : await provider.jobLog(id);
          if (job.name === 'verification-plan') planLog = bytes;
          return bytes;
        } };
        state.checkouts[job.id] = await readCheckoutObservation(logs, job, job.steps);
      } catch (error) {
        state.checkout_issues[job.id] = fixedCode(error, ['JOB_PROVENANCE']);
      }
    }
    return state.checkouts[job.id] ?? null;
  };
  const readAggregate = (id) => aggregateLog ??= provider.jobLog(id);
  const details = { ...data, checkout, planLog: () => planLog, aggregateLog: readAggregate };
  await inspectIntegration(provider, state, details);
  planLog = undefined;
  const aggregate = exactJob(jobs, 'test');
  if (pass(aggregate) && (!state.integration || (await checkout(aggregate))?.sha !== state.integration.sha)) {
    state.issues.push('AGGREGATE_CHECKOUT_UNVERIFIED');
  }
  await inspectShards(provider, state, details);
  if (!pass(aggregate)) {
    const explanation = explainedAggregateFailure(state, data, aggregate, await aggregateLog?.catch(() => null));
    if (explanation) state.aggregate_failure = explanation;
    else state.issues.push('AGGREGATE_NOT_SUCCESSFUL');
  }
  aggregateLog = undefined;
  await priorAttempts(provider, state, data);
  for (const file of related) state.related[file] = await relatedWorkflow(provider, file, pr);
  try {
    const current = await recheck({ get: provider.json, list: provider.list });
    if (current.check_suite_id !== run.check_suite_id || current.workflow_id !== run.workflow_id) throw new Error('CI_CHANGED');
    state.rechecked = true;
  } catch (error) {
    state.issues.push(fixedCode(error, ['PR_CHANGED', 'CI_CHANGED', 'PR_NOT_OPEN', 'PR_ASSOCIATION_MISMATCH', 'RUN_HEAD_MISMATCH']));
  }
}

function encode(state) {
  try { return canonicalJson(state, reviewEvidenceBytes); }
  catch {
    // Preserve the subject and the observation's own failure links on overflow.
    const { schema, subject, observation, preparation, authority, resources, jobs, prior, integration, selection, related } = state;
    const gates = Object.fromEntries(Object.entries(state.gates).map(([name, rows]) => [name,
      rows.map(({ name, jobs, receipt, artifacts }) => ({ name, jobs: jobs.map(({ id }) => id), artifacts: artifacts ?? [],
        receipt: receipt ? { id: receipt.id, digest: receipt.digest } : null }))]));
    const compact = { schema, subject, observation, preparation, authority, resources, jobs, prior, integration, selection, related, gates,
      status: 'HELD', rechecked: false, issues: ['COMPANION_TRUNCATED'] };
    return canonicalJson(compact, reviewEvidenceBytes);
  }
}

export async function prepareReviewEvidence(input, { token, fetcher = fetch, revision,
  now = Date.now, clock = () => performance.now(), publishObservation } = {}) {
  const started = clock();
  let data;
  const observation = await observeCI(input, { token, fetcher, now: clock, capture: (value) => { data = value; } });
  publishObservation?.(observation);
  const observationDigest = validateObservation(observation);
  const subject = data && safeBranch(data.pr.ref) ? { repository: observation.repository, repository_id: data.pr.repositoryId,
    pr: observation.pr, head: observation.head, base: observation.base, branch: data.pr.ref,
    workflow: observation.workflow, workflow_id: data.workflow.id, run: observation.run_id, attempt: observation.attempt } : null;
  const state = { schema: reviewEvidenceSchema, subject, observation: { id: observation.id, digest: observationDigest },
    preparation: sha(revision) ? revision : null, authority: { jobs: 'PROVIDER_REPORTED', checkout_and_receipts: 'MECHANICAL_ONLY',
      independent_check_runs: 'UNAVAILABLE', live_issues: 'UNAVAILABLE', independent_review: 'UNAVAILABLE',
      engineering: 'SEPARATE', financial: 'SEPARATE', uat: 'SEPARATE' },
    status: 'HELD', issues: [], integration: null, selection: null, rechecked: false,
    jobs: data?.jobs.length ? jobsForAttempt(data.jobs, { id: observation.run_id, attempt: observation.attempt }) : [],
    checkouts: {}, checkout_issues: {}, gates: Object.fromEntries(gateNames.map((name) => [name, []])),
    assignments: {}, related: Object.fromEntries(related.map((file) => [file, { status: 'UNAVAILABLE', applicability: 'UNKNOWN' }])), prior: [] };
  const unpacked = { remaining: 128 * mib };
  let provider;
  let archiveReads = 0;
  const available = Math.floor(Math.min(90_000, 120_000 - (clock() - started)));
  if (!subject || !state.preparation || available <= 0) {
    state.issues.push(available <= 0 ? 'TIMEOUT' : 'CURRENT_ATTEMPT_OR_PREPARATION_UNAVAILABLE');
  } else {
    try {
      const deadline = clock() + available;
      provider = githubEvidenceProvider(token, fetcher, { deadlineMs: available, requests: 120 - data.cost.calls,
        apiBytes: 16 * mib - data.cost.bytes, expired: () => clock() >= deadline });
      // With the fixed provider, all outstanding reads share an abort signal.
      // The race also protects artifact publication from a stalled transport.
      let timer;
      try {
        const reader = { ...provider, download(id) { archiveReads++; return provider.download(id); } };
        await Promise.race([collect(reader, state, { ...data, jobs: data.jobs.slice().sort((a, b) => a.id - b.id),
          unpacked, now: now() }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT')), available); })]);
      } finally { clearTimeout(timer); }
      if (clock() >= deadline) throw new Error('TIMEOUT');
    } catch (error) {
      state.rechecked = false;
      state.issues.push(fixedCode(error, ['TIMEOUT']));
    }
    if (state.rechecked && data.jobs.length) state.status = state.issues.length || Object.values(state.gates).flat().some((row) => row.issue || row.receipt_issue) ||
      Object.values(state.related).some(({ status }) => status !== 'COMPLETED') ? 'PARTIAL' : 'PREPARED';
  }
  const measured = provider?.measurements() ?? { requests: 0, api_bytes: 0, archive_bytes: 0, job_log_bytes: 0 };
  // Transport cost has its own record and is excluded from the quiet evidence
  // identity. The manual path and callback can use different request counts.
  state.resources = { ...measured, requests: data ? measured.requests + data.cost.calls : null,
    api_bytes: data ? measured.api_bytes + data.cost.bytes : null, unpacked_bytes: 128 * mib - unpacked.remaining,
    archive_reads: archiveReads, elapsed_ms: Math.max(0, Math.round(clock() - started)) };
  const companionBytes = encode(state);
  return { observation, companionBytes, companion: JSON.parse(companionBytes) };
}

export function renderReviewEvidence(companion) {
  const rows = Object.values(companion.gates ?? {}).flat();
  const issues = [...new Set([...companion.issues, ...rows.flatMap((row) => [row.issue, row.receipt_issue].filter(Boolean))])];
  const code = (value) => '`' + value + '`';
  const tested = companion.integration ? ` · tested ${code(companion.integration.sha)}` : '';
  const history = companion.prior?.filter(({ conclusion, adverse }) => conclusion !== 'success' || adverse.length) ?? [];
  const run = companion.subject?.run;
  const links = history.map(({ number }) => `[attempt ${number}](https://github.com/bensmullen/personal-finance-app/actions/runs/${run}/attempts/${number})`);
  return [`### Reviewer evidence · ${companion.status}${tested}`, '',
    'Download `review-evidence.json` and `observation.json` from `ordinary-ci-observation` for the exact attempt.',
    `${rows.filter(({ receipt }) => receipt).length} shard receipts inspected. Independent dispositions remain open.`,
    ...(links.length ? [`Earlier adverse results are retained for ${links.join(', ')}.`] : []),
    ...(issues.length ? [`Review ${issues.map(code).join(', ')}.`] : []), ''].join('\n');
}
