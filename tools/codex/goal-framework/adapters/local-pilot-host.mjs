import { spawn, spawnSync } from 'node:child_process';
import { createHash, verify as verifySignature } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, verifyHostFile } from '../authorization.mjs';
import { canonicalJson, digest } from '../contracts.mjs';
import { decodeAppServerRecord, runNativeAppServer } from './codex-app-server.mjs';
import { runNativeMediator } from './codex-exec.mjs';

const frameLimit = 384 * 1024;
const stdoutLimit = 2 * 1024 * 1024;
const stderrLimit = 32 * 1024;
const localRoleSessions = new WeakSet();
const pendingCanaryBills = new WeakMap();
const nativePreflights = new WeakMap();
const roleAuthorities = new WeakMap();
const boundPilotInputs = new WeakMap();
const nativeAppServerPorts = new WeakMap();
const completedReviewerRuns = new WeakMap();
const retainedReviewerDispositions = new WeakMap();
const initialNativeAdmissions = new WeakMap();
const localRepairCapabilities = new WeakMap();
// Provisioned independently from the operator's task configuration. The
// reviewer signing key is held outside the foreground operator and both roles.
const reviewerTrustRoot = '/private/etc/pfm-goal-framework/reviewer.pem';
const delegatedHostFiles = [
  'local-pilot.mjs', 'supervised-pilot.mjs', 'adapters/local-pilot-host.mjs', 'adapters/local-role-runner.py',
  'adapters/codex-app-server.mjs', 'adapters/codex-exec.mjs', 'authorization.mjs', 'contracts.mjs', 'resources.mjs',
  'review-dispatch.mjs', 'review-intake.mjs', 'review-evidence.mjs', 'scope-coordinator.mjs', 'snapshot-builder.mjs',
  'scheduler.mjs', 'decision-routing.mjs', 'workspace.mjs', 'manual-kickoff.py', 'mutation-mediator.py',
];
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const fields = (value, expected) => value && typeof value === 'object' &&
  Object.keys(value).sort().join(' ') === expected.split(' ').sort().join(' ');

class Hold extends Error {}
function require(condition, reason) {
  if (!condition) throw new Hold(reason);
}

const hostEnvironment = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

function fixedRead(file, args) {
  const result = spawnSync(file, args, { env: hostEnvironment, encoding: 'utf8',
    timeout: 2000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' });
  require(!result.error && result.status === 0 && typeof result.stdout === 'string', 'LOCAL_OS_OBSERVATION_UNAVAILABLE');
  return result.stdout.trim();
}

// The OS view is deliberately independent of the role-runner's JSON. A PID
// alone never confers authority to signal a group or claim a settled turn.
function processInventory() {
  const raw = fixedRead('/bin/ps', ['-axww', '-o', 'uid=,pid=,ppid=,pgid=,sess=,comm=']);
  return raw.split('\n').map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    require(match, 'LOCAL_OS_PROCESS_FORMAT');
    return { uid: Number(match[1]), pid: Number(match[2]), parent: Number(match[3]), group: Number(match[4]),
      session: match[5], executable: match[6] };
  });
}

function account(name, expectedUid) {
  require(typeof name === 'string' && /^[a-z_][a-z0-9_-]{0,30}$/.test(name) && positive(expectedUid), 'LOCAL_ROLE_IDENTITY');
  const uid = Number(fixedRead('/usr/bin/id', ['-u', name]));
  const groups = fixedRead('/usr/bin/id', ['-G', name]).split(/\s+/).map(Number);
  require(uid === expectedUid && uid >= 501 && uid !== process.getuid() && !groups.includes(0) && !groups.includes(80),
    'LOCAL_ROLE_NOT_STANDARD_ACCOUNT');
  return uid;
}

function protectedPath(path, uids) {
  require(isAbsolute(path) && realpathSync(path) === path, 'LOCAL_PATH_PIN');
  let current = path;
  while (true) {
    const info = lstatSync(current);
    require(!uids.includes(info.uid) && [0, process.getuid()].includes(info.uid) && !(info.mode & 0o022),
      'LOCAL_HOST_PATH_WRITABLE_BY_ROLE');
    const parent = current.slice(0, current.lastIndexOf('/')) || '/';
    if (parent === current) break;
    current = parent;
  }
}

function privatePinned(file, uids, maxBytes) {
  protectedPath(file.path, uids);
  const info = lstatSync(file.path);
  require(info.uid === process.getuid() && !(info.mode & 0o077), 'LOCAL_AUTHORITY_FILE_NOT_PRIVATE');
  verifyHostFile(file.path, file.digest, { maxBytes });
  const bytes = readFileSync(file.path);
  require(bytes.length <= maxBytes && sha256(bytes) === file.digest, 'LOCAL_AUTHORITY_FILE_CHANGED');
  return bytes;
}

// The role launch itself needs a distinct, signed operator/reviewer grant.
// Scope, pins and expiry are checked before sudo is invoked. The native
// mediator separately checks the effect-specific admission and observes UID
// and process identity at each call.
export function readLocalReviewerKey(pin, uids) {
  require(pin?.path === reviewerTrustRoot, 'LOCAL_REVIEWER_TRUST_ROOT');
  protectedPath(reviewerTrustRoot, uids);
  for (let path = reviewerTrustRoot; ; path = path.slice(0, path.lastIndexOf('/')) || '/') {
    require(lstatSync(path).uid === 0, 'LOCAL_REVIEWER_TRUST_ROOT');
    if (path === '/') break;
  }
  verifyHostFile(reviewerTrustRoot, pin.digest, { maxBytes: 4096 });
  const publicKey = readFileSync(reviewerTrustRoot);
  require(publicKey.length <= 4096 && sha256(publicKey) === pin.digest, 'LOCAL_REVIEWER_TRUST_ROOT');
  return publicKey;
}

function verifyLaunchAuthority(activation, binding, uids) {
  require(fields(activation, 'record signature reviewerKey'), 'LOCAL_ACTIVATION_REQUIRED');
  const publicKey = readLocalReviewerKey(activation.reviewerKey, uids);
  const bytes = privatePinned(activation.record, uids, 64 * 1024);
  const signature = privatePinned(activation.signature, uids, 4096);
  require(verifySignature('sha256', bytes, publicKey, signature), 'LOCAL_ACTIVATION_SIGNATURE');
  const record = decodeAppServerRecord(bytes);
  require(fields(record, 'schema mode binding expiresAt qualificationApproval enforcement') &&
    record.schema === 'GF_LOCAL_ROLE_ACTIVATION_V1' && record.mode === 'bounded-qualification' &&
    record.binding === digest(binding) && positive(record.expiresAt) && record.expiresAt > Date.now() &&
    /^[a-f0-9]{64}$/.test(record.qualificationApproval) && /^[a-f0-9]{64}$/.test(record.enforcement) &&
    canonicalJson(record) === bytes.toString('utf8'), 'LOCAL_ACTIVATION_UNVERIFIED');
  return record;
}

