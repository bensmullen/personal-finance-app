import { spawn, spawnSync } from 'node:child_process';
import { createHash, verify as verifySignature } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeOfflineNodeExecutable, sha256, verifyHostFile } from '../authorization.mjs';
import { canonicalJson, digest, planAlignedTask, validateRecord, validateScopeCensus } from '../contracts.mjs';
import { decodeAppServerRecord, runNativeAppServer, runOfflineAppServer } from './codex-app-server.mjs';
import { runNativeMediator, runOfflineMediator } from './codex-exec.mjs';
import { ciRepairBody, covers } from '../decision-routing.mjs';
import { validateObservation } from '../events.mjs';
import { reviewComplete, repository } from '../scheduler.mjs';
import { resourceTime } from '../resources.mjs';
import { requireForegroundCode, verifyForegroundHostFiles } from '../local-pilot.mjs';

const frameLimit = 384 * 1024;
const stdoutLimit = 2 * 1024 * 1024;
const stderrLimit = 32 * 1024;
const localRoleSessions = new WeakSet();
const pendingCanaryBills = new WeakMap();
const offlineBillingSessions = new WeakMap();
const nativePreflights = new WeakMap();
const roleAuthorities = new WeakMap();
const boundPilotInputs = new WeakMap();
const nativeAppServerPorts = new WeakMap();
const completedReviewerRuns = new WeakMap();
const retainedReviewerDispositions = new WeakMap();
const initialNativeAdmissions = new WeakMap();
const localRepairCapabilities = new WeakMap();
const foregroundAuthorities = new WeakMap();
const foregroundFixtures = new WeakMap();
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

const providerIdentity = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const providerEvidence = (value) => typeof value?.id === 'string' && /^[a-f0-9]{64}$/.test(value.digest);

// The shared variant is a signer-approved user assertion of account scope.
// Login witnesses and file pins bind the separately provisioned local roles;
// they do not authenticate the provider-side account identifier.
function verifyProviderSessions({ implementation, review, sharedProvider, pilot }) {
  const roles = [implementation, review];
  const sessions = roles.map(({ providerSession }) => providerSession);
  const common = 'principal provider authDigest evidence';
  const shared = sharedProvider !== undefined;
  require(sessions.every((session, index) => fields(session, shared ?
    common + ' role uid sessionId configDigest loginMode' : common) &&
    providerIdentity(session.principal) && session.provider === roles[index].runtime.provider &&
    /^[a-f0-9]{64}$/.test(session.authDigest) && providerEvidence(session.evidence)) &&
    sessions[0].authDigest !== sessions[1].authDigest, 'LOCAL_PROVIDER_SESSION_UNVERIFIED');
  if (!shared) {
    require(sessions[0].principal !== sessions[1].principal, 'LOCAL_PROVIDER_SESSION_UNVERIFIED');
    return;
  }
  require(pilot && fields(sharedProvider, 'schema purpose accountScope declaration') &&
    sharedProvider.schema === 'GF_SHARED_PROVIDER_USER_ASSERTION_V1' && providerIdentity(sharedProvider.accountScope) &&
    sharedProvider.purpose === 'nonfinancial-foreground-qualification' &&
    fields(sharedProvider.declaration, 'id digest') && providerIdentity(sharedProvider.declaration.id) && providerEvidence(sharedProvider.declaration) &&
    positive(implementation.uid) && positive(review.uid) && implementation.uid !== review.uid &&
    implementation.account !== review.account &&
    implementation.runtime.home !== review.runtime.home && implementation.runtime.codexHome !== review.runtime.codexHome &&
    implementation.runtime.worker === review.runtime.worker && implementation.runtime.reviewer === review.runtime.reviewer &&
    implementation.runtime.principal === implementation.runtime.worker && review.runtime.principal === review.runtime.reviewer &&
    providerIdentity(implementation.runtime.principal) && providerIdentity(review.runtime.principal) &&
    implementation.runtime.principal !== review.runtime.principal &&
    sessions.every((session, index) => session.provider === 'openai' && session.principal === sharedProvider.accountScope &&
      session.role === roles[index].runtime.principal && session.uid === roles[index].uid &&
      providerIdentity(session.sessionId) && session.configDigest === roles[index].runtime.config.digest &&
      session.loginMode === 'chatgpt-file' && fields(session.evidence, 'id digest') && providerIdentity(session.evidence.id)) &&
    sessions[0].sessionId !== sessions[1].sessionId && sessions[0].evidence.id !== sessions[1].evidence.id &&
    sessions[0].evidence.digest !== sessions[1].evidence.digest,
  'LOCAL_SHARED_PROVIDER_UNVERIFIED');
}

