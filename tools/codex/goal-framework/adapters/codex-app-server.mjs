import { isAbsolute } from 'node:path';
import { canonicalJson, digest } from '../contracts.mjs';
import { isNativeAppServerPorts } from './local-pilot-host.mjs';

const version = '0.172.0';
const profile = 'codex-app-server-0.172.0';
const idPattern = /^[A-Za-z0-9_.-]{1,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const hexSha = /^[a-f0-9]{40}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const terminalStatuses = ['completed', 'interrupted', 'failed'];
const callLimit = 32;
const lineLimit = 384 * 1024;
const transcriptLimit = 2 * 1024 * 1024;
const stderrLimit = 32 * 1024;
const abort = 'APP_SERVER_CANCELLED';
const deadline = 'APP_SERVER_DEADLINE';
const id = (value) => typeof value === 'string' && idPattern.test(value);
const rpcId = (value) => id(value) || Number.isSafeInteger(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const absolute = (value) => typeof value === 'string' && isAbsolute(value) && !value.includes('\0');
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

class Hold extends Error {}

function check(condition, reason = 'APP_SERVER_PROTOCOL_UNSUPPORTED') {
  if (!condition) throw new Hold(reason);
}

function fields(value, required, optional = '') {
  const must = required ? required.split(' ') : [];
  const known = new Set([...must, ...optional.split(' ').filter(Boolean)]);
  return object(value) && must.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => known.has(key));
}

function text(value, limit, multiline = false) {
  return typeof value === 'string' && value.trim() && !value.startsWith('-') &&
    Buffer.byteLength(value) <= limit && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value) &&
    !/[\uD800-\uDFFF]/u.test(value) && (multiline || !value.includes('\n'));
}

const stringSchema = (maxLength) => ({ type: 'string', minLength: 1, maxLength });
const operations = {
  patch: [{ patch: stringSchema(64 * 1024) }, (args) => text(args.patch, 64 * 1024, true)],
  stage: [{ paths: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: stringSchema(512) } },
    (args) => Array.isArray(args.paths) && args.paths.length > 0 && args.paths.length <= 64 &&
      args.paths.every((path) => text(path, 512)) && new Set(args.paths).size === args.paths.length],
  commit: [{ message: stringSchema(1024) }, (args) => text(args.message, 1024, true)],
  push: [{}, () => true],
  create_draft_pr: [{ title: stringSchema(256), body: stringSchema(8192) },
    (args) => text(args.title, 256) && text(args.body, 8192, true)],
  finish: [{}, () => true],
};

function toolArguments(tool, args) {
  check(typeof tool === 'string' && Object.hasOwn(operations, tool), 'APP_SERVER_OPERATION_REFUSED');
  const [properties, validate] = operations[tool];
  check(fields(args, Object.keys(properties).join(' ')) && validate(args), 'APP_SERVER_ARGUMENTS_REFUSED');
  return digest({ tool, arguments: args });
}

function toolNamespace() {
  return { type: 'namespace', name: 'pfm', description: 'Scoped task operations under host policy.',
    tools: Object.entries(operations).map(([name, [properties]]) => ({
      type: 'function', name, description: name === 'finish' ? 'Request a checkpoint after terminal settlement.' : name,
      deferLoading: false, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    })) };
}

export function decodeAppServerRecord(line) {
  // Parse once for JSON grammar, then examine the original keys before the
  // parser's last-key-wins representation is used for authority.
  const source = utf8.decode(line);
  const parsed = JSON.parse(source);
  const stack = [];
  for (const match of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]]/g)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      check(stack.length < 32, 'APP_SERVER_DEPTH_LIMIT');
      stack.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else {
      const record = stack.at(-1);
      if (!record) continue;
      let end = match.index + token.length;
      while (' \r\n\t'.includes(source[end]) && end < source.length) end++;
      if (source[end] !== ':') continue;
      const key = JSON.parse(token);
      check(!record.has(key), 'APP_SERVER_DUPLICATE_KEY');
      record.add(key);
    }
  }
  return parsed;
}

