// External human-operated exact-input transport. No runner, grant or reservation.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, rmdirSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { canonicalJson } from '../contracts.mjs';
import { mergedV3Parser, sha256 } from '../authorization.mjs';
import { observeWorkspace, readBoundedFile, receiptAt, resolveScopedPaths, sha } from '../workspace.mjs';
import { approvedPath, parseBootstrapOutput } from './bootstrap-host.mjs';

const repository = 'bensmullen/personal-finance-app';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hash = /^[a-f0-9]{64}$/;
const maxBody = 96 * 1024; // Below Linux's per-argument limit, including UTF-8.
const check = (ok, code) => { if (!ok) throw new Error(code); };
const present = (path) => lstatSync(path, { throwIfNoEntry: false });
const decode = (bytes) => decoder.decode(bytes);
const toolEnv = () => ({ ...process.env, LC_ALL: 'C', PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });

// A changed executable or writable/aliased ancestor is a refusal, never a reason
// to install, search PATH, change permissions, or fall back to Desktop/native.
export function executableIdentity(path) {
  approvedPath(path);
  check(typeof constants.O_NOFOLLOW === 'number' && typeof process.getuid === 'function'
    && ['darwin', 'linux'].includes(process.platform), 'OS_PRIMITIVES');
  check(realpathSync(path) === path, 'EXECUTABLE_ALIAS');
  const uid = process.getuid();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const st = lstatSync(parent);
    const stickyTemp = st.uid === 0 && (st.mode & 0o1000) !== 0;
    check(st.isDirectory() && [0, uid].includes(st.uid)
      && ((st.mode & 0o022) === 0 || stickyTemp), 'EXECUTABLE_ANCESTRY');
    if (parent === '/') break;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.nlink === 1 && [0, uid].includes(st.uid)
      && (st.mode & 0o022) === 0 && (st.mode & 0o111) !== 0
      && st.size > 0 && st.size <= 256 * 1024 * 1024, 'EXECUTABLE_FILE');
    const identity = (s) => [s.dev, s.ino, s.size, s.mode, s.uid, s.mtimeMs, s.ctimeMs];
    const digest = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    const start = performance.now();
    let total = 0;
    for (let count; (count = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      total += count;
      check(total <= st.size && performance.now() - start < 5000, 'EXECUTABLE_BOUND');
      digest.update(chunk.subarray(0, count));
    }
    check(total === st.size && canonicalJson(identity(st)) === canonicalJson(identity(fstatSync(fd)))
      && canonicalJson(identity(st)) === canonicalJson(identity(lstatSync(path))), 'EXECUTABLE_CHANGED');
    return { path, identity: identity(st), sha256: digest.digest('hex') };
  } finally { closeSync(fd); }
}

function command(executable, argv, { cwd, input, env = toolEnv(), limit = 512 * 1024 } = {}) {
  const result = spawnSync(executable, argv, { cwd, input, env, timeout: 15000,
    maxBuffer: limit, killSignal: 'SIGKILL' });
  check(!result.error && result.status === 0 && !result.signal, 'HOST_COMMAND_REFUSED');
  return result.stdout;
}