// The foreground manifest is independently signed in addition to the role
// launch grant. It binds the task input, all credential pins, resource
// allocations and the pre-reviewed scope materials before any role starts.
// No inline credential or callback is part of this transport.
export function readLocalForegroundManifest({ record, signature, reviewerKey }, fixtureSession) {
  const fixture = offlineBillingSessions.get(fixtureSession);
  if (fixtureSession !== undefined) require(fixture, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  else require(process.platform === 'darwin' && positive(process.getuid()), 'LOCAL_ROLE_PLATFORM_OR_IDENTITY');
  const read = (pin, limit, uids = []) => fixture ? offlinePrivatePinned(fixture, pin, limit) : privatePinned(pin, uids, limit);
  const bytes = read(record, 1024 ** 2);
  const signed = read(signature, 4096);
  const key = fixture ? read(reviewerKey, 4096) : readLocalReviewerKey(reviewerKey, []);
  require(verifySignature('sha256', bytes, key, signed), 'LOCAL_ACTIVATION_SIGNATURE');
  const manifest = decodeAppServerRecord(bytes);
  require(fields(manifest, 'schema expiresAt node roles input inputFile mediator credentials credentialAuthorities allocations taskPlan scope attestations goalBodyDigest') &&
    manifest.schema === (fixture ? 'GF_OFFLINE_FOREGROUND_FIXTURE_V1' : 'GF_LOCAL_FOREGROUND_V1') && positive(manifest.expiresAt) &&
    manifest.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(manifest.goalBodyDigest) && canonicalJson(manifest, 1024 ** 2) === bytes.toString('utf8'),
  'LOCAL_ACTIVATION_UNVERIFIED');
  const { roles, input, credentials } = manifest;
  const uids = [roles.implementation.uid, roles.review.uid];
  require(manifest.node.path === realpathSync(process.execPath) && (fixture || process.versions.node === '22.23.3'), 'LOCAL_HOST_RUNTIME_UNVERIFIED');
  const fixtureNode = fixture ? observeOfflineNodeExecutable(manifest.node) : null;
  if (!fixture) {
    protectedPath(manifest.node.path, uids);
    verifyHostFile(manifest.node.path, manifest.node.digest, { executable: true, maxBytes: 512 * 1024 ** 2 });
  }
  require(uids.every(positive) && uids[0] !== uids[1] &&
    digest(roles.activation.reviewerKey) === digest(reviewerKey) &&
    digest(input.runtimes.implementation) === digest(roles.implementation.runtime) &&
    digest(input.runtimes.review) === digest(roles.review.runtime) &&
    roles.pilot.inputDigest === sha256(canonicalJson(input, 1024 ** 2)) &&
    manifest.inputFile.digest === roles.pilot.inputDigest &&
    dirname(manifest.inputFile.path) === roles.controlRoot &&
    manifest.expiresAt >= Date.now() + input.limits.wallMs + input.limits.cleanupMs &&
    fields(credentials, 'observer publication issueWriter principal') &&
    credentials.observer.digest === roles.pilot.observerDigest &&
    credentials.publication.digest === roles.pilot.publicationDigest &&
    credentials.issueWriter.digest === roles.pilot.issueWriterDigest &&
    Array.isArray(manifest.allocations) && manifest.allocations.length === 4,
  'LOCAL_ACTIVATION_UNVERIFIED');
  verifyProviderSessions(roles);
  const permissions = {
    observer: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', actions: 'read', checks: 'read' },
    publication: { metadata: 'read', contents: 'write', pull_requests: 'write' },
    issueWriter: { metadata: 'read', issues: 'write' },
  };
  const credentialAuthorities = manifest.credentialAuthorities;
  require(fields(credentialAuthorities, 'observer publication issueWriter') && Object.entries(credentialAuthorities).every(([name, grant]) =>
    fields(grant, 'principal repositoryId credential permissions evidence') && typeof grant.principal === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(grant.principal) &&
    ![input.runtimes.implementation.principal, input.runtimes.review.principal].includes(grant.principal) &&
    grant.credential === credentials[name].digest && grant.repositoryId === manifest.mediator.repositoryId &&
    sameRecord(grant.permissions, permissions[name]) && typeof grant.evidence?.id === 'string' && /^[a-f0-9]{64}$/.test(grant.evidence.digest)) &&
    credentialAuthorities.issueWriter.principal === credentials.principal &&
    new Set(Object.values(credentialAuthorities).map(({ principal }) => principal)).size === 3,
  'LOCAL_CREDENTIAL_AUTHORITY_UNVERIFIED');
  require(manifest.attestations && !Array.isArray(manifest.attestations) &&
    Object.entries(manifest.attestations).every(([name, pins]) => /^[a-z_]+$/.test(name) && Array.isArray(pins) &&
      pins.length <= 64 && pins.every((pin) => /^[a-f0-9]{64}$/.test(pin))) &&
    fields(manifest.scope, 'plan unresolvedCriteria writerFence') && manifest.taskPlan?.independent === true &&
    manifest.taskPlan.coherent === true && manifest.taskPlan.acceptance === null && manifest.taskPlan.repair === null &&
    Array.isArray(manifest.taskPlan.dependencies) && manifest.taskPlan.dependencies.length === 0,
  'LOCAL_SCOPE_AUTHORITY_UNVERIFIED');
  const census = validateRecord(manifest.scope.plan.census, 'SCOPE_CENSUS_V1');
  require(census.review !== null && census.unresolved.length === 0 && census.task_issue === input.task.issue &&
    census.baseline_sha === input.task.base && census.goal_control_digest === input.task.goal.control &&
    census.risk === manifest.taskPlan.risk && census.risk === manifest.scope.plan.alignment.task.risk,
  'LOCAL_SCOPE_AUTHORITY_UNVERIFIED');
  read(record, 1024 ** 2, uids);
  read(signature, 4096, uids);
  require(read(manifest.inputFile, 1024 ** 2, uids).toString('utf8') === canonicalJson(input, 1024 ** 2),
    'LOCAL_ACTIVATION_UNVERIFIED');
  const authority = Object.freeze({ reference: Object.freeze({ id: (fixture ? 'offline-foreground-' : 'local-foreground-') + record.digest,
    digest: record.digest }) });
  foregroundAuthorities.set(authority, manifest);
  if (fixture) {
    require(!fixture.authority && input.ledger.directory === fixture.ledgerDirectory &&
      [input.runtimes.implementation, input.runtimes.review].every((runtime) =>
        sameRecord(runtime.cli, fixture.cli) && runtime.cwd.startsWith(fixture.root + '/') &&
        runtime.source.startsWith(fixture.root + '/') && runtime.home.startsWith(fixture.root + '/') &&
        runtime.profile.runtime === 'codex-exec-0.172.0') && roles.controlRoot.startsWith(fixture.root + '/'),
    'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
    fixture.authority = authority;
    fixture.node = fixtureNode;
    foregroundFixtures.set(authority, { fixture, session: fixtureSession });
  }
  return authority;
}

export function localForegroundInput(authority) {
  const manifest = foregroundAuthorities.get(authority);
  require(manifest && manifest.expiresAt > Date.now(), 'LOCAL_ACTIVATION_UNVERIFIED');
  return structuredClone(manifest.input);
}

// Disposable integration fixture only. The same protocol driver and Python
// policy mediator run with the offline profile's file-origin restrictions.
// This entry cannot mint a local role session, native preflight or live grant.
export function runLocalOfflineFixture({ task, host, transport, wallMs, cleanupMs, signal }) {
  require(task?.profile === 'offline-fixture' && host?.profile === 'offline-fixture' && task.cwd === host.root &&
    fields(task.workerEnvironment, ''), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  const pending = new Set();
  let drained = true;
  return runOfflineAppServer({ task, wallMs, cleanupMs, signal,
    transport: { ...transport, async shutdown(stop) {
      const settled = await Promise.allSettled([...pending]);
      const proof = await transport.shutdown(stop);
      return { ...proof, settled: proof.settled && drained && settled.every(({ status }) => status === 'fulfilled') };
    } },
    mediator(command, effectSignal) {
      const effect = runOfflineMediator(host, command, effectSignal).then((result) => {
        if (result.reason === 'MEDIATOR_CLEANUP_UNVERIFIED') drained = false;
        return result;
      }, (error) => { drained = false; throw error; });
      pending.add(effect);
      return effect.finally(() => pending.delete(effect));
    } });
}

// The composed offline fixture exercises conservative terminal liability with
// its exact test executable. This capability carries billing references only;
// it cannot be used as a native role, preflight, mediator or activation.
export function openOfflineFixtureBilling({ root, cli, ledgerDirectory }) {
  require(isAbsolute(root) && realpathSync(root) === root && /\/gf-pilot-composed-[^/]+$/.test(root) &&
    lstatSync(root).uid === process.getuid() && !(lstatSync(root).mode & 0o077) &&
    cli.path === join(root, 'codex.mjs') && ledgerDirectory === join(root, 'ledger'), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  const fixture = fileURLToPath(new URL('../../../../test/fixtures/goalFramework/exec/child.mjs', import.meta.url));
  const expected = Buffer.concat([Buffer.from('#!' + process.execPath + '\n'), readFileSync(fixture)]);
  require(sha256(expected) === cli.digest, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  verifyHostFile(cli.path, cli.digest, { executable: true, maxBytes: 128 * 1024 });
  const session = Object.freeze({});
  offlineBillingSessions.set(session, { root, cli: structuredClone(cli), ledgerDirectory, pending: new Set() });
  return session;
}

function offlinePrivatePinned(fixture, pin, maxBytes) {
  require(pin?.path?.startsWith(fixture.root + '/') && realpathSync(pin.path) === pin.path,
    'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  for (let path = pin.path; path !== fixture.root; path = dirname(path)) {
    const info = lstatSync(path);
    require(info.uid === process.getuid() && !(info.mode & 0o022) && !info.isSymbolicLink(), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  }
  const info = lstatSync(pin.path);
  require(!(info.mode & 0o077), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  verifyHostFile(pin.path, pin.digest, { maxBytes });
  const bytes = readFileSync(pin.path);
  require(bytes.length <= maxBytes && sha256(bytes) === pin.digest, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  return bytes;
}

export function verifyOfflineFixtureBilling(session, runtime, ledgerDirectory) {
  const fixture = offlineBillingSessions.get(session);
  require(fixture && sameRecord(runtime.cli, fixture.cli) && runtime.profile.runtime === 'codex-exec-0.172.0' &&
    runtime.cwd.startsWith(fixture.root + '/') && ledgerDirectory === fixture.ledgerDirectory,
  'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  verifyHostFile(fixture.cli.path, fixture.cli.digest, { executable: true, maxBytes: 128 * 1024 });
}

const sameRecord = (left, right) => canonicalJson(left, 1024 ** 2) === canonicalJson(right, 1024 ** 2);

// The ledger attests its canonical ISO timestamp and the replayed high-water
// mark in milliseconds. Compare the same units without relaxing freshness.
export function verifyLocalResourceClock(binding, now) {
  try {
    const observed = resourceTime(binding.now);
    return positive(now) && Number.isSafeInteger(binding.ledger_high_water_ms) && binding.ledger_high_water_ms >= 0 &&
      observed >= binding.ledger_high_water_ms && observed <= now && now - observed < 2000;
  } catch { return false; }
}

function buildLocalRepairClosure({ manifest, task, currentOutcome, saved, subject, retained, review,
  recommendation, disposition, retain, runtime, fixture }) {
  const scope = manifest.scope;
  require(fields(scope, 'plan unresolvedCriteria writerFence') && positive(scope.writerFence) &&
    Array.isArray(scope.unresolvedCriteria) && scope.unresolvedCriteria.length > 0 &&
    subject.body === saved.evidence.digest && review.contractAndSiblings.length > 0, 'LOCAL_REPAIR_SCOPE_UNVERIFIED');
  const { candidate } = currentOutcome;
  const directory = join(runtime.cwd, '.codex/runtime');
  const uids = [manifest.roles.implementation.uid, manifest.roles.review.uid];
  const pointerFile = join(directory, 'latest-task.json');
  if (fixture) require(pointerFile.startsWith(fixture.root + '/') && realpathSync(pointerFile) === pointerFile, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  else protectedPath(pointerFile, uids);
  require(lstatSync(pointerFile).size <= 2048, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const pointer = decodeAppServerRecord(readFileSync(pointerFile));
  require(fields(pointer, 'path sha256') && /^[A-Za-z0-9_.-]+\.json$/.test(pointer.path) && pointer.sha256 === candidate.receipt,
    'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const receiptPath = join(directory, pointer.path);
  if (!fixture) protectedPath(receiptPath, uids);
  verifyHostFile(receiptPath, candidate.receipt, { maxBytes: 512 * 1024 });
  const receiptBytes = readFileSync(receiptPath);
  require(sha256(receiptBytes) === candidate.receipt, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const receipt = decodeAppServerRecord(receiptBytes);
  require(receipt.ACTIVE === false && receipt.PREPARED === false && receipt.STOP_DISPOSITION === 'published' &&
    receipt.CLOSED_HEAD === candidate.head && receipt.TASK_ISSUE?.sha256 === saved.evidence.digest &&
    receipt.TARGET_BRANCH === task.branch && receipt.WORKTREE === runtime.cwd, 'LOCAL_REPAIR_RECEIPT_UNVERIFIED');
  const git = spawnSync(runtime.git.path, ['--no-optional-locks', 'rev-parse', candidate.head + '^{tree}'], {
    cwd: runtime.cwd, env: { ...hostEnvironment, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
    encoding: 'utf8', timeout: 1000, maxBuffer: 1024 });
  require(git.status === 0 && /^[a-f0-9]{40}$/.test(git.stdout.trim()), 'LOCAL_REPAIR_TREE_UNVERIFIED');
  return projectLocalRepairClosure({ scope, principal: manifest.credentials.principal, task, currentOutcome, saved, subject,
    retained, review, recommendation, disposition, retain, runtime, receipt, tree: git.stdout.trim() });
}

// Deterministic projection shared with the disposable-policy fixture. Its
// output is advisory material for the scope coordinator, never an admission
// capability. Native callers independently read and verify the receipt above.
export function projectLocalRepairClosure({ scope, principal, task, currentOutcome, saved, subject, retained, review,
  recommendation, disposition, retain, runtime, receipt, tree }) {
  const { candidate } = currentOutcome;
  require(fields(scope, 'plan unresolvedCriteria writerFence') && scope.unresolvedCriteria.length > 0 &&
    positive(scope.writerFence) && /^[a-f0-9]{40}$/.test(tree) && subject.head === candidate.head &&
    subject.body === saved.evidence.digest && receipt.ACTIVE === false && receipt.PREPARED === false &&
    receipt.STOP_DISPOSITION === 'published' && receipt.CLOSED_HEAD === candidate.head &&
    receipt.TASK_ISSUE?.sha256 === saved.evidence.digest && receipt.TARGET_BRANCH === task.branch &&
    receipt.WORKTREE === runtime.cwd && disposition.status === 'REPAIR_REVIEWED' && review.contractAndSiblings.length > 0,
  'LOCAL_REPAIR_SCOPE_UNVERIFIED');
  const current = { repository, issue: task.issue, revision: task.revision, body: saved.evidence.digest,
    branch: task.branch, head: candidate.head, goal: task.goal };
  const plan = { ...structuredClone(scope.plan), issue: saved, current, implementer: receipt.SESSION_ID,
    candidate: { commit: candidate.head, tree, evidence: currentOutcome.refs }, reviewed: retained.independent };
  const created_at = new Date().toISOString();
  const producer = { actor: principal, role: 'supervisor', session: 'foreground-' + candidate.receipt.slice(0, 32) };
  const common = { repository, revision: 1, created_at, producer, references: [retained.independent, candidate.publication] };
  const closed = { id: 'local-closed-receipt', digest: candidate.receipt };
  const workspace = { ...common, schema: 'WORKSPACE_RECEIPT_V1', id: 'workspace-' + candidate.receipt.slice(0, 32),
    task_issue: task.issue, issue_body_digest: current.body, directory: runtime.cwd, environment: runtime.principal,
    origin_repository: repository, branch: task.branch, head_sha: candidate.head, upstream_head_sha: candidate.head,
    state: 'ready', receipt_owner: receipt.SESSION_ID, writer_fence: scope.writerFence, ready_proof: closed };
  const context = { ...common, schema: 'CONTEXT_CHECKPOINT_V1', id: 'checkpoint-' + candidate.receipt.slice(0, 32),
    goal_issue: task.goal.issue, goal_revision: task.goal.revision, goal_control_digest: task.goal.control,
    task_issue: task.issue, task_revision: task.revision, lineage_id: task.lineage, branch: task.branch, head_sha: candidate.head,
    workspace_receipt_ref: { id: workspace.id, digest: digest(workspace) }, artifacts: [retained.retention, retained.recommendation],
    settled_decisions: plan.alignment.task.decisions, unresolved_criteria: scope.unresolvedCriteria, blockers: [],
    stopped_writer_ack: closed, next_action: 'review' };
  const checkpoint = { context: { checkpoint: context, receipt: workspace,
    current: { ...context, issue_body_digest: current.body, open_gates: [], required_artifacts: context.artifacts },
    compaction: { kind: 'deterministic' } }, receipt: { status: 'closed', clean: true, stopped: true,
    owner: receipt.SESSION_ID, head: candidate.head, evidence: closed }, published: candidate.publication,
    evidence: retain('stopped-checkpoint', { context, workspace, closed, candidate: candidate.publication }) };
  const slotRelease = retain('review-slot-release', { subject, independent: retained.independent });
  const gateFacts = { id: 'reviewed-gate-facts', digest: digest(review.gates) };
  const contractAndSiblings = { id: 'reviewed-contract-and-siblings', digest: digest(review.contractAndSiblings) };
  const history = { root: 'ci-' + subject.observation.id.slice(0, 48), lineage: task.lineage, count: 0,
    evidence: retain('repair-history', { subject, lineage: task.lineage, ordinal: 0 }) };
  const ci = { pr: subject.pr, base: subject.base, run: subject.run, attempt: subject.attempt,
    repositoryId: subject.repositoryId, workflowId: subject.workflowId, failure: subject.observation,
    closure: disposition.evidence, companion: retained.evidence.companion };
  return { disposition, reviewedAt: Date.now(), hostReview: checkpoint.evidence, savedReview: retained.independent,
    slotRelease, gateFacts, contractAndSiblings, amendmentInput: { plan, checkpoint, history,
      amendmentReview: retained.independent, gateDispositions: [], ciRepair: { ci, criteria: recommendation.outcome.proposal.criteria, additions: [] } } };
}

function foregroundAllocations(manifest) {
  const { allocations, input: { task, runtimes } } = manifest;
  const ordered = [0, 1].flatMap((ordinal) => ['implementation', 'review'].map((role) => {
    const matches = allocations.filter((entry) => entry.ordinal === ordinal && entry.role === role);
    require(matches.length === 1, 'LOCAL_ALLOCATION_UNVERIFIED');
    const { allocation } = matches[0];
    const reservation = validateRecord(allocation.reservation, 'BUDGET_RESERVATION_V1');
    require(allocation.operation === role && allocation.attempt === (role === 'implementation' && ordinal === 1 ? 'repair' : 'initial') &&
      allocation.pilot === true && reservation.repository === repository && reservation.task_issue === task.issue &&
      reservation.task_revision === task.revision + ordinal && reservation.goal_issue === task.goal.issue &&
      reservation.goal_revision === task.goal.revision && reservation.goal_control_digest === task.goal.control &&
      reservation.lineage_id === task.lineage && reservation.runtime_profile_ref.digest === digest(runtimes[role].profile) &&
      reservation.risk === manifest.taskPlan.risk &&
      reservation.max_admitted_model_calls === 1 && reservation.max_admitted_continuations === 0,
    'LOCAL_ALLOCATION_UNVERIFIED');
    return allocation;
  }));
  if (manifest.roles.sharedProvider !== undefined) {
    const account = manifest.roles.sharedProvider.accountScope;
    const first = ordered[0].reservation.limits;
    require(ordered.every(({ reservation: { limits } }) => limits.account_scope === account &&
      limits.pool_id === first.pool_id && limits.unit === first.unit && limits.account_epoch === first.account_epoch),
    'LOCAL_SHARED_PROVIDER_POOL_UNVERIFIED');
  }
  return ordered;
}

function foregroundRetention(authority, controlRoot, read) {
  const records = new Map();
  const schema = foregroundFixtures.has(authority) ? 'GF_OFFLINE_FOREGROUND_EVIDENCE_V1' : 'GF_LOCAL_FOREGROUND_EVIDENCE_V1';
  const retain = (kind, value) => {
    const bytes = canonicalJson({ schema, activation: authority.reference, kind, value }, 1024 ** 2);
    const digest = sha256(bytes);
    const reference = { id: 'foreground-' + kind + '-' + digest.slice(0, 24), digest };
    const path = join(controlRoot, reference.id + '.json');
    if (!records.has(reference.id)) {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
      records.set(reference.id, { reference, path });
    }
    read({ path, digest }, 1024 ** 2);
    return reference;
  };
  const known = (reference) => {
    const entry = records.get(reference?.id);
    return Boolean(entry && sameRecord(entry.reference, reference) && read({ path: entry.path, digest: reference.digest }, 1024 ** 2));
  };
  const knownValue = (kind, reference, value) => known(reference) && reference.digest === sha256(canonicalJson({
    schema, activation: authority.reference, kind, value,
  }, 1024 ** 2));
  return { retain, known, knownValue };
}

// Offline authorities use the same signed manifest validation, allocation
// validation, evidence retention and foreground port factory. Their role
// observations are explicitly fixture-only and cannot mint a native session.
function openOfflineForegroundHost(authority, manifest, signal, driver) {
  const { fixture, session } = foregroundFixtures.get(authority);
  const { roles, input, mediator, credentials } = manifest;
  require(fields(driver, 'prepareTurn publication') && Object.values(driver).every((method) => typeof method === 'function') &&
    !fixture.opened && fields(mediator, 'admission admissionSignature repositoryId remote draftReceipt') && positive(mediator.repositoryId) &&
    mediator.remote.startsWith(fixture.root + '/') && realpathSync(mediator.remote) === mediator.remote &&
    lstatSync(mediator.remote).isDirectory() && dirname(mediator.draftReceipt) === roles.controlRoot, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  const read = (pin, limit) => offlinePrivatePinned(fixture, pin, limit);
  const admissionBytes = read(mediator.admission, 64 * 1024);
  require(verifySignature('sha256', admissionBytes, read(roles.activation.reviewerKey, 4096), read(mediator.admissionSignature, 4096)),
    'LOCAL_ACTIVATION_SIGNATURE');
  const admitted = decodeAppServerRecord(admissionBytes);
  const { task, runtimes } = input;
  const gitRoot = join(fixture.root, 'pfm-mediator-composed');
  const python = realpathSync('/usr/bin/python3');
  const git = realpathSync('/usr/bin/git');
  const kickoffFixture = fileURLToPath(new URL('../../../../test/fixtures/goalFramework/scheduler/manual-kickoff.py', import.meta.url));
  const kickoffSource = fileURLToPath(new URL('../manual-kickoff.py', import.meta.url));
  const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const expectedProxy = '#!/bin/sh\nshift 3\nexec ' + [python, '-B', kickoffFixture, 'exec-read', gitRoot].map(quote).join(' ') + ' "$@"\n';
  const implementation = runtimes.implementation;
  require(mediator.remote === join(gitRoot, 'remote.git') && roles.controlRoot === join(gitRoot, 'host') &&
    implementation.source === join(gitRoot, 'source') && implementation.cwd === join(gitRoot, 'target') &&
    runtimes.review.source === implementation.source && runtimes.review.cwd === implementation.source &&
    sameRecord(implementation.gh, fixture.cli) && implementation.git.path === git && runtimes.review.git.path === git &&
    input.pythonPin.path === python && implementation.python.path === join(fixture.root, 'python') &&
    implementation.python.digest === sha256(expectedProxy) && implementation.kickoff.path === join(implementation.source, 'tools/codex/goal-framework/manual-kickoff.py') &&
    implementation.kickoff.digest === sha256(readFileSync(kickoffSource)), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  verifyHostFile(implementation.python.path, implementation.python.digest, { executable: true, maxBytes: 4096 });
  require(admitted.schema === 'GF_OFFLINE_COMPOSED_ADMISSION_V1' && admitted.repository === repository &&
    admitted.issue === task.issue && admitted.body === task.body.digest && admitted.branch === task.branch &&
    admitted.base === task.base && admitted.root === runtimes.implementation.cwd && admitted.maxRepairs === 1 &&
    sameRecord(admitted.paths, manifest.taskPlan.requiredPaths), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  const admission = { delegation: { paths: admitted.paths, taskKind: admitted.taskKind, dependencyPolicy: admitted.dependencyPolicy },
    expiresAt: manifest.expiresAt };
  const observer = read(credentials.observer, 1024).toString('utf8');
  const issueToken = read(credentials.issueWriter, 1024).toString('utf8');
  require(observer === 'fixture-read' && issueToken === 'fixture-issue-control' &&
    read(credentials.publication, 1024).toString('utf8') === 'fixture-credential', 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  const orderedAllocations = foregroundAllocations(manifest);
  const retention = foregroundRetention(authority, roles.controlRoot, read);
  const ensureActive = () => require(!signal.aborted && Date.now() < manifest.expiresAt, 'LOCAL_ACTIVATION_EXPIRED');
  const fixtureRole = (name) => {
    const role = { uid: roles[name].uid, identity: { fixture: true, role: name, uid: roles[name].uid }, generation: 0,
      turn: null, lastExit: null, processBinding: null,
      observeRunner() { return role.turn ? [role.identity, role.processBinding.roleChild] : [role.identity]; } };
    return role;
  };
  const localRoles = { implementation: fixtureRole('implementation'), review: fixtureRole('review'), async close() {
    require(!localRoles.implementation.turn && !localRoles.review.turn, 'LOCAL_ROLE_CLEANUP_UNVERIFIED');
  } };
  require(sameRecord(fixture.node, observeOfflineNodeExecutable(manifest.node)), 'LOCAL_HOST_RUNTIME_UNVERIFIED');
  retention.retain('launch', { fixture: true, input: roles.pilot.inputDigest, admission: mediator.admission.digest, node: fixture.node,
    ...(roles.sharedProvider !== undefined && { sharedProvider: roles.sharedProvider }) });
  writeFileSync(join(roles.controlRoot, 'used-' + mediator.admission.digest), authority.reference.digest,
    { flag: 'wx', mode: 0o600, flush: true });
  fixture.opened = true;
  fixture.roles = localRoles;
  fixture.manifest = manifest;
  fixture.binding = authority.reference;
  return createForegroundPorts({ authority, manifest, admission, orderedAllocations, localRoles, observer, issueToken,
    signal, openedAt: Date.now(), ensureActive, retention, fixtureDriver: driver, fixtureSession: session });
}

export async function openLocalForegroundHost(authority, signal, fixtureDriver) {
  const openedAt = Date.now();
  const manifest = foregroundAuthorities.get(authority);
  require(manifest && manifest.expiresAt > Date.now() && signal instanceof AbortSignal && !signal.aborted,
    'LOCAL_ACTIVATION_UNVERIFIED');
  if (foregroundFixtures.has(authority)) return openOfflineForegroundHost(authority, manifest, signal, fixtureDriver);
  require(fixtureDriver === undefined, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  const { roles, input, mediator, credentials } = manifest;
  const { task, runtimes, limits } = input;
  // Only the verified foreground bootstrap may admit credentials or roles.
  requireForegroundCode(runtimes.implementation.source, mediator.admission.digest);
  const uids = [roles.implementation.uid, roles.review.uid];
  require([roles.implementation, roles.review].every(({ expiresAt }) => positive(expiresAt) &&
    expiresAt >= Date.now() + limits.wallMs + limits.cleanupMs), 'LOCAL_ACTIVATION_EXPIRED');
  require(runtimes.implementation.git.path === realpathSync('/usr/bin/git') &&
    sameRecord(runtimes.implementation.python, roles.python) && sameRecord(input.pythonPin, roles.python), 'LOCAL_HOST_RUNTIME_UNVERIFIED');
  for (const pin of [runtimes.implementation.git, runtimes.implementation.gh, roles.python]) {
    protectedPath(pin.path, uids);
    verifyHostFile(pin.path, pin.digest, { executable: true, maxBytes: 128 * 1024 ** 2 });
  }
  const orderedAllocations = foregroundAllocations(manifest);
  const foreground = fixedRead('/bin/ps', ['-p', String(process.pid), '-o', 'pgid=,tpgid=']).split(/\s+/).map(Number);
  require(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY && foreground.length === 2 &&
    positive(foreground[0]) && foreground[0] === foreground[1], 'LOCAL_FOREGROUND_REQUIRED');
  protectedPath(roles.controlRoot, uids);
  const control = lstatSync(roles.controlRoot);
  require(control.isDirectory() && control.uid === process.getuid() && !(control.mode & 0o077), 'LOCAL_HOST_CONTROL_DIRECTORY');
  const readCredential = (pin) => {
    const value = privatePinned(pin, uids, 1024).toString('utf8');
    require(/^[\x21-\x7e]{1,1024}$/.test(value), 'LOCAL_CREDENTIAL_UNVERIFIED');
    return value;
  };
  const observer = readCredential(credentials.observer);
  readCredential(credentials.publication);
  const issueToken = readCredential(credentials.issueWriter);
  require(fields(mediator, 'entry admission admissionSignature enforcement repositoryId gh wallMs cleanupMs') && positive(mediator.repositoryId) &&
    positive(mediator.wallMs) && mediator.wallMs <= 14_000 && positive(mediator.cleanupMs) &&
    mediator.cleanupMs <= limits.cleanupMs &&
    ['/usr/bin/gh', '/usr/local/bin/gh', '/opt/homebrew/bin/gh'].includes(mediator.gh) &&
    realpathSync(mediator.gh) === runtimes.implementation.gh.path,
    'LOCAL_MEDIATOR_HOST_UNVERIFIED');
  const admissionBytes = privatePinned(mediator.admission, uids, 64 * 1024);
  const admissionSignature = privatePinned(mediator.admissionSignature, uids, 4096);
  require(verifySignature('sha256', admissionBytes, readLocalReviewerKey(roles.activation.reviewerKey, uids), admissionSignature),
    'LOCAL_ACTIVATION_SIGNATURE');
  const admission = decodeAppServerRecord(admissionBytes);
  require(admission.schema === 'GF_LOCAL_NATIVE_ADMISSION_V3' && admission.mode === 'bounded-qualification' &&
    admission.publicationWitness === null && admission.issue === task.issue && admission.body === task.body.digest &&
    admission.branch === task.branch && admission.base === task.base && admission.root === runtimes.implementation.cwd &&
    admission.repositoryId === mediator.repositoryId && admission.enforcement === mediator.enforcement.digest &&
    admission.delegation?.inputDigest === roles.pilot.inputDigest && admission.expiresAt > Date.now() + limits.wallMs + limits.cleanupMs,
  'LOCAL_ACTIVATION_UNVERIFIED');
  require(sameRecord(admission.delegation.paths, manifest.taskPlan.requiredPaths) &&
    admission.delegation.maxRepairs === 1 && admission.delegation.maxWorkerTurns === 2, 'LOCAL_DELEGATION_UNVERIFIED');
  if (roles.sharedProvider !== undefined) {
    const { activation, ...binding } = roles;
    require(admission.delegation.activationBinding === digest(binding) &&
      admission.delegation.implementationUid === uids[0] && admission.delegation.reviewUid === uids[1],
    'LOCAL_SHARED_PROVIDER_UNVERIFIED');
  }
  const hostSource = join(runtimes.implementation.source, 'tools/codex/goal-framework');
  require(fileURLToPath(import.meta.url) === join(hostSource, 'adapters/local-pilot-host.mjs'), 'LOCAL_DELEGATION_HOST_UNVERIFIED');
  verifyForegroundHostFiles(runtimes.implementation.source, admission.delegation.hostFiles);
  privatePinned(mediator.enforcement, uids, 64 * 1024);
  protectedPath(mediator.entry.path, uids);
  verifyHostFile(mediator.entry.path, mediator.entry.digest, { maxBytes: 128 * 1024 });
  const ensureActive = () => require(!signal.aborted && Date.now() < Math.min(manifest.expiresAt, admission.expiresAt), 'LOCAL_ACTIVATION_EXPIRED');
  const retention = foregroundRetention(authority, roles.controlRoot, (pin, limit) => privatePinned(pin, uids, limit));
  const { retain } = retention;
  // An activation cannot be relaunched after a crash, uncertain mutation or
  // terminal result. Reusing it would reset the qualification ordinal and
  // in-memory pending-bill window.
  retain('launch', { pid: process.pid, input: roles.pilot.inputDigest, admission: mediator.admission.digest,
    ...(roles.sharedProvider !== undefined && { sharedProvider: roles.sharedProvider }) });
  writeFileSync(join(roles.controlRoot, 'used-' + mediator.admission.digest), authority.reference.digest,
    { flag: 'wx', mode: 0o600, flush: true });
  const localRoles = await openLocalRoles(roles, signal, mediator.admission.digest);
  let nativeHost;
  try {
    const runtime = runtimes.implementation;
    const config = { profile: 'native-local', root: runtime.cwd, source: runtime.source,
      git: runtime.git.path, gitDigest: runtime.git.digest, policy: join(runtime.source, '.codex/hooks/pfm-policy.py'),
      policyDigest: task.parser.digest, gh: mediator.gh, ghDigest: runtime.gh.digest,
      issue: task.issue, issueDigest: task.body.digest, branch: task.branch, head: task.head, base: task.base, prior: null,
      draftReceipt: join(roles.controlRoot, 'draft-' + mediator.admission.digest + '.json'), repositoryId: mediator.repositoryId,
      observerCredential: credentials.observer.path, publicationCredential: credentials.publication.path,
      admission: mediator.admission.path, admissionDigest: mediator.admission.digest, admissionSignature: mediator.admissionSignature.path,
      reviewerKey: roles.activation.reviewerKey.path, reviewerKeyDigest: roles.activation.reviewerKey.digest,
      enforcementFile: mediator.enforcement.path, transport: null, roleRunner: localRoles.implementation.identity, roleChild: null,
      pilotInput: manifest.inputFile.path };
    const bytes = canonicalJson(config);
    const path = join(roles.controlRoot, 'native-' + mediator.admission.digest + '.json');
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
    nativeHost = { profile: 'native-local', root: runtime.cwd, home: roles.controlRoot, python: roles.python,
      wallMs: mediator.wallMs, cleanupMs: mediator.cleanupMs,
      entry: mediator.entry, config: { path, digest: sha256(bytes) } };
  } catch (error) {
    await localRoles.close(AbortSignal.timeout(limits.cleanupMs));
    throw error;
  }

  return createForegroundPorts({ authority, manifest, admission, orderedAllocations, localRoles, nativeHost,
    observer, issueToken, signal, openedAt, ensureActive, retention });
}

function createForegroundPorts({ authority, manifest, admission, orderedAllocations, localRoles, nativeHost,
  observer, issueToken, signal, openedAt, ensureActive, retention, fixtureDriver, fixtureSession }) {
  const { roles, input, mediator, credentials, allocations } = manifest;
  const { task, runtimes, limits, ledger } = input;
  const uids = [roles.implementation.uid, roles.review.uid];
  const { retain, known, knownValue } = retention;
  const fixture = offlineBillingSessions.get(fixtureSession);
  let fixtureCheckpoint, fixturePublication, fixtureRepair, readFixtureReceipt;
  const fixtureWitnesses = new Map();
  const verifyFixtureTurn = (role, repairs) => {
    const read = (name) => {
      const path = join(fixture.root, name);
      require(realpathSync(path) === path && lstatSync(path).size <= 64 * 1024, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      return decodeAppServerRecord(readFileSync(path));
    };
    require(readFileSync(join(fixture.root, 'mode'), 'utf8') === 'supervised-pilot', 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
    if (role === 'review') {
      const config = read('composed-review.json');
      require(fields(config, 'repair path') && config.repair === repairs && typeof config.path === 'string', 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      return;
    }
    const config = read('composed-worker.json');
    const selected = config.offline;
    require(fields(config, 'path remote body repair session policy entry offline') &&
      admission.delegation.paths.includes(config.path) && config.remote === mediator.remote && config.repair === repairs &&
      config.session === 'fixture-thread-' + repairs && config.policy === join(runtimes.implementation.cwd, '.codex/hooks/pfm-policy.py') &&
      config.entry === join(runtimes.implementation.cwd, '.codex/hooks/pfm-hook-entry.py') &&
      config.body.startsWith(fixture.root + '/') && realpathSync(config.body) === config.body &&
      lstatSync(config.body).size <= 256 * 1024 && sha256(readFileSync(config.body)) === saved.evidence.digest &&
      fields(selected, 'fixture adapter entry python fixtureAdmission fixtureSignature fixturePublicKey fixtureRepair') &&
      selected.fixture === fileURLToPath(new URL('../../../../test/fixtures/goalFramework/exec/mediated.mjs', import.meta.url)) &&
      selected.adapter === fileURLToPath(import.meta.url) && selected.entry === fileURLToPath(new URL('../mutation-mediator.py', import.meta.url)) &&
      selected.python === realpathSync('/usr/bin/python3') && sameRecord(selected.fixtureAdmission, mediator.admission) &&
      sameRecord(selected.fixtureSignature, mediator.admissionSignature) && sameRecord(selected.fixturePublicKey, roles.activation.reviewerKey) &&
      sameRecord(selected.fixtureRepair, repairs ? fixtureRepair.pin : null), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
  };

  const starts = new Map(), terminals = new Map(), permitted = new Map();
  const staticAttestations = manifest.attestations;
  const checkAllocation = (run) => {
    const allowed = permitted.get(run.reservation.id);
    if (!allowed) return false;
    const reservation = { ...run.reservation };
    const approved = allowed.allocation.reservation;
    if (!Array.isArray(reservation.references) || reservation.references.length !== approved.references.length + 1 ||
      !sameRecord(reservation.references.slice(0, -1), approved.references) || !reservation.references.at(-1).id.startsWith('gf-subject-')) return false;
    reservation.references = approved.references;
    reservation.carries = approved.carries;
    const allocation = allowed.allocation;
    return sameRecord(reservation, approved) && ['operation', 'attempt', 'pilot', 'host', 'parent', 'fence', 'goal_key']
      .every((key) => sameRecord(run[key], allocation[key]));
  };
  let preparation = null, prepared = null, saved = null, currentOutcome = null, reviewEvidence = null, recommendationEvidence = null, closure = null;
  const fixedTask = (value) => value.issue === task.issue && value.branch === task.branch && value.base === task.base &&
    value.lineage === task.lineage && sameRecord(value.goal, task.goal) &&
    [task.revision, task.revision + 1].includes(value.revision);
  const stoppedRoles = () => [localRoles.implementation, localRoles.review].every((role) => !role.turn && role.observeRunner().length === 1);
  const host = {
    ...(fixture ? { offlineBilling: fixtureSession, workerGitHubToken: () => 'fixture-credential' } : { localRoles }),
    foreground: () => authority.reference,
    readCredential: () => observer,
    publicationCredentialDigest: () => credentials.publication.digest,
    lineageAllocations: () => structuredClone(orderedAllocations),
    nativeMediator({ task: selected, runtime, roleRunner }) {
      ensureActive();
      require(!fixture && fixedTask(selected) && selected.mode === 'new' && selected.body.digest === task.body.digest &&
        sameRecord(runtime, runtimes.implementation) && sameRecord(roleRunner, localRoles.implementation.identity),
      'LOCAL_MEDIATOR_HOST_UNVERIFIED');
      return structuredClone(nativeHost);
    },
    allocation({ role, subject, repairs, wallMs }) {
      ensureActive();
      require(['implementation', 'review'].includes(role) && [0, 1].includes(repairs) && subject.issue === task.issue &&
        subject.revision === task.revision + repairs && wallMs === (role === 'implementation' ? limits.workerMs : limits.reviewMs),
      'LOCAL_ALLOCATION_UNVERIFIED');
      const matches = allocations.filter((entry) => entry.role === role && entry.ordinal === repairs);
      require(matches.length === 1 && !permitted.has(matches[0].allocation.reservation.id), 'LOCAL_ALLOCATION_UNVERIFIED');
      const selected = matches[0];
      require(selected.allocation.reservation.max_admitted_model_calls === 1 &&
        selected.allocation.reservation.max_admitted_continuations === 0 && selected.allocation.pilot === true &&
        selected.allocation.reservation.task_revision === subject.revision && selected.allocation.reservation.task_issue === task.issue,
      'LOCAL_ALLOCATION_UNVERIFIED');
      permitted.set(selected.allocation.reservation.id, selected);
      if (fixture) {
        fixtureDriver.prepareTurn({ role, subject: structuredClone(subject), repairs,
          repair: fixtureRepair?.saved ? structuredClone(fixtureRepair.pin) : null });
        verifyFixtureTurn(role, repairs);
      }
      return structuredClone({ allocation: selected.allocation, approval: selected.approval });
    },
    preparationState({ stage, subject, child }) {
      require(fixedTask(subject.task) && sameRecord(subject.runtime, runtimes.implementation), 'LOCAL_PREPARATION_UNVERIFIED');
      if (stage === 'armed') {
        ensureActive();
        require(!preparation && stoppedRoles(), 'LOCAL_PREPARATION_UNVERIFIED');
        preparation = { subject: digest(subject), baseline: fixture ? [] : processInventory().filter(({ uid }) => uid === process.getuid()), pid: null };
      } else if (stage === 'started') {
        require(preparation?.subject === digest(subject) && preparation.pid === null, 'LOCAL_PREPARATION_UNVERIFIED');
        if (fixture) require(positive(child.pid), 'LOCAL_PREPARATION_UNVERIFIED');
        else {
          const entry = processInventory().find(({ pid }) => pid === child.pid);
          require(entry?.parent === process.pid && entry.uid === process.getuid() && entry.group === entry.pid &&
            entry.executable === subject.runtime.python.path, 'LOCAL_PREPARATION_UNVERIFIED');
        }
        preparation.pid = child.pid;
      } else {
        require(stage === 'drained' && preparation?.subject === digest(subject) && preparation.pid === child.pid &&
          child.reaped && stoppedRoles(), 'LOCAL_PREPARATION_UNVERIFIED');
        const baseline = preparation.baseline;
        require(fixture || processInventory().filter(({ uid }) => uid === process.getuid()).every((row) =>
          baseline.some((prior) => sameRecord(prior, row)) || row.parent === process.pid && ['/bin/ps', 'ps'].includes(row.executable)),
        'LOCAL_PREPARATION_RESIDUAL_PROCESS');
        preparation = null;
      }
      return retain('preparation', { stage, subject, child });
    },
    prepared({ task: selected, runtime, report, preparation: reference }) {
      require(!preparation && stoppedRoles() && fixedTask(selected) && sameRecord(runtime, runtimes.implementation) &&
        report.status === 'PREPARED' && report.launch === 'PREPARE_ONLY' && report.worktree === runtime.cwd &&
        report.head === selected.head && report.body_sha256 === selected.body.digest && reference.digest === digest(report),
      'LOCAL_PREPARATION_UNVERIFIED');
      prepared = { task: structuredClone(selected), reference, evidence: retain('prepared', { task: selected, runtime, report, reference }) };
    },
    start({ binding, pid, thread, session }) {
      ensureActive();
      const role = localRoles[binding.role];
      const processBinding = role.processBinding;
      require(permitted.has(binding.reservationId) && !starts.has(binding.reservationId) &&
        processBinding.roleChild.pid === pid && role.observeRunner().some((row) => sameRecord(row, processBinding.roleChild)) &&
        typeof thread === 'string' && thread.length > 0, 'LOCAL_START_UNVERIFIED');
      const actual = Object.fromEntries(['model', 'reasoning', 'surface', 'runtime'].map((name) => [name, binding.runtime.profile[name]]));
      const proof = { nativeRunId: 'local-' + digest({ processBinding, thread, session: session ?? null, reservation: binding.reservationId }),
        actual, evidence: retain('start', { binding, processBinding, thread, session: session ?? null }) };
      starts.set(binding.reservationId, { proof, binding: digest(binding), role: binding.role, pid, thread, session: session ?? thread, generation: role.generation });
      return proof;
    },
    reconcile({ binding, facts, start }) {
      const observed = starts.get(binding.reservationId);
      const role = localRoles[binding.role];
      if (fixture && role.turn && role.processBinding.roleChild.pid === facts.pid && facts.reaped) {
        role.turn = null;
        role.lastExit = { code: facts.code };
      }
      require(observed && observed.binding === digest(binding) && sameRecord(observed.proof, start) &&
        role.generation === observed.generation && facts.pid === observed.pid && facts.thread === observed.session &&
        facts.reaped && !role.turn && role.observeRunner().length === 1 && role.lastExit?.code === 0 &&
        facts.code === 0 && !facts.eventIssue && facts.terminal === 'turn.completed' &&
        (fixture || binding.role === 'review' || typeof facts.turn === 'string') &&
        !terminals.has(binding.reservationId), 'LOCAL_TERMINAL_UNVERIFIED');
      let turn = facts.turn;
      if (fixture && binding.role === 'implementation') {
        const { receipt } = readFixtureReceipt();
        require(receipt.SESSION_ID === facts.thread && receipt.TASK_ISSUE.sha256 === binding.identity.body.digest &&
          typeof receipt.TURN_ID === 'string' && (!turn || turn === receipt.TURN_ID), 'LOCAL_TERMINAL_UNVERIFIED');
        turn = receipt.TURN_ID;
      }
      const terminal = { nativeRunId: start.nativeRunId, turn: turn ?? 'local-turn-' + digest({ run: start.nativeRunId, thread: facts.thread }), outcome: 'completed',
        evidence: retain('terminal', { binding, facts, start }) };
      terminals.set(binding.reservationId, terminal);
      return { terminal, settlement: null };
    },
    async close(cleanup) {
      await localRoles.close(cleanup);
      require(preparation === null, 'LOCAL_PREPARATION_CLEANUP_UNVERIFIED');
    },
    recordResult(result, cleanup) {
      return retain('result', { status: result.status, reason: result.reason ?? null, phase: result.phase ?? null,
        elapsedMs: Math.max(0, Date.now() - openedAt), foregroundLaunches: 1, workerStarts: [...starts.values()]
          .filter(({ role }) => role === 'implementation').length,
        reviewerStarts: [...starts.values()].filter(({ role }) => role === 'review').length,
        verifiedTerminals: terminals.size, interrupted: signal.aborted, cleanup, costs: result.costs ?? null,
        candidate: result.candidate?.receipt ?? null, ordinary: result.ordinary ?? null,
        disposition: result.disposition ?? null, lastTurn: result.lastTurn ?? null, issueSave: result.issueSave ?? null });
    },
  };
  if (fixture) {
    readFixtureReceipt = (expected) => {
      const directory = join(runtimes.implementation.cwd, '.codex/runtime');
      const pointerPath = join(directory, 'latest-task.json');
      require(realpathSync(pointerPath) === pointerPath && lstatSync(pointerPath).size <= 2048, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      const pointer = decodeAppServerRecord(readFileSync(pointerPath));
      require(fields(pointer, 'path sha256') && /^[A-Za-z0-9_.-]+\.json$/.test(pointer.path) &&
        /^[a-f0-9]{64}$/.test(pointer.sha256) && (expected === undefined || pointer.sha256 === expected),
        'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      const path = join(directory, pointer.path);
      verifyHostFile(path, pointer.sha256, { maxBytes: 512 * 1024 });
      const raw = readFileSync(path);
      require(sha256(raw) === pointer.sha256, 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      const receipt = decodeAppServerRecord(raw);
      require(receipt.ACTIVE === false && receipt.PREPARED === false && receipt.STOP_DISPOSITION === 'published' &&
        receipt.WORKTREE === runtimes.implementation.cwd && receipt.TARGET_BRANCH === task.branch &&
        receipt.MEDIATOR?.phase === 'finish' && receipt.MEDIATOR.pending === null &&
        sameRecord(receipt.MEDIATOR.calls.map(({ tool }) => tool), ['patch', 'stage', 'commit', 'push', 'create_draft_pr', 'finish']),
      'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      return { receipt, pointer };
    };
    const remoteHead = (branch) => {
      const got = spawnSync(runtimes.implementation.git.path, ['--no-optional-locks', '--git-dir=' + mediator.remote,
        'rev-parse', 'refs/heads/' + branch], { env: { ...hostEnvironment, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: 'file' }, encoding: 'utf8', timeout: 2000, maxBuffer: 1024 });
      require(got.status === 0 && /^[a-f0-9]{40}$/.test(got.stdout.trim()), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
      return got.stdout.trim();
    };
    Object.assign(host, {
      fixtureProcessStart({ binding, pid }) {
        const role = localRoles[binding.role];
        require(role && !role.turn && permitted.has(binding.reservationId) && positive(pid), 'LOCAL_START_UNVERIFIED');
        verifyFixtureTurn(binding.role, binding.identity.revision - task.revision);
        role.generation++;
        role.turn = { reservation: binding.reservationId };
        role.processBinding = { roleRunner: role.identity, roleChild: { fixture: true, role: binding.role, pid, generation: role.generation } };
      },
      writerAdmission(target) {
        ensureActive();
        require(fixedTask(target.task) && sameRecord(target.runtime, runtimes.implementation), 'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
        verifyFixtureTurn('implementation', target.task.revision - task.revision);
        const binding = digest(target);
        if (!fixtureWitnesses.has(binding)) {
          const witness = { binding, effectiveHooks: task.parser.digest, expiresAt: manifest.expiresAt,
            evidence: retain('fixture-writer', { binding, admission: mediator.admission.digest }), firstWrite: 'tool_event_bound_to_active_receipt',
            missingHook: 'blocked_before_effect', timeoutOrError: 'blocked_before_effect', rejectedWrite: 'blocked_before_effect',
            publication: 'pre_effect_no_prompt', publicationEvidence: retain('fixture-publication-policy', { binding, admission: mediator.admission.digest }) };
          fixtureWitnesses.set(binding, witness);
        }
        return structuredClone(fixtureWitnesses.get(binding));
      },
      checkpoint({ binding, observation, proof, closure: closed }) {
        const { receipt } = readFixtureReceipt(closed.receipt);
        const head = remoteHead(task.branch);
        require(receipt.CLOSED_HEAD === closed.head && receipt.TASK_ISSUE.sha256 === binding.identity.body.digest &&
          receipt.TURN_ID === proof.turn && receipt.SESSION_ID === binding.thread && head === closed.head && remoteHead('main') === task.base,
        'LOCAL_OFFLINE_FIXTURE_UNVERIFIED');
        fixtureCheckpoint = { disposition: closed.disposition, head, receipt: closed.receipt, firstWrite: closed.firstWrite,
          remoteHead: head, evidence: retain('fixture-checkpoint', { closed, observation, proof }) };
        return structuredClone(fixtureCheckpoint);
      },
      publication({ task: selected, checkpoint }) {
        readFixtureReceipt(checkpoint.receipt);
        require(fixedTask(selected) && fixtureCheckpoint?.head === checkpoint.head && fixtureCheckpoint.receipt === checkpoint.receipt &&
          sameRecord(fixtureCheckpoint.evidence, checkpoint.evidence) && remoteHead(task.branch) === checkpoint.head,
        'LOCAL_PUBLICATION_UNVERIFIED');
        const bytes = readFileSync(mediator.draftReceipt);
        const draft = decodeAppServerRecord(bytes);
        require(draft.repository === repository && draft.base === 'main' && draft.head === task.branch && draft.draft === true && positive(draft.number),
          'LOCAL_PUBLICATION_UNVERIFIED');
        fixturePublication = { pr: draft.number, evidence: retain('fixture-draft', { draft: sha256(bytes), checkpoint }) };
        fixtureDriver.publication({ checkpoint: structuredClone(checkpoint), publication: structuredClone(fixturePublication) });
        return structuredClone(fixturePublication);
      },
      prepareFixtureRepair({ candidate, priorTurn, item, recommendation, retained, proposal, desired }) {
        require(!fixtureRepair && stoppedRoles() && closure?.disposition.status === 'REPAIR_REVIEWED' &&
          sameRecord(verifyLocalIndependentReview(fixtureSession, { item, recommendation, ref: retained.independent }), retained.independent) &&
          sameRecord(closure.amendmentInput.ciRepair.criteria, recommendation.outcome.proposal.criteria) &&
          proposal.expected === task.body.digest && sha256(desired) === proposal.desired && sameRecord(proposal.paths, admission.delegation.paths) &&
          priorTurn.outcome.receipt === candidate.receipt && candidate.head === currentOutcome.candidate.head, 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
        const { pointer } = readFixtureReceipt(candidate.receipt);
        const path = join(roles.controlRoot, 'one-use-repair.json');
        const bytes = canonicalJson({ schema: 'GF_OFFLINE_COMPOSED_REPAIR_V1', original: mediator.admission.digest,
          ordinal: 1, prior: pointer.sha256, receiptPath: pointer.path, head: candidate.head, body: proposal.desired,
          review: retained.independent.digest });
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
        fixtureRepair = { pin: { path, digest: sha256(bytes) }, proposal: proposal.id, desired: proposal.desired, saved: false };
      },
      savedFixtureRepair(issue) {
        require(fixtureRepair && !fixtureRepair.saved && issue.number === task.issue && issue.evidence.digest === fixtureRepair.desired &&
          sha256(issue.body) === fixtureRepair.desired, 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
        fixtureRepair.saved = true;
      },
    });
  }
  const observedBodies = new Map();
  const outcomes = [];
  let issueWrite = null, observedGoal = null;
  const currentIdentity = (identity) => identity?.repository === repository && identity.issue === task.issue &&
    identity.branch === task.branch && sameRecord(identity.goal, task.goal) &&
    ((identity.revision === task.revision && identity.body === task.body.digest) ||
      (identity.revision === task.revision + 1 && identity.body === issueWrite?.desired)) &&
    identity.head === currentOutcome?.candidate.head;
  const snapshot = (revision) => {
    require(currentOutcome && stoppedRoles() && saved, 'LOCAL_SNAPSHOT_UNVERIFIED');
    const now = Date.now();
    return { now, main: { sha: task.base, evidence: currentOutcome.refs }, observations: [], reviews: [],
      retained: [], previous: null, usage: null,
      capacity: { at: now, readers: 0, writers: [], outcomes: [], evidence: retain('capacity', { now, roles: uids,
        candidate: currentOutcome.candidate.receipt }) },
      issues: [{ at: now, issue: saved, revision, goal: task.goal, pr: null, routes: [],
        branchRef: { branch: task.branch, base: task.base, candidate: currentOutcome.candidate.head, evidence: currentOutcome.refs },
        checkpoint: null, plan: structuredClone(manifest.taskPlan) }] };
  };
  Object.assign(host, {
    // Only the supervisor's pinned, successful provider observations reach
    // this port. It accepts an issue body or exact candidate/CI subject and
    // never accepts worker/reviewer supplied authority records.
    observePilot({ stage, issue, candidate, observation, publisher, pull, parsed }) {
      ensureActive();
      if (stage === 'goal') {
        require(issue.number === task.goal.issue && issue.state === 'open' && !issue.pull_request &&
          issue.repository_url === 'https://api.github.com/repos/' + repository && typeof issue.body === 'string' &&
          Buffer.byteLength(issue.body) <= 256 * 1024 && sha256(issue.body) === manifest.goalBodyDigest, 'LOCAL_GOAL_CHANGED');
        observedGoal = retain('goal', { number: issue.number, body: manifest.goalBodyDigest, control: task.goal.control });
      } else if (stage === 'saved') {
        require(issue.number === task.issue && issue.state === 'open' && issue.evidence.digest === sha256(issue.body) &&
          [task.body.digest, issueWrite?.desired].includes(issue.evidence.digest), 'LOCAL_ISSUE_UNVERIFIED');
        saved = structuredClone(issue);
        observedBodies.set(issue.evidence.digest, saved.evidence);
      } else if (stage === 'parsed') {
        require(saved && parsed.issueBodyDigest === saved.evidence.digest && parsed.branch === task.branch &&
          sameRecord(parsed.allowedPaths, admission.delegation.paths) && parsed.taskKind === admission.delegation.taskKind &&
          parsed.dependencyPolicy === admission.delegation.dependencyPolicy, 'LOCAL_ISSUE_UNVERIFIED');
        const plan = manifest.scope.plan;
        const alignment = planAlignedTask(plan.alignment.goal, plan.alignment.approval, plan.alignment.task, {
          now: new Date().toISOString(), verify: host.verify, consumedNonces: new Set(),
        });
        require(alignment.disposition === 'aligned' && alignment.sizing !== 'reuse' && plan.alignment.goal.uat_policy === 'not_required' &&
          plan.alignment.goal.goal_issue === task.goal.issue && plan.alignment.task.goal_control_digest === task.goal.control &&
          manifest.taskPlan.approved.goal === task.goal.issue && manifest.taskPlan.approved.revision === task.goal.revision &&
          manifest.taskPlan.approved.control === task.goal.control, 'LOCAL_SCOPE_AUTHORITY_UNVERIFIED');
        validateScopeCensus(plan.census, { v3: parsed, requirements: plan.routes.map(({ entry, alternative }) => ({ entry, alternative })),
          implementer: runtimes.implementation.principal, verify: host.verify });
      } else if (stage === 'publication') {
        require((fixture ? fixtureCheckpoint?.head === candidate.head && fixtureCheckpoint.receipt === candidate.receipt &&
          sameRecord(fixturePublication?.evidence, candidate.publication) : candidate.nativeRefs?.repositoryId === mediator.repositoryId &&
          candidate.nativeRefs.main === task.base && candidate.nativeRefs.feature === candidate.head) &&
          pull.base.repo.id === mediator.repositoryId && pull.head.sha === candidate.head && pull.base.sha === task.base &&
          pull.number === candidate.pr && pull.draft === true && pull.head.ref === task.branch && stoppedRoles(), 'LOCAL_PUBLICATION_UNVERIFIED');
        if (!currentOutcome || currentOutcome.candidate.head !== candidate.head) {
          require(outcomes.length < 2, 'LOCAL_PUBLICATION_UNVERIFIED');
          currentOutcome = { candidate: structuredClone(candidate), refs: retain('publication', { candidate, pull }) };
          outcomes.push(currentOutcome);
          reviewEvidence = recommendationEvidence = closure = null;
        }
      } else {
        require(stage === 'ci' && currentOutcome && sameRecord(candidate, currentOutcome.candidate) &&
          observation.head === candidate.head && observation.base === task.base && observation.pr === candidate.pr && positive(publisher),
        'LOCAL_CI_UNVERIFIED');
        currentOutcome.observationDigest = validateObservation(observation);
        currentOutcome.observation = structuredClone(observation);
        currentOutcome.publisher = publisher;
        currentOutcome.ci = retain('ci', { observation, publisher, candidate: candidate.publication });
      }
    },
    reviewContext({ task: selected, candidate, observation, publisher }) {
      require(fixedTask(selected) && currentOutcome && sameRecord(candidate, currentOutcome.candidate) &&
        sameRecord(observation, currentOutcome.observation) && publisher === currentOutcome.publisher && stoppedRoles(), 'LOCAL_REVIEW_CONTEXT_UNVERIFIED');
      const state = snapshot(selected.revision);
      const rolesProof = retain('review-roles', { implementation: localRoles.implementation.identity, review: localRoles.review.identity,
        subject: currentOutcome.ci, capacity: state.capacity.evidence });
      const context = { snapshot: state, association: currentOutcome.ci,
        roles: { reviewer: { id: runtimes.review.principal, evidence: rolesProof },
          implementer: { id: runtimes.implementation.principal, evidence: rolesProof }, active: false, evidence: rolesProof },
        window: { intents: [], evidence: retain('review-window', { current: currentOutcome.ci, previous: outcomes.slice(0, -1).map(({ ci }) => ci) }) } };
      currentOutcome.context = context;
      return structuredClone(context);
    },
    retainReview(value) {
      require(currentOutcome && value.subject.head === currentOutcome.candidate.head && value.subject.pr === currentOutcome.candidate.pr &&
        value.subject.run === currentOutcome.observation.run_id && value.subject.attempt === currentOutcome.observation.attempt &&
        value.subject.observation.id === currentOutcome.observation.id && value.subject.observation.digest === currentOutcome.observationDigest,
      'LOCAL_REVIEW_EVIDENCE_UNVERIFIED');
      if (value.stage === 'evidence') require(value.references.observation.digest === sha256(value.observationBytes) &&
        value.references.companion.digest === sha256(value.companionBytes) &&
        sameRecord(value.attachment.observation, currentOutcome.observation) && value.publisher.id === currentOutcome.publisher,
      'LOCAL_REVIEW_EVIDENCE_UNVERIFIED');
      const reference = retain('review-' + value.stage, value);
      if (value.stage === 'evidence') reviewEvidence = { value: structuredClone(value), reference };
      else {
        require(value.stage === 'recommendation' && sameRecord(value.retention, reviewEvidence.reference), 'LOCAL_REVIEW_EVIDENCE_UNVERIFIED');
        recommendationEvidence = { value: structuredClone(value), reference };
      }
      return reference;
    },
    reviewMaterial({ item, retention }) {
      require(reviewEvidence && sameRecord(retention, reviewEvidence.reference) && known(retention),
      'LOCAL_REVIEW_EVIDENCE_UNVERIFIED');
      const retained = reviewEvidence.value;
      const companion = JSON.parse(retained.companionBytes);
      const { body, parser, ...subject } = item.subject;
      require(sameRecord(subject, retained.subject) && body === saved.evidence.digest &&
        sameRecord(parser, task.parser) && sameRecord(item.reviewer, currentOutcome.context.roles.reviewer) &&
        sameRecord(item.evidence.files['review-evidence.json'], retained.references.companion) &&
        sameRecord(item.evidence.files['observation.json'], retained.references.observation) &&
        item.evidence.publisher.run === currentOutcome.publisher && item.evidence.publisher.preparation === retained.preparation &&
        item.ci.disposition === currentOutcome.observation.classification && item.ci.conclusion === currentOutcome.observation.source.conclusion &&
        item.ci.evidenceStatus === companion.status && item.unresolved.companionPartial === (companion.status === 'PARTIAL') &&
        item.ci.integration === (companion.integration?.sha ?? null) && stoppedRoles(), 'LOCAL_REVIEW_EVIDENCE_UNVERIFIED');
      const material = { subject: item.key, approvedTask: saved.body, candidateRoot: runtimes.implementation.cwd,
        observation: currentOutcome.observation, companion,
        scope: manifest.scope.plan.census, retention };
      canonicalJson(material, 192 * 1024);
      currentOutcome.reviewItemDigest = digest(item);
      currentOutcome.reviewMaterial = material;
      return structuredClone(material);
    },
    disposition({ item, recommendation, retained, repairs }) {
      require(stoppedRoles() && reviewEvidence && recommendationEvidence &&
        sameRecord(recommendationEvidence.value.recommendation, recommendation) && sameRecord(reviewEvidence.reference, retained.retention) &&
        sameRecord(recommendationEvidence.reference, retained.recommendation) &&
        sameRecord(verifyLocalIndependentReview(fixtureSession ?? localRoles, { item, recommendation, ref: retained.independent }), retained.independent),
      'LOCAL_REVIEW_PROVENANCE_UNVERIFIED');
      const review = recommendation.outcome.closure;
      if (!['ACCEPTED', 'REPAIR_REVIEWED', 'DECISION_NEEDED'].includes(review.status)) return null;
      if (review.status === 'ACCEPTED' && (!reviewComplete(review.gates) || item.ci.disposition !== 'CI_REVIEW_CANDIDATE')) return null;
      if (['ACCEPTED', 'REPAIR_REVIEWED'].includes(review.status)) {
        const companion = JSON.parse(reviewEvidence.value.companionBytes);
        if (companion.status !== 'PREPARED' || !companion.integration?.sha || companion.integration.sha !== item.ci.integration ||
          !companion.selection || review.gates.integration_sha?.status !== 'ACCEPTED') return null;
        for (const [gate, workflow] of [['plan', 'goal-framework-plan.yml'], ['traceability', 'issue-milestone-traceability.yml']]) {
          const observed = companion.related[workflow];
          const supplied = review.gates[gate];
          if (observed?.status !== 'COMPLETED' || !supplied ||
            supplied.status === 'ACCEPTED' && observed.conclusion !== 'success' ||
            supplied.status === 'NOT_APPLICABLE' && !['skipped', 'neutral'].includes(observed.conclusion)) return null;
        }
        if (manifest.scope.plan.alignment.goal.uat_policy === 'required') return null;
      }
      const subject = item.subject;
      const disposition = { issue: subject.issue, pr: subject.pr, head: subject.head, base: subject.base, run: subject.run,
        attempt: subject.attempt, observation: subject.observation.digest, status: review.status, evidence: retained.independent,
        gates: review.status === 'ACCEPTED' ? review.gates : null };
      closure = { disposition };
      if (review.status === 'REPAIR_REVIEWED') {
        if (repairs !== 0 || item.ci.disposition !== 'REVIEW_FAILURE' ||
          !recommendation.outcome.proposal.paths.every((path) => admission.delegation.paths.some((pattern) => covers(pattern, path)))) return null;
        // The independently signed baseline inventory is reused only within
        // the original task grant. Actual head, stopped receipt and reviewed
        // criteria are supplied by the completed worker/reviewer pair below.
        closure = buildLocalRepairClosure({ manifest, task, currentOutcome, saved, subject, retained, review,
          recommendation, disposition, retain, runtime: runtimes.implementation, fixture });
      }
      currentOutcome.closure = { item, recommendation, retained, closure };
      return structuredClone(closure);
    },
    issueWriter({ fixed, subject, proposal, desired }) {
      ensureActive();
      const repair = localRepairCapabilities.get(localRoles);
      require(!issueWrite && closure?.disposition.status === 'REPAIR_REVIEWED' && fixed.issue === task.issue &&
        subject.head === currentOutcome.candidate.head && subject.run === currentOutcome.observation.run_id && stoppedRoles() &&
        (fixture ? fixtureRepair && !fixtureRepair.saved && fixtureRepair.proposal === proposal && fixtureRepair.desired === desired :
          repair?.prospective === true && repair.record.amendment.id === proposal && repair.record.amendment.body === desired &&
          repair.record.expiresAt > Date.now()), 'LOCAL_ISSUE_WRITER_UNVERIFIED');
      issueWrite = { proposal, desired };
      return { principal: credentials.principal, token: issueToken, evidence: retain('issue-writer', { fixed, subject, proposal, desired }) };
    },
    snapshot({ stage, task: selected, candidate, disposition, correction }) {
      require(fixedTask(selected) && sameRecord(candidate, currentOutcome.candidate) && sameRecord(disposition, closure?.disposition),
        'LOCAL_SNAPSHOT_UNVERIFIED');
      const value = snapshot(selected.revision + Number(stage === 'repair'));
      if (stage === 'repair') {
        require(correction && closure.amendmentInput && saved.evidence.digest === issueWrite?.desired, 'LOCAL_REPAIR_ADMISSION_UNVERIFIED');
        const row = value.issues[0];
        row.checkpoint = structuredClone(closure.amendmentInput.checkpoint);
        row.plan.repair = { root: correction.proposal.root, sameRootRepairs: correction.proposal.count,
          failure: correction.proposal.ci.failure, closure: disposition.evidence };
        currentOutcome.correction = correction;
      }
      currentOutcome.snapshot = value;
      return structuredClone(value);
    },
  });
  host.verify = (boundary, value) => {
    try {
      const now = Date.now();
      const run = value.run ?? value;
      const state = currentOutcome?.snapshot ?? currentOutcome?.context?.snapshot;
      const subject = currentOutcome?.closure?.item.subject;
      const reviewed = currentOutcome?.closure;
      const amendment = closure?.amendmentInput;
      const checkpoint = amendment?.checkpoint;
      const context = checkpoint?.context;
      const currentBody = (body) => observedBodies.has(body);
      switch (boundary) {
        case 'supervised_pilot_activation': {
          const { repository: selectedRepository, foreground, ...selected } = value;
          return selectedRepository === repository && sameRecord(foreground, authority.reference) && sameRecord(selected, input);
        }
        case 'supervised_pilot_live_adapters':
          return value.fixed.issue === task.issue && value.fixed.branch === task.branch && value.fixed.base === task.base &&
            value.fixed.lineage === task.lineage && sameRecord(value.fixed.goal, task.goal) && sameRecord(value.workflows, input.workflows) && sameRecord(value.foreground, authority.reference);
        case 'supervised_pilot_initial_task':
          return sameRecord(value.task, task) && sameRecord(value.saved, saved) && value.v3.issueBodyDigest === task.body.digest;
        case 'supervised_exec_foreground':
          return sameRecord(value.foreground, authority.reference) && [runtimes.implementation.principal, runtimes.review.principal].includes(value.principal);
        case 'supervised_exec_runtime':
          return sameRecord(value.runtime, runtimes[value.role]) && sameRecord(value.foreground, authority.reference) && localRoles[value.role].observeRunner().length >= 1;
        case 'supervised_exec_prepare_only':
          return fixedTask(value.task) && sameRecord(value.runtime, runtimes.implementation) && value.preflightMs === limits.prepareMs && value.cleanupMs === limits.cleanupMs;
        case 'supervised_exec_preparation_process':
          return knownValue('preparation', value.evidence, { stage: value.stage, subject: value.subject, child: value.child }) &&
            fixedTask(value.subject.task) && sameRecord(value.subject.runtime, runtimes.implementation);
        case 'supervised_exec_preparation':
        case 'supervised_exec_final_prepared':
          return prepared && fixedTask(value.task) && currentBody(value.task.body.digest) && sameRecord(value.runtime, runtimes.implementation) &&
            sameRecord(value.task, { ...prepared.task, preparation: prepared.reference }) && known(prepared.evidence) && !preparation;
        case 'supervised_exec_restart':
          return fixedTask(value.task) && value.task.mode === 'resume' && value.task.body.digest === issueWrite?.desired && value.task.receipt === currentOutcome?.candidate.receipt;
        case 'supervised_exec_writer_admission':
        case 'supervised_exec_publication_enforcement': {
          if (!fixture) return false;
          const { witness, publicationEvidence, ...target } = value;
          const retained = fixtureWitnesses.get(digest(target));
          if (!retained) return false;
          const { publicationEvidence: proof, ...expected } = retained;
          return sameRecord(witness, expected) && known(expected.evidence) &&
            (boundary === 'supervised_exec_writer_admission' || sameRecord(publicationEvidence, proof) && known(proof));
        }
        case 'private_resource_ledger':
          if (!fixture) protectedPath(value.directory, uids);
          return lstatSync(value.directory).uid === process.getuid() && !(lstatSync(value.directory).mode & 0o077) &&
            !value.initialize && value.directory === ledger.directory && value.ledgerId === ledger.ledgerId &&
            sameRecord(value.policy, { headroom_percent: 20, ...ledger.policy }) && sameRecord(value.registry, ledger.registry);
        case 'resource_clock':
          return verifyLocalResourceClock(value, now);
        case 'verified_resource_profile':
          return orderedAllocations.some(({ reservation, operation }) => reservation.id === value.reservation &&
            operation === value.operation && reservation.runtime_profile_ref.digest === digest(value.profile) && reservation.risk === value.risk) &&
            ledger.registry.profiles.some((entry) => sameRecord(entry, value.profile));
        case 'resource_reservation_authority':
        case 'resource_mode':
          return checkAllocation(run);
        case 'resource_pilot_lineage_plan':
          return value.ledgerId === ledger.ledgerId && stoppedRoles() && sameRecord(value.allocations, orderedAllocations);
        case 'foreground_capacity':
          return positive(value.now) && value.now <= now && stoppedRoles() && [...permitted.values()].some(({ allocation }) => sameRecord(allocation.host, value.host));
        case 'supervised_exec_pilot_approval': {
          const approved = permitted.get(value.allocation.reservation.id);
          return approved && sameRecord(value.allocation, approved.allocation) && sameRecord(value.approval, approved.approval) &&
            sameRecord(value.runtime, runtimes[value.role]) && value.identity.issue === task.issue && value.identity.lineage === task.lineage;
        }
        case 'supervised_exec_start':
          return sameRecord(starts.get(value.binding.reservationId)?.proof, value.proof) && known(value.proof.evidence);
        case 'resource_start_ack': {
          const proof = starts.get(value.data.reservation_id)?.proof;
          return proof && proof.nativeRunId === value.data.native_run_id && sameRecord(proof.actual, value.data.actual) && sameRecord(proof.evidence, value.data.evidence);
        }
        case 'supervised_exec_terminal':
          return sameRecord(terminals.get(value.binding.reservationId), value.proof) && known(value.proof.evidence);
        case 'resource_terminal_ack': {
          const proof = terminals.get(value.data.reservation_id);
          return proof && proof.nativeRunId === value.data.native_run_id && proof.outcome === value.data.outcome && sameRecord(proof.evidence, value.data.evidence);
        }
        case 'readonly_git_environment':
          return value.directory === runtimes.implementation.cwd && value.git === runtimes.implementation.git.path && value.environment === runtimes.implementation.principal && value.repository === repository;
        case 'supervised_exec_worker_checkpoint':
          return value.closure.disposition === 'published' && (fixture ? sameRecord(value.checkpoint, fixtureCheckpoint) &&
            known(value.checkpoint.evidence) && value.checkpoint.remoteHead === value.closure.head : value.nativeRefs?.repositoryId === mediator.repositoryId &&
            value.nativeRefs.feature === value.closure.head && value.nativeRefs.main === task.base) && value.observation.receipt.digest === value.closure.receipt;
        case 'merged_v3_parser':
          return value.revision === task.base && value.digest === task.parser.digest;
        case 'live_saved_issue':
          return value.task_issue === task.issue && currentBody(value.body_digest) && sameRecord(observedBodies.get(value.body_digest), value.evidence);
        case 'supervised_pilot_publication':
          return sameRecord(value.candidate, currentOutcome?.candidate) && value.pull.head.sha === currentOutcome.candidate.head && known(currentOutcome.refs);
        case 'review_dispatch_association':
          return sameRecord(value.association.evidence, currentOutcome?.ci) && value.association.subject.head === currentOutcome.candidate.head &&
            value.association.subject.run === currentOutcome.observation.run_id && value.association.subject.attempt === currentOutcome.observation.attempt &&
            value.association.subject.observation.digest === currentOutcome.observationDigest && value.intake.publisher === currentOutcome.publisher;
        case 'review_dispatch_roles':
          return sameRecord(value.roles, currentOutcome?.context.roles) && stoppedRoles() && known(value.roles.evidence);
        case 'review_dispatch_retained_window':
          return sameRecord(value.window, currentOutcome?.context.window) && known(value.window.evidence) && value.reviews.length === 0;
        case 'supervised_exec_current_review_item':
          return reviewEvidence && currentOutcome.reviewItemDigest === digest(value.item) &&
            known(reviewEvidence.reference) && sameRecord(value.runtime, runtimes.review) && stoppedRoles() &&
            positive(value.now) && value.now < value.item.expiresAt;
        case 'supervised_exec_review_material':
          return value.item.key === currentOutcome?.reviewMaterial?.subject && sameRecord(value.material, currentOutcome.reviewMaterial) && known(value.material.retention);
        case 'supervised_pilot_independent_review_closure':
          return reviewed && sameRecord(value.subject, subject) && sameRecord(value.closure, reviewed.closure) && sameRecord(value.independent, reviewed.retained.independent) &&
            sameRecord(value.recommendation, reviewed.recommendation) && sameRecord(value.retention, reviewed.retained.retention) &&
            sameRecord(value.recommendationRef, reviewed.retained.recommendation) && value.workItem.digest === digest(reviewed.item) &&
            value.reviewer === runtimes.review.principal;
        case 'supervised_pilot_review_slot_released':
          return reviewed && sameRecord(value.closure, reviewed.closure) && stoppedRoles();
        case 'supervised_pilot_serialized_issue_writer':
          return issueWrite?.proposal === value.proposal.id && issueWrite.desired === value.proposal.desired &&
            value.receipt === currentOutcome.candidate.receipt && known(value.writer.evidence) && stoppedRoles();
        case 'snapshot_current_main':
          return state && sameRecord(value.main, state.main) && value.now === state.now && known(value.main.evidence);
        case 'snapshot_current_refs':
          return currentIdentity(value.identity) && state && sameRecord(value.branchRef, state.issues[0].branchRef) && known(value.branchRef.evidence);
        case 'advisory_live_subject':
          return currentIdentity(value.current) && value.state === 'open' && value.parser_revision === task.base && value.parser_digest === task.parser.digest &&
            sameRecord(value.issue, observedBodies.get(value.current.body));
        case 'snapshot_task_plan':
          return currentIdentity(value.identity) && state && sameRecord(value.plan, state.issues[0].plan) &&
            sameRecord(value.scope.paths, admission.delegation.paths) && sameRecord(value.scope.resources, manifest.taskPlan.resources) &&
            value.dependencies.length === 0 && value.routeRoots.length === 0;
        case 'snapshot_manual_capacity':
          return state && sameRecord(value.capacity, state.capacity) && sameRecord(value.main, state.main) && stoppedRoles();
        case 'snapshot_current_pull_attempt':
          return currentIdentity(value.identity) && reviewEvidence && sameRecord(value.pr, reviewEvidence.value.pr);
        case 'snapshot_observer_artifact':
          return reviewEvidence && value.id === currentOutcome.observation.id && value.digest === subject?.observation.digest &&
            sameRecord(value.evidence, reviewEvidence.value.attachment.evidence);
        case 'snapshot_ci_reviewer_disposition':
          return Boolean(closure && sameRecord(value, closure.disposition));
        case 'snapshot_retained_observations':
          return sameRecord(value, outcomes.slice(0, -1).map(({ closure: prior }) => prior.item.retain));
        case 'live_checkpoint_authority':
        case 'stopped_checkpoint_writer':
          return context && sameRecord(value.checkpoint, context.checkpoint) && sameRecord(value.workspace, context.receipt) &&
            known(checkpoint.evidence) && stoppedRoles();
        case 'checkpoint_gate_inventory':
          return context && sameRecord(value.checkpoint, context.checkpoint) && value.gates.length === 0 && sameRecord(value.evidence, context.checkpoint.artifacts);
        case 'checkpoint_compaction_accounting':
          return context && sameRecord(value.checkpoint, context.checkpoint) && sameRecord(value.compaction, context.compaction);
        case 'advisory_stopped_published_checkpoint':
          return checkpoint && sameRecord(value.current, amendment.plan.current) && value.context.digest === digest(context.checkpoint) &&
            sameRecord(value.receipt, checkpoint.receipt) && sameRecord(value.published, checkpoint.published) && sameRecord(value.evidence, checkpoint.evidence);
        case 'advisory_same_root_history':
          return amendment && sameRecord(value.current, amendment.plan.current) && sameRecord(value.history, amendment.history) && known(value.history.evidence);
        case 'independent_scope_review':
          return sameRecord(value.census, manifest.scope.plan.census) && value.implementer === (amendment?.plan.implementer ?? runtimes.implementation.principal) &&
            sameRecord(value.requirements, manifest.scope.plan.routes.map(({ entry, alternative }) => ({ entry, alternative }))) &&
            sameRecord(value.v3.allowedPaths, admission.delegation.paths) && value.v3.issueBodyDigest === task.body.digest &&
            value.v3.branch === task.branch && (!amendment || reviewed.closure.contractAndSiblings.digest === digest(reviewed.recommendation.outcome.closure.contractAndSiblings));
        case 'advisory_scope_materials': {
          if (!amendment) return false;
          const { locations, routes, subtrees, requiredCases, census, candidate, baseline, current, reviewed: approval } = amendment.plan;
          return sameRecord(value.current, current) && sameRecord(value.baseline, baseline) && sameRecord(value.candidate, candidate) &&
            value.census.digest === digest(census) && sameRecord(value.reviewed, approval) &&
            value.materials === sha256(canonicalJson({ locations, routes, subtrees, requiredCases }, 512 * 1024)) &&
            sameRecord([...value.paths].sort(), [...admission.delegation.paths].sort());
        }
        case 'closed_turn_ci_repair_review':
          return amendment && sameRecord(value.current, amendment.plan.current) && value.root === amendment.history.root && value.count === 0 &&
            value.expected === task.body.digest && value.desired === sha256(ciRepairBody(amendment.plan.issue.body, admission.delegation.paths, amendment.ciRepair.criteria)) &&
            sameRecord(value.paths, admission.delegation.paths) && sameRecord(value.ci, amendment.ciRepair.ci) &&
            sameRecord(value.criteria, amendment.ciRepair.criteria) && value.census.digest === digest(amendment.plan.census) &&
            value.checkpoint.digest === digest(context.checkpoint) && sameRecord(value.reviewed, amendment.amendmentReview) &&
            sameRecord(value.history, amendment.history.evidence) && sameRecord(value.acceptance, context.checkpoint.unresolved_criteria) &&
            sameRecord(value.settled, context.checkpoint.settled_decisions) && value.gateDispositions.length === 0;
        case 'snapshot_saved_level_one_correction':
          return amendment && currentIdentity(value.identity) && sameRecord(value.savedIssue, saved.evidence) &&
            value.amendment.id === currentOutcome.correction?.proposal.id && value.checkpoint.digest === digest(context.checkpoint) &&
            sameRecord(value.receipt, checkpoint.receipt) && sameRecord(value.workspace, context.checkpoint.workspace_receipt_ref) &&
            sameRecord(value.savedReview, closure.savedReview);
        case 'review_evidence_retrieval':
          return reviewEvidence && sameRecord(value.references, reviewEvidence.value.references) &&
            value.current.head === currentOutcome.candidate.head && value.current.run === currentOutcome.observation.run_id &&
            value.observationDigest === subject?.observation.digest;
        case 'snapshot_ci_restart_failure_closure':
          return amendment && currentIdentity(value.identity) && sameRecord(value.ci, amendment.ciRepair.ci) &&
            value.checkpoint.digest === digest(context.checkpoint) && value.amendment.id === currentOutcome.correction?.proposal.id &&
            value.reviewedAt === closure.reviewedAt && value.companionStatus === 'PREPARED';
        case 'snapshot_ci_restart_host_receipt':
          return amendment && currentIdentity(value.identity) && sameRecord(value.ci, amendment.ciRepair.ci) &&
            value.receiptBytesDigest === currentOutcome.candidate.receipt && value.checkpoint.digest === digest(context.checkpoint) &&
            sameRecord(value.evidence, checkpoint.evidence) && sameRecord(value.workspace, context.checkpoint.workspace_receipt_ref) && stoppedRoles();
        case 'live_goal_control':
          return observedGoal && known(observedGoal) && value.repository === repository && value.goal_issue === task.goal.issue &&
            value.goal_revision === task.goal.revision && value.goal_control_digest === task.goal.control;
        case 'human_approval':
        case 'resolved_framework_dependencies':
        case 'task_dependencies_satisfied':
          // Static independent approvals (goal, census, policy and allocation
          // authority) can be supplied only as exact binding digests under the
          // signed foreground manifest. The dynamic ports above cannot be
          // satisfied by a manifest assertion.
          return Object.hasOwn(staticAttestations, boundary) && staticAttestations[boundary].includes(sha256(canonicalJson(value, 1024 ** 2)));
        default:
          return false;
      }
    } catch { return false; }
  };
  return Object.freeze(host);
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
export async function openLocalRoles({ implementation, review, python, runner, controlRoot, activation, pilot, sharedProvider }, signal, admissionDigest) {
  require(process.platform === 'darwin' && positive(process.getuid()) && implementation.uid !== review.uid,
    'LOCAL_ROLE_PLATFORM_OR_IDENTITY');
  requireForegroundCode(implementation.runtime?.source, admissionDigest);
  const uids = [account(implementation.account, implementation.uid), account(review.account, review.uid)];
  const approved = verifyLaunchAuthority(activation, { implementation, review, python, runner, controlRoot,
    ...(pilot && { pilot }), ...(sharedProvider !== undefined && { sharedProvider }) }, uids);
  if (pilot !== undefined) require(fields(pilot, 'inputDigest observerDigest publicationDigest issueWriterDigest') &&
    Object.values(pilot).every((value) => /^[a-f0-9]{64}$/.test(value)) &&
    new Set([pilot.observerDigest, pilot.publicationDigest, pilot.issueWriterDigest]).size === 3,
    'LOCAL_ACTIVATION_UNVERIFIED');
  require([implementation, review].every(({ expiresAt }) => positive(expiresAt) && expiresAt <= approved.expiresAt),
    'LOCAL_ACTIVATION_EXPIRED');
  verifyProviderSessions({ implementation, review, pilot, sharedProvider });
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
        cli: runtime.cli.path, cliDigest: runtime.cli.digest, configDigest: runtime.config.digest, authDigest: selected.providerSession.authDigest,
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

export function isOfflineForegroundSession(session) {
  return offlineBillingSessions.get(session)?.opened === true;
}

// Only the signed, actual dedicated-role session may carry terminal bills
// between its bounded turns. A fresh session starts with an empty set.
export function pendingLocalBills(session) {
  return [...(pendingCanaryBills.get(session) ?? offlineBillingSessions.get(session)?.pending ?? [])];
}

export function canCarryLocalPendingBills(session) {
  return pendingCanaryBills.has(session) || offlineBillingSessions.has(session);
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
  const pending = pendingCanaryBills.get(session) ?? offlineBillingSessions.get(session)?.pending;
  require(pending && typeof reservationId === 'string' && pending.size < 4, 'LOCAL_BILLING_SCOPE');
  pending.add(reservationId);
}

export function verifyLocalMediatorAdmission(session, { runtime, task, host, prospective = false }) {
  require(isLocalRoleSession(session) && pendingCanaryBills.has(session), 'LOCAL_ROLE_SESSION_UNVERIFIED');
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
  const repair = task.mode === 'resume' ? localRepairCapabilities.get(session) : null;
  require(fields(admission, admissionFields + ' delegation') && admission.schema === 'GF_LOCAL_NATIVE_ADMISSION_V3' &&
    admission.repositoryId === config.repositoryId, 'LOCAL_ACTIVATION_UNVERIFIED');
  {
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
    require(fileURLToPath(import.meta.url) === join(hostSource, 'adapters/local-pilot-host.mjs'), 'LOCAL_DELEGATION_HOST_UNVERIFIED');
    requireForegroundCode(config.source, config.admissionDigest);
    verifyForegroundHostFiles(config.source, scope.hostFiles);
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
  }
  require(admission.mode === 'bounded-qualification' && admission.publicationWitness === null &&
    admission.qualificationApproval === authority.approved.qualificationApproval && admission.enforcement === authority.approved.enforcement &&
    admission.expiresAt <= authority.approved.expiresAt && admission.expiresAt > Date.now() &&
    (repair || admission.body === task.body.digest) && admission.issue === task.issue && admission.base === task.base &&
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
  const fixture = offlineBillingSessions.get(session);
  const role = fixture?.roles?.review ?? session.review;
  require(canCarryLocalPendingBills(session) && run && run.generation === role.generation && !role.turn &&
    role.lastExit?.code === 0 && role.observeRunner().length === 1 && run.input === sha256(input) &&
    outcome?.closure && terminal?.outcome === 'completed' && terminal.turn === turn,
  'LOCAL_REVIEW_PROVENANCE_UNVERIFIED');
  completedReviewerRuns.delete(session);
  const authority = roleAuthorities.get(session);
  const record = { schema: fixture ? 'GF_OFFLINE_REVIEW_DISPOSITION_V1' : 'GF_LOCAL_REVIEW_DISPOSITION_V1',
    activation: fixture ? fixture.binding.digest : authority.approved.binding,
    principal: fixture ? fixture.manifest.input.runtimes.review.principal : boundPilotInputs.get(session).runtimes.review.principal,
    generation: run.generation, processes: run.processBinding, prompt: run.input, stdout: run.output,
    subject: item.subject, workItem: { id: 'gf-review-item-' + item.key, digest: digest(item) },
    evidence: { companion: item.evidence.files['review-evidence.json'], artifact: item.evidence.artifact,
      publisher: item.evidence.publisher },
    reservationId, intent, thread, turn, terminal, outcome: digest(outcome),
    disposition: outcome.closure, proposal: outcome.proposal };
  const ref = { id: 'local-independent-review-' + run.generation, digest: digest(record) };
  const path = join(fixture ? fixture.manifest.roles.controlRoot : authority.controlRoot, ref.id + '-' + ref.digest + '.json');
  writeFileSync(path, canonicalJson(record), { flag: 'wx', mode: 0o600, flush: true });
  if (fixture) offlinePrivatePinned(fixture, { path, digest: ref.digest }, 128 * 1024);
  else privatePinned({ path, digest: ref.digest }, [session.implementation.uid, role.uid], 128 * 1024);
  retainedReviewerDispositions.set(session, { record, path, ref });
  return ref;
}

export function verifyLocalIndependentReview(session, { item, recommendation, ref }) {
  const retained = retainedReviewerDispositions.get(session);
  const fixture = offlineBillingSessions.get(session);
  const role = fixture?.roles?.review ?? session.review;
  require(canCarryLocalPendingBills(session) && retained && digest(retained.ref) === digest(ref) &&
    retained.record.generation === role.generation && !role.turn && role.observeRunner().length === 1 &&
    retained.record.workItem.digest === digest(item) && retained.record.outcome === digest(recommendation.outcome) &&
    digest(retained.record.intent) === digest(recommendation.intent), 'LOCAL_REVIEW_PROVENANCE_UNVERIFIED');
  if (fixture) offlinePrivatePinned(fixture, { path: retained.path, digest: ref.digest }, 128 * 1024);
  else privatePinned({ path: retained.path, digest: ref.digest }, [session.implementation.uid, session.review.uid], 128 * 1024);
  return structuredClone(retained.ref);
}

export function retainFixtureReviewerRun(session, { input, output, pid, reaped }) {
  const fixture = offlineBillingSessions.get(session);
  const role = fixture?.roles?.review;
  require(fixture?.opened && role && !role.turn && role.lastExit?.code === 0 && reaped &&
    role.processBinding?.roleChild.pid === pid && /^[a-f0-9]{64}$/.test(output), 'LOCAL_REVIEW_PROVENANCE_UNVERIFIED');
  completedReviewerRuns.set(session, { generation: role.generation, processBinding: role.processBinding, input: sha256(input), output });
}

// Derive a prospective repair under the original signed delegation. The
// marker is exclusive to that grant and is never overwritten, even after an
// uncertain issue save. It records a prospective authorization, not a fresh
// receipt or proof that GitHub accepted the requested amendment.
export function prepareLocalRepairCapability(session, { task, candidate, priorTurn, item, recommendation, review, closure, proposal, desired }) {
  const initial = initialNativeAdmissions.get(session);
  const retained = retainedReviewerDispositions.get(session);
  require(initial?.admission.schema === 'GF_LOCAL_NATIVE_ADMISSION_V3' && retained && !localRepairCapabilities.has(session) &&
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
  repair.prospective = true;
}

export function bindSavedLocalRepair(session, issue) {
  const repair = localRepairCapabilities.get(session);
  require(repair?.prospective === true && !repair.saved && repair.record.expiresAt > Date.now() && issue.number === repair.record.issue &&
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
