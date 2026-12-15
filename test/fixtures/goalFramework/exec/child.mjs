import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(join(root, 'mode'), 'utf8');
const input = readFileSync(0, 'utf8');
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
emit('thread.started', { thread_id: 'fixture-thread' });
if (mode === 'multiple') emit('thread.started', { thread_id: 'unexpected-thread' });
emit('turn.started');
if (input.startsWith('PFM_TASK_ISSUE:')) {
  if (mode !== 'missing-receipt') {
    const state = JSON.parse(readFileSync(join(root, 'receipt'), 'utf8'));
    if (mode === 'publish-repair' || mode === 'supervised-pilot') {
      const { path, remote } = JSON.parse(readFileSync(join(root, 'repair-publication'), 'utf8'));
      const git = (...args) => execFileSync('/usr/bin/git', args, { timeout: 3000, env: {
        PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      } });
      if (mode === 'supervised-pilot') mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, 'fixture repair\n');
      git('add', '--', path);
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture repair');
      git('push', remote, state.TARGET_BRANCH);
      git('fetch', remote, 'refs/heads/' + state.TARGET_BRANCH + ':refs/remotes/origin/' + state.TARGET_BRANCH);
      if (mode === 'supervised-pilot') {
        git('branch', '--set-upstream-to', 'origin/' + state.TARGET_BRANCH, state.TARGET_BRANCH);
      }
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
