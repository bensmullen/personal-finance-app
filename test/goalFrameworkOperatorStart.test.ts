// @ts-expect-error Node stdlib JS fixture has no separate declaration file.
import { operatorHost, digest } from './fixtures/goalFramework/operatorStart/host.mjs';
// @ts-expect-error Use the actual declared JavaScript port, not a duplicate TS model.
import { executableIdentity, launchArguments } from '../tools/codex/goal-framework/adapters/operator-task-start.mjs';
// @ts-expect-error Shared production parser port.
import { mergedV3Parser, pinnedV3Parser } from '../tools/codex/goal-framework/authorization.mjs';
// @ts-expect-error Exercise the production canonical value contract.
import { canonicalJson } from '../tools/codex/goal-framework/contracts.mjs';
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const directories: string[] = [];
function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'pfm-operator-')));
  directories.push(directory);
  return operatorHost(directory);
}
function success(result: { status: number | null; stdout: string; stderr: string }) {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('GF-06 operator exact-input start (synthetic host, never a model session)', () => {
  it('prepares new, reobserves existing-new, and passes exact argv/cwd to the manual CLI witness', () => {
    const f = fixture();
    const prepared = success(f.invoke());
    expect(prepared).toMatchObject({ disposition: 'PREPARATION_ONLY', readiness: 'helper-prepared',
      receipt: 'absent', hook_trust: 'unknown/approval-required', acceptance: 'unobserved',
      grant: false, reservation: false, native_effects: false });
    expect(existsSync(f.capture)).toBe(false);
    expect(success(f.invoke()).readiness).toBe('reobserved');
    expect(f.invoke({}, true).stderr).toContain('HUMAN_CONFIRMATION_REQUIRED');
    expect(existsSync(f.capture)).toBe(false);
    expect(success(f.invoke({}, true, true)).disposition).toBe('MANUAL_CLI_RETURNED');
    expect(JSON.parse(readFileSync(f.capture, 'utf8'))).toEqual({ cwd: f.request.target,
      argv: ['--no-daemon', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', f.body],
      body_hex: Buffer.from(f.body).toString('hex') });
    expect(existsSync(join(f.request.target, '.codex/runtime/latest-task.json'))).toBe(false);
  }, 20000);

  it('allows only explicitly reviewed compatible main drift of an unpublished absent-receipt branch', () => {
    const f = fixture();
    success(f.invoke());
    writeFileSync(join(f.checkout, 'src/primary.ts'), 'reviewed main successor\n');
    f.run(f.checkout, 'add', '.');
    f.run(f.checkout, 'commit', '-m', 'reviewed compatible successor');
    f.run(f.checkout, 'push', f.remote, 'HEAD:main');
    const main = f.run(f.checkout, 'rev-parse', 'HEAD');
    expect(f.invoke({ main }).stderr).toContain('UNPUBLISHED_PIN');
    const result = success(f.invoke({ main, prior_base: f.main }));
    expect(result.head).toBe(main);
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(main);
  }, 20000);

  it('requires stopped-owner confirmation for same-head and proven behind published resume', () => {
    const f = fixture();
    success(f.invoke());
    const resume = f.published();
    expect(f.invoke({ ...resume, prior_owner: null }).stderr).toContain('PRIOR_LOCAL_CHECKPOINT');
    expect(success(f.invoke(resume)).head).toBe(resume.head);
    // Publish through a separate clone, preserving the actual old linked owner.
    const other = join(dirnameOf(f.checkout), 'publisher');
    f.run(dirnameOf(f.checkout), 'clone', f.remote, other);
    f.run(other, 'checkout', f.request.branch);
    f.run(other, 'config', 'user.name', 'Fixture');
    f.run(other, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(other, 'src/primary.ts'), 'published successor\n');
    f.run(other, 'add', '.'); f.run(other, 'commit', '-m', 'published successor'); f.run(other, 'push');
    const head = f.run(other, 'rev-parse', 'HEAD');
    const behind = { ...resume, head, prior_owner: { ...resume.prior_owner, published_head: head } };
    expect(success(f.invoke(behind)).head).toBe(head);
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('uses the actual merged parser and actual inline hook producer through first writer admission', () => {
    const f = fixture();
    success(f.invoke());
    const source = readFileSync(join(f.checkout, '.codex/hooks/pfm-policy.py'), 'utf8');
    const local = mergedV3Parser({ source, revision: f.main, python: f.python });
    const verified = pinnedV3Parser({ source, revision: f.main, python: f.python,
      verify: (boundary: string, value: unknown) => boundary === 'merged_v3_parser'
        && canonicalJson(value) === canonicalJson({ digest: digest(source), python: f.python, revision: f.main }) });
    expect(canonicalJson(local({ body: f.body }))).toBe(canonicalJson(verified({ body: f.body })));
    expect(() => pinnedV3Parser({ source, revision: f.main, python: f.python, verify: () => false })({ body: f.body }))
      .toThrow('UNAUTHENTICATED merged_v3_parser');
    expect(f.hook('SessionStart').hookSpecificOutput.additionalContext).toContain('linked_worktree=yes');
    expect(f.hook('UserPromptSubmit', { prompt: f.body }).hookSpecificOutput.additionalContext).toContain('authorization accepted');
    const mutation = f.hook('PreToolUse', { tool_name: 'apply_patch', tool_input: {
      command: '*** Begin Patch\n*** Update File: src/primary.ts\n@@\n-original\n+fixture\n*** End Patch' } });
    expect(JSON.stringify(mutation)).not.toContain('"decision":"block"');
    const runtime = join(f.request.target, '.codex/runtime');
    const pointer = JSON.parse(readFileSync(join(runtime, 'latest-task.json'), 'utf8'));
    const state = JSON.parse(readFileSync(join(runtime, pointer.path), 'utf8'));
    expect(state).toMatchObject({ ACTIVE: true, PREPARED: false, TARGET_BRANCH: f.request.branch,
      TASK_IDENTITY: 'contract:' + digest(f.body.trim()) });
    expect(f.invoke().stderr).toContain('TARGET_NOT_READY');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it.each([
    ['closed', { state: 'closed' }, 'ISSUE_IDENTITY'],
    ['PR', { pull_request: {} }, 'ISSUE_IDENTITY'],
    ['wrong issue', { number: 401 }, 'ISSUE_IDENTITY'],
    ['changed body', { body: 'changed' }, 'ISSUE_BODY_PIN'],
  ])('refuses %s live authority before preparation', (_name, change, gate) => {
    const f = fixture(); f.issue(change);
    expect(f.invoke().stderr).toContain(gate);
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
  });

  it('rejects pointer injection and disagreements using both actual parsers', () => {
    const f = fixture();
    const body = f.body + '\nPFM_TASK_ISSUE: 999\n';
    f.issue({ body });
    expect(f.invoke({ body_sha256: digest(body) }).stderr).toContain('ISSUE_BODY_PIN');
    const source = readFileSync(join(f.checkout, '.codex/hooks/pfm-policy.py'), 'utf8')
      + '\ndef validate_task(body):\n return [], {}, []\n';
    expect(() => mergedV3Parser({ source, revision: f.main, python: f.python })({ body: f.body }))
      .toThrow('PINNED_PARSER_DISAGREEMENT');
    writeFileSync(f.blockers, '[{"state":"open"}]'); f.issue({});
    expect(f.invoke().stderr).toContain('ISSUE_DEPENDENCIES');
  });

  it.each([2, 4])('re-fetches live authority at read %s and never delivers a stale issue', (read) => {
    const f = fixture(); f.changeIssueOnRead(read);
    expect(f.invoke({}, true, true).stderr).toContain('ISSUE_IDENTITY');
    expect(existsSync(f.capture)).toBe(false);
    expect(existsSync(f.request.target)).toBe(read === 4);
    if (read === 4) expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(true);
  }, 20000);

  it('rejects non-UTF8, NUL, oversized, wrong-branch and malformed saved bodies before effects', () => {
    const f = fixture();
    for (const body of [f.body + '\0', f.body + 'a'.repeat(96 * 1024), '\ud800']) {
      f.issue({ body });
      expect(f.invoke({ body_sha256: digest(body) }).stderr).toContain('ISSUE_BODY_PIN');
    }
    const body = f.body.replace(f.request.branch, 'codex/different');
    f.issue({ body });
    expect(f.invoke({ body_sha256: digest(body) }).stderr).toContain('ISSUE_BRANCH');
    f.issue({ body: '\n' + f.body });
    expect(f.invoke({ body_sha256: digest('\n' + f.body) }).stderr).toContain('V3_MARKER');
    writeFileSync(f.bodyPath, Buffer.from([0xff]));
    expect(f.invoke().status).not.toBe(0);
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('refuses pinned executable hash/version, aliases, writable paths and oversized argv', () => {
    const f = fixture();
    expect(f.invoke({ cli_sha256: '0'.repeat(64) }).stderr).toContain('CLI_HASH');
    expect(f.invoke({ cli_version: '9.9.9' }).stderr).toContain('CLI_VERSION');
    const alias = join(dirnameOf(f.checkout), 'alias'); symlinkSync(f.request.cli, alias);
    expect(() => executableIdentity(alias)).toThrow('EXECUTABLE_ALIAS');
    chmodSync(f.request.cli, 0o777);
    expect(() => executableIdentity(f.request.cli)).toThrow('EXECUTABLE_FILE');
    expect(() => launchArguments('a'.repeat(96 * 1024 + 1))).toThrow('ARGV_BOUND');
    expect(() => launchArguments('a\0b')).toThrow('ARGV_BOUND');
    expect(existsSync(f.request.target)).toBe(false);
  });

  it('detects executable substitution during the version check, before Git preparation', () => {
    const f = fixture();
    writeFileSync(f.request.cli, `#!${f.node}\nconst fs = require('node:fs'); fs.appendFileSync(__filename, '\\n'); process.stdout.write('codex-cli 1.2.3\\n');\n`, { mode: 0o700 });
    expect(f.invoke({ cli_sha256: digest(readFileSync(f.request.cli)) }).stderr).toContain('TOOL_CHANGED');
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
  });

  it('rejects remote movement between authenticated observations before another effect', () => {
    const f = fixture(); success(f.invoke());
    const resume = f.published();
    const older = f.run(f.checkout, 'rev-parse', 'HEAD^');
    f.moveRemoteOnRead(3, older);
    expect(f.invoke(resume, true, true).stderr).toContain('REMOTE_PINS');
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(resume.head);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('preserves active/prepared, tampered, missing and aliased receipt evidence', () => {
    const f = fixture(); success(f.invoke());
    f.hook('UserPromptSubmit', { prompt: f.body });
    expect(f.invoke().stderr).toContain('TARGET_NOT_READY');
    const runtime = join(f.request.target, '.codex/runtime');
    const pointerPath = join(runtime, 'latest-task.json');
    const pointer = readFileSync(pointerPath);
    const ref = JSON.parse(pointer.toString());
    writeFileSync(join(runtime, ref.path), '{}');
    expect(f.invoke().stderr).toContain('WORKTREE_RECEIPT_DIGEST');
    rmSync(pointerPath);
    expect(f.invoke().stderr).toContain('WORKTREE_RECEIPT_MISSING');
    writeFileSync(join(dirnameOf(f.checkout), 'pointer'), pointer);
    symlinkSync(join(dirnameOf(f.checkout), 'pointer'), pointerPath);
    expect(f.invoke().status).not.toBe(0);
    rmSync(pointerPath); writeFileSync(pointerPath, pointer);
    linkSync(pointerPath, join(runtime, 'alias.json'));
    expect(f.invoke().stderr).toContain('FILE_BOUND');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('refuses competing starts, dirty targets, wrong registration and changed remote pins', () => {
    const f = fixture(); success(f.invoke());
    const lock = join(f.checkout, '.git/pfm-operator-task-start.lock');
    mkdirSync(lock);
    expect(f.invoke().stderr).toContain('OPERATOR_START_BUSY'); rmSync(lock, { recursive: true });
    writeFileSync(join(f.request.target, 'untracked'), 'preserve');
    expect(f.invoke().stderr).toContain('TARGET_NOT_READY'); rmSync(join(f.request.target, 'untracked'));
    f.run(f.checkout, 'worktree', 'lock', f.request.target);
    expect(f.invoke().stderr).toContain('REGISTERED_OWNER');
    f.run(f.checkout, 'worktree', 'unlock', f.request.target);
    expect(f.invoke({ main: 'a'.repeat(40) }).stderr).toContain('REMOTE_PINS');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('retains coordination evidence after a failed CLI and never launches a second writer', () => {
    const f = fixture();
    f.cliScript('process.exitCode = 23;');
    const cli_sha256 = digest(readFileSync(f.request.cli));
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('CLI_OUTCOME_AMBIGUOUS');
    const capture = readFileSync(f.capture);
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('OPERATOR_START_BUSY');
    expect(readFileSync(f.capture).equals(capture)).toBe(true);
  }, 20000);

  it('refuses a genuinely held hook policy lock before bootstrap or delivery', async () => {
    const f = fixture(); success(f.invoke());
    const runtime = join(f.request.target, '.codex/runtime'); mkdirSync(runtime);
    const lock = join(runtime, 'policy.lock'); writeFileSync(lock, '');
    const holder = spawn(f.python, ['-I', '-B', '-c',
      'import fcntl,sys,time; f=open(sys.argv[1],"r"); fcntl.flock(f,fcntl.LOCK_EX); print("held",flush=True); time.sleep(15)', lock],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once('data', () => resolve()); holder.once('error', reject);
        holder.once('exit', () => reject(new Error('fixture lock unavailable')));
      });
      expect(f.invoke().stderr).toContain('HOST_COMMAND_REFUSED');
      expect(existsSync(f.capture)).toBe(false);
    } finally { holder.kill(); }
  }, 20000);

  it('refuses foreign closed receipts and unsafe repository config without changing either', () => {
    const f = fixture(); success(f.invoke());
    const runtime = join(f.request.target, '.codex/runtime'); mkdirSync(runtime);
    const state = { WORKTREE: '/foreign', TARGET_BRANCH: f.request.branch, ACTIVE: false, PREPARED: false,
      SESSION_ID: 'foreign', AUTHORIZATION_ID: 'foreign', TASK_IDENTITY: 'contract:foreign' };
    const bytes = JSON.stringify(state);
    writeFileSync(join(runtime, 'prior.json'), bytes);
    writeFileSync(join(runtime, 'latest-task.json'), JSON.stringify({ path: 'prior.json', sha256: digest(bytes) }));
    expect(f.invoke().stderr).toContain('WORKTREE_RECEIPT_IDENTITY');
    expect(readFileSync(join(runtime, 'prior.json'), 'utf8')).toBe(bytes);
    f.run(f.checkout, 'config', 'alias.unreviewed', '!false');
    expect(f.invoke().stderr).toContain('SOURCE_CONFIG');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('refuses unique unpublished commits and duplicate registered owners', () => {
    const f = fixture(); success(f.invoke());
    writeFileSync(join(f.request.target, 'src/primary.ts'), 'unique unpublished commit\n');
    f.run(f.request.target, 'add', '.'); f.run(f.request.target, 'commit', '-m', 'preserve unique');
    const head = f.run(f.request.target, 'rev-parse', 'HEAD');
    expect(f.invoke().stderr).toContain('UNPUBLISHED_PIN');
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(head);
    // Duplicate a registration, not a filesystem tree or branch. This is
    // intentionally malformed metadata confined to this disposable fixture.
    const gitDir = f.run(f.request.target, 'rev-parse', '--absolute-git-dir');
    const duplicate = join(f.checkout, '.git/worktrees/duplicate'); mkdirSync(duplicate);
    for (const name of ['HEAD', 'commondir', 'gitdir']) writeFileSync(join(duplicate, name), readFileSync(join(gitDir, name)));
    expect(f.invoke().stderr).toMatch(/DUPLICATE_REGISTRATION|REGISTERED_OWNER/);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('resumes an actual hash-verified closed inline receipt by its contract identity', () => {
    const f = fixture(); success(f.invoke());
    const resume = f.published();
    f.hook('UserPromptSubmit', { prompt: f.body });
    expect(f.hook('Stop', { last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: fixture stopped before implementation' }))
      .toEqual({ continue: true });
    const runtime = join(f.request.target, '.codex/runtime');
    const pointer = JSON.parse(readFileSync(join(runtime, 'latest-task.json'), 'utf8'));
    const state = JSON.parse(readFileSync(join(runtime, pointer.path), 'utf8'));
    const prior_owner = { ...resume.prior_owner, receipt_sha256: pointer.sha256,
      owner: state.SESSION_ID, authorization_id: state.AUTHORIZATION_ID, contract_identity: state.TASK_IDENTITY };
    expect(success(f.invoke({ ...resume, prior_owner })).receipt).toBe('closed');
    expect(f.invoke({ ...resume, prior_owner: { ...prior_owner, contract_identity: 'issue:400' } }).stderr)
      .toContain('PRIOR_CONTRACT_IDENTITY');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);
});

function dirnameOf(path: string) { return join(path, '..'); }
