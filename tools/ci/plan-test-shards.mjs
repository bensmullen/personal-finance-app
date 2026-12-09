import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export function compare(a, b) {
  for (let index = 0; index < Math.min(a.length, b.length);) {
    const left = a.codePointAt(index), right = b.codePointAt(index);
    if (left !== right) return left - right;
    index += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

// Playwright's exact selector includes a source location. Timing history uses
// the same project, repo-relative file and full title, independent of that location.
export function timingKey(kind, id) {
  if (kind !== 'e2e') return id;
  const match = /^(\[[^\]]+\] › )?(e2e\/[^\r\n]+?\.spec\.ts):\d+:\d+ › (.+)$/u.exec(id);
  return match ? `${match[1] ?? ''}${match[2]} › ${match[3]}` : undefined;
}

export function timingKeyCounts(kind, inventory) {
  const counts = new Map();
  for (const { id } of inventory) {
    const key = timingKey(kind, id);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function validatePartition(inventory, shards) {
  if (!Array.isArray(inventory) || !Array.isArray(shards) || !shards.length ||
      shards.some(tests => !Array.isArray(tests) || !tests.length)) throw new Error('Invalid or empty shard');
  for (const item of [...inventory, ...shards.flat()]) {
    if (typeof item?.id !== 'string' || !item.id || /[\r\n]/u.test(item.id) ||
        (item.group !== undefined && (typeof item.group !== 'string' || !item.group))) {
      throw new Error('Invalid test identity');
    }
  }
  const expected = inventory.map(t => t.id).sort(compare);
  const actual = shards.flat().map(t => t.id).sort(compare);
  if (!expected.length || new Set(expected).size !== expected.length ||
      actual.length !== expected.length || actual.some((id, i) => id !== expected[i])) {
    throw new Error('Inventory/assignment mismatch, empty inventory or duplicate identity');
  }
  const owners = new Map();
  const identities = new Map(inventory.map(test => [test.id, test]));
  shards.forEach((tests, index) => tests.forEach(t => {
    if (identities.get(t.id)?.group !== t.group) throw new Error('Assignment changed serial identity metadata');
    if (t.group && owners.has(t.group) && owners.get(t.group) !== index) throw new Error('Split serial group');
    if (t.group) owners.set(t.group, index);
  }));
}

export function partition(inventory, count, baseline = {}, kind = 'unit') {
  if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('Invalid shard count');
  const fallback = baseline.unknownMs;
  if (!Number.isFinite(fallback) || fallback <= 0) throw new Error('Invalid unknown duration');
  const durations = baseline.durations ?? {};
  for (const value of Object.values(durations)) {
    if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid baseline duration');
  }
  const keyCounts = timingKeyCounts(kind, inventory);
  const groups = new Map();
  for (const test of inventory) {
    const key = test.group ? `group:${test.group}` : `test:${test.id}`;
    const group = groups.get(key) ?? { key, tests: [], cost: 0 };
    group.tests.push(test);
    const timing = timingKey(kind, test.id);
    group.cost += timing !== undefined && keyCounts.get(timing) === 1 && Object.hasOwn(durations, timing)
      ? durations[timing] : fallback;
    groups.set(key, group);
  }
  const shards = Array.from({ length: count }, () => []);
  const loads = Array(count).fill(0);
  for (const group of [...groups.values()].sort((a, b) => b.cost - a.cost || compare(a.key, b.key))) {
    const target = loads.indexOf(Math.min(...loads));
    shards[target].push(...group.tests);
    loads[target] += group.cost;
  }
  shards.forEach(tests => tests.sort((a, b) => compare(a.id, b.id)));
  validatePartition(inventory, shards);
  return { shards, estimatedMs: loads };
}

/** Selection syntax uses Playwright's testDir-relative file path. Keep the
 * canonical repository-relative ID for inventory/evidence, but strip the
 * configured e2e/ prefix when writing --test-list entries. Playwright 1.63
 * otherwise accepts the list and silently resolves zero tests.
 */
export function playwrightListSelector(id) {
  const match = /^(\[[^\]]+\] › )?e2e\/(.+)$/u.exec(id);
  if (!match || !match[2].includes('.spec.ts')) throw new Error('Unsupported Playwright test-list identity');
  return `${match[1] ?? ''}${match[2]}`;
}

function command(args, env = {}) {
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, ...env }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0 || result.error || result.signal) throw new Error(`Discovery failed: ${result.stderr || result.error || result.signal}`);
  return result.stdout;
}

export function discover(kind, directory) {
  if (kind === 'unit') {
    // Vitest 3.2 --filesOnly is a newline-delimited file list. Combining it
    // with --json switches to a different discovery payload (test objects),
    // rather than a JSON string[]; all 3 CI shards rejected that shape.
    const stdout = command(['node_modules/vitest/vitest.mjs', 'list', '--filesOnly']);
    const files = stdout.split(/\r?\n/u).map(file => file.trim()).filter(Boolean);
    if (!files.length || new Set(files).size !== files.length) throw new Error('Invalid Vitest discovery');
    const trackedResult = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
    if (trackedResult.status !== 0) throw new Error('Cannot read tracked inventory');
    const tracked = new Set(trackedResult.stdout.split('\0'));
    return files.map(file => {
      const id = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
      if (!tracked.has(id)) throw new Error(`Untracked discovered test: ${id}`);
      return { id };
    });
  }
  if (kind !== 'e2e') throw new Error('Unknown suite');
  const destination = path.join(directory, 'discovery.json');
  command(['node_modules/@playwright/test/cli.js', 'test', '--list',
    '--reporter=./tools/ci/collect-test-durations.mjs'], { PFM_DISCOVERY: destination });
  return JSON.parse(readFileSync(destination, 'utf8'));
}

export function plan(kind, count, directory) {
  mkdirSync(directory, { recursive: true });
  // Independent runners may discover files in different arrival orders; keep
  // inventory and receipt JSON byte-identical without dropping any identity.
  const inventory = discover(kind, directory).sort((a, b) => compare(a.id, b.id));
  const baseline = JSON.parse(readFileSync(path.join(root, 'tools/ci/test-duration-baseline.json'), 'utf8'));
  const result = partition(inventory, count, baseline[kind], kind);
  const proof = { schema: 1, sha: process.env.GITHUB_SHA ?? null, kind, count,
    inventory, ...result };
  writeFileSync(path.join(directory, 'assignment.json'), JSON.stringify(proof, null, 2));
  console.log(`Inventory ${kind}: ${inventory.length}; shards=${result.shards.map(s => s.length).join(',')}; union/dedup verified`);
  return proof;
}

export function selectAssignment(proof, index, kind, count) {
  if (proof.kind !== kind || proof.count !== count || proof.shards.length !== count ||
      !Number.isInteger(index) || index < 1 || index > count ||
      (process.env.GITHUB_SHA && proof.sha !== process.env.GITHUB_SHA)) throw new Error('Invalid/stale assignment');
  validatePartition(proof.inventory, proof.shards);
  const selected = proof.shards[index - 1];
  if (!selected.length) throw new Error('Selected shard is empty');
  return selected;
}
