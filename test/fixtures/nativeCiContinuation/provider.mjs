import { createHash } from 'node:crypto';

export const repository = 'bensmullen/personal-finance-app';
export const request = { pr: 17, branch: 'codex/native-ci-pilot', head: 'a'.repeat(40), base: 'b'.repeat(40) };
export const integration = 'c'.repeat(40);
export const flags = { spec: false, architecture: false, tooling: false, typecheck: true,
  build: false, feasibility: false, unit: true, e2e: false };
const repo = { id: 123, full_name: repository };
const head = { sha: request.head, ref: request.branch, repo };
const base = { sha: request.base, ref: 'main', repo };
const start = '2026-12-23T00:00:00.000Z';
const end = '2026-12-23T00:00:01.000Z';
const stamp = (lines) => Buffer.from(lines.map((line) => `${start} ${line}`).join('\n'));
const step = (name, number, conclusion = 'success') => ({ name, number, status: 'completed', conclusion,
  started_at: start, completed_at: end });
const checkout = ['##[group]Run actions/checkout@v4', '[command]/usr/bin/git log -1 --format=%H', integration];
const planLines = (gates) => ['##[group]Run node tools/ci/verification-plan.mjs --base base --head head',
  ...JSON.stringify({ gates, files: ['test/nativeCiPilot.test.ts'] }, null, 2).split('\n')];