function validateRequest(r) {
  check(r && typeof r === 'object' && !Array.isArray(r), 'REQUEST');
  const fields = ['issue', 'body_sha256', 'branch', 'main', 'source', 'source_roots', 'target',
    'mode', 'head', 'prior_base', 'prior_owner', 'cli', 'cli_version', 'cli_sha256', 'git', 'bash', 'python', 'gh'];
  check(Object.keys(r).length === fields.length && fields.every((k) => Object.hasOwn(r, k)), 'REQUEST_FIELDS');
  check(['body_sha256', 'branch', 'main', 'mode', 'cli_version', 'cli_sha256'].every((key) => typeof r[key] === 'string')
    && (r.head === null || typeof r.head === 'string') && (r.prior_base === null || typeof r.prior_base === 'string')
    && Number.isSafeInteger(r.issue) && r.issue > 0 && hash.test(r.body_sha256)
    && /^(codex|agent)\/[A-Za-z0-9_.\/-]{1,190}$/.test(r.branch) && sha.test(r.main)
    && ['new', 'resume'].includes(r.mode) && (r.mode === 'new' ? r.head === null : sha.test(r.head))
    && (r.prior_base === null || sha.test(r.prior_base)) && hash.test(r.cli_sha256)
    && /^\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/.test(r.cli_version), 'REQUEST_PINS');
  check(Array.isArray(r.source_roots) && r.source_roots.length <= 8
    && new Set([r.source, ...r.source_roots]).size === r.source_roots.length + 1, 'SOURCE_ROOTS');
  for (const path of [r.source, ...r.source_roots, r.target, r.cli, r.git, r.bash, r.python, r.gh]) approvedPath(path);
  check(normalize(r.target) === r.target && realpathSync(dirname(r.target)) === dirname(r.target)
    && ![r.source, ...r.source_roots].some((root) => r.target === root || r.target.startsWith(root + '/')), 'TARGET');
  // Inherited Git injection and loader/interpreter injection are outside this
  // reviewed host transport. Existing SSH agent and gh host authentication stay.
  check(!Object.keys(process.env).some((k) => /^(GIT_CONFIG|GIT_DIR$|GIT_WORK_TREE$|GIT_COMMON_DIR$|GIT_INDEX_FILE$|GIT_EXEC_PATH$|GIT_TEMPLATE_DIR$|GIT_OBJECT_DIRECTORY$|GIT_ALTERNATE_OBJECT_DIRECTORIES$|GIT_SSH|GIT_PROXY_COMMAND$|GIT_ASKPASS$|SSH_ASKPASS$|NODE_OPTIONS$|LD_|DYLD_|BASH_ENV$|ENV$|PYTHONPATH$|PYTHONHOME$|PFM_(SUPERVISOR_|OPERATOR_BOOTSTRAP$|OPERATOR_PREFLIGHT$|RECOVERY_|BOOTSTRAP_TEST_|POLICY_TEST_))/.test(k)), 'HOST_ENVIRONMENT');
  return r;
}

function gitReader(r, root) {
  return (...args) => decode(command(r.git, ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root, ...args])).trimEnd();
}

export function readLiveIssue(r) {
  const api = (suffix) => JSON.parse(decode(command(r.gh, ['api', '--hostname', 'github.com',
    '-H', 'Accept: application/vnd.github+json', `/repos/${repository}/issues/${r.issue}${suffix}`], { limit: 2 * 1024 * 1024 })));
  const issue = api('');
  check(issue.number === r.issue && issue.url === `https://api.github.com/repos/${repository}/issues/${r.issue}`
    && issue.html_url === `https://github.com/${repository}/issues/${r.issue}`
    && issue.state === 'open' && !issue.pull_request && !issue.locked && typeof issue.body === 'string', 'ISSUE_IDENTITY');
  check(Buffer.byteLength(issue.body) <= maxBody && !issue.body.includes('\0')
    && !/PFM_TASK_ISSUE\s*:/i.test(issue.body)
    && decode(Buffer.from(issue.body)) === issue.body && sha256(issue.body) === r.body_sha256, 'ISSUE_BODY_PIN');
  // Refuse every declared blocker, even a closed one. Dependency approval is
  // external review; this transport never interprets prose as that approval.
  const blockers = api('/dependencies/blocked_by?per_page=100');
  check(Array.isArray(blockers) && blockers.length === 0, 'ISSUE_DEPENDENCIES');
  return issue.body;
}

function liveRefs(r, read) {
  const output = read('ls-remote', '--refs', '--sort=refname', 'origin', 'refs/heads/main', `refs/heads/${r.branch}`);
  const expected = [`${r.main}\trefs/heads/main`, ...(r.mode === 'resume' ? [`${r.head}\trefs/heads/${r.branch}`] : [])].sort((a, b) => a.split('\t')[1].localeCompare(b.split('\t')[1]));
  check(output === expected.join('\n'), 'REMOTE_PINS');
}