function childOf(rows, pid, ancestor) {
  const visited = new Set();
  while (pid !== ancestor && !visited.has(pid)) {
    visited.add(pid);
    const row = rows.find((entry) => entry.pid === pid);
    if (!row || row.parent <= 1) return false;
    pid = row.parent;
  }
  return pid === ancestor;
}

function remaining(signal) {
  signal.throwIfAborted();
}

// Closed framed protocol. The implementation can send only app-server bytes;
// the reviewer gets only the exec prompt. Neither process controls the spawn
// command, role environment, or cwd.
class RoleConnection {
  constructor(child, config, python, uid) {
    this.child = child;
    this.config = config;
    this.python = python;
    this.uid = uid;
    this.queue = [];
    this.buffer = Buffer.alloc(0);
    this.stderr = 0;
    this.failed = false;
    this.closed = false;
    this.turn = null;
    this.generation = 0;
    this.waiter = null;
    child.stdout.on('data', (bytes) => this.consume(bytes));
    child.stderr.on('data', (bytes) => {
      this.stderr += bytes.length;
      if (this.stderr > stderrLimit) this.fail();
    });
    child.stdin.on('error', () => this.fail());
    child.on('error', () => this.fail());
    this.done = new Promise((resolve) => child.once('close', (code) => {
      this.closed = true;
      this.code = code;
      this.waiter?.();
      resolve();
    }));
  }

  fail() {
    this.failed = true;
    this.child.stdin.destroy();
    this.waiter?.();
  }

  consume(bytes) {
    if (this.failed) return;
    try {
      this.buffer = Buffer.concat([this.buffer, bytes]);
      let end;
      while ((end = this.buffer.indexOf(10)) >= 0) {
        require(end > 0 && end <= frameLimit && this.queue.length < 256, 'LOCAL_ROLE_FRAME_BOUND');
        const frame = decodeAppServerRecord(this.buffer.subarray(0, end));
        this.buffer = this.buffer.subarray(end + 1);
        if (frame.type === 'stdout' || frame.type === 'stderr') {
          require(this.turn && fields(frame, 'type bytes') && typeof frame.bytes === 'string', 'LOCAL_ROLE_FRAME');
          const chunk = Buffer.from(frame.bytes, 'base64');
          require(chunk.length > 0 && chunk.toString('base64') === frame.bytes, 'LOCAL_ROLE_FRAME');
          this.turn[frame.type] += chunk.length;
          require(this.turn[frame.type] <= (frame.type === 'stdout' ? stdoutLimit : stderrLimit), 'LOCAL_ROLE_OUTPUT_BOUND');
          this.queue.push({ stream: frame.type, bytes: chunk });
        } else {
          require(['ready', 'started', 'exit'].includes(frame.type), 'LOCAL_ROLE_FRAME');
          this.queue.push(frame);
        }
      }
      require(this.buffer.length <= frameLimit, 'LOCAL_ROLE_FRAME_BOUND');
      this.waiter?.();
    } catch {
      this.fail();
    }
  }

  async next(signal) {
    require(!this.waiter, 'LOCAL_ROLE_CONCURRENT_READ');
    while (!this.queue.length) {
      remaining(signal);
      require(!this.failed && !this.closed, 'LOCAL_ROLE_PIPE_CLOSED');
      await new Promise((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', wake);
          this.waiter = null;
          resolve();
        };
        this.waiter = wake;
        signal.addEventListener('abort', wake, { once: true });
        if (signal.aborted) wake();
      });
    }
    remaining(signal);
    require(!this.failed, 'LOCAL_ROLE_PIPE_CLOSED');
    return this.queue.shift();
  }

  async send(frame, signal) {
    remaining(signal);
    require(!this.failed && !this.closed, 'LOCAL_ROLE_PIPE_CLOSED');
    const bytes = JSON.stringify(frame) + '\n';
    require(Buffer.byteLength(bytes) <= frameLimit, 'LOCAL_ROLE_FRAME_BOUND');
    await new Promise((resolve, reject) => {
      const abort = () => { this.fail(); reject(new Hold('LOCAL_ROLE_INTERRUPTED')); };
      signal.addEventListener('abort', abort, { once: true });
      this.child.stdin.write(bytes, (error) => {
        signal.removeEventListener('abort', abort);
        if (error) reject(new Hold('LOCAL_ROLE_PIPE_CLOSED'));
        else resolve();
      });
      if (signal.aborted) abort();
    });
  }

  observeRunner() {
    const rows = processInventory();
    const runner = rows.find(({ pid }) => pid === this.pid);
    require(runner?.uid === this.uid && runner.executable === this.python &&
      childOf(rows, runner.pid, this.child.pid) && (!this.identity ||
        runner.session === this.identity.session && runner.parent === this.identity.parent && runner.group === this.identity.group),
    'LOCAL_ROLE_RUNNER_IDENTITY');
    this.identity ??= runner;
    return rows.filter(({ uid }) => uid === this.uid);
  }

  async initialize(signal) {
    await this.send(this.config, signal);
    const ready = await this.next(signal);
    require(fields(ready, 'type uid pid') && ready.type === 'ready' && ready.uid === this.uid && positive(ready.pid),
      'LOCAL_ROLE_STARTUP_UNVERIFIED');
    this.pid = ready.pid;
    require(this.observeRunner().length === 1, 'LOCAL_ROLE_ACCOUNT_BUSY');
  }

  async start(wallMs, cleanupMs, signal) {
    require(!this.turn && this.observeRunner().length === 1 && !this.queue.length && positive(wallMs) &&
      positive(cleanupMs), 'LOCAL_ROLE_ACCOUNT_BUSY');
    this.generation++;
    this.lastExit = null;
    this.turn = { stdout: 0, stderr: 0, pid: null, ended: false, exit: null };
    await this.send({ type: 'start', wallMs, cleanupMs }, signal);
    const started = await this.next(signal);
    require(fields(started, 'type pid') && started.type === 'started' && positive(started.pid), 'LOCAL_ROLE_CHILD_UNVERIFIED');
    const rows = this.observeRunner();
    const child = rows.find(({ pid }) => pid === started.pid);
    require(child?.parent === this.pid && child.group === child.pid && child.session !== this.identity.session &&
      child.executable === this.config.cli && rows.length === 2, 'LOCAL_ROLE_CHILD_UNVERIFIED');
    this.turn.pid = child.pid;
    this.turn.identity = child;
    return child;
  }

  get processBinding() {
    require(this.turn?.identity && this.identity, 'LOCAL_ROLE_CHILD_UNVERIFIED');
    return { roleRunner: structuredClone(this.identity), roleChild: structuredClone(this.turn.identity) };
  }

  async input(bytes, signal) {
    require(this.turn?.pid && !this.turn.ended, 'LOCAL_ROLE_TURN_UNAVAILABLE');
    await this.send({ type: 'write', bytes: Buffer.from(bytes).toString('base64') }, signal);
  }

  async end(signal) {
    if (this.turn && !this.turn.ended) {
      this.turn.ended = true;
      await this.send({ type: 'end' }, signal);
    }
  }

  async receive(signal) {
    require(this.turn?.pid, 'LOCAL_ROLE_TURN_UNAVAILABLE');
    if (this.turn.exit) return null;
    const next = await this.next(signal);
    if (next.stream) return next;
    require(fields(next, 'type pid code') && next.type === 'exit' && next.pid === this.turn.pid &&
      Number.isInteger(next.code), 'LOCAL_ROLE_EXIT_UNVERIFIED');
    this.turn.exit = next;
    return null;
  }

  async shutdown(signal) {
    const turn = this.turn;
    if (!turn) return { processExited: true, groupEmpty: true, settled: this.observeRunner().length === 1 };
    try {
      if (!turn.exit) {
        await this.send({ type: 'stop' }, signal);
        while (await this.receive(signal) !== null) { /* Drain bounded frames. */ }
      }
      const empty = this.observeRunner().length === 1;
      require(empty, 'LOCAL_ROLE_RESIDUAL_PROCESS');
      this.lastExit = turn.exit;
      this.turn = null;
      return { processExited: true, groupEmpty: true, settled: true };
    } catch {
      this.fail();
      return { processExited: false, groupEmpty: false, settled: false };
    }
  }

  async close(signal) {
    if (this.turn) await this.shutdown(signal);
    if (!this.failed && !this.closed) await this.send({ type: 'quit' }, signal);
    this.child.stdin.end();
    await new Promise((resolve) => {
      const abort = () => resolve();
      signal.addEventListener('abort', abort, { once: true });
      this.done.then(() => { signal.removeEventListener('abort', abort); resolve(); });
      if (signal.aborted) abort();
    });
    require(this.closed && this.code === 0 && !processInventory().some(({ uid }) => uid === this.uid),
      'LOCAL_ROLE_CLEANUP_UNVERIFIED');
  }
}

