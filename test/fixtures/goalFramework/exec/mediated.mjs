import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pin = (path) => ({ path, digest: sha(readFileSync(path)) });

// A credential-free stdio peer for the real offline host adapter and six
// mutation operations. The supervisor's actual kickoff creates the target.
export async function publishMediatedFixture({ root, remote, body, policy, session, repair, path, adapter, entry, python,
  fixtureAdmission, fixtureSignature, fixturePublicKey, fixtureRepair }) {
  const home = join(dirname(root), 'host');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const policyPin = join(home, 'policy.py');
  const saved = join(home, 'issue.txt');
  copyFileSync(policy, policyPin);
  copyFileSync(body, saved);
  const git = join(home, 'git');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const rewrite = quote(`url.${pathToFileURL(remote).href}.insteadOf=https://github.com/bensmullen/personal-finance-app.git`);
  // Git config inspection uses ordinary config. Only network operations and
  // the explicit resolved-origin check see the command-local file URL.
  writeFileSync(git, `#!/bin/sh\nfor arg in "$@"; do\n case "$arg" in\n  ls-remote|fetch|push|get-url) exec /usr/bin/git -c ${rewrite} "$@" ;;\n esac\ndone\nexec /usr/bin/git "$@"\n`, { mode: 0o700 });
  const head = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const branch = execFileSync('/usr/bin/git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim();
  const pointer = join(root, '.codex/runtime/latest-task.json');
  const prior = existsSync(pointer) ? JSON.parse(readFileSync(pointer, 'utf8')).sha256 : null;
  const draftReceipt = join(home, 'draft.json');
  const configuration = join(home, 'mediator.json');
  writeFileSync(configuration, JSON.stringify({ profile: 'offline-fixture', root, git, gitDigest: pin(git).digest,
    policy: policyPin, policyDigest: pin(policyPin).digest, issue: 201, issueFile: saved, issueDigest: pin(saved).digest,
    branch, head, prior, remote, draftReceipt, draftNumber: 51, canonicalOrigin: true,
    fixtureAdmission, fixtureSignature, fixturePublicKey, fixtureRepair }));
  const host = { profile: 'offline-fixture', root, home, python: pin(realpathSync(python)), entry: pin(entry),
    config: pin(configuration), wallMs: 9000, cleanupMs: 1000 };
  const { runLocalOfflineFixture } = await import(pathToFileURL(adapter).href);
  const title = 'Fixture draft';
  const description = 'Synthetic fixture publication';
  const patch = repair ? `*** Begin Patch\n*** Update File: ${path}\n@@\n fixture initial\n+fixture repair ${repair}\n*** End Patch` :
    `*** Begin Patch\n*** Add File: ${path}\n+fixture initial\n*** End Patch`;
  const operations = [ ['patch', { patch }], ['stage', { paths: [path] }], ['commit', { message: 'Fixture implementation' }],
    ['push', {}], ['create_draft_pr', { title, body: description }], ['finish', {}] ];
  const threadId = session + '-app-server';
  const turnId = 'fixture-turn';
  const ids = { threadId, turnId };
  const task = { profile: 'offline-fixture', cwd: root, model: 'test-model', provider: 'test-provider',
    prompt: 'Implement disposable task', workerEnvironment: {} };
  const thread = { cliVersion: '0.172.0', createdAt: 0, updatedAt: 0, cwd: root, ephemeral: true,
    id: threadId, sessionId: session, model: task.model, modelProvider: task.provider, preview: '', projectId: null,
    source: 'appServer', status: { type: 'idle' }, turns: [] };
  const turn = { id: turnId, status: 'inProgress', items: [] };
  const queue = [];
  let deliver;
  const emit = (value) => {
    const chunk = value === null ? null : { stream: 'stdout', bytes: Buffer.from(JSON.stringify(value) + '\n') };
    if (deliver) deliver(chunk);
    else queue.push(chunk);
  };
  const items = operations.map(([tool, args], index) => ({ type: 'dynamicToolCall', namespace: 'pfm', tool,
    arguments: args, id: 'fixture-call-' + index, status: 'inProgress' }));
  function next(index) {
    const item = items[index];
    emit({ method: 'item/started', params: { ...ids, startedAtMs: 1, item } });
    emit({ id: 50 + index, method: 'item/tool/call', params: { ...ids, callId: item.id, namespace: 'pfm',
      tool: item.tool, arguments: item.arguments } });
  }
  const transport = {
    receive(signal) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const cancel = () => { deliver = undefined; reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
        deliver = (chunk) => { deliver = undefined; signal.removeEventListener('abort', cancel); resolve(chunk); };
      });
    },
    async send(line) {
      const message = JSON.parse(line);
      if (message.method === 'initialize') emit({ id: message.id, result: { codexHome: '/fixture/codex', platformFamily: 'unix', platformOs: 'test', userAgent: 'fixture' } });
      else if (message.method === 'thread/start') {
        emit({ method: 'thread/started', params: { thread } });
        emit({ id: message.id, result: { thread, cwd: root, model: task.model, modelProvider: task.provider,
          approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } } });
      } else if (message.method === 'turn/start') {
        emit({ method: 'turn/started', params: { threadId, turn } });
        emit({ id: message.id, result: { turn } });
        next(0);
      } else if (message.result?.success === true) {
        const index = message.id - 50;
        const item = { ...items[index], status: 'completed', ...message.result };
        emit({ method: 'serverRequest/resolved', params: { threadId, requestId: message.id } });
        emit({ method: 'item/completed', params: { ...ids, completedAtMs: 2, item } });
        if (index + 1 < items.length) next(index + 1);
        else {
          emit({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed', items: [item] } } });
          emit(null);
        }
      } else if (message.method === 'turn/interrupt') {
        emit({ id: message.id, result: {} });
        emit({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'interrupted' } } });
        emit(null);
      }
    },
    async shutdown() { return { processExited: true, groupEmpty: true, settled: true }; },
  };
  const stop = new AbortController();
  const cancel = () => stop.abort();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, cancel);
  try {
    const result = await runLocalOfflineFixture({ task, host, transport, wallMs: 45_000, cleanupMs: 2500, signal: stop.signal });
    if (result.status === 'OFFLINE_CHECKPOINT' || result.cleanup === 'verified') {
      writeFileSync(join(home, 'drained-' + session + '.json'), JSON.stringify({ status: result.status,
        reason: result.reason ?? null, terminal: result.terminal ?? null, cleanup: 'verified' }), { flag: 'wx' });
    }
    return result;
  } finally {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, cancel);
  }
}
