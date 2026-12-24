import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/nativeGoalCiLoop/admission.json', import.meta.url), 'utf8')) as {
  marker: string;
  issueCases: { name: string; placement: string; markerValue: string; reason: string }[];
};

const policy = fileURLToPath(new URL('../.codex/hooks/pfm-policy.py', import.meta.url));
const entry = fileURLToPath(new URL('../.codex/hooks/pfm-hook-entry.py', import.meta.url));
const protocol = fileURLToPath(new URL('./fixtures/nativeGoalCiLoop/protocol.py', import.meta.url));
const issue = { issue: { number: 1001, state: 'open', sha256: 'a'.repeat(64) } };
const pointer = 'PFM_TASK_ISSUE: 1001';
const header = 'PFM_TASK_V3\nTASK_KIND: product\nTARGET_BRANCH: codex/probe\nDEPENDENCY_POLICY: locked\n';
const sections = 'ALLOWED_PATHS:\n- test/fixture.test.ts\n\nOBJECTIVE:\nUpdate a fixture.\n\nACCEPTANCE:\nKeep the fixture synthetic.\n';

const guardSource = [
  'import json, runpy, sys',
  'policy = runpy.run_path(sys.argv[1])',
  'print(json.dumps(policy["native_goal_ci_admission_error"](*json.load(sys.stdin))))',
].join('\n');

function admission(prompt: string, task: string | null, metadata: object | null) {
  const result = spawnSync('python3', ['-I', '-c', guardSource, policy], {
    input: JSON.stringify([prompt, task, metadata]), encoding: 'utf8', timeout: 5000,
  });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return JSON.parse(result.stdout) as string | null;
}

describe('native Goal CI qualification boundary', () => {
  it('preserves ordinary issue and inline authorization', () => {
    expect(admission(pointer, header + sections, issue)).toBeNull();
    expect(admission(header + sections, header + sections, null)).toBeNull();
    expect(admission('Please continue the Goal.', null, null)).toBeNull();
  });

  it('rejects prompt and attachment opt-in even alongside a valid issue pointer', () => {
    const marked = header + fixture.marker + '\n' + sections;
    expect(admission(pointer + '\n' + fixture.marker, marked, issue)).toMatch(/^NATIVE_GOAL_CI_ISSUE_ONLY:/);
    expect(admission(marked, marked, null)).toMatch(/^NATIVE_GOAL_CI_ISSUE_ONLY:/);
    expect(admission('Use my attachment.', marked, { attachment: {} })).toMatch(/^NATIVE_GOAL_CI_ISSUE_ONLY:/);
  });

  it('accepts the marker syntax only for the authenticated original open issue', () => {
    const marked = header + fixture.marker + '\n' + sections;
    expect(admission(pointer, marked, issue)).toBeNull();
    expect(admission('PFM_TASK_ISSUE: 1002', marked, issue)).toMatch(/^NATIVE_GOAL_CI_ISSUE_UNVERIFIED:/);
    expect(admission(pointer, marked, { issue: { ...issue.issue, state: 'closed' } }))
      .toMatch(/^NATIVE_GOAL_CI_ISSUE_UNVERIFIED:/);
    expect(admission(pointer, marked, { issue: { ...issue.issue, sha256: 'forged' } }))
      .toMatch(/^NATIVE_GOAL_CI_ISSUE_UNVERIFIED:/);
  });

  it.each(fixture.issueCases)('fails closed for $name', ({ placement, markerValue, reason }) => {
    const line = 'NATIVE_GOAL_CI_REPAIR: ' + markerValue + '\n';
    const task = placement === 'end' ? header + sections + line :
      header + (placement === 'duplicate' ? line.repeat(2) : line) + sections;
    expect(admission(pointer, task, issue)).toMatch(new RegExp('^' + reason + ':'));
  });
});

it('retains one writer through three repairs and requires a fresh ordinary grant for a closed scope amendment', () => {
  const result = spawnSync('python3', ['-I', protocol, policy, entry], { encoding: 'utf8', timeout: 10_000 });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
}, 12_000);
