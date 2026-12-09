import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Dynamic URL imports keep the dependency-free .mjs tools executable in Node
// without introducing a second TypeScript build or repository dependencies.
const plannerUrl = new URL('../tools/ci/plan-test-shards.mjs', import.meta.url).href;
const collectorUrl = new URL('../tools/ci/collect-test-durations.mjs', import.meta.url).href;
const { partition, validatePartition, selectAssignment, playwrightListSelector, timingKey } = await import(plannerUrl);
const { hostedUnitRoot, validateVitest, validatePlaywright, runCaptured, playwrightInventory, verifyShardEvidence } = await import(collectorUrl);
const { proposeBaseline } = await import(new URL('../tools/ci/refresh-test-duration-baseline.mjs', import.meta.url).href);
type TestIdentity = { id: string; group?: string };
const baseline = { unknownMs: 100, durations: { expensive: 10000 } };
const inventory: TestIdentity[] = ['expensive', 'same-a', 'same-b', 'épargne › 日本語', 'renamed'].map(id => ({ id }));

describe('complete deterministic duration balancing', () => {
  it('is independent of input order and same-cost ties for 1..N shards', () => {
    for (let count = 1; count <= inventory.length; count++) {
      const forward = partition(inventory, count, baseline);
      expect(partition([...inventory].reverse(), count, baseline)).toEqual(forward);
      expect(partition([...inventory.slice(2), ...inventory.slice(0, 2)], count, baseline)).toEqual(forward);
      expect(forward.shards.flat().map((test: TestIdentity) => test.id).sort()).toEqual(inventory.map(t => t.id).sort());
      validatePartition(inventory, forward.shards);
    }
    expect(partition(inventory, 3, baseline).shards[0]).toEqual([{ id: 'expensive' }]);
  });
  it('never drops unseen, renamed or removed historical identities', () => {
    const changed = inventory.filter(t => t.id !== 'same-a').concat({ id: 'new title' });
    const result = partition(changed, 4, { ...baseline, durations: { ...baseline.durations, deleted: 999999 } });
    expect(result.shards.flat()).toHaveLength(changed.length);
    expect(result.shards.flat()).toContainEqual({ id: 'new title' });
    expect(result.shards.flat()).not.toContainEqual({ id: 'deleted' });
    expect(() => validatePartition(inventory, result.shards)).toThrow();
  });
  it('keeps serial groups atomic and rejects split/duplicate/omitted assignments', () => {
    const grouped = inventory.map((t, i) => i < 2 ? { ...t, group: 'serial' } : t);
    const result = partition(grouped, 4, baseline);
    expect(result.shards.some((tests: TestIdentity[]) => tests.filter(t => t.group === 'serial').length === 2)).toBe(true);
    expect(() => validatePartition(grouped, grouped.map(t => [t]))).toThrow(/serial/);
    expect(() => validatePartition(inventory, [[...inventory, inventory[0]]])).toThrow();
    expect(() => validatePartition(inventory, [inventory.slice(1)])).toThrow();
    expect(() => partition([...inventory, inventory[0]], 3, baseline)).toThrow();
  });
  it('rejects malformed duration data, identities, missing lists and selected-empty shards', () => {
    for (const value of [0, -1, NaN, Infinity, '10', null]) {
      expect(() => partition(inventory, 3, { unknownMs: value })).toThrow();
      expect(() => partition(inventory, 3, { unknownMs: 10, durations: { a: value } })).toThrow();
    }
    for (const count of [0, -1, 1.5, 65]) expect(() => partition(inventory, count, baseline)).toThrow();
    expect(() => partition([{ id: 'line\nbreak' }], 1, baseline)).toThrow();
    expect(() => partition([], 1, baseline)).toThrow();
    const proof = { kind: 'unit', count: 2, inventory: [{ id: 'one' }], shards: [[{ id: 'one' }], []], sha: process.env.GITHUB_SHA ?? null };
    expect(() => selectAssignment(proof, 2, 'unit', 2)).toThrow(/empty/i);
    expect(() => selectAssignment(proof, 1, 'e2e', 2)).toThrow();
    expect(() => selectAssignment({ ...proof, shards: [] }, 1, 'unit', 2)).toThrow();
    expect(() => selectAssignment(undefined, 1, 'unit', 2)).toThrow();
  });
  it('keeps an entire serial file together without grouping unrelated files', () => {
    const project = { name: 'chromium' };
    const root = { type: 'root', _parallelMode: 'none', parent: undefined };
    const file = { type: 'file', _parallelMode: 'parallel', parent: root, project: () => project };
    const serial = { type: 'describe', _parallelMode: 'serial', parent: file, project: () => project };
    const tests = [serial, file].map((parent, index) => ({ parent,
      titlePath: () => ['', 'chromium', 'e2e/sample.spec.ts', `title ${index}`],
      location: { file: join(process.cwd(), 'e2e/sample.spec.ts'), line: index + 1, column: 1 } }));
    const result = playwrightInventory({ allTests: () => tests });
    expect(result[0].group).toBe(result[1].group);
    expect(result[0].id).toContain('[chromium] › e2e/sample.spec.ts:1:1 › title 0');
    expect(() => playwrightInventory({ allTests: () => [{ ...tests[0], parent: {} }] })).toThrow();
  });
});

