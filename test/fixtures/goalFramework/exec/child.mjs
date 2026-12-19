import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(join(root, 'mode'), 'utf8');
const input = readFileSync(0, 'utf8');
const workerConfig = { 'supervised-pilot': 'composed-worker.json', 'publish-repair': 'repair-publication.json' }[mode];
const composedWorker = workerConfig && input.startsWith('PFM_TASK_ISSUE:')
  ? JSON.parse(readFileSync(join(root, workerConfig), 'utf8')) : null;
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
  if (composedWorker?.offline) {
    if (Object.keys(process.env).some((key) => /TOKEN|SECRET|SSH_AUTH_SOCK/.test(key))) process.exit(92);
    const { publishMediatedFixture } = await import(pathToFileURL(composedWorker.offline.fixture).href);
    const result = await publishMediatedFixture({ ...composedWorker, ...composedWorker.offline, root: process.cwd() });
    if (result.status !== 'OFFLINE_CHECKPOINT' || result.terminal !== 'completed') process.exit(97);
  } else if (mode === 'admitted-writer' || composedWorker) {
    const cwd = process.cwd();
    const { policy, entry, remote, body } = composedWorker ?? JSON.parse(readFileSync(join(root, 'hook-fixture.json'), 'utf8'));
    const bin = join(root, 'fixture-transport');
    mkdirSync(bin, { recursive: true });
    const git = join(bin, 'git');
    const literal = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    const rewrite = literal(`url.${pathToFileURL(remote).href}.insteadOf=https://github.com/bensmullen/personal-finance-app.git`);
    writeFileSync(git, `#!/bin/sh
for arg in "$@"; do
 case "$arg" in
  ls-remote|fetch|push) exec /usr/bin/git -c ${rewrite} "$@" ;;
 esac
done
exec /usr/bin/git "$@"
`, { mode: 0o700 });
    const env = {
      PATH: bin + ':/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      PFM_POLICY_TEST_ISSUE_BODY_FILE: body,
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
    const tail = composedWorker?.previousLine ??
      (composedWorker?.repair > 1 ? `fixture repair ${composedWorker.repair - 1}` : 'fixture initial');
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
        execFileSync(git, args, { cwd, env, timeout: 3000, stdio: 'pipe' });
        if (Object.keys(hook('PostToolUse', call)).length !== 0) process.exit(96);
      }
    }
    const report = composedWorker ? 'TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED'
      : 'TASK_STATUS: BLOCKED\nBLOCKER: completed synthetic checkpoint';
    if (hook('Stop', { last_assistant_message: report }).continue !== true) process.exit(95);
  } else if (mode !== 'missing-receipt') {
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
  const context = input.trimEnd().split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
    .find((value) => value.key && value.subject && value.evidence && value.gates);
  const composedReview = existsSync(join(root, 'composed-review.json')) ? JSON.parse(readFileSync(join(root, 'composed-review.json'), 'utf8')) : null;
  const independent = mode.startsWith('independent-review') || composedReview !== null;
  const red = composedReview !== null && composedReview.repair === 0;
  const proposal = mode === 'supervised-pilot' || independent ? { proposal: {
    version: 'GF_DIAGNOSTIC_PROPOSAL_V1', findings: ['Review the exact outcome and its gates.'],
    paths: red ? [composedReview.path] : [], criteria: red ? ['Cover fixture sibling ' + context.subject.run + ' and replay.'] : [],
  } } : {};
  const closure = independent ? { closure: {
    version: 'GF_INDEPENDENT_DISPOSITION_V1', status: red ? 'REPAIR_REVIEWED' : 'ACCEPTED',
    gates: context.gates.acceptanceGates.filter((gate) => mode !== 'independent-review-missing' || gate !== 'engineering')
      .map((gate) => ({ gate, evidence: context.evidence.run.id,
        status: gate === 'plan' && !composedReview ? 'NOT_APPLICABLE' : red && gate === 'engineering' ? 'UNRESOLVED' : 'ACCEPTED', applicability: gate === 'plan' && !composedReview ? {
          selected: false, independentlyRequired: mode === 'independent-review-conflict', selectionEvidence: context.evidence.plan.id,
        } : null })),
    contractAndSiblings: [context.evidence.artifact.id],
  } } : {};
  emit('item.completed', { item: { type: 'agent_message', text: JSON.stringify({
    subject: context.key, recommendation: red ? 'FOLLOW_UP' : independent ? 'NO_ADDITIONAL_FINDINGS' : 'HUMAN_REVIEW', evidence: [context.evidence.run.id],
    ...proposal, ...closure,
  }) } });
}
emit('turn.completed', { usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3 } });
if (mode === 'two-terminals') emit('turn.failed');
if (mode === 'nonzero') process.exitCode = 9;