// Called only after the foreground operator's authenticated activation and
// sudo -v. The fixed executable, interpreter and script are never supplied by
// a model. This module never invokes a privileged shell or sends a password.
export async function openLocalRoles({ implementation, review, python, runner, controlRoot, activation, pilot }, signal) {
  require(process.platform === 'darwin' && positive(process.getuid()) && implementation.uid !== review.uid,
    'LOCAL_ROLE_PLATFORM_OR_IDENTITY');
  const uids = [account(implementation.account, implementation.uid), account(review.account, review.uid)];
  const approved = verifyLaunchAuthority(activation, { implementation, review, python, runner, controlRoot,
    ...(pilot && { pilot }) }, uids);
  if (pilot !== undefined) require(fields(pilot, 'inputDigest observerDigest publicationDigest issueWriterDigest') &&
    Object.values(pilot).every((value) => /^[a-f0-9]{64}$/.test(value)) &&
    new Set([pilot.observerDigest, pilot.publicationDigest, pilot.issueWriterDigest]).size === 3,
    'LOCAL_ACTIVATION_UNVERIFIED');
  require([implementation, review].every(({ expiresAt }) => positive(expiresAt) && expiresAt <= approved.expiresAt),
    'LOCAL_ACTIVATION_EXPIRED');
  require(!processInventory().some(({ uid }) => uids.includes(uid)), 'LOCAL_ROLE_ACCOUNT_BUSY');
  for (const pin of [python, runner, implementation.runtime.cli, review.runtime.cli]) {
    protectedPath(pin.path, uids);
    verifyHostFile(pin.path, pin.digest, { executable: pin !== runner, maxBytes: 512 * 1024 ** 2 });
  }
  protectedPath(controlRoot, uids);
  const controlInfo = lstatSync(controlRoot);
  require(controlInfo.uid === process.getuid() && controlInfo.isDirectory() && !(controlInfo.mode & 0o077),
    'LOCAL_HOST_CONTROL_DIRECTORY');
  const connections = [];
  try {
    for (const [role, selected] of Object.entries({ implementation, review })) {
      const runtime = selected.runtime;
      const config = { role, uid: selected.uid, home: runtime.home, codexHome: runtime.codexHome, cwd: runtime.cwd,
        cli: runtime.cli.path, cliDigest: runtime.cli.digest, configDigest: runtime.config.digest,
        model: runtime.profile.model, reasoning: runtime.profile.reasoning, schema: runtime.schema?.path ?? null,
        schemaDigest: runtime.schema?.digest ?? null, expiresAt: selected.expiresAt,
        maxStarts: approved.mode === 'bounded-qualification' ? 2 : 3,
        protectedRoots: [implementation.runtime.source, implementation.runtime.cwd, controlRoot],
        privateRoots: [controlRoot, role === 'implementation' ? review.runtime.home : implementation.runtime.home] };
      const child = spawn('/usr/bin/sudo', ['-n', '-u', selected.account, '--', python.path, '-I', '-B', runner.path], {
        cwd: '/', env: hostEnvironment, stdio: ['pipe', 'pipe', 'pipe'],
      });
      const connection = new RoleConnection(child, config, python.path, selected.uid);
      connections.push(connection);
      await connection.initialize(signal);
    }
    const session = { implementation: connections[0], review: connections[1], async close(cleanup) {
      try {
        const outcomes = await Promise.allSettled(connections.map((connection) => connection.close(cleanup)));
        require(outcomes.every(({ status }) => status === 'fulfilled'), 'LOCAL_ROLE_CLEANUP_UNVERIFIED');
      } finally {
        localRoleSessions.delete(session);
        pendingCanaryBills.delete(session);
        roleAuthorities.delete(session);
        boundPilotInputs.delete(session);
        completedReviewerRuns.delete(session);
        retainedReviewerDispositions.delete(session);
        initialNativeAdmissions.delete(session);
        localRepairCapabilities.delete(session);
      }
    } };
    localRoleSessions.add(session);
    roleAuthorities.set(session, { approved, controlRoot, python: structuredClone(python), reviewerKey: structuredClone(activation.reviewerKey),
      pilot: pilot && structuredClone(pilot) });
    if (pilot && implementation.runtime.profile.runtime === 'codex-app-server-0.172.0' &&
        approved.mode === 'bounded-qualification') pendingCanaryBills.set(session, new Set());
    return session;
  } catch (error) {
    const cleanup = AbortSignal.timeout(10000);
    const results = await Promise.allSettled(connections.map((connection) => connection.close(cleanup)));
    require(results.every(({ status }) => status === 'fulfilled'), 'LOCAL_ROLE_CLEANUP_UNVERIFIED');
    throw error;
  }
}

export function isNativeAppServerPorts(transport, mediator) {
  return typeof mediator === 'function' && nativeAppServerPorts.has(transport) && nativeAppServerPorts.get(transport) === mediator;
}