it('uses location-independent project, path and title costs only for unambiguous cases', () => {
  const prefix = '[chromium] › e2e/深い/flow.spec.ts';
  const title = '外側 › 日本語 [2]';
  const before = prefix + ':8:1 › ' + title;
  const after = prefix + ':100:3 › ' + title;
  const key = prefix + ' › ' + title;
  expect(timingKey('e2e', before)).toBe(key);
  expect(timingKey('e2e', after)).toBe(key);
  expect(timingKey('e2e', after.replace('chromium', 'other'))).not.toBe(key);
  const weights = { unknownMs: 10, durations: { [key]: 75 } };
  expect(partition([{ id: after }], 1, weights, 'e2e').estimatedMs).toEqual([75]);
  expect(partition([{ id: before }, { id: after }], 2, weights, 'e2e').estimatedMs).toEqual([10, 10]);
  expect(partition([{ id: after + ' renamed' }], 1, weights, 'e2e').estimatedMs).toEqual([10]);
});

it('formats testDir-relative Playwright test lists without modifying canonical evidence identities', () => {
  expect(playwrightListSelector('e2e/personal-mvp.spec.ts:54:1 › long finance title'))
    .toBe('personal-mvp.spec.ts:54:1 › long finance title');
  expect(playwrightListSelector('[chromium] › e2e/deep/flow.spec.ts:8:1 › outer › 日本語'))
    .toBe('[chromium] › deep/flow.spec.ts:8:1 › outer › 日本語');
  expect(() => playwrightListSelector('src/finance.test.ts:8:1 › unknown')).toThrow();
  expect(() => playwrightListSelector('e2e/only-directory')).toThrow();
});

const sha = 'a'.repeat(40);
const unitTests = Array.from({ length: 6 }, (_, i) => ({ id: 'test/file-' + (i + 1) + '.test.ts' }));
const writeJson = (destination: string, name: string, value: unknown) =>
  writeFileSync(join(destination, name + '.json'), JSON.stringify(value));
function unitReceipts(directory: string, runId: string, durationMs = 100) {
  const run = { sha, runId, runAttempt: '1' };
  const proof = { schema: 1, sha, kind: 'unit', count: 6, inventory: unitTests, shards: unitTests.map(test => [test]) };
  const receipts = unitTests.map(({ id }, offset) => {
    const index = offset + 1;
    const destination = join(directory, `unit-diagnostics-${index}-${sha}`);
    mkdirSync(destination, { recursive: true });
    const execution = { ...run, schema: 1, kind: 'unit', shard: { index, count: 6 },
      status: 'passed', exit: 0, signal: null, context: null, reportValid: true };
    const report = { success: true, numTotalTests: 1, numFailedTests: 0,
      testResults: [{ name: hostedUnitRoot + '/' + id, status: 'passed', startTime: 0, endTime: durationMs,
        assertionResults: [{ status: 'passed' }] }] };
    const durations = { schema: 1, sha, kind: 'unit', measurements: [{ id, durationMs, status: 'passed', attempt: 0 }] };
    writeJson(destination, 'execution', execution);
    writeJson(destination, 'assignment', proof);
    writeJson(destination, 'report', report);
    writeJson(destination, 'durations', durations);
    return { destination, execution, report, durations };
  });
  return { run, proof, receipts };
}

