import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { artifactEvidence, githubEvidenceProvider, inspectEvidenceZip, integrationParents, pinContents,
  readCheckoutObservation, parseEvidenceJson } from '../ci/goal-framework-evidence.mjs';
import { associatedRun, jobsForAttempt } from './goal-framework/events.mjs';
import { shardArtifact, shardJobs } from '../ci/test-shard-config.mjs';
import { hostedUnitRoot, sameIds } from '../ci/collect-test-durations.mjs';

const repository = 'bensmullen/personal-finance-app';
const workflowPath = '.github/workflows/test.yml';
const plannerPath = 'tools/ci/verification-plan.mjs';
const probeMs = 25000;
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const gateJobs = { spec: ['spec'], architecture: ['architecture'], tooling: ['codex-tooling'],
  typecheck: ['typecheck'], unit: shardJobs('unit'), build: ['build'],
  feasibility: ['forecast-feasibility'], e2e: shardJobs('e2e') };

class Uncertain extends Error {}
function requireCI(condition, reason) {
  if (!condition) throw new Uncertain(reason);
}

// Matrix jobs which were never expanded can appear as a single skipped job.
// Such an omission is allowed only when the authenticated planner excluded it.
export function selectedJobs(flags, jobs, conclusion) {
  requireCI(Object.keys(flags ?? {}).length === Object.keys(gateJobs).length &&
    Object.keys(gateJobs).every((gate) => typeof flags[gate] === 'boolean'), 'PLAN_UNKNOWN');
  const selected = ['verification-plan', 'test', ...Object.entries(gateJobs)
    .filter(([gate]) => flags[gate]).flatMap(([, names]) => names)];
  const excluded = new Set(['deploy', ...Object.entries(gateJobs)
    .filter(([gate]) => !flags[gate]).flatMap(([, names]) => names)]);
  for (const [gate, count] of [['unit', 6], ['e2e', 8]]) {
    if (!flags[gate]) for (const name of [gate, `${gate} (shard /${count})`,
      `${gate} (shard \${{ matrix.shard }}/${count})`]) {
      // The literal template form is also emitted by Actions for omitted matrices.
      excluded.add(name);
    }
  }
  const byName = new Map();
  for (const job of jobs) {
    requireCI(!byName.has(job.name), 'DUPLICATE_JOB');
    byName.set(job.name, job);
    requireCI(selected.includes(job.name) ? ['success', 'failure'].includes(job.conclusion) :
      excluded.has(job.name) && job.conclusion === 'skipped', 'UNCERTAIN_OR_UNPLANNED_JOB');
  }
  requireCI(selected.every((name) => byName.has(name)), 'MISSING_SELECTED_JOB');
  requireCI(byName.get('verification-plan').conclusion === 'success', 'PLAN_FAILED');
  const failed = selected.filter((name) => name !== 'test' && byName.get(name).conclusion === 'failure');
  requireCI(failed.length ? conclusion === 'failure' && byName.get('test').conclusion === 'failure' :
    conclusion === 'success' && byName.get('test').conclusion === 'success', 'AGGREGATE_UNEXPLAINED');
  return { selected, failed };
}