export function isLocalRoleSession(session) {
  return localRoleSessions.has(session);
}

// Only the signed, actual dedicated-role session may carry terminal bills
// between its bounded turns. A fresh session starts with an empty set.
export function pendingLocalBills(session) {
  return [...(pendingCanaryBills.get(session) ?? [])];
}

export function canCarryLocalPendingBills(session) {
  return pendingCanaryBills.has(session);
}

export function localPilotAuthority(session) {
  const authority = roleAuthorities.get(session);
  return authority?.pilot ? structuredClone(authority.pilot) : null;
}

export function localPilotControlHome(session) {
  const authority = roleAuthorities.get(session);
  require(authority?.pilot, 'LOCAL_ACTIVATION_UNVERIFIED');
  return authority.controlRoot;
}

export function bindLocalPilotInput(session, input) {
  const authority = localPilotAuthority(session);
  require(authority?.inputDigest === sha256(canonicalJson(input, 1024 ** 2)) && !boundPilotInputs.has(session),
    'LOCAL_ACTIVATION_UNVERIFIED');
  boundPilotInputs.set(session, structuredClone(input));
}

export function verifyLocalPilotRequest(session, request) {
  const input = boundPilotInputs.get(session);
  const { runtime, role, workerTask: task, ledger, wallMs, preflightMs, cleanupMs } = request;
  const { fault, ...ledgerConfig } = ledger;
  require(input && fault === undefined && digest(input.runtimes[role]) === digest(runtime) && digest(input.ledger) === digest(ledgerConfig) &&
    wallMs === (role === 'implementation' ? input.limits.workerMs : input.limits.reviewMs) &&
    preflightMs === input.limits.prepareMs && cleanupMs === input.limits.cleanupMs, 'LOCAL_ACTIVATION_UNVERIFIED');
  if (role === 'implementation') {
    const initial = input.task;
    require(task.issue === initial.issue && task.branch === initial.branch && task.base === initial.base &&
      task.lineage === initial.lineage && digest(task.goal) === digest(initial.goal) &&
      (task.mode === 'new' ? task.revision === initial.revision && digest(task.body) === digest(initial.body) :
        task.mode === 'resume' && task.revision === initial.revision + 1), 'LOCAL_ACTIVATION_UNVERIFIED');
  } else {
    const subject = request.advisory?.item?.subject;
    require(subject?.issue === input.task.issue && subject.branch === input.task.branch && subject.base === input.task.base &&
      digest(subject.goal) === digest(input.task.goal) && request.lineage === input.task.lineage &&
      [input.task.revision, input.task.revision + 1].includes(subject.revision), 'LOCAL_ACTIVATION_UNVERIFIED');
  }
}

export function retainLocalPendingBill(session, reservationId) {
  const pending = pendingCanaryBills.get(session);
  require(pending && typeof reservationId === 'string' && pending.size < 4, 'LOCAL_BILLING_SCOPE');
  pending.add(reservationId);
}