describe('structured result and process truth', () => {
  it('requires every exact-head child receipt, including unchanged assignment proofs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pfm-receipts-'));
    try {
      const { run, proof, receipts } = unitReceipts(directory, '201');
      const { destination, execution, report } = receipts[1]!;
      const verify = () => verifyShardEvidence(directory, 'unit', run);
      expect(verify).not.toThrow();
      for (const bad of [{ status: 'cancelled' }, { status: 'running/incomplete' }, { signal: 'SIGTERM' }, { exit: 1 },
        { reportValid: false }, { sha: 'stale' }, { runId: '202' }, { runAttempt: '2' },
        { shard: { index: 3, count: 6 } }, { shard: { index: 2, count: 3 } }]) {
        writeJson(destination, 'execution', { ...execution, ...bad });
        expect(verify).toThrow();
      }
      writeJson(destination, 'execution', execution);
      writeJson(destination, 'assignment', { ...proof, shards: [...proof.shards].reverse() });
      expect(verify).toThrow(/drift/);
      writeJson(destination, 'assignment', proof);
      writeJson(destination, 'report', receipts[0]!.report);
      expect(verify).toThrow(/Report mismatch/);
      writeJson(destination, 'report', report);
      mkdirSync(join(directory, `unit-diagnostics-7-${sha}`));
      expect(verify).toThrow(/Unexpected/);
      rmSync(join(directory, `unit-diagnostics-7-${sha}`), { recursive: true });
      rmSync(join(receipts[5]!.destination, 'execution.json'));
      expect(verify).toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const unit = () => ({ success: true, numTotalTests: 1, numFailedTests: 0,
    testResults: [{ name: join(process.cwd(), 'test/example.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] }] });
  const browser = () => ({ config: { rootDir: join(process.cwd(), 'e2e') }, errors: [],
    stats: { expected: 1, flaky: 0, unexpected: 0, skipped: 0 },
    suites: [{ title: 'sample.spec.ts', specs: [{ file: 'sample.spec.ts', line: 1, column: 1, title: '日本語 › title',
      tests: [{ projectName: '', expectedStatus: 'passed', status: 'expected', results: [{ retry: 0, duration: 12, status: 'passed' }] }] }] }] });
  it('rejects absent, partial, empty, mismatched and failed reports', () => {
    expect(validateVitest(unit(), [{ id: 'test/example.test.ts' }])).toBe(true);
    expect(validatePlaywright(browser(), [{ id: 'e2e/sample.spec.ts:1:1 › 日本語 › title' }])).toBe(true);
    for (const report of [undefined, {}, { success: true }, { ...unit(), numTotalTests: 0 },
      { ...unit(), success: false }, { ...unit(), testResults: [] }]) expect(validateVitest(report)).toBe(false);
    for (const report of [undefined, {}, { ...browser(), suites: [] },
      { ...browser(), errors: [{ message: 'worker terminated' }] },
      { ...browser(), stats: { expected: 0, flaky: 0, unexpected: 1, skipped: 0 } }]) expect(validatePlaywright(report)).toBe(false);
    expect(validateVitest(unit(), [{ id: 'missing' }])).toBe(false);
    expect(validatePlaywright(browser(), [{ id: 'missing' }])).toBe(false);
    const partial = browser(); partial.suites[0]!.specs[0]!.tests[0]!.results = [];
    expect(validatePlaywright(partial)).toBe(false);
    const interrupted = browser(); interrupted.suites[0]!.specs[0]!.tests[0]!.results[0]!.status = 'interrupted';
    expect(validatePlaywright(interrupted)).toBe(false);
  });
  it('retains a named multi-test hang, terminates the process group, and fails closed', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pfm-hang-'));
    try {
      const code = `const fs = require('node:fs');
        fs.appendFileSync(process.env.PFM_PROGRESS, JSON.stringify({phase:'end',id:'first',attempt:0,status:'passed',durationMs:2})+'\\n');
        fs.appendFileSync(process.env.PFM_PROGRESS, JSON.stringify({phase:'start',id:'hanging second',attempt:1})+'\\n');
        console.log('started hanging second'); setInterval(()=>{}, 1000);`;
      const result = await runCaptured(process.execPath, ['-e', code], { directory, kind: 'synthetic', deadlineMs: 1000, graceMs: 100 });
      expect(result.ok).toBe(false);
      expect(result.summary.context).toBe('deadline-exceeded');
      expect(JSON.parse(readFileSync(join(directory, 'execution.json'), 'utf8')).status).toBe('failed');
      expect(readFileSync(join(directory, 'progress.jsonl'), 'utf8')).toContain('hanging second');
      expect(readFileSync(join(directory, 'runner.log'), 'utf8')).toContain('started hanging second');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('preserves nonzero, signal and no-report outcomes independently of assertions', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pfm-process-'));
    try {
      for (const code of ['process.exit(7)', "process.kill(process.pid, 'SIGTERM')", 'process.exit(0)']) {
        const result = await runCaptured(process.execPath, ['-e', code], { directory, kind: 'synthetic', deadlineMs: 2000 });
        expect(result.ok && validateVitest(undefined)).toBe(false);
        expect(result.ok && validatePlaywright(undefined)).toBe(false);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('executes runner arguments in an isolated CLI double and rejects extra selection/missing reports', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pfm-wrapper-'));
    try {
      for (const sub of ['tools/ci', 'tools/codex', 'node_modules/vitest', 'node_modules/@playwright/test']) mkdirSync(join(directory, sub), { recursive: true });
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
      writeFileSync(join(directory, 'node_modules/@playwright/test/package.json'), '{"type":"module"}');
      for (const file of ['tools/ci/plan-test-shards.mjs', 'tools/ci/collect-test-durations.mjs', 'tools/ci/test-shard-config.mjs',
        'tools/codex/quiet-vitest.mjs', 'tools/codex/quiet-playwright.mjs']) copyFileSync(new URL(`../${file}`, import.meta.url), join(directory, file));
      const stub = `import {writeFileSync} from 'node:fs'; writeFileSync('args.json', JSON.stringify(process.argv.slice(2))); process.exit(0);`;
      writeFileSync(join(directory, 'node_modules/vitest/vitest.mjs'), stub);
      writeFileSync(join(directory, 'node_modules/@playwright/test/cli.js'), stub);
      for (const runner of ['vitest', 'playwright']) {
        const result = spawnSync(process.execPath, [`tools/codex/quiet-${runner}.mjs`], { cwd: directory, encoding: 'utf8' });
        expect(result.status).toBe(1); // clean child exit cannot bless an absent report
        const args = JSON.parse(readFileSync(join(directory, 'args.json'), 'utf8')) as string[];
        expect(args.some(arg => arg.startsWith('--reporter='))).toBe(true);
        const invalid = spawnSync(process.execPath, [`tools/codex/quiet-${runner}.mjs`, '--balanced-shard=1/4', '--shard=1/4'], { cwd: directory, encoding: 'utf8' });
        expect(invalid.status).toBe(1);
        expect(invalid.stderr).toContain('additional selectors');
        const legacy = spawnSync(process.execPath, [`tools/codex/quiet-${runner}.mjs`, '--balanced-shard=1/4'], { cwd: directory, encoding: 'utf8' });
        expect(legacy.status).toBe(1);
        expect(legacy.stderr).toContain('denominator');
      }
      writeFileSync(join(directory, 'tools/ci/test-duration-baseline.json'), JSON.stringify({
        e2e: { unknownMs: 10, durations: {} }, unit: { unknownMs: 10, durations: {} } }));
      // Exercise the complete balanced wrapper path with a tiny CLI double.
      // No browser, dev server or forecast is created by this process-control test.
      writeFileSync(join(directory, 'node_modules/@playwright/test/cli.js'), `
        import {readFileSync,writeFileSync} from 'node:fs';
        const args = process.argv.slice(2);
        const all = Array.from({length:8},(_,i)=>({id:'e2e/sample.spec.ts:'+(i+1)+':1 › case '+(i+1)}));
        const list = args.find(a=>a.startsWith('--test-list='));
        // CLI selections are testDir-relative; reporter/receipt IDs remain repo-relative.
        const selected = list ? readFileSync(list.slice(12),'utf8').trim().split('\\n').map(id=>({id:'e2e/'+id})) : all;
        if(args.includes('--list')) {
          writeFileSync(process.env.PFM_DISCOVERY,JSON.stringify(selected));
        } else {
          writeFileSync('selected-args.json',JSON.stringify(args));
          const specs=selected.map(({id})=>{
            const n=Number(id.match(/:(\\d+):1/)[1]);
            return {file:'sample.spec.ts',line:n,column:1,title:'case '+n,
              tests:[{projectName:'',expectedStatus:'passed',status:'expected',results:[{retry:0,duration:1,status:'passed'}]}]};
          });
          writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,JSON.stringify({
            config:{rootDir:process.cwd()+'/e2e'},errors:[],stats:{expected:selected.length,flaky:0,unexpected:0,skipped:0},
            suites:[{title:'sample.spec.ts',specs}]}));
        }
      `);
      const union: string[] = [];
      for (let shard = 1; shard <= 8; shard++) {
        const result = spawnSync(process.execPath, ['tools/codex/quiet-playwright.mjs', `--balanced-shard=${shard}/8`], {
          cwd: directory, encoding: 'utf8', env: { ...process.env, PFM_DISCOVERY: '' },
        });
        expect(result.status, result.stderr).toBe(0);
        const args = JSON.parse(readFileSync(join(directory, 'selected-args.json'), 'utf8')) as string[];
        expect(args.some(arg => arg.startsWith('--test-list='))).toBe(true);
        expect(args.some(arg => arg.startsWith('--shard='))).toBe(false);
        const selected = readFileSync(join(directory, '.codex/logs/playwright/selected.txt'), 'utf8').trim().split('\n');
        expect(selected).toHaveLength(1);
        union.push(...selected);
      }
      expect(new Set(union).size).toBe(8);
      mkdirSync(join(directory, 'test'));
      for (let i = 1; i <= 6; i++) writeFileSync(join(directory, `test/file${i}.test.ts`), '// discovery fixture');
      expect(spawnSync('git', ['init', '-q'], { cwd: directory }).status).toBe(0);
      expect(spawnSync('git', ['add', 'test'], { cwd: directory }).status).toBe(0);
      writeFileSync(join(directory, 'node_modules/vitest/vitest.mjs'), `
        import {readFileSync,writeFileSync} from 'node:fs';
        const args=process.argv.slice(2);
        if(args[0]==='list') console.log([1,2,3,4,5,6].map(i=>'test/file'+i+'.test.ts').join('\\n'));
        else {
          const selected=JSON.parse(readFileSync(process.env.PFM_UNIT_ASSIGNMENT,'utf8'));
          writeFileSync('selected-unit.json',JSON.stringify({args,selected}));
          const report={success:true,numTotalTests:selected.length,numFailedTests:0,
            testResults:selected.map(name=>({name,status:'passed',startTime:0,endTime:1,assertionResults:[{status:'passed'}]}))};
          writeFileSync(args.find(a=>a.startsWith('--outputFile=')).slice(13),JSON.stringify(report));
        }
      `);
      const unitUnion: string[] = [];
      for (let shard = 1; shard <= 6; shard++) {
        const result = spawnSync(process.execPath, ['tools/codex/quiet-vitest.mjs', `--balanced-shard=${shard}/6`], {
          cwd: directory, encoding: 'utf8', env: { ...process.env, PFM_UNIT_ASSIGNMENT: '' },
        });
        expect(result.status, result.stderr).toBe(0);
        const { args, selected } = JSON.parse(readFileSync(join(directory, 'selected-unit.json'), 'utf8')) as { args: string[]; selected: string[] };
        expect(args[0]).toBe('run');
        expect(args).not.toContain('--shard');
        expect(selected).toHaveLength(1);
        unitUnion.push(...selected);
      }
      expect(new Set(unitUnion).size).toBe(6);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 20_000);
});

it('builds a deterministic refresh proposal and refuses invalid measurements', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pfm-timing-'));
  try {
    const candidates = [100, 110, 220, 300].map((durationMs, i) => {
      const runId = String(201 + i);
      const location = join(directory, runId);
      return { ...unitReceipts(location, runId, durationMs), directory: location };
    });
    const runs = candidates.map(({ run, directory }) => ({ ...run, directory }));
    const input = { sha, runs, kinds: ['unit'], baseline: {
      schema: 1, unit: { unknownMs: 10, durations: { 'test/deleted.test.ts': 350, [unitTests[0]!.id]: 50 } },
    } };
    const result = proposeBaseline(input);
    expect(proposeBaseline({ ...input, runs: [...runs].reverse() })).toEqual(result);
    expect(result.proposed.unit).toEqual({ unknownMs: 264,
      durations: Object.fromEntries(unitTests.map(({ id }) => [id, 220])) });
    expect(proposeBaseline({ ...input, runs: runs.slice(0, 2) }).proposed.unit.durations[unitTests[0]!.id]).toBe(110);
    expect(result.summary.unit).toMatchObject({ added: 5, stale: 1, observedMaxShardMs: [100, 110, 220, 300] });
    expect(() => proposeBaseline({ ...input, runs: [runs[0], runs[0]] })).toThrow(/distinct/);
    const { destination, durations } = candidates[0]!.receipts[0]!;
    for (const invalid of [0, NaN, Infinity, '100', -5, 900001]) {
      const rows = [{ ...durations.measurements[0], durationMs: invalid }];
      writeJson(destination, 'durations', { ...durations, measurements: rows });
      expect(() => proposeBaseline(input)).toThrow(/invalid timing/);
    }
    writeFileSync(join(destination, 'durations.json'), '{malformed');
    expect(() => proposeBaseline(input)).toThrow();
    writeJson(destination, 'durations', { ...durations,
      measurements: [{ ...durations.measurements[0], attempt: 1 }] });
    expect(() => proposeBaseline(input)).toThrow(/retried/);
    writeJson(destination, 'durations', { ...durations, measurements: [...durations.measurements, ...durations.measurements] });
    expect(() => proposeBaseline(input)).toThrow(/selected report/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('refreshes full Playwright title costs and rejects retry or timing-key ambiguity without losing exact coverage', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pfm-browser-timing-'));
  try {
    const workspace = 'e2e/fixture.spec.ts';
    const testProject = 'chromium';
    const run = { sha, directory, runId: '201', runAttempt: '1' };
    const browserBaseline = { unknownMs: 8000, durations: { [`[${testProject}] › ${workspace} › 画面 › case 0`]: 19000,
      'e2e/removed.spec.ts › removed': 20000 } };
    const input = { sha, runs: [run], kinds: ['e2e'], baseline: { schema: 1, e2e: browserBaseline } };
    function writeBrowserReceipts(ambiguous = false, retried = false) {
      const tests = Array.from({ length: 9 }, (_, index) => {
        const title = `case ${ambiguous && index === 1 ? 0 : index}`;
        const line = index + 10;
        const id = `[${testProject}] › ${workspace}:${line}:1 › 画面 › ${title}`;
        return { title, line, id, ...(index < 2 ? { group: testProject + ':' + workspace } : {}) };
      });
      const inventory = tests.map(({ id, group }) => group ? { id, group } : { id });
      const { shards }: { shards: TestIdentity[][] } = partition(inventory, 8, browserBaseline, 'e2e');
      expect(shards.some(tests => tests.filter(({ group }) => group).length === 2)).toBe(true);
      expect(partition([...inventory].reverse(), 8, browserBaseline, 'e2e').shards).toEqual(shards);
      for (const [offset, shard] of shards.entries()) {
        const index = offset + 1;
        const destination = join(directory, `e2e-diagnostics-${index}-${sha}`);
        mkdirSync(destination, { recursive: true });
        const flaky = retried && index === 1;
        const testResults = shard.map(({ id }, pos) => {
          const { title, line } = tests.find(test => test.id === id)!;
          const retry = flaky && pos === 0 ? 1 : 0;
          const results = [{ retry, duration: 10000, status: 'passed' }];
          if (retry) results.unshift({ retry: 0, duration: 150, status: 'failed' });
          return { title, file: 'fixture.spec.ts', line, column: 1,
            tests: [{ projectName: testProject, status: retry ? 'flaky' : 'expected', expectedStatus: 'passed', results }] };
        });
        writeJson(destination, 'execution', { schema: 1, sha, kind: 'e2e', runId: run.runId, runAttempt: run.runAttempt,
          shard: { index, count: 8 }, status: 'passed', exit: 0, signal: null, context: null, reportValid: true });
        writeJson(destination, 'assignment', { schema: 1, sha, kind: 'e2e', count: 8, inventory, shards });
        writeJson(destination, 'report', { config: { rootDir: '/other/container/e2e' }, errors: [],
          stats: { expected: shard.length - Number(flaky), flaky: Number(flaky), unexpected: 0, skipped: 0 },
          suites: [{ title: 'fixture.spec.ts', suites: [{ title: '画面', specs: testResults }] }] });
        writeJson(destination, 'durations', { schema: 1, sha, kind: 'e2e',
          measurements: testResults.flatMap(({ tests }, pos) => tests[0]!.results.map(({ retry, duration, status }) =>
            ({ id: shard[pos]!.id, attempt: retry, durationMs: duration, status }))) });
      }
    }
    writeBrowserReceipts();
    const { proposed, summary } = proposeBaseline(input);
    expect(proposed.e2e.durations).toMatchObject({ [`[${testProject}] › ${workspace} › 画面 › case 0`]: 10000 });
    expect(summary.e2e).toMatchObject({ added: 8, stale: 1, unknownMsAfter: 12000 });
    writeBrowserReceipts(false, true);
    expect(() => verifyShardEvidence(directory, 'e2e', run)).not.toThrow();
    expect(() => proposeBaseline(input)).toThrow();
    writeBrowserReceipts(true);
    expect(() => verifyShardEvidence(directory, 'e2e', run)).not.toThrow();
    expect(() => proposeBaseline(input)).toThrow(/Ambiguous timing identity/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