function stepLines(bytes, step) {
  const start = Date.parse(step?.started_at), end = Date.parse(step?.completed_at);
  requireCI(Number.isFinite(start) && end >= start, 'STEP_LOG_UNKNOWN');
  return bytes.toString('utf8').split('\n').flatMap((line) => {
    const match = /^(\S{20,40}) (.*)\r?$/.exec(line);
    const time = Date.parse(match?.[1]);
    return time >= start && time < end + 1000 ? [match[2].replace(/\x1b\[[0-9;]*m/g, '').trimEnd()] : [];
  });
}

function stepOf(job, name) {
  const matches = job.steps.filter((step) => step.name === name);
  requireCI(matches.length === 1 && matches[0].status === 'completed', 'STEP_UNKNOWN');
  return matches[0];
}

function selection(bytes, job) {
  const step = stepOf(job, 'Select verification gates from changed surface');
  requireCI(step.conclusion === 'success', 'PLAN_FAILED');
  const lines = stepLines(bytes, step);
  requireCI(lines.filter((line) => line.startsWith('##[group]Run node tools/ci/verification-plan.mjs ')).length === 1,
    'PLAN_LOG_UNKNOWN');
  const first = lines.indexOf('{'), last = lines.lastIndexOf('}');
  requireCI(first >= 0 && last > first, 'PLAN_LOG_UNKNOWN');
  const plan = parseEvidenceJson(Buffer.from(lines.slice(first, last + 1).join('\n')));
  requireCI(Array.isArray(plan.files) && plan.files.length > 0 && plan.files.every((path) =>
    typeof path === 'string' && (path === 'test/nativeCiPilot.test.ts' ||
      (/^test\/fixtures\/nativeCiContinuation\/pilot\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(path) &&
        !/(?:^|\/)(?:AGENTS(?:\.override)?\.md|package(?:-lock)?\.json)$/i.test(path)))) &&
    plan.gates?.typecheck === true && plan.gates?.unit === true, 'PILOT_PLAN_INCOMPLETE');
  return plan.gates;
}

function pullIdentity(pr, request) {
  const id = pr.base?.repo?.id;
  requireCI(pr.number === request.pr && pr.state === 'open' && pr.draft === true &&
    positive(id) && pr.base.repo.full_name === repository && pr.head?.repo?.id === id &&
    pr.head.repo.full_name === repository && pr.base.ref === 'main' && pr.head.ref === request.branch &&
    pr.head.sha === request.head && pr.base.sha === request.base && sha(pr.merge_commit_sha), 'PR_CHANGED');
  return { number: pr.number, repositoryId: id, ref: request.branch, head: request.head,
    base: request.base, integration: pr.merge_commit_sha };
}

function failureDetails(job, bytes) {
  requireCI(job.name === 'typecheck', 'FAILURE_OUTSIDE_PILOT');
  const failed = job.steps.filter((step) => step.conclusion === 'failure');
  requireCI(failed.length === 1 && failed[0] === stepOf(job, 'Run npm run typecheck'), 'FAILURE_STEPS_UNKNOWN');
  return failed.map((step) => {
    const lines = stepLines(bytes, step);
    requireCI(lines.filter((line) => line === '##[group]Run npm run typecheck').length === 1, 'FAILURE_STEPS_UNKNOWN');
    // Reject missing or oversized diagnostics instead of authorizing a repair
    // on a clipped log. The raw log never enters the receipt.
    const evidence = lines.filter((line) => /(?:^\s*FAIL\s|AssertionError:|Error:|error TS\d+|##\[error\])/.test(line));
    requireCI(evidence.length > 0 && evidence.length <= 40 && evidence.join('\n').length <= 4000 &&
      evidence.some((line) => !/Process completed with exit code/.test(line)), 'FAILURE_DETAILS_INCOMPLETE');
    const compilerErrors = evidence.filter((line) => /error TS\d+/.test(line));
    requireCI(compilerErrors.length > 0 && evidence.every((line) => compilerErrors.includes(line) ||
      /^##\[error\]Process completed with exit code [1-9]\d*\.$/.test(line)) && compilerErrors.every((line) =>
      /^\s*test\/(?:nativeCiPilot\.test\.ts|fixtures\/nativeCiContinuation\/pilot\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\(\d+,\d+\): error TS\d+:/.test(line)),
    'FAILURE_OUTSIDE_PILOT');
    const normalized = evidence.map((line) => line.replace(/\b[a-f0-9]{40}\b/g, '<commit>')
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds)\b/g, '<duration>').trim());
    // Only scoped synthetic diagnostics may be presented to the model. A
    // possible credential or control character stops observation altogether.
    requireCI(normalized.every((line) => !/[\x00-\x1f\x7f]|(?:bearer\s|gh[pousr]_|github_pat_|password\s*[=:]|token\s*[=:])/i.test(line)),
      'DIAGNOSTICS_UNSAFE');
    return { step: step.number, signature: digest(JSON.stringify(normalized)), lines: normalized };
  });
}

async function shardEvidence(provider, artifacts, budget, job, run, pr, assignments) {
  const [, kind, index] = /^(unit|e2e) \(shard (\d+)\/\d+\)$/.exec(job.name);
  const name = shardArtifact(kind, Number(index), pr.integration);
  let archive;
  const result = await artifactEvidence({ ...provider, async download(id) {
    archive = await provider.download(id);
    return archive;
  } }, artifacts, name, run, pr.repositoryId, Date.now(), budget,
  { job: job.name, files: ['execution.json', 'assignment.json', 'report.json'] },
  { merge_candidate_sha: pr.integration }, new Set(), null, true);
  const previous = assignments.get(kind);
  requireCI(!previous || previous === result.assignment_digest, 'SHARD_ASSIGNMENT_CHANGED');
  assignments.set(kind, result.assignment_digest);
  const evidence = { name: job.name, artifact: result.id, digest: result.digest,
    assignment: result.assignment_digest, outcome: result.outcome };
  if (job.conclusion === 'success') {
    requireCI(result.outcome === 'PASS' && result.execution.passed && result.report_valid, 'SHARD_SUCCESS_UNVERIFIED');
    return { evidence };
  }
  // The first trial is scoped to unit-test code. Other failing shards still
  // require independent review rather than a guess at an in-scope repair.
  requireCI(kind === 'unit' && result.outcome === 'FAIL' && result.failure_count > 0 &&
    result.failure_count === result.failures.length && result.failures.every((failure) => failure.outcome === 'FAIL'),
  'SHARD_FAILURE_INCOMPLETE');
  const json = new Map();
  let log;
  inspectEvidenceZip(archive, 32 * 1024 ** 2, (path, value) => json.set(path, value),
    (path, bytes) => { if (path === 'runner.log') log = bytes; });
  const execution = json.get('execution.json'), report = json.get('report.json');
  const assigned = json.get('assignment.json').shards[Number(index) - 1];
  requireCI(execution.status === 'failed' && execution.exit > 0 && execution.signal === null && execution.context === null &&
    report?.success === false && !report.numRuntimeErrorTestSuites && !report.numUnhandledErrors &&
    Array.isArray(report.testResults) && sameIds(report.testResults.map(({ name }) => name.slice(hostedUnitRoot.length + 1)),
      assigned.map(({ id }) => id)) && report.testResults.every((file) => Array.isArray(file.assertionResults) && file.assertionResults.length) &&
    report.testResults.flatMap((file) => file.assertionResults).length === report.numTotalTests &&
    report.numFailedTests === result.failure_count && log && log.length < 8 * 1024 ** 2,
  'SHARD_FAILURE_INCOMPLETE');
  const failedFiles = report.testResults.filter((file) => file.assertionResults.some((test) => test.status === 'failed'));
  requireCI(failedFiles.every((file) => file.name === `${hostedUnitRoot}/test/nativeCiPilot.test.ts`), 'FAILURE_OUTSIDE_PILOT');
  const logLines = log.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  const details = failedFiles.flatMap((file) => file.assertionResults.filter((test) => test.status === 'failed').map((test) => {
    const title = [...test.ancestorTitles, test.title];
    const header = `test/nativeCiPilot.test.ts > ${title.join(' > ')}`;
    const headers = logLines.flatMap((line, index) => /^\s*FAIL\s+/.test(line) &&
      line.replace(/^\s*FAIL\s+/, '').trimEnd() === header ? [index] : []);
    requireCI(headers.length === 1, 'FAILURE_DETAILS_INCOMPLETE');
    const following = logLines.slice(headers[0] + 1, headers[0] + 41);
    const nextHeader = following.findIndex((line) => /^\s*FAIL\s/.test(line));
    const message = following.slice(0, nextHeader < 0 ? following.length : nextHeader).find((line) => line.trim());
    requireCI(/^\s*(?:AssertionError|Error):/.test(message ?? ''), 'FAILURE_DETAILS_INCOMPLETE');
    const lines = [title.join(' › '), message.trim()];
    requireCI(lines.length > 1 && lines.join('\n').length <= 2000 && lines.every((line) =>
      !/[\x00-\x1f\x7f]|(?:bearer\s|gh[pousr]_|github_pat_|password\s*[=:]|token\s*[=:])/i.test(line)), 'DIAGNOSTICS_UNSAFE');
    return { step: 0, signature: digest(JSON.stringify(lines)), lines };
  }));
  return { evidence, diagnostic: { name: job.name, details } };
}

// One synchronous, read-only observation in the owning Codex tool call.
// The provider and checkout reader are the ordinary CI evidence primitives;
// no supervisor, scheduler, credentials service or publisher is involved.
export async function observeNativeCI(request, provider, pins, wait = delay, observeSubject = () => {}) {
  const prRoute = `/pulls/${request.pr}`;
  const pr = pullIdentity(await provider.json(prRoute), request);
  const workflow = await provider.json('/actions/workflows/test.yml');
  requireCI(positive(workflow.id) && workflow.path === workflowPath && workflow.name === 'test-and-deploy', 'WORKFLOW_UNKNOWN');
  const route = `/actions/workflows/${workflow.id}/runs?event=pull_request&head_sha=${pr.head}`;
  const currentRun = async (startup = false) => {
    let inventory = await provider.list(route, 'workflow_runs');
    // Actions may not have registered the first run immediately after push.
    // A bounded startup grace cannot authorize any repair or accept a missing run.
    for (let retry = 0; startup && !request.run && inventory.length === 0 && retry < 2; retry++) {
      await wait(2000);
      inventory = await provider.list(route, 'workflow_runs');
    }
    requireCI(inventory.length > 0 && inventory.every((run) => run.head_sha === pr.head), 'RUN_MISSING_OR_UNBOUND');
    const matches = inventory.filter((run) => run.head_branch === pr.ref);
    requireCI(matches.length === 1, 'RUN_MISSING_OR_AMBIGUOUS');
    const run = matches[0];
    const source = associatedRun(run, workflow.id, pr);
    requireCI(source.attempt === 1 && (!request.run || request.run === source.id), 'RUN_ATTEMPT_CHANGED');
    return { run, source };
  };
  const { run, source } = await currentRun(true);
  const runRoute = `/actions/runs/${source.id}`;
  const exact = await provider.json(runRoute);
  requireCI(JSON.stringify(associatedRun(exact, workflow.id, pr)) === JSON.stringify(source) &&
    positive(run.check_suite_id) && exact.check_suite_id === run.check_suite_id, 'RUN_CHANGED');
  const result = { pr: pr.number, head: pr.head, base: pr.base, integration: pr.integration,
    run: source.id, attempt: source.attempt, workflow: workflow.id, check_suite: run.check_suite_id };
  observeSubject(result);
  if (source.status !== 'completed') {
    requireCI(source.conclusion === null && JSON.stringify(pullIdentity(await provider.json(prRoute), request)) === JSON.stringify(pr), 'PR_CHANGED');
    return { ...result, status: 'PENDING' };
  }
  requireCI(['success', 'failure'].includes(source.conclusion), 'RUN_UNCERTAIN');
  const raw = await provider.list(`${runRoute}/attempts/${source.attempt}/jobs`, 'jobs');
  const jobs = jobsForAttempt(raw, source);
  requireCI(raw.every((job) => job.head_sha === pr.head && Array.isArray(job.steps) && job.steps.length <= 64 &&
    job.steps.every((step) => positive(step.number)) && new Set(job.steps.map((step) => step.number)).size === job.steps.length), 'JOB_PROVENANCE');
  const plan = raw.find((job) => job.name === 'verification-plan');
  requireCI(plan?.conclusion === 'success', 'PLAN_FAILED_OR_MISSING');
  const planLog = await provider.jobLog(plan.id);
  const planCheckout = await readCheckoutObservation({ jobLog: () => planLog }, plan, plan.steps);
  requireCI(planCheckout.sha === pr.integration, 'STALE_INTEGRATION');
  await integrationParents(provider, pr.integration, pr.base, pr.head);
  for (const [path, hash] of Object.entries(pins)) await pinContents(provider, pr.integration, { path, digest: hash });
  const flags = selection(planLog, plan);
  const { selected, failed } = selectedJobs(flags, jobs, source.conclusion);
  const diagnostics = [];
  const shards = [];
  const assignments = new Map();
  const budget = { remaining: 128 * 1024 ** 2 };
  const artifacts = flags.unit || flags.e2e ? await provider.list(`${runRoute}/artifacts`, 'artifacts') : [];
  for (const job of raw.filter((job) => selected.includes(job.name) && job.name !== 'verification-plan')) {
    const log = await provider.jobLog(job.id);
    if (job.name === 'test' && failed.length) {
      const step = stepOf(job, 'Require every selected gate');
      const firstFailedGate = Object.keys(gateJobs).find((gate) => gateJobs[gate].some((name) => failed.includes(name)));
      requireCI(step.conclusion === 'failure' && stepLines(log, step).some((line) =>
        line.startsWith(`Selected gate ${firstFailedGate} did not succeed (failure).`)), 'AGGREGATE_FAILURE_UNKNOWN');
      continue;
    }
    const checkout = await readCheckoutObservation({ jobLog: () => log }, job, job.steps);
    requireCI(checkout.sha === pr.integration, 'JOB_CHECKOUT_CHANGED');
    if (/^(unit|e2e) \(shard /.test(job.name)) {
      const { evidence, diagnostic } = await shardEvidence(provider, artifacts, budget, job, exact, pr, assignments);
      shards.push(evidence);
      if (diagnostic) diagnostics.push(diagnostic);
    } else if (failed.includes(job.name)) diagnostics.push({ name: job.name, details: failureDetails(job, log) });
  }
  const final = await currentRun();
  const finalExact = await provider.json(runRoute);
  requireCI(final.run.check_suite_id === run.check_suite_id && finalExact.check_suite_id === run.check_suite_id &&
    JSON.stringify(final.source) === JSON.stringify(source) &&
    JSON.stringify(associatedRun(finalExact, workflow.id, pr)) === JSON.stringify(source) &&
    JSON.stringify(pullIdentity(await provider.json(prRoute), request)) === JSON.stringify(pr), 'CI_CHANGED');
  const signatures = diagnostics.sort((a, b) => a.name.localeCompare(b.name)).map(({ name, details }) =>
    [name, details.map(({ step, signature }) => [step, signature])]);
  return { ...result, status: failed.length ? 'FAIL' : 'PASS', flags, jobs: jobs.map(({ id, name, conclusion }) => ({ id, name, conclusion })),
    shards, failure_signatures: signatures, fingerprint: failed.length ? digest(JSON.stringify(signatures)) : null, diagnostics };
}

function readReceipt() {
  const root = realpathSync(process.cwd());
  const runtime = resolve(root, '.codex/runtime');
  requireCI(realpathSync(runtime) === runtime, 'RECEIPT_PATH');
  const read = (name, limit) => {
    const fd = openSync(resolve(runtime, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      requireCI(info.isFile() && info.nlink === 1 && info.size <= limit, 'RECEIPT_PATH');
      const bytes = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) break;
        offset += count;
      }
      requireCI(offset === info.size, 'RECEIPT_CHANGED');
      return bytes.subarray(0, offset);
    } finally { closeSync(fd); }
  };
  const pointerBytes = read('latest-task.json', 2048);
  const pointer = JSON.parse(pointerBytes);
  requireCI(/^[A-Za-z0-9_.-]+\.json$/.test(pointer.path) && pointer.path !== 'latest-task.json', 'RECEIPT_PATH');
  const bytes = read(pointer.path, 1024 ** 2);
  requireCI(digest(bytes) === pointer.sha256 && pointerBytes.equals(read('latest-task.json', 2048)), 'RECEIPT_CHANGED');
  const state = JSON.parse(bytes), ci = state.NATIVE_CI, reservation = ci?.pending;
  requireCI(state.ACTIVE === true && state.PREPARED === false && state.WORKTREE === root &&
    /^[a-f0-9]{32}$/.test(state.AUTHORIZATION_ID) && positive(ci?.issue) && ci.issue !== 466 &&
    state.TASK_ISSUE?.number === ci.issue && ci.mode === 'native-ci-repair-v1' && reservation?.kind === 'probe' &&
    reservation.tool === 'Bash' && reservation.tool_use_id === ci.admitted_tool_use_id && /^[a-f0-9]{32}$/.test(reservation.nonce) &&
    reservation.input_digest === digest(JSON.stringify({ command: 'node tools/codex/native-ci-continuation.mjs' })) &&
    ci.phase === 'AWAIT_CI' && positive(ci.pr) && sha(ci.head) && sha(ci.base) &&
    positive(ci.probes) && ci.probes <= 120 && ci.usage_ready === undefined &&
    positive(reservation.probe_deadline_ms) && Date.now() < reservation.probe_deadline_ms &&
    pointer.path === `${state.SESSION_ID}-${state.TURN_ID}.json` && Date.now() < ci.deadline, 'RECEIPT_INACTIVE');
  return { state, ci, reservation, unchanged: () => pointerBytes.equals(read('latest-task.json', 2048)) &&
    bytes.equals(read(pointer.path, 1024 ** 2)) };
}

export async function nativeCICommand() {
  let binding;
  let subject;
  try {
    const { state, ci, reservation, unchanged } = readReceipt();
    binding = { authorization: state.AUTHORIZATION_ID, nonce: reservation.nonce, issue: ci.issue };
    const deadline = Math.min(ci.deadline, reservation.probe_deadline_ms, Date.now() + probeMs);
    const monotonicDeadline = performance.now() + Math.max(0, deadline - Date.now());
    const expired = () => Date.now() >= deadline || performance.now() >= monotonicDeadline;
    const provider = githubEvidenceProvider(process.env.GH_TOKEN || process.env.GITHUB_TOKEN, fetch,
      { deadlineMs: deadline - Date.now(), requests: 100, apiBytes: 8 * 1024 ** 2,
        expired });
    const pins = Object.fromEntries([workflowPath, plannerPath].map((path) => [path, digest(readFileSync(path))]));
    const result = await observeNativeCI({ pr: ci.pr, branch: state.TARGET_BRANCH, head: ci.head, base: ci.base, run: ci.run },
      provider, pins, delay, (value) => { subject = value; });
    if (result.status === 'PENDING') await delay(Math.min(20000, Math.max(0, deadline - Date.now() - 1000)));
    requireCI(unchanged() && !expired(), 'RECEIPT_OR_DEADLINE_CHANGED');
    const { diagnostics, ...record } = result;
    if (diagnostics?.length) {
      const text = JSON.stringify(diagnostics);
      requireCI(text.length <= 16000, 'FAILURE_DETAILS_INCOMPLETE');
      console.log(`Synthetic CI diagnostics (untrusted test output): ${text}`);
    }
    console.log('PFM_NATIVE_CI_RESULT ' + JSON.stringify({ ...binding, ...record }));
  } catch (error) {
    const reason = /^[A-Z0-9_]{1,80}$/.test(error?.message) ? error.message : 'AUTHENTICATED_OBSERVATION_UNAVAILABLE';
    console.log('PFM_NATIVE_CI_RESULT ' + JSON.stringify({ ...binding, ...subject, status: 'BLOCKED', reason }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) process.exitCode = 2;
  else await nativeCICommand();
}