function sandbox(policy) {
  return fields(policy, 'type', 'networkAccess') && policy.type === 'readOnly' &&
    (policy.networkAccess === undefined || policy.networkAccess === false);
}

function threadStatus(status) {
  check(fields(status, 'type', 'activeFlags') &&
    ((status.type === 'idle' && status.activeFlags === undefined) ||
      (status.type === 'active' && Array.isArray(status.activeFlags) && status.activeFlags.length === 0)),
  'APP_SERVER_EFFECTIVE_POLICY_CHANGED');
}

function threadIdentity(thread, task) {
  check(fields(thread, 'cliVersion createdAt cwd ephemeral id modelProvider preview projectId sessionId source status turns updatedAt',
    'agentNickname agentRole forkedFromId gitInfo historyMode model name originator parentThreadId path reasoningEffort recencyAt section sectionEnteredAt threadSource') &&
    id(thread.id) && id(thread.sessionId) && thread.cwd === task.cwd && thread.cliVersion === version &&
    thread.ephemeral === true && thread.modelProvider === task.provider && thread.source === 'appServer' &&
    Number.isSafeInteger(thread.createdAt) && Number.isSafeInteger(thread.updatedAt) &&
    typeof thread.preview === 'string' && (thread.projectId === null || typeof thread.projectId === 'string') &&
    [thread.forkedFromId, thread.parentThreadId, thread.agentNickname, thread.agentRole].every((value) => value == null) &&
    (thread.model == null || thread.model === task.model) && Array.isArray(thread.turns) && thread.turns.length === 0,
  'APP_SERVER_THREAD_IDENTITY');
  threadStatus(thread.status);
  return { threadId: thread.id, sessionId: thread.sessionId };
}

function turnIdentity(turn, statuses) {
  check(fields(turn, 'id items status', 'completedAt durationMs error itemsView rootTurnId startedAt') &&
    id(turn.id) && statuses.includes(turn.status) && Array.isArray(turn.items) && turn.items.length <= 256 &&
    (turn.rootTurnId == null || turn.rootTurnId === turn.id) &&
    (turn.itemsView == null || ['notLoaded', 'summary', 'full'].includes(turn.itemsView)));
  return turn.id;
}

const telemetry = {
  userMessage: ['id type content', 'clientId', (item) => Array.isArray(item.content)],
  hookPrompt: ['id type fragments', '', (item) => Array.isArray(item.fragments)],
  agentMessage: ['id type text', 'delivery memoryCitation moderation phase questions',
    (item) => typeof item.text === 'string' && (item.questions == null || item.questions.length === 0)],
  plan: ['id type text', '', (item) => typeof item.text === 'string'],
  reasoning: ['id type', 'content summary', (item) => [item.content, item.summary].every((value) => value == null || Array.isArray(value))],
};

function initialResult(value) {
  check(fields(value, 'codexHome platformFamily platformOs userAgent') && absolute(value.codexHome) &&
    [value.platformFamily, value.platformOs, value.userAgent].every((field) => typeof field === 'string' && field.length > 0));
}

function threadResult(value, task) {
  check(fields(value, 'approvalPolicy approvalsReviewer cwd model modelProvider sandbox thread',
    'disabledPluginIds instructionSources reasoningEffort serviceTier runtimeWorkspaceRoots activePermissionProfile multiAgentMode') &&
    value.approvalPolicy === 'never' && value.approvalsReviewer === 'user' && sandbox(value.sandbox) &&
    value.cwd === task.cwd && value.model === task.model && value.modelProvider === task.provider &&
    (value.runtimeWorkspaceRoots === undefined || Array.isArray(value.runtimeWorkspaceRoots) &&
      value.runtimeWorkspaceRoots.length <= 1 && value.runtimeWorkspaceRoots.every((root) => root === task.cwd)) &&
    (value.multiAgentMode === undefined || value.multiAgentMode === 'explicitRequestOnly') &&
    (value.activePermissionProfile == null || fields(value.activePermissionProfile, 'id extends') &&
      id(value.activePermissionProfile.id) && (value.activePermissionProfile.extends === null || id(value.activePermissionProfile.extends))),
  'APP_SERVER_EFFECTIVE_POLICY_CHANGED');
  return threadIdentity(value.thread, task);
}

