import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
if (mode === 'descendant') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  child.unref();
}
if (mode === 'timeout') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
emit('thread.started', { thread_id: 'fixture-thread' });
if (mode === 'multiple') emit('thread.started', { thread_id: 'unexpected-thread' });
emit('turn.started');
if (input.startsWith('PFM_TASK_ISSUE:')) {
  if (mode !== 'missing-receipt') {
    const state = JSON.parse(readFileSync(join(root, 'receipt'), 'utf8'));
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
  emit('item.completed', { item: { type: 'agent_message', text: JSON.stringify({
    subject: context.key, recommendation: 'HUMAN_REVIEW', evidence: [context.evidence.run.id],
  }) } });
}
emit('turn.completed', { usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3 } });
if (mode === 'two-terminals') emit('turn.failed');
if (mode === 'nonzero') process.exitCode = 9;