export function verifyLocalMediatorAdmission(session, { runtime, task, host, prospective = false }) {
  require(canCarryLocalPendingBills(session), 'LOCAL_ROLE_SESSION_UNVERIFIED');
  const role = session.implementation;
  const authority = roleAuthorities.get(session);
  require(role.observeRunner().length === 1 && !role.turn && role.config.cwd === runtime.cwd &&
    role.config.cli === runtime.cli.path && role.config.cliDigest === runtime.cli.digest &&
    role.config.configDigest === runtime.config.digest && role.config.model === runtime.profile.model &&
    role.config.reasoning === runtime.profile.reasoning && role.config.home === runtime.home &&
    role.config.codexHome === runtime.codexHome && host.profile === 'native-local' && host.root === runtime.cwd &&
    digest(host.python) === digest(authority.python),
  'LOCAL_ROLE_RUNTIME_CHANGED');
  const bytes = privatePinned(host.config, [session.implementation.uid, session.review.uid], 16 * 1024);
  const config = decodeAppServerRecord(bytes);
  require(config.profile === 'native-local' && config.root === runtime.cwd && config.source === runtime.source &&
    config.issue === task.issue && config.issueDigest === task.body.digest && config.head === task.head &&
    config.branch === task.branch && config.base === task.base && config.prior === (task.receipt === 'absent' ? null : task.receipt) &&
    config.transport === null && config.roleChild === null && digest(config.roleRunner) === digest(role.identity) &&
    dirname(host.config.path) === host.home, 'LOCAL_MEDIATOR_HOST_UNVERIFIED');
  const uids = [role.uid, session.review.uid];
  require(config.reviewerKey === authority.reviewerKey.path && config.reviewerKeyDigest === authority.reviewerKey.digest,
    'LOCAL_ACTIVATION_SIGNATURE');
  const admissionBytes = privatePinned({ path: config.admission, digest: config.admissionDigest }, uids, 64 * 1024);
  protectedPath(config.admissionSignature, uids);
  require(lstatSync(config.admissionSignature).isFile() && lstatSync(config.admissionSignature).size <= 4096, 'LOCAL_ACTIVATION_SIGNATURE');
  const signature = readFileSync(config.admissionSignature);
  const publicKey = readLocalReviewerKey(authority.reviewerKey, uids);
  require(signature.length <= 4096 && verifySignature('sha256', admissionBytes, publicKey, signature), 'LOCAL_ACTIVATION_SIGNATURE');
  const admission = decodeAppServerRecord(admissionBytes);
  const admissionFields = 'schema repositoryId issue body branch base root expiresAt mode enforcement qualificationApproval publicationWitness';
  const delegated = admission.schema === 'GF_LOCAL_NATIVE_ADMISSION_V2';
  const repair = task.mode === 'resume' ? localRepairCapabilities.get(session) : null;
  require(fields(admission, admissionFields + (delegated ? ' delegation' : '')) &&
    (delegated || admission.schema === 'GF_LOCAL_NATIVE_ADMISSION_V1') &&
    admission.repositoryId === config.repositoryId, 'LOCAL_ACTIVATION_UNVERIFIED');
  if (delegated) {
    const scope = admission.delegation;
    const input = boundPilotInputs.get(session);
    require(input && fields(scope, 'inputDigest activationBinding controlRoot implementationUid reviewUid revision goal lineage paths dependencyPolicy taskKind maxRepairs maxWorkerTurns hostFiles') &&
      scope.inputDigest === authority.pilot.inputDigest && scope.activationBinding === authority.approved.binding &&
      scope.controlRoot === authority.controlRoot && scope.implementationUid === role.uid && scope.reviewUid === session.review.uid &&
      scope.controlRoot !== config.source && !scope.controlRoot.startsWith(config.source + '/') &&
      scope.revision === input.task.revision && digest(scope.goal) === digest(input.task.goal) && scope.lineage === input.task.lineage &&
      input.task.body.digest === admission.body &&
      Array.isArray(scope.paths) && scope.paths.length > 0 && scope.paths.every((path) => typeof path === 'string') &&
      new Set(scope.paths).size === scope.paths.length && ['locked', 'manifest_edit'].includes(scope.dependencyPolicy) &&
      ['framework', 'product', 'repair'].includes(scope.taskKind) && scope.maxRepairs === 1 && scope.maxWorkerTurns === 2 &&
      canonicalJson(admission) === admissionBytes.toString('utf8') && typeof config.pilotInput === 'string' &&
      dirname(config.pilotInput) === scope.controlRoot,
    'LOCAL_DELEGATION_UNVERIFIED');
    const hostSource = join(config.source, 'tools/codex/goal-framework');
    require(fileURLToPath(import.meta.url) === join(hostSource, 'adapters/local-pilot-host.mjs') &&
      fields(scope.hostFiles, delegatedHostFiles.join(' ')), 'LOCAL_DELEGATION_HOST_UNVERIFIED');
    for (const name of delegatedHostFiles) {
      const path = join(hostSource, name);
      protectedPath(path, uids);
      verifyHostFile(path, scope.hostFiles[name], { maxBytes: 512 * 1024 });
    }
    const signedInput = privatePinned({ path: config.pilotInput, digest: scope.inputDigest }, uids, 1024 ** 2);
    require(signedInput.toString('utf8') === canonicalJson(input, 1024 ** 2), 'LOCAL_DELEGATION_UNVERIFIED');
    if (repair) {
      require((prospective || repair.saved) && repair.record.original === config.admissionDigest &&
        task.revision === scope.revision + 1 && task.body.digest === repair.record.amendment.body &&
        task.head === repair.record.prior.head && task.receipt === repair.record.prior.receipt &&
        digest(host) === digest(repair.host) && digest(config.repairCapability) === digest(repair.capability) &&
        digest(config.repairReviewer) === digest(repair.reviewer) && digest(config.repairBody) === digest(repair.body),
      'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
      privatePinned(repair.capability, uids, 128 * 1024);
      privatePinned(repair.reviewer, uids, 128 * 1024);
      privatePinned(repair.body, uids, 256 * 1024);
    } else require(task.mode === 'new' && task.revision === scope.revision && config.prior === null &&
      config.repairCapability === undefined && config.repairReviewer === undefined && config.repairBody === undefined,
    'LOCAL_DELEGATION_UNVERIFIED');
  } else require(task.mode === 'new' && config.prior === null && !repair && config.pilotInput === undefined && config.repairCapability === undefined &&
    config.repairReviewer === undefined && config.repairBody === undefined, 'LOCAL_DELEGATION_UNVERIFIED');
  require(admission.mode === 'bounded-qualification' && admission.publicationWitness === null &&
    admission.qualificationApproval === authority.approved.qualificationApproval && admission.enforcement === authority.approved.enforcement &&
    admission.expiresAt <= authority.approved.expiresAt && admission.expiresAt > Date.now() &&
    (delegated && repair || admission.body === task.body.digest) && admission.issue === task.issue && admission.base === task.base &&
    admission.branch === task.branch && admission.root === runtime.cwd, 'LOCAL_ACTIVATION_UNVERIFIED');
  const enforcementBytes = privatePinned({ path: config.enforcementFile, digest: admission.enforcement }, uids, 64 * 1024);
  const enforcement = decodeAppServerRecord(enforcementBytes);
  require(enforcement.entryDigest === host.entry.digest && enforcement.roleUid === role.uid &&
    enforcement.childExecutable === role.config.cli && enforcement.runnerExecutable === authority.python.path &&
    enforcement.observerCredentialDigest === authority.pilot.observerDigest &&
    enforcement.publicationCredentialDigest === authority.pilot.publicationDigest,
  'LOCAL_MEDIATOR_HOST_UNVERIFIED');
  protectedPath(host.entry.path, uids);
  verifyHostFile(host.entry.path, host.entry.digest, { maxBytes: 128 * 1024 });
  return { config, admission, expiresAt: admission.expiresAt };
}

export async function preflightLocalAppServer(session, { runtime, task, host }, signal) {
  const { config, admission, expiresAt } = verifyLocalMediatorAdmission(session, { runtime, task, host });
  const role = session.implementation;
  const proof = await runNativeMediator(host, { method: 'preflight' }, signal);
  require(fields(proof, 'status admission head refs') && proof.status === 'preflight-verified' &&
    proof.admission === config.admissionDigest && proof.head === task.head && validPreflightRefs(proof.refs, task),
  proof.reason ?? 'LOCAL_MEDIATOR_HOST_UNVERIFIED');
  if (task.mode === 'new') {
    const prior = initialNativeAdmissions.get(session);
    require(!prior || prior.config.admissionDigest === config.admissionDigest && digest(prior.config) === digest(config),
      'LOCAL_DELEGATION_UNVERIFIED');
    initialNativeAdmissions.set(session, { config: structuredClone(config), admission: structuredClone(admission), host: structuredClone(host) });
  }
  const grant = Object.freeze({ generation: role.generation, task: digest(task), admission: proof.admission, expiresAt });
  nativePreflights.set(grant, { session, host: structuredClone(host), config, refs: structuredClone(proof.refs), generation: role.generation });
  return grant;
}

function validPreflightRefs(refs, task) {
  return fields(refs, 'main feature observedAt') && refs.main === task.base &&
    (refs.feature === task.head || refs.feature === null && task.mode === 'new' && task.head === task.base) &&
    positive(refs.observedAt) && refs.observedAt <= Date.now();
}

export function verifyLocalPublishedRefs(session, task, receipt) {
  const initial = initialNativeAdmissions.get(session);
  const repair = localRepairCapabilities.get(session);
  const ledger = receipt?.MEDIATOR;
  require(initial && ledger && receipt.STOP_DISPOSITION === 'published' && receipt.TARGET_BRANCH === task.branch &&
    receipt.BASE_HEAD === task.head && receipt.TASK_ISSUE?.number === task.issue && receipt.TASK_ISSUE.sha256 === task.body.digest &&
    ledger.nativeAdmission === initial.config.admissionDigest && ledger.refRepositoryId === initial.config.repositoryId &&
    ledger.repairCapability === (task.mode === 'resume' ? repair?.capability.digest : null) &&
    ledger.phase === 'finish' && ledger.pending === null && ledger.remoteFeature === receipt.CLOSED_HEAD &&
    Array.isArray(ledger.calls) && ledger.calls.length <= 32 && validPreflightRefs(ledger.preflightRefs, task),
  'LOCAL_REMOTE_REF_UNVERIFIED');
  let feature = ledger.preflightRefs.feature;
  let at = ledger.preflightRefs.observedAt;
  const advance = (proof) => {
    require(fields(proof, 'main feature observedAt') && proof.main === task.base && proof.feature === feature &&
      positive(proof.observedAt) && proof.observedAt >= at && proof.observedAt <= Date.now(), 'LOCAL_REMOTE_REF_UNVERIFIED');
    at = proof.observedAt;
  };
  advance(ledger.initialRefs);
  let pushes = 0;
  for (const call of ledger.calls) {
    advance(call.refsBefore);
    if (call.tool === 'push') {
      pushes++;
      feature = receipt.CLOSED_HEAD;
    }
    advance(call.refsAfter);
  }
  require(pushes === 1, 'LOCAL_REMOTE_REF_UNVERIFIED');
  advance(ledger.closedRefs);
  return { repositoryId: ledger.refRepositoryId, main: task.base, feature, evidence: digest(ledger.closedRefs) };
}

export function readLocalNativePublication(session, task, checkpoint) {
  const initial = initialNativeAdmissions.get(session);
  require(initial && checkpoint?.disposition === 'published' && /^[a-f0-9]{64}$/.test(checkpoint.receipt),
    'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  const { config } = initial;
  const uids = [session.implementation.uid, session.review.uid];
  const directory = join(config.root, '.codex/runtime');
  const pointerPath = join(directory, 'latest-task.json');
  protectedPath(pointerPath, uids);
  require(lstatSync(pointerPath).isFile() && lstatSync(pointerPath).size <= 2048, 'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  const pointerBytes = readFileSync(pointerPath);
  const pointer = decodeAppServerRecord(pointerBytes);
  require(fields(pointer, 'path sha256') && /^[A-Za-z0-9_.-]+\.json$/.test(pointer.path) &&
    pointer.path !== 'latest-task.json' && pointer.sha256 === checkpoint.receipt, 'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  const receiptPath = join(directory, pointer.path);
  protectedPath(receiptPath, uids);
  verifyHostFile(receiptPath, checkpoint.receipt, { maxBytes: 512 * 1024 });
  const receiptBytes = readFileSync(receiptPath);
  require(sha256(receiptBytes) === checkpoint.receipt, 'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  const receipt = decodeAppServerRecord(receiptBytes);
  require(receipt.ACTIVE === false && receipt.PREPARED === false && receipt.CLOSED_HEAD === checkpoint.head &&
    receipt.WORKTREE === config.root && digest(verifyLocalPublishedRefs(session, task, receipt)) === digest(checkpoint.nativeRefs),
  'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  protectedPath(config.draftReceipt, uids);
  const info = lstatSync(config.draftReceipt);
  require(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) && info.size <= 4096,
    'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  const draftBytes = readFileSync(config.draftReceipt);
  const draft = decodeAppServerRecord(draftBytes);
  require(fields(draft, 'number repository base head draft content') && positive(draft.number) &&
    draft.repository === 'bensmullen/personal-finance-app' && draft.base === 'main' && draft.head === task.branch &&
    draft.draft === true && draft.content === receipt.MEDIATOR.prContent && /^[a-f0-9]{64}$/.test(draft.content) &&
    sha256(readFileSync(pointerPath)) === sha256(pointerBytes) && sha256(readFileSync(receiptPath)) === checkpoint.receipt &&
    sha256(readFileSync(config.draftReceipt)) === sha256(draftBytes), 'LOCAL_NATIVE_PUBLICATION_UNVERIFIED');
  return { pr: draft.number, evidence: { id: 'local-draft-' + draft.number,
    digest: digest({ draft: sha256(draftBytes), receipt: checkpoint.receipt, refs: checkpoint.nativeRefs }) } };
}

export async function runLocalReviewer(session, { runtime, input, wallMs, cleanupMs, signal, onSpawn, consume, onStop }) {
  require(localRoleSessions.has(session), 'LOCAL_ROLE_SESSION_UNVERIFIED');
  const role = session.review;
  require(role.config.cwd === runtime.cwd && role.config.cli === runtime.cli.path && role.config.cliDigest === runtime.cli.digest &&
    role.config.configDigest === runtime.config.digest && role.config.schema === runtime.schema.path &&
    role.config.schemaDigest === runtime.schema.digest && role.config.model === runtime.profile.model &&
    role.config.reasoning === runtime.profile.reasoning && role.config.home === runtime.home &&
    role.config.codexHome === runtime.codexHome, 'LOCAL_ROLE_RUNTIME_CHANGED');
  const active = AbortSignal.any([signal, AbortSignal.timeout(wallMs)]);
  completedReviewerRuns.delete(session);
  const output = createHash('sha256');
  let processBinding;
  let pid = null, code = null, reason = null;
  try {
    const identity = await role.start(wallMs, cleanupMs, active);
    processBinding = role.processBinding;
    pid = identity.pid;
    onSpawn(pid);
    await role.input(input, active);
    await role.end(active);
    for (;;) {
      const chunk = await role.receive(active);
      if (chunk === null) break;
      if (chunk.stream === 'stdout') {
        output.update(chunk.bytes);
        consume(chunk.bytes);
      }
    }
    code = role.turn.exit.code;
  } catch {
    reason = signal.aborted ? 'OPERATOR_STOP' : active.aborted ? 'DEADLINE' : 'LOCAL_REVIEW_PROCESS_UNVERIFIED';
    try { onStop(); } catch { reason = 'STOP_ACK_UNKNOWN'; }
  }
  const proof = await role.shutdown(AbortSignal.timeout(cleanupMs));
  const reaped = proof.processExited && proof.groupEmpty && proof.settled;
  if (canCarryLocalPendingBills(session) && reaped && reason === null && code === 0) {
    completedReviewerRuns.set(session, { generation: role.generation, processBinding,
      input: sha256(input), output: output.digest('hex') });
  }
  return { pid, code, reason, exitSignal: null, reaped };
}

// The executor calls this only after validating the structured reviewer result
// and committing terminal resource evidence. Keep one small provenance record
// per actual role turn. A host-supplied closure alone cannot substitute for it.
export function retainLocalIndependentReview(session, { input, item, outcome, intent, reservationId, thread, turn, terminal }) {
  const run = completedReviewerRuns.get(session);
  const role = session.review;
  require(canCarryLocalPendingBills(session) && run && run.generation === role.generation && !role.turn &&
    role.lastExit?.code === 0 && role.observeRunner().length === 1 && run.input === sha256(input) &&
    outcome?.closure && terminal?.outcome === 'completed' && terminal.turn === turn,
  'LOCAL_REVIEW_PROVENANCE_UNVERIFIED');
  completedReviewerRuns.delete(session);
  const authority = roleAuthorities.get(session);
  const record = { schema: 'GF_LOCAL_REVIEW_DISPOSITION_V1', activation: authority.approved.binding,
    principal: boundPilotInputs.get(session).runtimes.review.principal,
    generation: run.generation, processes: run.processBinding, prompt: run.input, stdout: run.output,
    subject: item.subject, workItem: { id: 'gf-review-item-' + item.key, digest: digest(item) },
    evidence: { companion: item.evidence.files['review-evidence.json'], artifact: item.evidence.artifact,
      publisher: item.evidence.publisher },
    reservationId, intent, thread, turn, terminal, outcome: digest(outcome),
    disposition: outcome.closure, proposal: outcome.proposal };
  const ref = { id: 'local-independent-review-' + run.generation, digest: digest(record) };
  const path = join(authority.controlRoot, ref.id + '-' + ref.digest + '.json');
  writeFileSync(path, canonicalJson(record), { flag: 'wx', mode: 0o600, flush: true });
  privatePinned({ path, digest: ref.digest }, [session.implementation.uid, role.uid], 128 * 1024);
  retainedReviewerDispositions.set(session, { record, path, ref });
  return ref;
}

export function verifyLocalIndependentReview(session, { item, recommendation, ref }) {
  const retained = retainedReviewerDispositions.get(session);
  require(canCarryLocalPendingBills(session) && retained && digest(retained.ref) === digest(ref) &&
    retained.record.generation === session.review.generation && !session.review.turn &&
    session.review.observeRunner().length === 1 &&
    retained.record.workItem.digest === digest(item) && retained.record.outcome === digest(recommendation.outcome) &&
    digest(retained.record.intent) === digest(recommendation.intent), 'LOCAL_REVIEW_PROVENANCE_UNVERIFIED');
  privatePinned({ path: retained.path, digest: ref.digest }, [session.implementation.uid, session.review.uid], 128 * 1024);
  return structuredClone(retained.ref);
}

// Derive a prospective repair under the original signed delegation. The
// marker is exclusive to that grant and is never overwritten, even after an
// uncertain issue save. It records a prospective authorization, not a fresh
// receipt or proof that GitHub accepted the requested amendment.
export function prepareLocalRepairCapability(session, { task, candidate, priorTurn, item, recommendation, review, closure, proposal, desired }) {
  const initial = initialNativeAdmissions.get(session);
  const retained = retainedReviewerDispositions.get(session);
  require(initial?.admission.schema === 'GF_LOCAL_NATIVE_ADMISSION_V2' && retained && !localRepairCapabilities.has(session) &&
    initial.admission.expiresAt > Date.now() && task.mode === 'new' &&
    task.revision === initial.admission.delegation.revision && task.body.digest === initial.admission.body &&
    retained.record.disposition.status === 'REPAIR_REVIEWED' &&
    digest(verifyLocalIndependentReview(session, { item, recommendation, ref: review })) === digest(review),
  'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
  const { config, admission } = initial;
  const scope = admission.delegation;
  const subject = item.subject;
  require(candidate.pr === subject.pr && candidate.head === subject.head && subject.issue === admission.issue &&
    subject.base === admission.base && subject.branch === admission.branch && subject.repositoryId === admission.repositoryId &&
    subject.revision === scope.revision && subject.body === admission.body && digest(subject.goal) === digest(scope.goal) &&
    digest(subject.parser) === digest(task.parser) &&
    item.ci.disposition === 'REVIEW_FAILURE' && closure.disposition.status === 'REPAIR_REVIEWED' &&
    closure.disposition.observation === subject.observation.digest && closure.disposition.head === candidate.head &&
    closure.disposition.pr === candidate.pr && closure.disposition.run === subject.run && closure.disposition.attempt === subject.attempt &&
    digest(proposal.paths) === digest(scope.paths) && sha256(desired) === proposal.desired &&
    digest(closure.amendmentInput.ciRepair.criteria) === digest(retained.record.proposal.criteria),
  'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
  const uids = [session.implementation.uid, session.review.uid];
  const directory = join(config.root, '.codex/runtime');
  const pointerPath = join(directory, 'latest-task.json');
  protectedPath(pointerPath, uids);
  const pointerInfo = lstatSync(pointerPath);
  require(pointerInfo.isFile() && pointerInfo.size <= 2048, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const pointerBytes = readFileSync(pointerPath);
  const pointer = decodeAppServerRecord(pointerBytes);
  require(fields(pointer, 'path sha256') && /^[A-Za-z0-9_.-]+\.json$/.test(pointer.path) &&
    pointer.path !== 'latest-task.json' && pointer.sha256 === candidate.receipt, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const receiptPath = join(directory, pointer.path);
  protectedPath(receiptPath, uids);
  verifyHostFile(receiptPath, pointer.sha256, { maxBytes: 512 * 1024 });
  const receiptBytes = readFileSync(receiptPath);
  require(sha256(receiptBytes) === pointer.sha256, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const receipt = decodeAppServerRecord(receiptBytes);
  require(receipt.ACTIVE === false && receipt.PREPARED === false && receipt.STOP_DISPOSITION === 'published' &&
    receipt.WORKTREE === config.root && receipt.TARGET_BRANCH === admission.branch && receipt.BASE_HEAD === admission.base &&
    receipt.CLOSED_HEAD === candidate.head && receipt.TASK_ISSUE?.number === admission.issue &&
    receipt.TASK_ISSUE.sha256 === admission.body && digest(receipt.ALLOWED_PATHS) === digest(scope.paths) &&
    receipt.DEPENDENCY_POLICY === scope.dependencyPolicy && receipt.TASK_KIND === scope.taskKind &&
    receipt.MEDIATOR?.phase === 'finish' && receipt.MEDIATOR.pending === null &&
    receipt.MEDIATOR.nativeAdmission === config.admissionDigest && receipt.MEDIATOR.repairCapability === null &&
    priorTurn.status === 'CHECKPOINT' && priorTurn.outcome.head === candidate.head && priorTurn.outcome.receipt === candidate.receipt &&
    receipt.MEDIATOR.transport.sessionId === priorTurn.session && receipt.MEDIATOR.transport.turnId === priorTurn.turn &&
    typeof receipt.ADMISSION_TOOL_USE_ID === 'string' && receipt.MEDIATOR.calls[0]?.callId === receipt.ADMISSION_TOOL_USE_ID &&
    receipt.MEDIATOR.calls.at(-1)?.tool === 'finish', 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  verifyLocalPublishedRefs(session, task, receipt);
  const capability = { schema: 'GF_LOCAL_REPAIR_ADMISSION_V1', original: config.admissionDigest,
    repositoryId: admission.repositoryId, issue: admission.issue, originalBody: admission.body, revision: scope.revision + 1,
    branch: admission.branch, base: admission.base, root: admission.root, source: config.source,
    scope: digest(scope), inputDigest: scope.inputDigest, lineage: scope.lineage, goal: scope.goal, ordinal: 1,
    expiresAt: admission.expiresAt, review: { ...review, principal: retained.record.principal },
    prior: { pointer: sha256(pointerBytes), path: pointer.path, receipt: pointer.sha256, head: candidate.head,
      firstWrite: receipt.ADMISSION_TOOL_USE_ID, reservationId: priorTurn.reservationId, intent: priorTurn.intent,
      session: priorTurn.session, turn: priorTurn.turn },
    ci: { pr: subject.pr, head: subject.head, run: subject.run, attempt: subject.attempt, workflowId: subject.workflowId,
      observation: subject.observation, ...retained.record.evidence },
    disposition: closure.disposition.evidence, slotRelease: closure.slotRelease,
    amendment: { id: proposal.id, body: proposal.desired } };
  const bytes = canonicalJson(capability);
  const path = join(roleAuthorities.get(session).controlRoot, 'repair-' + config.admissionDigest + '.json');
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
  const pin = { path, digest: sha256(bytes) };
  privatePinned(pin, uids, 128 * 1024);
  const reviewer = { path: retained.path, digest: review.digest };
  const body = { path: join(roleAuthorities.get(session).controlRoot, 'repair-body-' + config.admissionDigest + '.md'),
    digest: proposal.desired };
  require(Buffer.byteLength(desired) <= 256 * 1024, 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
  writeFileSync(body.path, desired, { flag: 'wx', mode: 0o600, flush: true });
  privatePinned(body, uids, 256 * 1024);
  const configBytes = canonicalJson({ ...config, issueDigest: proposal.desired, head: candidate.head,
    prior: candidate.receipt, repairCapability: pin, repairReviewer: reviewer, repairBody: body });
  const configPath = join(initial.host.home, 'repair-config-' + config.admissionDigest + '.json');
  writeFileSync(configPath, configBytes, { flag: 'wx', mode: 0o600, flush: true });
  const host = { ...initial.host, config: { path: configPath, digest: sha256(configBytes) } };
  localRepairCapabilities.set(session, { record: capability, capability: pin, reviewer, body, host, saved: false });
  return structuredClone(host);
}

export async function verifyProspectiveLocalRepair(session, { runtime, task, host }, signal) {
  verifyLocalMediatorAdmission(session, { runtime, task, host, prospective: true });
  const proof = await runNativeMediator(host, { method: 'prospective-repair' }, signal);
  const repair = localRepairCapabilities.get(session);
  require(fields(proof, 'status capability head refs') && proof.status === 'prospective-repair-verified' &&
    proof.capability === repair.capability.digest && proof.head === task.head && validPreflightRefs(proof.refs, task),
  proof.reason ?? 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
}

export function bindSavedLocalRepair(session, issue) {
  const repair = localRepairCapabilities.get(session);
  require(repair && !repair.saved && repair.record.expiresAt > Date.now() && issue.number === repair.record.issue &&
    issue.state === 'open' && issue.kind === 'issue' && issue.evidence.digest === repair.record.amendment.body &&
    sha256(issue.body) === repair.record.amendment.body, 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
  repair.saved = true;
}

export function localRepairNativeHost(session, task) {
  const repair = localRepairCapabilities.get(session);
  require(repair?.saved && repair.record.expiresAt > Date.now() && task.revision === repair.record.revision && task.body.digest === repair.record.amendment.body &&
    task.receipt === repair.record.prior.receipt && task.head === repair.record.prior.head, 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
  return structuredClone(repair.host);
}

export async function runLocalImplementation(session, grant, { runtime, prompt, wallMs, cleanupMs, signal, onSpawn, onThread }) {
  const ports = localAppServerPorts(session, grant);
  const role = session.implementation;
  const active = AbortSignal.any([signal, AbortSignal.timeout(wallMs)]);
  let pid = null;
  try {
    const identity = await role.start(wallMs, cleanupMs, active);
    pid = identity.pid;
    onSpawn(pid);
    const result = await runNativeAppServer({ ...ports, wallMs, cleanupMs, signal: active, onThread,
      task: { profile: 'native-local', cwd: runtime.cwd, model: runtime.profile.model, provider: runtime.provider,
        prompt, workerEnvironment: {}, codexHome: runtime.codexHome, reasoning: runtime.profile.reasoning } });
    return { pid, result, reaped: result.cleanup === 'verified' || result.status === 'NATIVE_CHECKPOINT' };
  } catch {
    const proof = await role.shutdown(AbortSignal.timeout(cleanupMs));
    return { pid, result: { status: 'HELD', reason: 'LOCAL_IMPLEMENTATION_PROCESS_UNVERIFIED' },
      reaped: proof.processExited && proof.groupEmpty && proof.settled };
  }
}

// The protocol port can only be formed from the actual sudo-launched role
// session. The mediator still authenticates the signed private native config,
// current role census, and every effect. No fixture callback can substitute
// a successful publication acknowledgement on this path.
export function localAppServerPorts(session, grant) {
  require(localRoleSessions.has(session), 'LOCAL_ROLE_SESSION_UNVERIFIED');
  const connection = session.implementation;
  const authorized = nativePreflights.get(grant);
  require(authorized?.session === session && authorized.generation === connection.generation && !connection.turn,
    'LOCAL_MEDIATOR_HOST_UNVERIFIED');
  nativePreflights.delete(grant);
  // Bind on the first protocol action, after start has authenticated a child.
  // A port from a prior turn cannot be used with a replacement child.
  let binding;
  const initialGeneration = connection.generation;
  const expectedGeneration = connection.turn ? initialGeneration : initialGeneration + 1;
  const current = () => require(localRoleSessions.has(session) && connection.generation === expectedGeneration,
    'LOCAL_ROLE_CHILD_UNVERIFIED');
  const live = () => {
    current();
    const observed = connection.processBinding;
    binding ??= observed;
    require(digest(observed) === digest(binding), 'LOCAL_ROLE_CHILD_UNVERIFIED');
  };
  let drained = false;
  const transport = Object.freeze({
    send: (bytes, signal) => { live(); return connection.input(bytes, signal); },
    receive: (signal) => { live(); return connection.receive(signal); },
    end: (signal) => { live(); return connection.end(signal); },
    shutdown: async (signal) => {
      current();
      if (!drained) live();
      else require(!connection.turn, 'LOCAL_ROLE_CHILD_UNVERIFIED');
      const proof = await connection.shutdown(signal);
      drained = proof.processExited && proof.groupEmpty && proof.settled;
      return proof;
    },
  });
  let host;
  const mediator = async (command, signal) => {
    current();
    if (command.method === 'close') require(drained && !connection.turn &&
      (command.terminal !== 'completed' || connection.lastExit?.code === 0), 'LOCAL_MEDIATOR_CLEANUP_UNVERIFIED');
    else live();
    if (!host) {
      require(command.method === 'prepare', 'LOCAL_MEDIATOR_NOT_PREPARED');
      const transport = { sessionId: command.sessionId, threadId: command.threadId, turnId: command.turnId };
      const config = { ...authorized.config, ...binding, transport, preflightRefs: authorized.refs };
      const bytes = Buffer.from(canonicalJson(config));
      const path = join(authorized.host.home, `mediator-${digest(transport)}.json`);
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      host = Object.freeze({ ...authorized.host, config: { path, digest: sha256(bytes) } });
    }
    return runNativeMediator(host, command, signal);
  };
  nativeAppServerPorts.set(transport, mediator);
  return { transport, mediator };
}
