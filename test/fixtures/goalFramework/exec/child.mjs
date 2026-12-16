import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(join(root, 'mode'), 'utf8');
const input = readFileSync(0, 'utf8');
const composedWorker = mode === 'supervised-pilot' && input.startsWith('PFM_TASK_ISSUE:')
  ? JSON.parse(readFileSync(join(root, 'composed-worker.json'), 'utf8')) : null;
const session = composedWorker?.session ?? 'fixture-thread';
const emit = (type, more = {}) => process.stdout.write(JSON.stringify({ type, ...more }) + '\n');
appendFileSync(join(root, 'effects'), 'child\n');
if (mode === 'empty') process.exit(0);
if (mode === 'stderr') process.stderr.write('PRIVATE_STDERR'.repeat(6000));
if (mode === 'malformed') process.stdout.write('PRIVATE_UNPARSEABLE\n');
if (mode === 'oversize') process.stdout.write('Z'.repeat(140 * 1024));
if (['descendant', 'descendant-pipes', 'exit-on-term'].includes(mode)) {
  const pipe = mode === 'descendant' ? 'ignore' : 'inherit';
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); setTimeout(() => {}, 1800); process.send('ready'); process.disconnect();"], {
    stdio: ['ignore', pipe, pipe, 'ipc'],
  });
  await once(child, 'message');
  child.unref();
}
if (mode === 'timeout' || mode === 'exit-on-term') {
  process.on('SIGTERM', () => {});
  const keepAlive = setTimeout(() => {}, 2500);
  if (mode === 'exit-on-term') process.on('SIGTERM', () => clearTimeout(keepAlive));
}
emit('thread.started', { thread_id: session });
if (mode === 'multiple') emit('thread.started', { thread_id: 'unexpected-thread' });
emit('turn.started');
if (input.startsWith('PFM_TASK_ISSUE:')) {
  if (mode === 'admitted-writer' || composedWorker) {
    const cwd = process.cwd();
    const { policy, entry, remote, body } = composedWorker ?? JSON.parse(readFileSync(join(root, 'hook-fixture.json'), 'utf8'));
    const env = {
      PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(remote).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/bensmullen/personal-finance-app.git',
      GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      PFM_POLICY_TEST_ORIGIN: 'https://github.com/bensmullen/personal-finance-app.git', PFM_POLICY_TEST_ISSUE_BODY_FILE: body,
    };
    const hook = (event, fields, args = [policy]) => JSON.parse(execFileSync('python3', args, {
      cwd, env, encoding: 'utf8', timeout: 9000, maxBuffer: 64 * 1024,
      input: JSON.stringify({ cwd, hook_event_name: event, session_id: session, turn_id: 'fixture-turn', ...fields }),
    }));
    if (!hook('UserPromptSubmit', { prompt: input.trim() }).hookSpecificOutput?.additionalContext?.includes('accepted')) process.exit(93);
    const launch = `import runpy, sys
from pathlib import Path
entry, policy, root = sys.argv[1:]
sys.exit(runpy.run_path(entry)['main'](Path(policy), Path(root)))`;
    const entryArgs = composedWorker ? ['-I', entry] : ['-I', '-c', launch, entry, policy, cwd];
    const path = composedWorker?.path ?? 'src/fixture.txt';
    const tail = composedWorker?.repair > 1 ? `fixture repair ${composedWorker.repair - 1}` : 'fixture initial';
    const change = composedWorker ? (composedWorker.repair
      ? `*** Update File: ${path}\n@@\n ${tail}\n+fixture repair ${composedWorker.repair}`
      : `*** Add File: ${path}\n+fixture initial`)
      : '*** Update File: src/fixture.txt\n@@\n-main\n+fixture repair';
    const tool = { tool_name: 'apply_patch', tool_use_id: 'fixture-native-first-edit',
      tool_input: { command: `*** Begin Patch\n${change}\n*** End Patch` } };
    if (Object.keys(hook('PreToolUse', tool, entryArgs)).length !== 0) process.exit(94);
    const runtime = join(cwd, '.codex/runtime');
    const pointer = JSON.parse(readFileSync(join(runtime, 'latest-task.json'), 'utf8'));
    const bytes = readFileSync(join(runtime, pointer.path));
    const active = JSON.parse(bytes);
    if (pointer.sha256 !== createHash('sha256').update(bytes).digest('hex') || active.ACTIVE !== true ||
        active.SESSION_ID !== session || active.ADMISSION_TOOL_USE_ID !== tool.tool_use_id) process.exit(95);
    if (composedWorker) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      if (composedWorker.repair) appendFileSync(join(cwd, path), `fixture repair ${composedWorker.repair}\n`);
      else writeFileSync(join(cwd, path), 'fixture initial\n');
    } else writeFileSync(join(cwd, path), 'fixture repair\n');
    if (Object.keys(hook('PostToolUse', tool)).length !== 0) process.exit(95);
    if (composedWorker) {
      const operations = [['add', '--', path], ['commit', '-m', 'Fixture implementation'],
        ['push', '-u', 'origin', active.TARGET_BRANCH]];
      for (const [index, args] of operations.entries()) {
        const call = { tool_name: 'Bash', tool_use_id: `fixture-publication-${index}`, tool_input: { command: 'git ' +
          args.map((arg) => arg.includes(' ') ? `'${arg}'` : arg).join(' ') } };
        if (Object.keys(hook('PreToolUse', call, entryArgs)).length !== 0) process.exit(96);
        if (args[0] === 'push' && hook('PermissionRequest', call).hookSpecificOutput?.decision?.behavior !== 'allow') process.exit(96);
        execFileSync('/usr/bin/git', args, { cwd, env, timeout: 3000, stdio: 'pipe' });
        if (Object.keys(hook('PostToolUse', call)).length !== 0) process.exit(96);
      }
    }
    const report = composedWorker ? 'TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED'
      : 'TASK_STATUS: BLOCKED\nBLOCKER: completed synthetic checkpoint';
    if (hook('Stop', { last_assistant_message: report }).continue !== true) process.exit(95);
  } else if (mode !== 'missing-receipt') {
    const state = JSON.parse(readFileSync(join(root, 'receipt'), 'utf8'));
    if (mode === 'publish-repair') {
      const { path, remote } = JSON.parse(readFileSync(join(root, 'repair-publication'), 'utf8'));
      const git = (...args) => execFileSync('/usr/bin/git', args, { timeout: 3000, env: {
        PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      } });
      appendFileSync(path, 'fixture repair\n');
      git('add', '--', path);
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture repair');
      git('push', remote, state.TARGET_BRANCH);
      git('fetch', remote, 'refs/heads/' + state.TARGET_BRANCH + ':refs/remotes/origin/' + state.TARGET_BRANCH);
    }
    const runtime = join(process.cwd(), '.codex/runtime');
    mkdirSync(runtime, { recursive: true });
    const data = JSON.stringify(state);
    writeFileSync(join(runtime, 'closed.json'), data);
    writeFileSync(join(runtime, 'latest-task.json'), JSON.stringify({
      path: 'closed.json', sha256: createHash('sha256').update(data).digest('hex'),
    }));
  }
} else {
  if (Object.keys(process.env).some((key) => /TOKEN|SECRET|SSH_AUTH_SOCK/.test(key))) process.exit(92);
  const context = JSON.parse(input.trimEnd().split('\n').at(-1));
  const proposal = mode === 'supervised-pilot' ? { proposal: {
    version: 'GF_DIAGNOSTIC_PROPOSAL_V1', findings: ['Review the exact outcome and its gates.'], paths: [], criteria: [],
  } } : {};
  emit('item.completed', { item: { type: 'agent_message', text: JSON.stringify({
    subject: context.key, recommendation: 'HUMAN_REVIEW', evidence: [context.evidence.run.id],
    ...proposal,
  }) } });
}
emit('turn.completed', { usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3 } });
if (mode === 'two-terminals') emit('turn.failed');
if (mode === 'nonzero') process.exitCode = 9;
