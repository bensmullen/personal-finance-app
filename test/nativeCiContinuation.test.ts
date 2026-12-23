import { describe, expect, it } from 'vitest';
import { zip } from './fixtures/goalFramework/evidence/observerPublisher.js';
// JavaScript modules are intentionally shared with the standalone Codex tooling.
// @ts-expect-error JavaScript CLI has no declaration file.
import { observeNativeCI, selectedJobs } from '../tools/codex/native-ci-continuation.mjs';
// @ts-expect-error Isolated synthetic provider fixture.
import { providerFixture, request } from './fixtures/nativeCiContinuation/provider.mjs';

describe('native CI selected plan and exact attempt', () => {
  it.each(['', 'red', 'pending'])('observes the complete bound result (%s)', async (fault) => {
    const { provider, pins } = providerFixture(fault, zip);
    const result = await observeNativeCI(request, provider, pins);
    expect(result.status).toBe(fault === 'red' ? 'FAIL' : fault === 'pending' ? 'PENDING' : 'PASS');
    expect(result.head).toBe(request.head);
    expect(result.attempt).toBe(1);
    if (fault === 'red') expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each(['wrong-base', 'wrong-pr', 'wrong-branch', 'fork', 'wrong-attempt', 'stale-merge', 'cancelled',
    'missing-job', 'skipped', 'changed-pr', 'missing-run', 'underselected', 'wrong-failure-step'])('rejects %s', async (fault) => {
    const { provider, pins } = providerFixture(fault, zip);
    await expect(observeNativeCI(request, provider, pins, async () => {})).rejects.toThrow();
  });

  it.each(['shard-green', 'shard-red'])('authenticates all six shard artifacts (%s)', async (fault) => {
    const { provider, pins } = providerFixture(fault, zip);
    const result = await observeNativeCI(request, provider, pins);
    expect(result.status).toBe(fault === 'shard-red' ? 'FAIL' : 'PASS');
    expect(result.shards).toHaveLength(6);
    if (fault === 'shard-red') expect(result.shards).toContainEqual(expect.objectContaining({ name: 'unit (shard 3/6)', outcome: 'FAIL' }));
  });

  it.each(['shard-missing', 'shard-timeout', 'shard-foreign-failure'])('rejects incomplete shard evidence (%s)', async (fault) => {
    const { provider, pins } = providerFixture(fault, zip);
    await expect(observeNativeCI(request, provider, pins)).rejects.toThrow();
  });

  it('requires all selected ordinary jobs and six/eight shards', () => {
    const flags = { spec: true, architecture: true, tooling: true, typecheck: true,
      build: true, feasibility: true, unit: true, e2e: true };
    const names = ['verification-plan', 'test', 'spec', 'architecture', 'codex-tooling', 'typecheck', 'build',
      'forecast-feasibility', ...Array.from({ length: 6 }, (_, index) => `unit (shard ${index + 1}/6)`),
      ...Array.from({ length: 8 }, (_, index) => `e2e (shard ${index + 1}/8)`)];
    const jobs = names.map((name) => ({ name, conclusion: 'success' }));
    expect(selectedJobs(flags, jobs, 'success').selected).toHaveLength(22);
    expect(() => selectedJobs(flags, jobs.slice(0, -1), 'success')).toThrow();
    expect(() => selectedJobs(flags, [...jobs, jobs[0]], 'success')).toThrow();
    expect(() => selectedJobs(flags, jobs.filter((job) => job.name !== 'unit (shard 6/6)'), 'success')).toThrow();
    const red = jobs.map((job) => ['test', 'unit (shard 4/6)'].includes(job.name) ? { ...job, conclusion: 'failure' } : job);
    expect(selectedJobs(flags, red, 'failure').failed).toEqual(['unit (shard 4/6)']);
    expect(() => selectedJobs(flags, red, 'success')).toThrow();
    for (const conclusion of ['cancelled', 'skipped', 'neutral', 'timed_out']) {
      expect(() => selectedJobs(flags, jobs.map((job) => job.name === 'e2e (shard 7/8)' ? { ...job, conclusion } : job), 'success')).toThrow();
    }
  });
});