function withSignal(work, signal) {
  signal.throwIfAborted();
  let stop;
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([Promise.resolve().then(() => {
    signal.throwIfAborted();
    return work();
  }), cancelled]).finally(() => signal.removeEventListener('abort', stop));
}

function mediatorReason(reason) {
  return typeof reason === 'string' && /^MEDIATOR_[A-Z_]{1,64}$/.test(reason) ?
    reason : 'APP_SERVER_MEDIATOR_REFUSED';
}

// This status is also used by the existing supervised dispatch boundary. No
// fixture attestation or protocol exchange can satisfy either native witness.
export function appServerNativeHold(runtime) {
  if (runtime?.profile?.runtime !== profile) return null;
  return { status: 'HELD', reason: 'WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE',
    publication: 'NATIVE_PUBLICATION_UNSUPPORTED' };
}

/**
 * Drive the reviewed stdio profile against an offline, host-owned fixture.
 * receive(signal) yields bounded byte chunks tagged stdout or stderr, or null
 * at EOF. shutdown(signal) is an idempotent, settlement-only port. Each call
 * joins the transport and observes current process and group drainage,
 * including mediator work started since the previous call.
 */
export function runOfflineAppServer(input) {
  return driveAppServer(input, false);
}

// Native callers are still subject to the separate host-mediated admission
// and publication gates. This entry only selects the same protocol driver;
// it grants no mutation or model-start authority by itself.
export function runNativeAppServer(input) {
  if (!isNativeAppServerPorts(input?.transport, input?.mediator)) {
    return Promise.resolve({ status: 'HELD', reason: 'APP_SERVER_NATIVE_HOST_UNVERIFIED' });
  }
  return driveAppServer(input, true);
}