function sources(r) {
  const entries = new Map();
  for (const root of [r.source, ...r.source_roots]) {
    check(realpathSync(root) === root, 'SOURCE_ALIAS');
    const read = gitReader(r, root);
    check(read('rev-parse', '--show-toplevel') === root, 'SOURCE_IDENTITY');
    const origin = read('remote', 'get-url', '--all', 'origin');
    check([`https://github.com/${repository}`, `https://github.com/${repository}.git`,
      `git@github.com:${repository}.git`, `ssh://git@github.com/${repository}.git`].includes(origin)
      && read('remote', 'get-url', '--push', '--all', 'origin') === origin
      && read('config', '--get-all', 'remote.origin.fetch') === '+refs/heads/*:refs/remotes/origin/*', 'SOURCE_ORIGIN');
    const config = read('config', '--no-includes', '--null', '--list');
    check(config.split('\0').filter(Boolean).every((entry) =>
      /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|hookspath|fsmonitor|untrackedcache)|user\.(name|email)|remote\.origin\.(url|fetch)|branch\..+\.(remote|merge))$/.test(entry.slice(0, entry.indexOf('\n')))), 'SOURCE_CONFIG');
    const common = read('rev-parse', '--path-format=absolute', '--git-common-dir');
    check(realpathSync(common) === common, 'SOURCE_COMMON');
    const registered = read('worktree', 'list', '--porcelain').split('\n\n').map((block) => block.split('\n'));
    for (const lines of registered) {
      if (!lines.includes(`branch refs/heads/${r.branch}`) && lines[0] !== `worktree ${r.target}`) continue;
      check(lines.includes(`branch refs/heads/${r.branch}`) && lines[0] === `worktree ${r.target}`
        && !lines.some((line) => /^(locked|prunable)( |$)/.test(line)), 'REGISTERED_OWNER');
      const key = common + '\0' + lines[0];
      check(!entries.has(key) || entries.get(key).root !== root, 'DUPLICATE_REGISTRATION');
      entries.set(key, { root, common, lines });
    }
    liveRefs(r, read);
  }
  check(entries.size <= 1, 'DUPLICATE_OWNER');
  const read = gitReader(r, r.source);
  check(read('rev-parse', 'HEAD') === r.main && read('status', '--porcelain=v1', '--untracked-files=all') === '', 'MERGED_SOURCE');
  check(fileURLToPath(import.meta.url) === join(r.source, 'tools/codex/goal-framework/adapters/operator-task-start.mjs'), 'INSTALLED_SOURCE');
  const owner = [...entries.values()][0] ?? null;
  check(!owner || owner.common === read('rev-parse', '--path-format=absolute', '--git-common-dir'), 'FOREIGN_OWNER');
  check(Boolean(present(r.target)) === Boolean(owner), 'UNREGISTERED_TARGET');
  return { read, owner };
}

