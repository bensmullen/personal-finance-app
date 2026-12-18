import { spawn, spawnSync } from 'node:child_process';
import { verify as verifySignature } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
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
// Provisioned independently from the operator's task configuration. The
// reviewer signing key is held outside the foreground operator and both roles.
const reviewerTrustRoot = '/private/etc/pfm-goal-framework/reviewer.pem';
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

export function verifyLocalMediatorAdmission(session, { runtime, task, host }) {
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
  require(admission.mode === 'bounded-qualification' && admission.publicationWitness === null &&
    admission.qualificationApproval === authority.approved.qualificationApproval && admission.enforcement === authority.approved.enforcement &&
    admission.expiresAt <= authority.approved.expiresAt && admission.expiresAt > Date.now() &&
    admission.body === task.body.digest && admission.issue === task.issue && admission.base === task.base &&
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
  return { config, expiresAt: admission.expiresAt };
}

export async function preflightLocalAppServer(session, { runtime, task, host }, signal) {
  const { config, expiresAt } = verifyLocalMediatorAdmission(session, { runtime, task, host });
  const role = session.implementation;
  const proof = await runNativeMediator(host, { method: 'preflight' }, signal);
  require(fields(proof, 'status admission head') && proof.status === 'preflight-verified' &&
    proof.admission === config.admissionDigest && proof.head === task.head, proof.reason ?? 'LOCAL_MEDIATOR_HOST_UNVERIFIED');
  const grant = Object.freeze({ generation: role.generation, task: digest(task), admission: proof.admission, expiresAt });
  nativePreflights.set(grant, { session, host: structuredClone(host), config, generation: role.generation });
  return grant;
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
  let pid = null, code = null, reason = null;
  try {
    const identity = await role.start(wallMs, cleanupMs, active);
    pid = identity.pid;
    onSpawn(pid);
    await role.input(input, active);
    await role.end(active);
    for (;;) {
      const chunk = await role.receive(active);
      if (chunk === null) break;
      if (chunk.stream === 'stdout') consume(chunk.bytes);
    }
    code = role.turn.exit.code;
  } catch {
    reason = signal.aborted ? 'OPERATOR_STOP' : active.aborted ? 'DEADLINE' : 'LOCAL_REVIEW_PROCESS_UNVERIFIED';
    try { onStop(); } catch { reason = 'STOP_ACK_UNKNOWN'; }
  }
  const proof = await role.shutdown(AbortSignal.timeout(cleanupMs));
  return { pid, code, reason, exitSignal: null, reaped: proof.processExited && proof.groupEmpty && proof.settled };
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
      const config = { ...authorized.config, ...binding, transport };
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