async function driveAppServer({ task, transport, mediator, wallMs, cleanupMs, signal, onThread }, native) {
  let identity, turnId, authorization, pendingReply, effect, terminal, closed, failure;
  let observedTokenUsage = null;
  let effectSignal = signal;
  let threadStarted, turnStarted, eof = false, inputEnded = false;
  let order = 0, stdout = 0, stderr = 0, outbound = 0, messages = 0;
  let line = Buffer.alloc(0);
  const early = [];
  const queue = [];
  const requests = new Map();
  const items = new Map();
  const itemTypes = new Map();
  const pendingWork = new Set();
  const stop = new AbortController();
  const output = [];
  let nextRead;

  function enqueue(value) {
    output.push(JSON.stringify(value) + '\n');
  }

  function request(id, method, params) {
    check(!pendingReply);
    pendingReply = id;
    enqueue({ id, method, params });
  }

  function useThread(value) {
    check(identity?.threadId === value, 'APP_SERVER_THREAD_IDENTITY');
  }

  function useTurn(value) {
    check(turnId === value, 'APP_SERVER_TURN_IDENTITY');
  }

  function itemType(itemId, type) {
    const previous = itemTypes.get(itemId);
    check(previous === undefined || previous === type, 'APP_SERVER_CALL_IDENTITY');
    itemTypes.set(itemId, type);
  }

  function callIdentity(callId, argumentDigest) {
    itemType(callId, 'dynamicToolCall');
    const seen = items.get(callId);
    if (seen) {
      check(seen.argumentDigest === argumentDigest, 'APP_SERVER_CALL_IDENTITY');
      return seen;
    }
    check(items.size < callLimit, 'APP_SERVER_CALL_IDENTITY');
    const fresh = { argumentDigest };
    items.set(callId, fresh);
    return fresh;
  }

  function item(value, lifecycle) {
    check(object(value) && id(value.id) && typeof value.type === 'string', 'APP_SERVER_ITEM_UNSUPPORTED');
    if (value.type !== 'dynamicToolCall') {
      check(Object.hasOwn(telemetry, value.type), 'APP_SERVER_ITEM_UNSUPPORTED');
      const [required, optional, validate] = telemetry[value.type];
      check(fields(value, required, optional) && validate(value), 'APP_SERVER_ITEM_UNSUPPORTED');
      itemType(value.id, value.type);
      return;
    }
    check(fields(value, 'arguments id namespace status tool type', 'contentItems durationMs success') &&
      value.namespace === 'pfm' && (value.durationMs == null || count(value.durationMs)));
    const seen = callIdentity(value.id, toolArguments(value.tool, value.arguments));
    if (lifecycle === 'started') {
      check(!seen.started && !seen.done && value.status === 'inProgress' &&
        value.success == null && value.contentItems == null, 'APP_SERVER_CALL_STATE');
      seen.started = true;
    } else {
      const response = seen.call?.response;
      check(response && value.status === 'completed' && value.success === response.success &&
        Array.isArray(value.contentItems) &&
        canonicalJson(value.contentItems) === canonicalJson(response.contentItems) &&
        (lifecycle !== 'completed' || !seen.done), 'APP_SERVER_CALL_STATE');
      seen.done = true;
    }
  }

  function dynamic(message) {
    check(fields(message, 'id method params') && rpcId(message.id) && message.method === 'item/tool/call',
      'APP_SERVER_SERVER_REQUEST_REFUSED');
    const params = message.params;
    check(fields(params, 'arguments callId namespace threadId tool turnId') &&
      id(params.callId) && params.namespace === 'pfm' && turnStarted && !terminal, 'APP_SERVER_CALL_IDENTITY');
    useThread(params.threadId);
    useTurn(params.turnId);
    const argumentDigest = toolArguments(params.tool, params.arguments);
    const seen = callIdentity(params.callId, argumentDigest);
    check(!requests.has(message.id) && !seen.call, 'APP_SERVER_CALL_IDENTITY');
    const call = { method: 'call', callId: params.callId, rpcId: message.id, order: ++order,
      tool: params.tool, arguments: params.arguments, argumentDigest };
    requests.set(message.id, call);
    seen.call = call;
    queue.push(call);
  }

  function notification(method, params) {
    if (method === 'thread/started') {
      check(!threadStarted && fields(params, 'thread'));
      threadStarted = threadIdentity(params.thread, task);
      if (identity) check(canonicalJson(threadStarted) === canonicalJson(identity), 'APP_SERVER_THREAD_IDENTITY');
      return;
    }
    if (method === 'thread/status/changed') {
      check(fields(params, 'threadId status'));
      useThread(params.threadId);
      threadStatus(params.status);
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      check(fields(params, 'threadId turnId tokenUsage') && turnStarted && !terminal);
      useThread(params.threadId);
      useTurn(params.turnId);
      const usage = params.tokenUsage;
      check(fields(usage, 'last total', 'modelContextWindow') &&
        (usage.modelContextWindow == null || count(usage.modelContextWindow)));
      for (const breakdown of [usage.last, usage.total]) {
        check(fields(breakdown, 'inputTokens outputTokens totalTokens', 'cachedInputTokens reasoningOutputTokens') &&
          Object.values(breakdown).every(count) && (breakdown.cachedInputTokens ?? 0) <= breakdown.inputTokens &&
          (breakdown.reasoningOutputTokens ?? 0) <= breakdown.outputTokens);
      }
      // Token telemetry is approximate and does not establish a canonical
      // billed amount, account epoch or provider settlement.
      observedTokenUsage = structuredClone(usage);
      return;
    }
    if (method === 'turn/started' || method === 'turn/completed') {
      const started = method === 'turn/started';
      check(fields(params, 'threadId turn') && !terminal);
      useThread(params.threadId);
      useTurn(turnIdentity(params.turn, started ? ['inProgress'] : terminalStatuses));
      check(started ? !turnStarted && params.turn.items.length === 0 : turnStarted && !queue.length && !effect,
        'APP_SERVER_TURN_STATE');
      if (started) turnStarted = true;
      else {
        const terminalIds = new Set();
        for (const value of params.turn.items) {
          item(value, 'terminal');
          check(!terminalIds.has(value.id), 'APP_SERVER_CALL_IDENTITY');
          terminalIds.add(value.id);
        }
        check([...items.values()].every(({ call, done }) => call?.response && done), 'APP_SERVER_CALL_STATE');
        terminal = params.turn.status;
      }
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const started = method === 'item/started';
      const timestamp = started ? 'startedAtMs' : 'completedAtMs';
      check(fields(params, 'item threadId turnId ' + timestamp, started ? '' : 'contentTokenCount') &&
        Number.isSafeInteger(params[timestamp]) && (params.contentTokenCount == null || count(params.contentTokenCount)) &&
        !terminal && turnStarted);
      useThread(params.threadId);
      useTurn(params.turnId);
      item(params.item, started ? 'started' : 'completed');
      return;
    }
    if (method === 'item/agentMessage/delta') {
      check(fields(params, 'threadId turnId itemId delta') && id(params.itemId) && typeof params.delta === 'string' &&
        !terminal && turnStarted);
      useThread(params.threadId);
      useTurn(params.turnId);
      itemType(params.itemId, 'agentMessage');
      return;
    }
    if (method === 'serverRequest/resolved') {
      check(fields(params, 'threadId requestId') && rpcId(params.requestId));
      useThread(params.threadId);
      const call = requests.get(params.requestId);
      check(call?.response && !call.resolved, 'APP_SERVER_CALL_IDENTITY');
      call.resolved = true;
      return;
    }
    if (method === 'thread/closed') {
      check(fields(params, 'threadId') && terminal);
      useThread(params.threadId);
      return;
    }
    // The offline profile has no native command, approval, auth recovery or
    // runtime settings changes. Unknown variants also hold.
    throw new Hold('APP_SERVER_NOTIFICATION_REFUSED');
  }

  function consume(message) {
    check(object(message) && ++messages <= 512);
    if (!Object.hasOwn(message, 'method')) {
      check(fields(message, 'id result') && pendingReply !== undefined && message.id === pendingReply,
        'APP_SERVER_REPLY_UNVERIFIED');
      const reply = pendingReply;
      pendingReply = undefined;
      if (reply === 1) {
        initialResult(message.result);
        if (native) check(message.result.codexHome === task.codexHome && message.result.platformOs === 'macos',
          'APP_SERVER_EFFECTIVE_POLICY_CHANGED');
        enqueue({ method: 'initialized' });
        request(2, 'thread/start', { model: task.model, cwd: task.cwd, sandbox: 'read-only',
          approvalPolicy: 'never', approvalsReviewer: 'user', ephemeral: true, dynamicTools: [toolNamespace()] });
      } else if (reply === 2) {
        identity = threadResult(message.result, task);
        if (native) {
          check(message.result.reasoningEffort === task.reasoning || message.result.thread.reasoningEffort === task.reasoning,
            'APP_SERVER_EFFECTIVE_POLICY_CHANGED');
          onThread(identity);
        }
        if (threadStarted) check(canonicalJson(identity) === canonicalJson(threadStarted), 'APP_SERVER_THREAD_IDENTITY');
        for (const value of early.splice(0)) consume(value);
        request(3, 'turn/start', { threadId: identity.threadId,
          input: [{ type: 'text', text: task.prompt, text_elements: [] }],
          approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
      } else {
        check(reply === 3 && fields(message.result, 'turn'));
        turnId = turnIdentity(message.result.turn, ['inProgress']);
        check(message.result.turn.items.length === 0);
        // Replay the bounded buffer synchronously. No effect is started
        // until all identities in the received batch have been validated.
        for (const value of early.splice(0)) consume(value);
      }
      return;
    }
    if ((pendingReply === 2 && message.method !== 'thread/started') ||
        (pendingReply === 3 && message.method !== 'thread/started' && message.method !== 'thread/status/changed')) {
      check(early.length < 16, 'APP_SERVER_EARLY_LIMIT');
      early.push(message);
      return;
    }
    if (Object.hasOwn(message, 'id')) dynamic(message);
    else {
      check(fields(message, 'method params', 'emittedAtMs') &&
        (message.emittedAtMs === undefined || count(message.emittedAtMs)));
      notification(message.method, message.params);
    }
  }

  function receive(chunk) {
    if (chunk === null) {
      check(line.length === 0 && terminal, 'APP_SERVER_EOF_UNVERIFIED');
      eof = true;
      return;
    }
    check(fields(chunk, 'stream bytes') && chunk.bytes instanceof Uint8Array);
    if (chunk.stream === 'stderr') {
      stderr += chunk.bytes.length;
      check(stderr <= stderrLimit, 'APP_SERVER_STDERR_LIMIT');
      return;
    }
    check(chunk.stream === 'stdout');
    stdout += chunk.bytes.length;
    check(stdout <= transcriptLimit, 'APP_SERVER_STDOUT_LIMIT');
    const bytes = Buffer.concat([line, chunk.bytes]);
    let start = 0, end;
    while ((end = bytes.indexOf(10, start)) !== -1) {
      check(end > start && end - start <= lineLimit, 'APP_SERVER_LINE_LIMIT');
      consume(decodeAppServerRecord(bytes.subarray(start, end)));
      start = end + 1;
    }
    line = bytes.subarray(start);
    check(line.length <= lineLimit, 'APP_SERVER_LINE_LIMIT');
  }

  function runPort(work, activeSignal) {
    return withSignal(() => {
      const pending = Promise.resolve().then(() => {
        activeSignal.throwIfAborted();
        return work();
      });
      pendingWork.add(pending);
      const remove = () => pendingWork.delete(pending);
      pending.then(remove, remove);
      return pending;
    }, activeSignal);
  }

  async function settlement(cleanup) {
    try {
      await withSignal(() => Promise.allSettled([...pendingWork]), cleanup);
      const proof = await withSignal(() => transport.shutdown(cleanup), cleanup);
      return fields(proof, 'processExited groupEmpty settled') && proof.processExited === true &&
        proof.groupEmpty === true && proof.settled === true;
    } catch {
      return false;
    }
  }

  const portError = (error) => ({ kind: 'error', error });

  async function flush(activeSignal) {
    for (const bytes of output.splice(0)) {
      outbound += Buffer.byteLength(bytes);
      check(outbound <= transcriptLimit, 'APP_SERVER_OUTPUT_LIMIT');
      await runPort(() => transport.send(bytes, activeSignal), activeSignal);
    }
  }

  function nextEffect() {
    if (!identity || !threadStarted || !turnStarted || terminal || effect || (authorization && !queue.length)) return;
    const call = authorization ? queue.shift() : null;
    const command = call ? { ...call, ...identity, turnId, authorization } : { method: 'prepare', ...identity, turnId };
    effect = runPort(() => mediator(command, effectSignal), effectSignal)
      .then((result) => ({ kind: 'effect', result, call }), portError);
  }

  function acknowledge({ result, call }) {
    effect = undefined;
    if (fields(result, 'status reason') && result.status === 'held') {
      throw new Hold(mediatorReason(result.reason));
    }
    if (!call) {
      check(fields(result, 'status authorization') && result.status === 'prepared' && id(result.authorization),
        'APP_SERVER_ADMISSION_UNVERIFIED');
      authorization = result.authorization;
    } else {
      check(fields(result, 'status authorization callId') && result.status === 'applied' &&
        result.authorization === authorization && result.callId === call.callId, 'APP_SERVER_EFFECT_UNCERTAIN');
      call.response = { success: true, contentItems: [{ type: 'inputText', text: 'Accepted by the task mediator.' }] };
      enqueue({ id: call.rpcId, result: call.response });
    }
  }

  async function interrupt(activeSignal) {
    const command = { id: 4, method: 'turn/interrupt', params: { threadId: identity.threadId, turnId } };
    await runPort(() => transport.send(JSON.stringify(command) + '\n', activeSignal), activeSignal);
    let acknowledged = false;
    let interrupted = null;
    while (!acknowledged || !interrupted) {
      const chunk = await runPort(() => transport.receive(activeSignal), activeSignal);
      check(fields(chunk, 'stream bytes') && chunk.bytes instanceof Uint8Array);
      if (chunk.stream === 'stderr') {
        stderr += chunk.bytes.length;
        check(stderr <= stderrLimit, 'APP_SERVER_STDERR_LIMIT');
        continue;
      }
      stdout += chunk.bytes.length;
      check(chunk.stream === 'stdout' && stdout <= transcriptLimit, 'APP_SERVER_STDOUT_LIMIT');
      const bytes = Buffer.concat([line, chunk.bytes]);
      let start = 0, end;
      while ((end = bytes.indexOf(10, start)) !== -1) {
        check(end > start && end - start <= lineLimit && ++messages <= 512, 'APP_SERVER_LINE_LIMIT');
        const message = decodeAppServerRecord(bytes.subarray(start, end));
        start = end + 1;
        if (fields(message, 'id result') && message.id === 4 && fields(message.result, '') && !acknowledged) {
          acknowledged = true;
        } else {
          check(!interrupted && fields(message, 'method params', 'emittedAtMs') && message.method === 'turn/completed' &&
            fields(message.params, 'threadId turn'));
          useThread(message.params.threadId);
          useTurn(turnIdentity(message.params.turn, terminalStatuses));
          // Cancellation never accepts a checkpoint or any new item effects.
          interrupted = message.params.turn.status;
        }
      }
      line = bytes.subarray(start);
      check(line.length <= lineLimit, 'APP_SERVER_LINE_LIMIT');
    }
    return interrupted;
  }

  try {
    const taskFields = 'profile cwd model provider prompt workerEnvironment' + (native ? ' codexHome reasoning' : '');
    check(fields(task, taskFields) && task.profile === (native ? 'native-local' : 'offline-fixture') &&
      absolute(task.cwd) && id(task.model) && id(task.provider) && typeof task.prompt === 'string' &&
      task.prompt.length > 0 && Buffer.byteLength(task.prompt) <= 256 * 1024 && fields(task.workerEnvironment, ''),
    'APP_SERVER_FIXTURE_UNVERIFIED');
    if (native) check(absolute(task.codexHome) && ['low', 'medium', 'high', 'xhigh'].includes(task.reasoning) &&
      typeof onThread === 'function' && typeof transport?.end === 'function', 'APP_SERVER_NATIVE_HOST_UNVERIFIED');
    check(Number.isSafeInteger(wallMs) && wallMs > 0 && wallMs <= (native ? 3_600_000 : 120_000) &&
      Number.isSafeInteger(cleanupMs) && cleanupMs > 0 && cleanupMs <= 10_000 &&
      signal instanceof AbortSignal && typeof mediator === 'function' &&
      ['receive', 'send', 'shutdown'].every((port) => typeof transport?.[port] === 'function'), 'APP_SERVER_FIXTURE_UNVERIFIED');
    effectSignal = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(wallMs)]);
    request(1, 'initialize', { clientInfo: { name: 'pfm-gf07', version: '1' }, capabilities: { experimentalApi: true } });
    while (!eof) {
      await flush(effectSignal);
      if (native && terminal && !inputEnded) {
        inputEnded = true;
        await runPort(() => transport.end(effectSignal), effectSignal);
      }
      nextRead ??= runPort(() => transport.receive(effectSignal), effectSignal)
        .then((chunk) => ({ kind: 'read', chunk }), portError);
      nextEffect();
      const event = await Promise.race(effect ? [nextRead, effect] : [nextRead]);
      if (event.kind === 'error') throw event.error;
      if (event.kind === 'read') {
        nextRead = undefined;
        receive(event.chunk);
      } else acknowledge(event);
    }
  } catch (error) {
    failure = error instanceof Hold ? error.message :
      signal?.aborted ? abort : effectSignal?.aborted ? deadline : 'APP_SERVER_TRANSPORT_UNVERIFIED';
  } finally {
    stop.abort();
    // No mediated operation or result is retried after interruption. The
    // shutdown port must provide positive group drainage and settlement.
    if (Number.isSafeInteger(cleanupMs) && cleanupMs > 0 && cleanupMs <= 10_000 && typeof transport?.shutdown === 'function') {
      const cleanup = AbortSignal.timeout(cleanupMs);
      if (failure === abort && identity && turnId && !terminal) {
        try {
          const interruptSignal = AbortSignal.any([cleanup, AbortSignal.timeout(Math.max(1, Math.floor(cleanupMs / 2)))]);
          await withSignal(() => Promise.allSettled([...pendingWork]), interruptSignal);
          terminal = await interrupt(interruptSignal);
        } catch {
          // A missing interrupt or terminal acknowledgement preserves the
          // receipt; cleanup still needs its own proof.
        }
      }
      closed = await settlement(cleanup);
    }
  }
  if (!closed || failure === 'MEDIATOR_CLEANUP_UNVERIFIED') {
    return { status: 'HELD', reason: failure ?? 'APP_SERVER_CLEANUP_UNVERIFIED', cleanup: 'unverified' };
  }
  if (failure) return { status: 'HELD', reason: failure, cleanup: 'verified', ...(terminal ? { terminal } : {}) };
  if (!authorization) return { status: 'HELD', reason: 'APP_SERVER_NO_MEDIATED_WRITER', cleanup: 'verified' };
  let result;
  let closeReason = 'APP_SERVER_CHECKPOINT_UNVERIFIED';
  try {
    const reconciliation = AbortSignal.any([AbortSignal.timeout(cleanupMs), signal]);
    result = await runPort(() => mediator({ method: 'close', ...identity, turnId, authorization, terminal },
      reconciliation), reconciliation);
    if (fields(result, 'status reason') && result.status === 'held') closeReason = mediatorReason(result.reason);
  } catch {
    // Closure acknowledgement can be lost after the receipt changed. Hold
    // without retry and let the owning host reconcile the durable record.
  }
  const settled = await settlement(AbortSignal.timeout(cleanupMs));
  if (closeReason === 'MEDIATOR_CLEANUP_UNVERIFIED' || !settled) {
    return { status: 'HELD', reason: closeReason === 'MEDIATOR_CLEANUP_UNVERIFIED' ?
      closeReason : 'APP_SERVER_CLEANUP_UNVERIFIED', terminal, cleanup: 'unverified' };
  }
  if (signal.aborted) return { status: 'HELD', reason: abort, terminal, cleanup: 'verified' };
  if (fields(result, 'status authorization head') && result.authorization === authorization &&
      typeof result.head === 'string' && hexSha.test(result.head) &&
      ((terminal === 'completed' && result.status === 'published') || result.status === 'blocked')) {
    return { status: result.status === 'published' ? (native ? 'NATIVE_CHECKPOINT' : 'OFFLINE_CHECKPOINT') : 'HELD',
      terminal, head: result.head, ...(native && { ...identity, turnId, authorization, observedTokenUsage }) };
  }
  return { status: 'HELD', reason: closeReason, terminal, cleanup: 'verified' };
}