function inspectTarget(r, parsed, expectedReceipt) {
  if (!present(r.target)) return null;
  const read = gitReader(r, r.target);
  const head = read('rev-parse', 'HEAD');
  const base = r.mode === 'resume' ? read('merge-base', r.main, head) : head;
  const observation = observeWorkspace({ directory: r.target, git: r.git, environment: 'operator-local',
    repository, base });
  check(observation.branch === r.branch && observation.linked && !observation.dirty && !observation.conflicted
    && ['absent', 'closed'].includes(observation.receipt.status), 'TARGET_NOT_READY');
  check(observation.paths.every((path) => parsed.allowedPaths.some((allowed) =>
    allowed === path || allowed.endsWith('/**') && path.startsWith(allowed.slice(0, -2)))), 'TARGET_SCOPE');
  if (expectedReceipt !== undefined) check(canonicalJson(observation.receipt) === canonicalJson(expectedReceipt), 'RECEIPT_CHANGED');
  // Patterns are validated by the parser; resolve their existing directory
  // prefixes rather than treating '**' as a filesystem name.
  resolveScopedPaths(r.target, parsed.allowedPaths.map((path) => path.endsWith('/**') ? path.slice(0, -3) + '/__operator_absent__' : path), parsed.taskKind);
  if (r.mode === 'new') {
    check(observation.receipt.status === 'absent' && observation.upstream === null
      && (head === r.main || head === r.prior_base), 'UNPUBLISHED_PIN');
    if (head !== r.main) read('merge-base', '--is-ancestor', head, r.main);
  } else {
    check(observation.upstream === `origin/${r.branch}`, 'RESUME_UPSTREAM');
    // Remote object may not yet be fetched: strict bootstrap proves ancestry
    // after fetch; the operator's reviewed local checkpoint remains mandatory.
    check(r.prior_owner?.local_head === head || head === r.head, 'PRIOR_LOCAL_CHECKPOINT');
  }
  return observation;
}

function priorOwner(r, receipt) {
  if (r.mode !== 'resume') { check(r.prior_owner === null, 'UNEXPECTED_PRIOR_OWNER'); return; }
  const p = r.prior_owner;
  const fields = ['stopped', 'published_head', 'local_head', 'receipt_sha256', 'owner', 'authorization_id', 'contract_identity'];
  check(p && Object.keys(p).length === fields.length && fields.every((key) => Object.hasOwn(p, key))
    && [p.owner, p.authorization_id].every((id) => /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(id ?? ''))
    && p.stopped === true && p.published_head === r.head && sha.test(p.local_head)
    && (receipt?.status === 'closed' ? p.receipt_sha256 === receipt.digest
      && p.authorization_id === receipt.authorization_id && p.owner === receipt.owner
      : p.receipt_sha256 === 'absent' && typeof p.authorization_id === 'string' && typeof p.owner === 'string'), 'STOPPED_OWNER_CONFIRMATION');
  // This is an operator statement, not a native terminal attestation. In
  // particular, missing remote refs and an absent receipt never supply it.
  check(typeof p.contract_identity === 'string' && p.contract_identity.length > 0
    && p.contract_identity.length <= 256, 'PRIOR_CONTRACT_IDENTITY');
  if (receipt?.status === 'closed') {
    const runtime = join(r.target, '.codex/runtime');
    const pointer = JSON.parse(decode(readBoundedFile(join(runtime, 'latest-task.json'), 1024)));
    const bytes = readBoundedFile(join(runtime, pointer.path), 512 * 1024);
    check(sha256(bytes) === receipt.digest && JSON.parse(decode(bytes)).TASK_IDENTITY === p.contract_identity,
      'PRIOR_CONTRACT_IDENTITY');
  }
}

function helper(r, bytes, observation, preflight) {
  const env = { ...toolEnv(), PFM_OPERATOR_BOOTSTRAP: '1', PFM_OPERATOR_GIT: r.git,
    PFM_OPERATOR_PYTHON: r.python, PFM_RECOVERY_MAIN_SHA: r.main,
    PFM_OPERATOR_EXPECTED_HEAD: r.head ?? '', PFM_OPERATOR_LOCAL_HEAD: observation?.head ?? 'absent',
    PFM_OPERATOR_RECEIPT: observation?.receipt.digest ?? 'absent',
    PFM_OPERATOR_PRIOR_BASE: r.prior_base ?? '', PFM_OPERATOR_PREFLIGHT: preflight ? '1' : '0' };
  const output = command(r.bash, ['--noprofile', '--norc', '-s', '--', r.mode, r.branch, r.target],
    { cwd: r.source, input: bytes, env, limit: 16 * 1024 });
  const suffix = Buffer.from(`PREFLIGHT_OK path=${r.target} branch=${r.branch}\n`);
  check(!preflight || output.subarray(-suffix.length).equals(suffix), 'PREFLIGHT_EVIDENCE');
  parseBootstrapOutput(preflight ? output.subarray(0, -suffix.length) : output,
    { ...r, expected_main: r.main, expected_head: r.head }, observation?.receipt.status ?? 'absent');
  return sha256(output);
}

