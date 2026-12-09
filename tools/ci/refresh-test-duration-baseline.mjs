import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, partition, root, timingKey, timingKeyCounts } from './plan-test-shards.mjs';
import { shardCounts } from './test-shard-config.mjs';
import {
  hostedUnitRoot, readBoundedJson, reportMeasurements, sameIds, selectedSuites, verifyShardEvidence,
} from './collect-test-durations.mjs';

const quantile = (ordered, ratio) => ordered[Math.ceil(ordered.length * ratio) - 1];
const representative = ordered => ordered.length <= 3 ? ordered.at(-1) :
  Math.max(quantile(ordered, 0.75), Math.ceil(quantile(ordered, 0.5) * 1.15));

function timingRows(kind, sha, { artifact, selected, report }) {
  const saved = readBoundedJson(path.join(artifact, 'durations.json'), 4 * 1024 ** 2);
  const rows = reportMeasurements(kind, report, hostedUnitRoot);
  const exact = new Map(rows.map(row => [row.id, row]));
  if (saved?.schema !== 1 || saved.kind !== kind || saved.sha !== sha || !Array.isArray(saved.measurements) ||
      !sameIds(rows.map(({ id }) => id), selected.map(({ id }) => id)) ||
      !sameIds(saved.measurements.map(row => row?.id), selected.map(({ id }) => id))) {
    throw new Error('Timing records do not match the selected report');
  }
  for (const { id, status, attempt, durationMs } of saved.measurements) {
    const result = exact.get(id);
    if (status !== 'passed' || result.status !== status || attempt !== 0 || result.attempt !== 0 ||
        !Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 15 * 60_000 || result.durationMs !== durationMs) {
      throw new Error('Failed, retried or invalid timing measurement');
    }
  }
  return rows;
}

export function proposeBaseline({ sha, runs, kinds = ['unit', 'e2e'], baseline }) {
  if (!runs.length || runs.length > 8 || new Set(runs.map(run => String(run.runId))).size !== runs.length ||
      !kinds.length || new Set(kinds).size !== kinds.length || kinds.some(kind => !Object.hasOwn(shardCounts, kind))) {
    throw new Error('Expected up to eight distinct runs and valid selected suites');
  }
  const ordered = [...runs].sort((a, b) => compare(String(a.runId), String(b.runId)));
  const proposed = { ...baseline, provenance: {
    source: 'Complete exact-checkout shard reports, successful on the first test attempt',
    sha, runs: ordered.map(({ runId, runAttempt }) => ({ runId, runAttempt })), suites: kinds,
  } };
  const summary = {};
  for (const kind of kinds) {
    const samples = new Map();
    const observedMaxShardMs = [];
    let canonical;
    let inventory;
    for (const run of ordered) {
      let maxShardMs = 0;
      const checked = verifyShardEvidence(run.directory, kind, { sha, runId: run.runId, runAttempt: run.runAttempt }, evidence => {
        const rows = timingRows(kind, sha, evidence);
        maxShardMs = Math.max(maxShardMs, rows.reduce((total, row) => total + row.durationMs, 0));
        for (const { id, durationMs } of rows) {
          const key = timingKey(kind, id);
          const values = samples.get(key) ?? [];
          values.push(durationMs);
          samples.set(key, values);
        }
      });
      if (canonical && canonical !== checked.assignment) throw new Error('Exact-checkout assignment differs across runs');
      canonical = checked.assignment;
      inventory = checked.inventory;
      observedMaxShardMs.push(maxShardMs);
    }
    const keyCounts = timingKeyCounts(kind, inventory);
    if (keyCounts.has(undefined) || [...keyCounts.values()].some(count => count !== 1)) {
      throw new Error('Ambiguous timing identity in exact-checkout inventory');
    }
    const durations = Object.fromEntries([...samples.entries()].sort(([a], [b]) => compare(a, b))
      .map(([key, values]) => [key, representative(values.sort((a, b) => a - b))]));
    const previous = baseline[kind];
    const costs = Object.values(durations).sort((a, b) => a - b);
    const unknownMs = Math.max(previous.unknownMs, Math.ceil(quantile(costs, 0.75) * 1.2));
    proposed[kind] = { unknownMs, durations };
    const estimate = (weights, assignment) => assignment
      ? Math.max(...assignment.map(shard => shard.reduce((sum, { id }) => sum + weights.durations[timingKey(kind, id)], 0)))
      : Math.max(...partition(inventory, shardCounts[kind], weights, kind).estimatedMs);
    const oldPlan = partition(inventory, shardCounts[kind], previous, kind);
    summary[kind] = {
      identities: inventory.length, runs: ordered.length, unknownMsBefore: previous.unknownMs, unknownMsAfter: unknownMs,
      added: Object.keys(durations).filter(key => !Object.hasOwn(previous.durations, key)).length,
      stale: Object.keys(previous.durations).filter(key => !Object.hasOwn(durations, key)).length,
      observedMaxShardMs,
      estimatedMaxShardMsBefore: estimate(proposed[kind], oldPlan.shards),
      estimatedMaxShardMsAfter: estimate(proposed[kind]),
    };
  }
  return { proposed, summary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const baseline = readBoundedJson(path.join(root, 'tools/ci/test-duration-baseline.json'), 4 * 1024 ** 2);
  if (args[0] === '--ci') {
    const [, sha, unit, e2e] = args;
    const kinds = selectedSuites(unit, e2e);
    try {
      const runs = [{ directory: '.ci-shard-evidence', runId: process.env.GITHUB_RUN_ID,
        runAttempt: process.env.GITHUB_RUN_ATTEMPT }];
      const proposal = proposeBaseline({ sha, runs, kinds, baseline });
      writeFileSync('ci-timing-proposal.json', JSON.stringify(proposal, null, 2) + '\n', { flag: 'wx' });
      console.log(JSON.stringify(proposal.summary));
    } catch (error) {
      console.log(`Timing proposal unavailable: ${error.message}`);
    }
  } else {
    const [sha, ...sources] = args;
    if (sources.length < 6 || sources.length > 24 || sources.length % 3) {
      throw new Error('Usage: node tools/ci/refresh-test-duration-baseline.mjs SHA RUN_ID ATTEMPT DIRECTORY RUN_ID ATTEMPT DIRECTORY [...]');
    }
    const runs = [];
    for (let i = 0; i < sources.length; i += 3) {
      runs.push({ runId: sources[i], runAttempt: sources[i + 1], directory: sources[i + 2] });
    }
    console.log(JSON.stringify(proposeBaseline({ sha, runs, baseline }), null, 2));
  }
}