export function providerFixture(fault = '', zip) {
  const workflow = { id: 99, name: 'test-and-deploy', path: '.github/workflows/test.yml' };
  const pull = { number: request.pr, state: 'open', draft: true, head, base, merge_commit_sha: integration };
  const run = { id: 400, run_number: 12, run_attempt: 1, workflow_id: workflow.id, path: workflow.path,
    event: 'pull_request', repository: repo, head_repository: repo, head_sha: request.head,
    head_branch: request.branch, check_suite_id: 89, status: 'completed', conclusion: 'success',
    pull_requests: [{ number: request.pr, head, base }] };
  const job = (id, name, steps, conclusion = 'success') => ({ id, name, status: 'completed', conclusion,
    run_id: run.id, run_attempt: 1, head_sha: request.head, steps });
  const jobs = [job(1, 'verification-plan', [step('Run actions/checkout@v4', 1), step('Select verification gates from changed surface', 2)]),
    job(2, 'typecheck', [step('Run actions/checkout@v4', 1), step('Run npm run typecheck', 2)]),
    job(3, 'test', [step('Require every selected gate', 1), step('Checkout shard evidence verifier', 2),
      step('Require exact-head successful receipts from every selected child', 3)])];
  const logs = { 1: stamp([...checkout, ...planLines(flags)]), 2: stamp(checkout), 3: stamp(checkout) };
  const artifacts = [], archives = new Map();
  {
    if (fault === 'underselected') logs[1] = stamp([...checkout, ...planLines({ ...flags, unit: false })]);
    const shards = Array.from({ length: 6 }, (_, index) => [{ id: index === 2 ? 'test/nativeCiPilot.test.ts' : `test/unit-fixture-${index}.test.ts` }]);
    for (let i = 0; i < shards.length; i++) {
      const failed = i === 2 && ['shard-red', 'shard-timeout', 'shard-foreign-failure'].includes(fault);
      const id = 10 + i, name = `unit (shard ${i + 1}/6)`, test = shards[i][0].id;
      jobs.push(job(id, name, [step('Run actions/checkout@v4', 1), step('Run npm run codex:test', 2, failed ? 'failure' : 'success')], failed ? 'failure' : 'success'));
      logs[id] = stamp(checkout);
      const title = 'synthetic pilot assertion';
      const archive = zip([
        { name: 'assignment.json', data: JSON.stringify({ schema: 1, kind: 'unit', count: 6, sha: integration, shards, inventory: shards.flat() }) },
        { name: 'execution.json', data: JSON.stringify({ schema: 1, sha: integration, kind: 'unit', runId: String(run.id), runAttempt: '1',
          shard: { index: i + 1, count: 6 }, status: failed ? 'failed' : 'passed', reportValid: !failed,
          exit: Number(failed), signal: null, context: null }) },
        { name: 'report.json', data: JSON.stringify({ success: !failed, numTotalTests: 1, numFailedTests: Number(failed),
          testResults: [{ name: `/home/runner/work/personal-finance-app/personal-finance-app/${test}`, status: failed ? 'failed' : 'passed',
            assertionResults: [{ title, fullName: title, ancestorTitles: [], status: failed ? 'failed' : 'passed',
              failureMessages: failed ? ['AssertionError: synthetic mismatch'] : [] }] }] }) },
        { name: 'runner.log', data: failed ? `⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  ${fault === 'shard-foreign-failure' ? 'test/other.test.ts' : test} > ${title}\n${fault === 'shard-timeout' ? 'Error: Test timed out in 5000ms.' : 'AssertionError: synthetic mismatch'}\n` : 'passed' },
      ]);
      const artifact = { id: 500 + i, name: `unit-diagnostics-${i + 1}-${integration}`, size_in_bytes: archive.length,
        digest: 'sha256:' + createHash('sha256').update(archive).digest('hex'), expired: false,
        created_at: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 60000).toISOString(),
        workflow_run: { id: run.id, repository_id: repo.id, head_repository_id: repo.id, head_sha: request.head } };
      artifacts.push(artifact); archives.set(artifact.id, archive);
      if (failed) {
        run.conclusion = 'failure'; jobs[2].conclusion = 'failure'; jobs[2].steps[0].conclusion = 'failure';
        logs[3] = stamp(['Selected gate unit did not succeed (failure). Browser shards require selected typecheck/build/feasibility success.']);
      }
    }
    if (fault === 'shard-missing') artifacts.pop();
  }
  if (fault === 'red') {
    run.conclusion = 'failure';
    jobs[1].conclusion = jobs[2].conclusion = 'failure';
    jobs[1].steps[1].conclusion = jobs[2].steps[0].conclusion = 'failure';
    logs[2] = stamp([...checkout, '##[group]Run npm run typecheck', 'test/nativeCiPilot.test.ts(4,1): error TS2322: Type mismatch']);
    logs[3] = stamp(['Selected gate typecheck did not succeed (failure). Browser shards require selected typecheck/build/feasibility success.']);
  }
  if (fault === 'wrong-failure-step') {
    run.conclusion = 'failure';
    jobs[1].conclusion = jobs[2].conclusion = 'failure';
    jobs[1].steps[1] = step('Run npm ci', 2, 'failure');
    jobs[2].steps[0].conclusion = 'failure';
    logs[2] = stamp([...checkout, 'test/nativeCiPilot.test.ts(4,1): error TS2322: Type mismatch']);
    logs[3] = stamp(['Selected gate typecheck did not succeed (failure).']);
  }
  if (fault === 'pending') { run.status = 'in_progress'; run.conclusion = null; }
  if (fault === 'wrong-base') pull.base = { ...base, sha: 'd'.repeat(40) };
  if (fault === 'wrong-pr') run.pull_requests[0] = { ...run.pull_requests[0], number: 18 };
  if (fault === 'wrong-branch') pull.head = { ...head, ref: 'codex/other' };
  if (fault === 'fork') pull.head = { ...head, repo: { ...repo, id: 999 } };
  if (fault === 'wrong-attempt') run.run_attempt = 2;
  if (fault === 'stale-merge') pull.merge_commit_sha = 'd'.repeat(40);
  if (fault === 'cancelled') run.conclusion = 'cancelled';
  if (fault === 'missing-job') jobs.splice(1, 1);
  if (fault === 'skipped') jobs[1].conclusion = 'skipped';
  const pinBytes = Buffer.from('trusted workflow and planner fixture');
  const pins = { '.github/workflows/test.yml': createHash('sha256').update(pinBytes).digest('hex') };
  let pulls = 0;
  return { pins, provider: {
    async json(route) {
      if (route === `/pulls/${request.pr}`) {
        pulls++;
        return fault === 'changed-pr' && pulls > 1 ? { ...pull, head: { ...head, sha: 'd'.repeat(40) } } : pull;
      }
      if (route === '/actions/workflows/test.yml') return workflow;
      if (route === `/actions/runs/${run.id}`) return run;
      if (route === `/commits/${integration}`) return { sha: integration, parents: [{ sha: request.base }, { sha: request.head }] };
      if (route.startsWith('/contents/')) return { type: 'file', path: '.github/workflows/test.yml',
        encoding: 'base64', content: pinBytes.toString('base64'), size: pinBytes.length };
      throw new Error(`unexpected fixture route ${route}`);
    },
    async list(route) {
      if (route.startsWith('/actions/workflows/99/runs?')) return fault === 'missing-run' ? [] : [run];
      if (route === `/actions/runs/${run.id}/attempts/1/jobs`) return jobs;
      if (route === `/actions/runs/${run.id}/artifacts`) return artifacts;
      throw new Error(`unexpected fixture route ${route}`);
    },
    async jobLog(id) { return logs[id]; },
    async download(id) { return archives.get(id); },
  } };
}