export function launchArguments(body) {
  check(typeof body === 'string' && Buffer.byteLength(body) <= maxBody && !body.includes('\0'), 'ARGV_BOUND');
  return ['--no-daemon', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', body];
}

// Launch confirmation always comes from the controlling terminal. There is no
// injectable approval callback, environment bypass, or production fixture port.
export function operatorTaskStart(request, { launch = false } = {}) {
  check(process.versions.node.split('.')[0] === '22', 'NODE_22_REQUIRED');
  const r = validateRequest(request);
  const tools = [r.git, r.bash, r.python, r.gh].map(executableIdentity);
  const cli = executableIdentity(r.cli);
  check(cli.sha256 === r.cli_sha256, 'CLI_HASH');
  const verifyTools = () => {
    for (const identity of [...tools, cli]) check(canonicalJson(executableIdentity(identity.path)) === canonicalJson(identity), 'TOOL_CHANGED');
  };
  const verifyCli = () => {
    verifyTools();
    check(decode(command(r.cli, ['--version'], { limit: 1024 })) === `codex-cli ${r.cli_version}\n`, 'CLI_VERSION');
    verifyTools();
  };
  verifyCli();
  let source = sources(r);
  const mergedBytes = (path) => command(r.git, ['-C', r.source, 'show', `${r.main}:${path}`]);
  const parser = mergedV3Parser({ source: decode(mergedBytes('.codex/hooks/pfm-policy.py')), revision: r.main, python: r.python });
  const body = readLiveIssue(r);
  const parsed = parser({ body });
  check(parsed.branch === r.branch, 'ISSUE_BRANCH');
  const helperBytes = mergedBytes('tools/codex/bootstrap-pr.sh');
  const common = source.read('rev-parse', '--path-format=absolute', '--git-common-dir');
  const lock = join(common, 'pfm-operator-task-start.lock');
  // mkdir is atomic across this host's starts sharing the approved common dir.
  // A crash leaves evidence; no stale-lock deletion or second executor.
  try { mkdirSync(lock, { mode: 0o700 }); } catch { throw new Error('OPERATOR_START_BUSY'); }
  let ambiguous = false;
  try {
    const fresh = () => {
      verifyTools();
      check(readLiveIssue(r) === body, 'ISSUE_CHANGED');
      source = sources(r);
    };
    fresh();
    let observation = inspectTarget(r, parsed);
    const originalReceipt = observation?.receipt ?? { status: 'absent' };
    priorOwner(r, observation?.receipt);
    const ready = observation?.head === (r.head ?? r.main);
    fresh();
    ambiguous = true; // Lost subprocess outcome must preserve coordination evidence.
    const bootstrapDigest = helper(r, helperBytes, observation, Boolean(ready));
    fresh();
    observation = inspectTarget(r, parsed, originalReceipt);
    check(observation?.head === (r.head ?? r.main), 'PREPARATION_HEAD');
    const preflightDigest = helper(r, helperBytes, observation, true);
    verifyCli();
    fresh();
    observation = inspectTarget(r, parsed, originalReceipt);
    check(observation?.head === (r.head ?? r.main), 'DELIVERY_HEAD');
    ambiguous = false; // All postconditions and final delivery pins observed.
    const summary = { disposition: 'PREPARATION_ONLY', issue: r.issue, body_sha256: r.body_sha256,
      directory: r.target, branch: r.branch, head: observation.head, cli_sha256: cli.sha256,
      receipt: observation.receipt.status, receipt_sha256: observation.receipt.digest ?? null,
      readiness: ready ? 'reobserved' : 'helper-prepared', bootstrap_sha256: bootstrapDigest,
      preflight_sha256: preflightDigest, hook_trust: 'unknown/approval-required', acceptance: 'unobserved',
      grant: false, reservation: false, native_effects: false };
    if (!launch) return summary;
    const confirmation = sha256(canonicalJson({ issue: r.issue, body: r.body_sha256, branch: r.branch,
      head: observation.head, cli: cli.sha256, prior_owner: r.prior_owner }));
    check(terminalConfirm({ ...summary, confirmation }) === true, 'HUMAN_CONFIRMATION_REQUIRED');
    ambiguous = true;
    fresh();
    inspectTarget(r, parsed, originalReceipt);
    helper(r, helperBytes, observation, true); // policy lock released before CLI
    verifyCli();
    fresh();
    observation = inspectTarget(r, parsed, originalReceipt);
    check(observation?.head === (r.head ?? r.main), 'DELIVERY_HEAD');
    // One foreground interactive route. No timeout/retry, shell, pointer,
    // daemon, app-server, exec command, or hidden model session.
    const child = spawnSync(r.cli, launchArguments(body), { cwd: r.target, stdio: 'inherit', env: process.env });
    check(!child.error && child.status === 0 && !child.signal, 'CLI_OUTCOME_AMBIGUOUS');
    const receipt = receiptAt(r.target, r.branch);
    // Exit zero is not hook acceptance. Even a closed receipt needs independent
    // native/session review; active/prepared results must never admit a retry.
    check(['absent', 'closed'].includes(receipt.status), 'CLI_RECEIPT_UNSETTLED');
    check(originalReceipt.status !== 'closed' || receipt.status === 'closed', 'CLI_RECEIPT_LOST');
    if (receipt.status === 'closed' && receipt.digest !== originalReceipt.digest) {
      const runtime = join(r.target, '.codex/runtime');
      const pointer = JSON.parse(decode(readBoundedFile(join(runtime, 'latest-task.json'), 1024)));
      const bytes = readBoundedFile(join(runtime, pointer.path), 512 * 1024);
      const state = JSON.parse(decode(bytes));
      check(sha256(bytes) === receipt.digest && state.TASK_IDENTITY === `contract:${sha256(body.trim())}`
        && !state.TASK_ISSUE, 'CLI_RECEIPT_FOREIGN');
    }
    ambiguous = false;
    return { ...summary, disposition: 'MANUAL_CLI_RETURNED', acceptance: 'requires-independent-hook-review',
      receipt: receipt.status, receipt_sha256: receipt.digest ?? null, native_effects: 'unobserved' };
  } finally {
    if (!ambiguous) rmdirSync(lock);
  }
}

function terminalConfirm(summary) {
  check(process.stdin.isTTY && process.stdout.isTTY, 'FOREGROUND_TERMINAL_REQUIRED');
  process.stdout.write(`${JSON.stringify(summary)}\nKeep the issue frozen through the turn. Review hooks manually.\nType LAUNCH ${summary.confirmation} to confirm these exact pins and stopped prior writer:\n`);
  const bytes = Buffer.alloc(256);
  const length = readSync(0, bytes, 0, bytes.length, null);
  return decode(bytes.subarray(0, length)) === `LAUNCH ${summary.confirmation}\n`;
}

if (process.argv[1] && isAbsolute(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    check((args.length === 2 || args.length === 3 && args[2] === '--launch') && args[0] === '--request'
      && isAbsolute(args[1]), 'USAGE_REQUEST_ABSOLUTE');
    const request = JSON.parse(decode(readBoundedFile(args[1], 16 * 1024)));
    process.stdout.write(JSON.stringify(operatorTaskStart(request, { launch: args.length === 3 })) + '\n');
  } catch (error) {
    // Never echo command output, issue text, host paths, auth or session payloads.
    const code = typeof error?.message === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.message)
      ? error.message : 'OPERATOR_START_REFUSED';
    process.stderr.write(`OPERATOR_TASK_START_REFUSED ${code}; preserve evidence; no automatic retry\n`);
    process.exitCode = 1;
  }
}
