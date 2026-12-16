import { operatorHost, digest } from './fixtures/goalFramework/operatorStart/host.mjs';
// @ts-expect-error Use the actual declared JavaScript port, not a duplicate TS model.
import { executableIdentity, launchArguments, runtimeIdentity } from '../tools/codex/goal-framework/adapters/operator-task-start.mjs';
// @ts-expect-error Shared production parser port.
import { mergedV3Parser, pinnedV3Parser } from '../tools/codex/goal-framework/authorization.mjs';
// @ts-expect-error Exercise the production canonical value contract.
import { canonicalJson } from '../tools/codex/goal-framework/contracts.mjs';
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, closeSync, existsSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
  it.each(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT'])('refuses explicit inherited %s before effects', (key) => {
    const f = fixture();
    expect(f.invoke({}, false, false, { [key]: '1' }).stderr).toContain('HOST_ENVIRONMENT');
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(false);
  });

  it('discovers a null target only for its unique registered selected-source owner', () => {
    const f = fixture();
    expect(f.invoke({ target: null }).stderr).toContain('EXPLICIT_NEW_TARGET_REQUIRED');
    expect(existsSync(f.request.target)).toBe(false);
    success(f.invoke());
    expect(success(f.invoke({ target: null })).directory).toBe(f.request.target);
    expect(f.invoke({ source_roots: [f.checkout] }).stderr).toContain('SOURCE_ROOTS');
    expect(f.invoke({ target: null, source_roots: [f.request.target] }).stderr).toContain('DUPLICATE_SOURCE_COMMON');
  }, 20000);

  it('requires requalification of a different approved source and refuses duplicate owners', () => {
    const f = fixture();
    const other = join(dirnameOf(f.checkout), 'other-source');
    const target = join(dirnameOf(f.checkout), 'foreign-target');
    f.run(dirnameOf(f.checkout), 'clone', f.remote, other);
    f.run(other, 'remote', 'set-url', 'origin', 'https://github.com/bensmullen/personal-finance-app.git');
    f.run(other, 'worktree', 'add', '-b', f.request.branch, target, f.main);
    expect(f.invoke({ target: null, source_roots: [other] }).stderr).toContain('FOREIGN_OWNER_SELECT_SOURCE');
    success(f.invoke());
    expect(f.invoke({ target: null, source_roots: [other] }).stderr).toContain('DUPLICATE_OWNER');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('preserves an unowned local branch rather than guessing a new owner', () => {
    const f = fixture();
    f.run(f.checkout, 'branch', f.request.branch);
    expect(f.invoke().stderr).toContain('UNOWNED_BRANCH');
    expect(existsSync(f.request.target)).toBe(false);
    expect(f.run(f.checkout, 'rev-parse', `refs/heads/${f.request.branch}`)).toBe(f.main);
  });

  it('refreshes stale tracking data through strict preparation instead of false read-only readiness', () => {
    const f = fixture(); success(f.invoke());
    const older = f.run(f.checkout, 'rev-parse', 'HEAD^');
    f.run(f.checkout, 'update-ref', 'refs/remotes/origin/main', older);
    expect(success(f.invoke()).readiness).toBe('helper-prepared');
    expect(f.run(f.checkout, 'rev-parse', 'refs/remotes/origin/main')).toBe(f.main);
    const resume = f.published();
    f.run(f.checkout, 'update-ref', `refs/remotes/origin/${f.request.branch}`, older);
    expect(success(f.invoke(resume)).readiness).toBe('helper-prepared');
  }, 20000);

  it('refuses changed target controls and ambiguous local refs before helper effects', () => {
    const f = fixture(); success(f.invoke());
    for (const control of ['.codex/config.toml', '.codex/hooks/pfm-policy.py', '.codex/hooks/pfm-hook-entry.py']) {
      const path = join(f.request.target, control);
      const original = readFileSync(path);
      writeFileSync(path, '# changed effective hooks\n');
      expect(f.invoke().stderr).toContain('TARGET_CONTROL_VERSION');
      writeFileSync(path, original);
    }
    f.run(f.checkout, 'tag', f.request.branch);
    expect(f.invoke().stderr).toContain('AMBIGUOUS_REF');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it.each(['source', 'target'])('refuses a missing or substituted entry in the %s worktree', (side) => {
    const f = fixture();
    if (side === 'target') success(f.invoke());
    const directory = side === 'source' ? f.checkout : f.request.target;
    const entry = '.codex/hooks/pfm-hook-entry.py';
    const path = join(directory, entry);
    const source = readFileSync(path);
    rmSync(path);
    expect(f.invoke().status).not.toBe(0);
    writeFileSync(path, source);
    writeFileSync(path, '# substituted entry\n');
    expect(f.invoke().status).not.toBe(0);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('refuses a clean published target whose entry differs from reviewed main', () => {
    const f = fixture();
    success(f.invoke());
    const entry = '.codex/hooks/pfm-hook-entry.py';
    writeFileSync(join(f.request.target, entry), '# substituted entry\n');
    f.run(f.request.target, 'add', '--', entry);
    f.run(f.request.target, 'commit', '-m', 'Substitute target entry');
    expect(f.invoke(f.published()).stderr).toContain('TARGET_CONTROL_VERSION');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('refuses missing, substituted and extra launch profile settings before effects', () => {
    const f = fixture();
    const { profile } = f.request;
    expect(f.invoke({ profile: undefined }).stderr).toContain('REQUEST_FIELDS');
    const substitutions = [
      { model: 'unreviewed-model' }, { model_reasoning_effort: 'high' }, { approvals_reviewer: 'user' },
      { sandbox: 'read-only' }, { approval_policy: 'never' }, { no_daemon: false },
      { config_blob: '0'.repeat(40) }, { additional_config: 'features.hooks=false' },
      { config_blob: '2c9b22ce427970a043a82cf60bda0400beebc0d6' },
    ];
    for (const change of substitutions) {
      expect(f.invoke({ profile: { ...profile, ...change } }).stderr).toContain('LAUNCH_PROFILE');
    }
    const { model: _model, ...incomplete } = profile;
    expect(f.invoke({ profile: incomplete }).stderr).toContain('LAUNCH_PROFILE');
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(false);
  }, 20000);

  it('requires the approved config blob even on a clean, pinned live main successor', () => {
    const f = fixture();
    const path = join(f.checkout, '.codex/config.toml');
    writeFileSync(path, readFileSync(path, 'utf8').replace('approvals_reviewer = "auto_review"', 'approvals_reviewer = "user"'));
    f.run(f.checkout, 'add', '.codex/config.toml');
    f.run(f.checkout, 'commit', '-m', 'unapproved manual profile config');
    f.run(f.checkout, 'push', f.remote, 'HEAD:main');
    const main = f.run(f.checkout, 'rev-parse', 'HEAD');
    expect(f.invoke({ main }).stderr).toContain('PROFILE_CONFIG_PIN');
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it.each(['missing', 'bytes', 'symlink', 'hardlink', 'writable'])('refuses a %s companion before any CLI execution', (kind) => {
    const f = fixture();
    // If version were reached this witness would leave a marker.
    const marker = join(f.request.runtime.root, '..', 'version-launched');
    const cli = `#!${f.node}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'launched');\n`;
    writeFileSync(f.request.cli, cli);
    const member = join(f.request.runtime.root, 'bin/codex-code-mode-host');
    if (kind === 'missing') rmSync(member);
    if (kind === 'bytes') writeFileSync(member, '#!/bin/sh\nexit 9\n');
    if (kind === 'symlink') { rmSync(member); symlinkSync(f.request.cli, member); }
    if (kind === 'hardlink') { rmSync(member); linkSync(f.request.cli, member); }
    if (kind === 'writable') chmodSync(member, 0o777);
    const result = f.invoke({ cli_sha256: digest(cli) });
    expect(result.stderr).toMatch(/PACKAGE_LAYOUT|PACKAGE_MEMBER_HASH|EXECUTABLE_ALIAS|EXECUTABLE_FILE/);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(f.request.target)).toBe(false);
  });

  it.each(['layoutVersion', 'version', 'target', 'variant', 'entrypoint', 'execServer', 'resourcesDir', 'pathDir'])('binds exact manifest field %s to reviewed layout', (field) => {
    const f = fixture();
    const path = join(f.request.runtime.root, 'codex-package.json');
    const metadata: Record<string, unknown> = JSON.parse(readFileSync(path, 'utf8'));
    metadata[field] = field === 'layoutVersion' ? 2 : 'unreviewed';
    writeFileSync(path, JSON.stringify(metadata));
    expect(f.invoke().stderr).toContain('PACKAGE_MANIFEST_HASH');
    expect(f.invoke({ runtime: { ...f.request.runtime, manifest_sha256: digest(readFileSync(path)) } }).stderr)
      .toContain('PACKAGE_MANIFEST');
    expect(existsSync(f.capture)).toBe(false);
    expect(existsSync(f.request.target)).toBe(false);
  });

  it('rejects incompatible architecture and entrypoint request pins', () => {
    const f = fixture();
    expect(f.invoke({ runtime: { ...f.request.runtime, target: 'unknown-architecture' } }).stderr).toContain('PACKAGE_ARCHITECTURE');
    expect(f.invoke({ cli: join(f.request.runtime.root, 'bin/codex-exec-server') }).stderr).toContain('PACKAGE_ENTRYPOINT');
  });

  it('ignores atime-only reads but detects companion substitution and stable identity changes', () => {
    const f = fixture();
    const path = join(f.request.runtime.root, 'bin/codex-code-mode-host');
    utimesSync(path, new Date(0), statSync(path).mtime);
    const before = runtimeIdentity(f.request);
    readFileSync(path);
    expect(canonicalJson(runtimeIdentity(f.request))).toBe(canonicalJson(before));
    const replacement = join(dirnameOf(f.checkout), 'replacement');
    writeFileSync(replacement, readFileSync(path), { mode: 0o700 });
    renameSync(replacement, path);
    expect(canonicalJson(runtimeIdentity(f.request))).not.toBe(canonicalJson(before));
    const code = `#!${f.node}\nrequire('node:fs').appendFileSync(${JSON.stringify(path)}, '# changed'); process.stdout.write('codex-cli 0.172.0\\n');\n`;
    writeFileSync(f.request.cli, code);
    expect(f.invoke({ cli_sha256: digest(code) }).stderr).toContain('TOOL_CHANGED');
    expect(existsSync(f.request.target)).toBe(false);
  });

  it('refuses identical companion bytes with substituted inode identity during version execution', () => {
    const f = fixture();
    const member = join(f.request.runtime.root, 'bin/codex-code-mode-host');
    const replacement = join(dirnameOf(f.checkout), 'same-bytes');
    writeFileSync(replacement, readFileSync(member), { mode: 0o700 });
    const cli = `#!${f.node}\nrequire('node:fs').renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(member)}); process.stdout.write('codex-cli 0.172.0\\n');\n`;
    writeFileSync(f.request.cli, cli);
    expect(f.invoke({ cli_sha256: digest(cli) }).stderr).toContain('TOOL_CHANGED');
    expect(existsSync(f.request.target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
  });

  it('streams a real sparse main member above 256 MiB within the 512 MiB cap', () => {
    const f = fixture();
    const size = 257 * 1024 * 1024;
    const fd = openSync(f.request.cli, 'w');
    try { ftruncateSync(fd, size); } finally { closeSync(fd); }
    const digestState = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    for (let count = 0; count < size / chunk.length; count++) digestState.update(chunk);
    const cli_sha256 = digestState.digest('hex');
    const runtime = { ...f.request.runtime, members: { ...f.request.runtime.members, 'bin/codex': cli_sha256 } };
    expect(runtimeIdentity({ ...f.request, runtime, cli_sha256 }).files)
      .toContainEqual(expect.objectContaining({ path: f.request.cli, sha256: cli_sha256 }));
    expect(() => executableIdentity(f.request.cli)).toThrow('EXECUTABLE_FILE');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('rejects main, companion, manifest and aggregate size limits before unbounded reads', () => {
    const f = fixture();
    const resize = (path: string, size: number) => {
      const fd = openSync(path, 'r+');
      try { ftruncateSync(fd, size); } finally { closeSync(fd); }
    };
    resize(f.request.cli, 512 * 1024 * 1024 + 1);
    expect(() => runtimeIdentity(f.request)).toThrow('EXECUTABLE_FILE');
    resize(f.request.cli, 1);
    const companion = join(f.request.runtime.root, 'bin/codex-code-mode-host');
    resize(companion, 256 * 1024 * 1024 + 1);
    // Supply the original main bytes again to reach the companion cap.
    f.cliScript();
    expect(() => runtimeIdentity(f.request)).toThrow('EXECUTABLE_FILE');
    for (const name of Object.keys(f.request.runtime.members)) resize(join(f.request.runtime.root, name), 256 * 1024 * 1024);
    resize(f.request.cli, 512 * 1024 * 1024);
    expect(() => runtimeIdentity(f.request)).toThrow('PACKAGE_AGGREGATE');
    resize(join(f.request.runtime.root, 'codex-package.json'), 64 * 1024 + 1);
    expect(() => runtimeIdentity(f.request)).toThrow('EXECUTABLE_FILE');
    expect(existsSync(f.request.target)).toBe(false);
  });

  it('treats a zero CLI exit without hook acceptance as ambiguous and retains coordination', () => {
    const f = fixture(); f.cliScript('', false);
    const cli_sha256 = digest(readFileSync(f.request.cli));
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('CLI_RECEIPT_UNSETTLED');
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(true);
    const capture = readFileSync(f.capture);
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('OPERATOR_START_BUSY');
    expect(readFileSync(f.capture).equals(capture)).toBe(true);
  }, 20000);

  it.each(['prepared', 'active'] as const)('retains genuine %s hook evidence after a zero-exit interrupted witness', (stage) => {
    const f = fixture(); f.cliScript('', true, stage);
    const cli_sha256 = digest(readFileSync(f.request.cli));
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('CLI_RECEIPT_UNSETTLED');
    const runtime = join(f.request.target, '.codex/runtime');
    const pointerBytes = readFileSync(join(runtime, 'latest-task.json'));
    const pointer = JSON.parse(pointerBytes.toString()) as { path: string; sha256: string };
    const bytes = readFileSync(join(runtime, pointer.path));
    const state = JSON.parse(bytes.toString('utf8')) as { ACTIVE: boolean; PREPARED: boolean };
    expect(pointer.sha256).toBe(digest(bytes));
    expect(state.ACTIVE).toBe(stage === 'active');
    expect(state.PREPARED).toBe(stage === 'prepared');
    expect(readFileSync(join(f.request.target, 'src/primary.ts'), 'utf8')).toBe('original\n');
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(true);
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('OPERATOR_START_BUSY');
    expect(readFileSync(join(runtime, 'latest-task.json')).equals(pointerBytes)).toBe(true);
    expect(readFileSync(join(runtime, pointer.path)).equals(bytes)).toBe(true);
  }, 20000);

  it('retains an unchanged closed receipt after a zero-exit no-start witness', () => {
    const f = fixture(); success(f.invoke());
    const resume = f.published();
    f.hook('UserPromptSubmit', { prompt: f.body });
    expect(f.hook('Stop', { last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: fixture no-write stop' }))
      .toEqual({ continue: true });
    const runtime = join(f.request.target, '.codex/runtime');
    const pointerBytes = readFileSync(join(runtime, 'latest-task.json'));
    const pointer = JSON.parse(pointerBytes.toString('utf8')) as { path: string; sha256: string };
    const state = JSON.parse(readFileSync(join(runtime, pointer.path), 'utf8')) as {
      SESSION_ID: string; AUTHORIZATION_ID: string; TASK_IDENTITY: string };
    const prior_owner = { ...resume.prior_owner, receipt_sha256: pointer.sha256, owner: state.SESSION_ID,
      authorization_id: state.AUTHORIZATION_ID, contract_identity: state.TASK_IDENTITY };
    f.cliScript('', false);
    const cli_sha256 = digest(readFileSync(f.request.cli));
    expect(f.invoke({ ...resume, prior_owner, cli_sha256 }, true, true).stderr).toContain('CLI_RECEIPT_UNSETTLED');
    expect(readFileSync(join(runtime, 'latest-task.json')).equals(pointerBytes)).toBe(true);
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(true);
  }, 20000);

  it('binds archived runtime history across a strict helper and retains evidence on drift', () => {
    const f = fixture(); success(f.invoke());
    const resume = f.published();
    f.hook('UserPromptSubmit', { prompt: f.body });
    expect(f.hook('Stop', { last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: fixture closed owner' }))
      .toEqual({ continue: true });
    const runtime = join(f.request.target, '.codex/runtime');
    const pointer = JSON.parse(readFileSync(join(runtime, 'latest-task.json'), 'utf8')) as { path: string; sha256: string };
    const bytes = readFileSync(join(runtime, pointer.path));
    const state = JSON.parse(bytes.toString()) as { SESSION_ID: string; AUTHORIZATION_ID: string; TASK_IDENTITY: string };
    const prior_owner = { ...resume.prior_owner, receipt_sha256: pointer.sha256, owner: state.SESSION_ID,
      authorization_id: state.AUTHORIZATION_ID, contract_identity: state.TASK_IDENTITY };
    const archive = join(runtime, 'archive.json');
    const attached = { ...state, TASK_ATTACHMENT: { path: 'unsupported' } };
    writeFileSync(archive, JSON.stringify(attached));
    expect(f.invoke({ ...resume, prior_owner }).stderr).toContain('HOST_COMMAND_REFUSED');
    expect(JSON.parse(readFileSync(archive, 'utf8'))).toEqual(attached);
    writeFileSync(archive, bytes);
    f.changeHistoryOnFetch(archive);
    f.run(f.checkout, 'update-ref', 'refs/remotes/origin/main', f.run(f.checkout, 'rev-parse', 'HEAD^'));
    expect(f.invoke({ ...resume, prior_owner }).stderr).toContain('RUNTIME_HISTORY_CHANGED');
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(true);
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(resume.head);
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it.each(['pipe', 'noncontrolling', 'background', 'stderr-pipe'] as const)('refuses %s descriptors before confirmation or CLI launch', (kind) => {
    const f = fixture();
    expect(f.invoke({}, true, true, {}, kind).stderr).toContain('FOREGROUND_TERMINAL_REQUIRED');
    expect(existsSync(f.capture)).toBe(false);
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(false);
  }, 20000);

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
    // The hook strips U+0085 when deriving TASK_IDENTITY. Delivery retains it.
    const body = f.body + '\u0085';
    const body_sha256 = digest(body);
    f.issue({ body });
    expect(f.invoke().stderr).toContain('ISSUE_BODY_PIN');
    const launched = f.invoke({ body_sha256 }, true, true);
    const finished = success(launched);
    const argv = ['--no-daemon', '--model', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="medium"',
      '-c', 'approvals_reviewer="auto_review"', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'];
    const confirmation = JSON.parse(launched.stdout.split(/\r?\n/)[0]!);
    expect(confirmation).toMatchObject({ profile: f.request.profile,
      confirmation: digest(canonicalJson({ request: { ...f.request, body_sha256 }, head: f.main, argv })) });
    expect(JSON.parse(readFileSync(f.capture, 'utf8'))).toEqual({ cwd: f.request.target,
      argv: [...argv, body],
      body_hex: Buffer.from(body).toString('hex'), foreground: true });
    const head = f.run(f.request.target, 'rev-parse', 'HEAD');
    const runtime = join(f.request.target, '.codex/runtime');
    const pointer = JSON.parse(readFileSync(join(runtime, 'latest-task.json'), 'utf8'));
    const state = readFileSync(join(runtime, pointer.path));
    expect(digest(state)).toBe(pointer.sha256);
    expect(JSON.parse(state.toString())).toMatchObject({ TASK_IDENTITY: 'contract:' + digest(f.body.trim()),
      BASE_HEAD: f.main, ACTIVE: false, PREPARED: false });
    expect(finished).toMatchObject({ disposition: 'MANUAL_CLI_RETURNED', checkpoint: 'published',
      head, receipt: 'closed', receipt_sha256: pointer.sha256, profile: f.request.profile, native_effects: 'unobserved' });
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(false);
  }, 20000);

  it.each(['none', 'main', 'feature'] as const)('checks no-write outcome with %s remote drift after genuine Stop', (drift) => {
    const f = fixture();
    let checkpoint: Partial<ReturnType<typeof f.published>> = {};
    if (drift === 'feature') {
      success(f.invoke());
      checkpoint = f.published();
    }
    const ref = drift === 'main' ? 'refs/heads/main' : `refs/heads/${f.request.branch}`;
    const args = ['--git-dir', f.remote, 'update-ref', ref, f.run(f.checkout, 'rev-parse', 'HEAD^')];
    const tail = drift === 'none' ? '' : `execFileSync(${JSON.stringify(f.realGit)}, ${JSON.stringify(args)});`;
    f.cliScript(tail, true, 'no-write');
    const result = f.invoke({ ...checkpoint, cli_sha256: digest(readFileSync(f.request.cli)) }, true, true);
    if (drift === 'none') {
      expect(success(result)).toMatchObject({ disposition: 'MANUAL_CLI_RETURNED', checkpoint: 'no-write-clean-base',
        head: f.main, receipt: 'closed' });
    } else {
      expect(result.stderr).toContain('CLI_CHECKPOINT_AMBIGUOUS');
    }
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(f.main);
    expect(f.run(f.request.target, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(drift !== 'none');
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
    expect(f.invoke({ ...resume, prior_owner: null }).stderr).toContain('STOPPED_OWNER_CONFIRMATION');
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
    expect(f.invoke({ ...behind, prior_owner: null }).stderr).toContain('PRIOR_LOCAL_CHECKPOINT');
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
    expect(f.hook('SessionStart')).toMatchObject({ continue: true, hookSpecificOutput: {
      hookEventName: 'SessionStart', additionalContext: expect.stringContaining('linked_worktree=yes'),
    } });
    expect(f.hook('UserPromptSubmit', { prompt: f.body })).toMatchObject({ hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit', additionalContext: expect.stringContaining('authorization accepted'),
    } });
    const mutation = f.hook('PreToolUse', { tool_name: 'apply_patch', tool_input: {
      command: '*** Begin Patch\n*** Update File: src/primary.ts\n@@\n-original\n+fixture\n*** End Patch' } });
    expect(mutation).toEqual({});
    const runtime = join(f.request.target, '.codex/runtime');
    const pointer = JSON.parse(readFileSync(join(runtime, 'latest-task.json'), 'utf8'));
    const state = JSON.parse(readFileSync(join(runtime, pointer.path), 'utf8'));
    expect(state).toMatchObject({ ACTIVE: true, PREPARED: false, TARGET_BRANCH: f.request.branch,
      TASK_IDENTITY: 'contract:' + digest(f.body.trim()) });
    expect(f.invoke().stderr).toContain('TARGET_NOT_READY');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);

  it('receives a PostToolUse scope stop for a changed path outside an active fixture grant', () => {
    const f = fixture(); success(f.invoke());
    f.hook('UserPromptSubmit', { prompt: f.body });
    const mutation = { tool_name: 'apply_patch', tool_input: {
      command: '*** Begin Patch\n*** Update File: src/primary.ts\n@@\n-original\n+fixture\n*** End Patch',
    } };
    expect(f.hook('PreToolUse', mutation)).toEqual({});
    const unexpected = join(f.request.target, 'outside.ts');
    writeFileSync(unexpected, 'fixture outside scope\n');
    expect(f.hook('PostToolUse', mutation)).toMatchObject({ continue: false, stopReason: 'SCOPE_VIOLATION: outside.ts' });
    expect(readFileSync(unexpected, 'utf8')).toBe('fixture outside scope\n');
  }, 20000);

  it.each([
    ['closed', { state: 'closed' }, 'ISSUE_IDENTITY'],
    ['PR', { pull_request: {} }, 'ISSUE_IDENTITY'],
    ['wrong issue', { number: 401 }, 'ISSUE_IDENTITY'],
    ['changed body', { body: 'changed' }, 'ISSUE_BODY_PIN'],
  ] as const)('refuses %s live authority before preparation', (_name, change, gate) => {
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
    f.cliScript();
    writeFileSync(f.request.cli, readFileSync(f.request.cli, 'utf8').replace('codex-cli 0.172.0', 'codex-cli 9.9.9'));
    expect(f.invoke({ cli_sha256: digest(readFileSync(f.request.cli)) }).stderr).toContain('CLI_VERSION');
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
    writeFileSync(f.request.cli, `#!${f.node}\nconst fs = require('node:fs'); fs.appendFileSync(__filename, '\\n'); process.stdout.write('codex-cli 0.172.0\\n');\n`, { mode: 0o700 });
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

  it('retains coordination after a nonzero CLI exit before publication', () => {
    const f = fixture(); f.cliScript('process.exitCode = 23;', false);
    const cli_sha256 = digest(readFileSync(f.request.cli));
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('CLI_OUTCOME_AMBIGUOUS');
    expect(f.run(f.request.target, 'rev-parse', 'HEAD')).toBe(f.main);
    expect(f.run(f.checkout, 'ls-remote', '--refs', f.remote, `refs/heads/${f.request.branch}`)).toBe('');
    expect(existsSync(join(f.request.target, '.codex/runtime/latest-task.json'))).toBe(false);
    expect(existsSync(join(f.checkout, '.git/pfm-operator-task-start.lock'))).toBe(true);
    expect(f.invoke({ cli_sha256 }, true, true).stderr).toContain('OPERATOR_START_BUSY');
    expect(readFileSync(f.deliveries, 'utf8')).toBe('delivered\n');
  }, 20000);

  it('retains coordination evidence after a failed CLI and never launches a second writer', () => {
    const f = fixture();
    const marker = join(dirnameOf(f.capture), 'intentional-nonzero');
    const publications = join(dirnameOf(f.capture), 'received-publications');
    const remoteHooks = join(f.remote, 'hooks');
    mkdirSync(remoteHooks, { recursive: true });
    writeFileSync(join(remoteHooks, 'post-receive'), `#!${f.node}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(publications)}, fs.readFileSync(0));
`, { mode: 0o700 });
    f.cliScript(`process.on('exit', status => fs.writeFileSync(${JSON.stringify(marker)}, String(status), {flag:'wx'}));
process.exitCode = 23;`);
    const cli_sha256 = digest(readFileSync(f.request.cli));
    const pins = { cli_sha256, runtime: { ...f.request.runtime,
      members: { ...f.request.runtime.members, 'bin/codex': cli_sha256 } } };
    const first = f.invoke(pins, true, true);
    expect(first.status).toBe(1);
    expect(first.stderr).toContain('CLI_OUTCOME_AMBIGUOUS');
    expect(readFileSync(marker, 'utf8')).toBe('23');
    expect(readFileSync(f.deliveries, 'utf8')).toBe('delivered\n');

    const { branch, target } = f.request;
    const featureRef = `refs/heads/${branch}`;
    const gitEvidence = () => ({
      branch: f.run(target, 'symbolic-ref', '--short', 'HEAD'),
      head: f.run(target, 'rev-parse', 'HEAD'),
      upstream: f.run(target, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'),
      tracking: f.run(target, 'rev-parse', `refs/remotes/origin/${branch}`),
      status: f.run(target, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'),
      liveFeature: f.run(target, 'ls-remote', '--refs', '--exit-code', f.remote, featureRef),
      liveMain: f.run(target, 'ls-remote', '--refs', '--exit-code', f.remote, 'refs/heads/main'),
    });
    const git = gitEvidence();
    const [publishedHead = '', liveRef] = git.liveFeature.split('\t');
    expect(liveRef).toBe(featureRef);
    expect(publishedHead).toMatch(/^[a-f0-9]{40}$/);
    expect(git).toMatchObject({ branch, head: publishedHead, upstream: `origin/${branch}`, tracking: publishedHead,
      status: '', liveMain: `${f.request.main}\trefs/heads/main` });
    expect(git.head).not.toBe(f.request.main);
    expect(readFileSync(join(target, 'src/primary.ts'), 'utf8')).toBe('fixture\n');
    const publication = `${'0'.repeat(40)} ${publishedHead} ${featureRef}\n`;
    expect(readFileSync(publications, 'utf8')).toBe(publication);

    const runtime = join(target, '.codex/runtime');
    const runtimeEvidence = () => Object.fromEntries(readdirSync(runtime).sort().map((name) =>
      [name, readFileSync(join(runtime, name))]));
    const history = runtimeEvidence();
    const pointer = JSON.parse(history['latest-task.json']!.toString('utf8')) as { path: string; sha256: string };
    expect(pointer.path).toMatch(/^[A-Za-z0-9_.-]{1,200}\.json$/);
    expect(pointer.path).not.toBe('latest-task.json');
    const receipt = history[pointer.path]!;
    expect(digest(receipt)).toBe(pointer.sha256);
    const state = JSON.parse(receipt.toString('utf8')) as {
      SESSION_ID: string; AUTHORIZATION_ID: string; TASK_IDENTITY: string;
    };
    expect(state).toMatchObject({ WORKTREE: target, TARGET_BRANCH: branch, BASE_HEAD: f.request.main,
      ACTIVE: false, PREPARED: false, SESSION_ID: 'cli-witness', TURN_ID: 'one',
      AUTHORIZATION_ID: expect.stringMatching(/^[a-f0-9]{32}$/), TASK_IDENTITY: `contract:${digest(f.body.trim())}` });
    expect(state).not.toHaveProperty('TASK_ISSUE');
    expect(state).not.toHaveProperty('TASK_ATTACHMENT');

    const lock = join(f.checkout, '.git/pfm-operator-task-start.lock');
    expect(existsSync(lock)).toBe(true);
    const lockEvidence = () => {
      const { dev, ino, ctimeMs } = statSync(lock);
      return { dev, ino, ctimeMs, entries: readdirSync(lock).sort() };
    };
    const retainedLock = lockEvidence();
    const capture = readFileSync(f.capture);
    const expectPreserved = () => {
      expect(gitEvidence()).toEqual(git);
      expect(runtimeEvidence()).toEqual(history);
      expect(lockEvidence()).toEqual(retainedLock);
      expect(readFileSync(f.capture).equals(capture)).toBe(true);
      expect(readFileSync(marker, 'utf8')).toBe('23');
      expect(readFileSync(f.deliveries, 'utf8')).toBe('delivered\n');
      expect(readFileSync(publications, 'utf8')).toBe(publication);
    };

    expect(f.invoke({ ...pins, mode: 'new', head: null }, true, true).stderr).toContain('REMOTE_PINS');
    expectPreserved();

    const resume = { ...f.request, ...pins, mode: 'resume' as const, head: publishedHead, prior_owner: {
      // The first foreground invocation returned after Stop and the observed exit.
      stopped: true, local_head: git.head, published_head: publishedHead, receipt_sha256: pointer.sha256,
      owner: state.SESSION_ID, authorization_id: state.AUTHORIZATION_ID, contract_identity: state.TASK_IDENTITY,
    } };
    expect(f.invoke(resume, true, true).stderr).toContain('OPERATOR_START_BUSY');
    expectPreserved();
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
    const repairedBody = f.body.replace('Keep every UTF8 byte.', 'Keep every UTF8 byte in the reviewed repair.');
    f.issue({ body: repairedBody });
    expect(success(f.invoke({ ...resume, prior_owner, body_sha256: digest(repairedBody) })).receipt).toBe('closed');
    f.issue({});
    expect(f.invoke({ ...resume, prior_owner: { ...prior_owner, contract_identity: 'issue:400' } }).stderr)
      .toContain('PRIOR_CONTRACT_IDENTITY');
    expect(existsSync(f.capture)).toBe(false);
  }, 20000);
});

function dirnameOf(path: string) { return join(path, '..'); }
