// External human-operated exact-input transport. No runner, grant or reservation.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, opendirSync, rmdirSync } from 'node:fs';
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
const approvedProfile = Object.freeze({
  model: 'gpt-6.2-sol',
  model_reasoning_effort: 'medium',
  approvals_reviewer: 'auto_review',
  sandbox: 'workspace-write',
  approval_policy: 'on-request',
  no_daemon: true,
  config_blob: '089bb7bc0ed83861d4e59d46df9a1edc737d53df',
});
const check = (ok, code) => { if (!ok) throw new Error(code); };
const present = (path) => lstatSync(path, { throwIfNoEntry: false });
const decode = (bytes) => decoder.decode(bytes);
const toolEnv = () => ({ ...process.env, LC_ALL: 'C', PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });

// A changed executable or writable/aliased ancestor is a refusal, never a reason
// to install, search PATH, change permissions, or fall back to Desktop/native.
export function executableIdentity(path, maximum = 256 * 1024 * 1024, executable = true) {
  approvedPath(path);
  check(typeof constants.O_NOFOLLOW === 'number' && typeof process.getuid === 'function'
    && ['darwin', 'linux'].includes(process.platform), 'OS_PRIMITIVES');
  check(realpathSync(path) === path, 'EXECUTABLE_ALIAS');
  const uid = process.getuid();
  const ancestry = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const st = lstatSync(parent);
    const stickyTemp = st.uid === 0 && (st.mode & 0o1000) !== 0;
    check(st.isDirectory() && [0, uid].includes(st.uid)
      && ((st.mode & 0o022) === 0 || stickyTemp), 'EXECUTABLE_ANCESTRY');
    ancestry.push({ path: parent, identity: ancestryIdentity(lstatSync(parent, { bigint: true })) });
    if (parent === '/') break;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    check(st.isFile() && st.nlink === 1n && [0n, BigInt(uid)].includes(st.uid)
      && (st.mode & 0o022n) === 0n && (!executable || (st.mode & 0o111n) !== 0n)
      && st.size > 0n && st.size <= BigInt(maximum), 'EXECUTABLE_FILE');
    const digest = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    const start = performance.now();
    let total = 0;
    for (let count; (count = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      total += count;
      check(total <= Number(st.size) && performance.now() - start < 15000, 'EXECUTABLE_BOUND');
      digest.update(chunk.subarray(0, count));
    }
    check(total === Number(st.size) && same(identity(st), identity(fstatSync(fd, { bigint: true })))
      && same(identity(st), identity(lstatSync(path, { bigint: true }))), 'EXECUTABLE_CHANGED');
    const result = { path, identity: identity(st), sha256: digest.digest('hex'), ancestry };
    stableWitness({ directories: [], files: [result] });
    return result;
  } finally { closeSync(fd); }
}

// atime is deliberately absent: reading a file must not invalidate its witness.
const identity = (s) => [s.dev, s.ino, s.nlink, s.size, s.mode, s.uid, s.gid, s.mtimeNs, s.ctimeNs].map(String);
// Shared ancestor directory contents can change during Git preparation. Their
// protection and inode identity must remain exact; file witnesses above retain
// full size and nanosecond mtime/ctime, excluding atime only.
const ancestryIdentity = (s) => [s.dev, s.ino, s.mode, s.uid, s.gid].map(String);
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const MiB = 1024 * 1024;

// Only the explicitly reviewed rust-v0.172.0 layout.py codex variant. The
// installer also supports legacy/npm and symlink selection; this port does not.
export function runtimeIdentity(r) {
  const p = r.runtime;
  check(p && same(Object.keys(p).sort(), ['manifest_sha256', 'members', 'root', 'target'])
    && hash.test(p.manifest_sha256) && p.members && typeof p.members === 'object'
    && !Array.isArray(p.members), 'PACKAGE_PINS');
  approvedPath(p.root);
  const architecture = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const targets = process.platform === 'darwin' ? [`${architecture}-apple-darwin`]
    : process.platform === 'linux' ? [`${architecture}-unknown-linux-gnu`, `${architecture}-unknown-linux-musl`] : [];
  check(architecture && targets.includes(p.target), 'PACKAGE_ARCHITECTURE');
  check(r.cli === join(p.root, 'bin/codex'), 'PACKAGE_ENTRYPOINT');
  const names = ['bin/codex', 'bin/codex-code-mode-host', 'bin/codex-exec-server', 'codex-path/rg',
    ...(process.platform === 'linux' ? ['codex-resources/bwrap'] : [])].sort();
  check(same(Object.keys(p.members).sort(), names) && names.every((name) => hash.test(p.members[name]))
    && p.members['bin/codex'] === r.cli_sha256, 'PACKAGE_MEMBERS');
  const directories = [p.root, ...['bin', 'codex-path', 'codex-resources'].map((name) => join(p.root, name))];
  const directoryWitnesses = directories.map((path) => {
    check(realpathSync(path) === path, 'PACKAGE_ALIAS');
    const st = lstatSync(path, { bigint: true });
    check(st.isDirectory() && st.uid === BigInt(process.getuid()) && (st.mode & 0o022n) === 0n
      && (path !== p.root || (st.mode & 0o077n) === 0n), 'PACKAGE_DIRECTORY');
    const expected = path === p.root ? ['bin', 'codex-package.json', 'codex-path', 'codex-resources']
      : names.filter((name) => dirname(join(p.root, name)) === path).map((name) => name.split('/').at(-1));
    // Bound before sorting; no recursive scan or unreviewed resources.
    const entries = [];
    const handle = opendirSync(path);
    try {
      for (let entry; (entry = handle.readSync()) !== null;) {
        check(entries.length < 8, 'PACKAGE_LAYOUT');
        entries.push(entry.name);
      }
    } finally { handle.closeSync(); }
    check(same(entries.sort(), expected.sort()), 'PACKAGE_LAYOUT');
    return { path, identity: identity(st) };
  });
  const manifest = executableIdentity(join(p.root, 'codex-package.json'), 64 * 1024, false);
  check(manifest.sha256 === p.manifest_sha256, 'PACKAGE_MANIFEST_HASH');
  const metadata = JSON.parse(decode(readBoundedFile(manifest.path, 64 * 1024)));
  check(same(metadata, { layoutVersion: 1, version: r.cli_version, target: p.target, variant: 'codex',
    entrypoint: 'bin/codex', execServer: 'bin/codex-exec-server', resourcesDir: 'codex-resources', pathDir: 'codex-path' })
    && r.cli_version === '0.172.0', 'PACKAGE_MANIFEST');
  check(names.reduce((total, name) => total + lstatSync(join(p.root, name)).size, Number(manifest.identity[3])) <= 1024 * MiB,
    'PACKAGE_AGGREGATE');
  const members = names.map((name) => {
    const member = executableIdentity(join(p.root, name), name === 'bin/codex' ? 512 * MiB : 256 * MiB);
    check(member.sha256 === p.members[name], name === 'bin/codex' ? 'CLI_HASH' : 'PACKAGE_MEMBER_HASH');
    return member;
  });
  check(members.reduce((total, member) => total + Number(member.identity[3]), Number(manifest.identity[3])) <= 1024 * MiB,
    'PACKAGE_AGGREGATE');
  const result = { directories: directoryWitnesses, files: [manifest, ...members] };
  stableWitness(result);
  return result;
}

function stableWitness(witness) {
  for (const item of [...witness.directories, ...witness.files]) {
    check(realpathSync(item.path) === item.path && same(identity(lstatSync(item.path, { bigint: true })), item.identity), 'TOOL_CHANGED');
    for (const ancestor of item.ancestry ?? []) {
      check(realpathSync(ancestor.path) === ancestor.path
        && same(ancestryIdentity(lstatSync(ancestor.path, { bigint: true })), ancestor.identity), 'EXECUTABLE_ANCESTRY');
    }
    for (let path = dirname(item.path); ; path = dirname(path)) {
      const st = lstatSync(path);
      check(realpathSync(path) === path && st.isDirectory() && [0, process.getuid()].includes(st.uid)
        && ((st.mode & 0o022) === 0 || st.uid === 0 && (st.mode & 0o1000) !== 0), 'EXECUTABLE_ANCESTRY');
      if (path === '/') break;
    }
  }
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
    'mode', 'head', 'prior_base', 'prior_owner', 'cli', 'cli_version', 'cli_sha256', 'runtime', 'profile', 'git', 'bash', 'python', 'gh'];
  check(Object.keys(r).length === fields.length && fields.every((k) => Object.hasOwn(r, k)), 'REQUEST_FIELDS');
  check(same(r.profile, approvedProfile), 'LAUNCH_PROFILE');
  check(['body_sha256', 'branch', 'main', 'mode', 'cli_version', 'cli_sha256'].every((key) => typeof r[key] === 'string')
    && (r.head === null || typeof r.head === 'string') && (r.prior_base === null || typeof r.prior_base === 'string')
    && Number.isSafeInteger(r.issue) && r.issue > 0 && hash.test(r.body_sha256) && typeof r.main === 'string'
    && /^(codex|agent)\/[A-Za-z0-9_.\/-]{1,190}$/.test(r.branch) && sha.test(r.main)
    && ['new', 'resume'].includes(r.mode) && (r.mode === 'new' ? r.head === null : sha.test(r.head))
    && (r.prior_base === null || sha.test(r.prior_base)) && hash.test(r.cli_sha256)
    && /^\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/.test(r.cli_version), 'REQUEST_PINS');
  check(Array.isArray(r.source_roots) && r.source_roots.length <= 8
    && new Set([r.source, ...r.source_roots]).size === r.source_roots.length + 1, 'SOURCE_ROOTS');
  for (const path of [r.source, ...r.source_roots, ...(r.target === null ? [] : [r.target]), r.cli, r.git, r.bash, r.python, r.gh]) approvedPath(path);
  if (r.target !== null) validateTargetPath(r);
  // Inherited Git injection and loader/interpreter injection are outside this
  // reviewed host transport. Existing SSH agent and gh host authentication stay.
  check(!Object.keys(process.env).some((k) => /^(GIT_CONFIG|GIT_DIR$|GIT_WORK_TREE$|GIT_COMMON_DIR$|GIT_INDEX_FILE$|GIT_EXEC_PATH$|GIT_TEMPLATE_DIR$|GIT_OBJECT_DIRECTORY$|GIT_ALTERNATE_OBJECT_DIRECTORIES$|GIT_SSH|GIT_PROXY_COMMAND$|GIT_ASKPASS$|SSH_ASKPASS$|NODE_OPTIONS$|LD_|DYLD_|BASH_ENV$|ENV$|PYTHONPATH$|PYTHONHOME$|PFM_(SUPERVISOR_|OPERATOR_BOOTSTRAP$|OPERATOR_PREFLIGHT$|RECOVERY_|BOOTSTRAP_TEST_|POLICY_TEST_))/.test(k)), 'HOST_ENVIRONMENT');
  return r;
}

function validateTargetPath(r) {
  approvedPath(r.target);
  check(normalize(r.target) === r.target && realpathSync(dirname(r.target)) === dirname(r.target)
    && ![r.source, ...r.source_roots].some((root) => r.target === root || r.target.startsWith(root + '/')), 'TARGET');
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

function liveRefs(r, read, featureHead, error) {
  const output = read('ls-remote', '--refs', '--sort=refname', 'origin', 'refs/heads/main', `refs/heads/${r.branch}`);
  const expected = [`${r.main}\trefs/heads/main`, ...(featureHead === null ? [] : [`${featureHead}\trefs/heads/${r.branch}`])].sort((a, b) => a.split('\t')[1].localeCompare(b.split('\t')[1]));
  check(output === expected.join('\n'), error);
}

function sources(r, featureHead = r.head, refError = 'REMOTE_PINS') {
  const entries = new Map();
  const commons = new Set();
  for (const root of [r.source, ...r.source_roots]) {
    check(realpathSync(root) === root, 'SOURCE_ALIAS');
    const read = gitReader(r, root);
    read('check-ref-format', '--branch', r.branch);
    const refs = read('for-each-ref', '--format=%(refname)', `refs/heads/${r.branch}`, `refs/tags/${r.branch}`, `refs/remotes/origin/${r.branch}`);
    check(refs.split('\n').filter(Boolean).every((ref) =>
      [`refs/heads/${r.branch}`, `refs/remotes/origin/${r.branch}`].includes(ref)), 'AMBIGUOUS_REF');
    check(read('rev-parse', '--show-toplevel') === root, 'SOURCE_IDENTITY');
    check(read('status', '--porcelain=v1', '--untracked-files=all') === '', 'SOURCE_NOT_CLEAN');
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
    check(!commons.has(common), 'DUPLICATE_SOURCE_COMMON');
    commons.add(common);
    const registered = read('worktree', 'list', '--porcelain').split('\n\n').map((block) => block.split('\n'));
    for (const lines of registered) {
      if (!lines.includes(`branch refs/heads/${r.branch}`) && lines[0] !== `worktree ${r.target}`) continue;
      check(lines.includes(`branch refs/heads/${r.branch}`) && (r.target === null || lines[0] === `worktree ${r.target}`)
        && !lines.some((line) => /^(locked|prunable)( |$)/.test(line)), 'REGISTERED_OWNER');
      const key = common + '\0' + lines[0];
      check(!entries.has(key) || entries.get(key).root !== root, 'DUPLICATE_REGISTRATION');
      entries.set(key, { root, common, lines });
    }
    liveRefs(r, read, featureHead, refError);
  }
  check(entries.size <= 1, 'DUPLICATE_OWNER');
  const read = gitReader(r, r.source);
  check(read('rev-parse', 'HEAD') === r.main && read('status', '--porcelain=v1', '--untracked-files=all') === '', 'MERGED_SOURCE');
  check(read('rev-parse', `${r.main}:.codex/config.toml`) === approvedProfile.config_blob, 'PROFILE_CONFIG_PIN');
  check(fileURLToPath(import.meta.url) === join(r.source, 'tools/codex/goal-framework/adapters/operator-task-start.mjs'), 'INSTALLED_SOURCE');
  const controls = [...targetControls,
    ...['adapters/operator-task-start.mjs', 'adapters/bootstrap-host.mjs', 'authorization.mjs', 'workspace.mjs',
      'contracts.mjs', 'resources.mjs', 'schemas/v1.mjs'].map((path) => `tools/codex/goal-framework/${path}`)];
  for (const path of controls) {
    check(realpathSync(join(r.source, path)) === join(r.source, path)
      && readBoundedFile(join(r.source, path), 512 * 1024)
        .equals(command(r.git, ['-C', r.source, 'show', `${r.main}:${path}`])), 'SOURCE_CONTROL_VERSION');
  }
  const owner = [...entries.values()][0] ?? null;
  check(!owner || owner.root === r.source, 'FOREIGN_OWNER_SELECT_SOURCE');
  if (r.target === null) {
    check(owner, 'EXPLICIT_NEW_TARGET_REQUIRED');
    r.target = owner.lines[0].slice('worktree '.length);
    validateTargetPath(r);
  }
  check(Boolean(present(r.target)) === Boolean(owner), 'UNREGISTERED_TARGET');
  if (!owner) check(read('for-each-ref', '--format=%(refname)', `refs/heads/${r.branch}`) === '', 'UNOWNED_BRANCH');
  return { read, owner };
}

const targetControls = ['.codex/config.toml', '.codex/hooks/pfm-policy.py',
  '.codex/hooks/pfm-hook-entry.py', 'tools/codex/bootstrap-pr.sh'];

function inspectTarget(r, parsed, expectedReceipt, expectedRuntime) {
  if (!present(r.target)) return null;
  const read = gitReader(r, r.target);
  for (const path of targetControls) {
    const merged = command(r.git, ['-C', r.source, 'show', `${r.main}:${path}`]);
    check(readBoundedFile(join(r.target, path), 512 * 1024).equals(merged)
      && command(r.git, ['-C', r.target, 'show', `HEAD:${path}`]).equals(merged), 'TARGET_CONTROL_VERSION');
  }
  const head = read('rev-parse', 'HEAD');
  const base = r.mode === 'resume' ? read('merge-base', r.main, head) : head;
  const observation = observeWorkspace({ directory: r.target, git: r.git, environment: 'operator-local',
    repository, base });
  check(observation.branch === r.branch && observation.linked && !observation.dirty && !observation.conflicted
    && ['absent', 'closed'].includes(observation.receipt.status), 'TARGET_NOT_READY');
  observation.runtime_sha256 = operatorRuntimeCheck(r);
  if (expectedRuntime !== undefined) check(observation.runtime_sha256 === expectedRuntime, 'RUNTIME_HISTORY_CHANGED');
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
    if (expectedReceipt === undefined && r.prior_owner !== null)
      check(r.prior_owner.local_head === head, 'PRIOR_LOCAL_CHECKPOINT');
  }
  return observation;
}

function priorOwner(r, receipt) {
  if (r.mode !== 'resume') { check(r.prior_owner === null, 'UNEXPECTED_PRIOR_OWNER'); return; }
  const p = r.prior_owner;
  const fields = ['stopped', 'published_head', 'local_head', 'receipt_sha256', 'owner', 'authorization_id', 'contract_identity'];
  check(p && Object.keys(p).length === fields.length && fields.every((key) => Object.hasOwn(p, key))
    && p.stopped === true && p.published_head === r.head && sha.test(p.local_head)
    && (receipt?.status === 'closed' ? p.receipt_sha256 === receipt.digest
      && p.authorization_id === receipt.authorization_id && p.owner === receipt.owner
      && [p.owner, p.authorization_id].every((id) => /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(id ?? ''))
      : p.receipt_sha256 === 'absent' && p.authorization_id === null && p.owner === null
        && p.contract_identity === null), 'STOPPED_OWNER_CONFIRMATION');
  // This is an operator statement, not a native terminal attestation. In
  // particular, missing remote refs and an absent receipt never supply it.
  if (receipt?.status === 'closed') {
    const runtime = join(r.target, '.codex/runtime');
    const pointer = JSON.parse(decode(readBoundedFile(join(runtime, 'latest-task.json'), 1024)));
    const bytes = readBoundedFile(join(runtime, pointer.path), 512 * 1024);
    const state = JSON.parse(decode(bytes));
    check(typeof p.contract_identity === 'string' && /^contract:[a-f0-9]{64}$/.test(p.contract_identity)
      && sha256(bytes) === receipt.digest && state.TASK_IDENTITY === p.contract_identity
      && !Object.hasOwn(state, 'TASK_ISSUE') && !Object.hasOwn(state, 'TASK_ATTACHMENT'),
      'PRIOR_CONTRACT_IDENTITY');
    check(sha.test(state.BASE_HEAD), 'PRIOR_BASE');
    gitReader(r, r.target)('merge-base', '--is-ancestor', state.BASE_HEAD, p.local_head);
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
  return ['--no-daemon', '--model', approvedProfile.model,
    '-c', `model_reasoning_effort="${approvedProfile.model_reasoning_effort}"`,
    '-c', `approvals_reviewer="${approvedProfile.approvals_reviewer}"`,
    '--sandbox', approvedProfile.sandbox, '--ask-for-approval', approvedProfile.approval_policy, body];
}

// Launch confirmation always comes from the controlling terminal. There is no
// injectable approval callback, environment bypass, or production fixture port.
export function operatorTaskStart(request, { launch = false } = {}) {
  check(process.versions.node.split('.')[0] === '22', 'NODE_22_REQUIRED');
  const r = validateRequest({ ...request });
  const tools = [r.git, r.bash, r.python, r.gh].map((path) => executableIdentity(path));
  let runtime = runtimeIdentity(r);
  const cli = runtime.files.find((member) => member.path === r.cli);
  const verifyTools = () => {
    stableWitness({ directories: [], files: tools });
    stableWitness(runtime);
  };
  const verifyCli = (rehash = false) => {
    verifyTools();
    if (rehash) {
      const checked = runtimeIdentity(r);
      check(same(checked, runtime), 'TOOL_CHANGED');
      runtime = checked;
    }
    check(decode(command(r.cli, ['--version'], { limit: 1024 })) === `codex-cli ${r.cli_version}\n`, 'CLI_VERSION');
    verifyTools();
  };
  let source = sources(r);
  const mergedBytes = (path) => command(r.git, ['-C', r.source, 'show', `${r.main}:${path}`]);
  const parser = mergedV3Parser({ source: decode(mergedBytes('.codex/hooks/pfm-policy.py')),
    revision: r.main, python: r.python, includeInlineIdentity: true });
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
    const originalRuntime = observation?.runtime_sha256 ?? sha256('[]');
    priorOwner(r, observation?.receipt);
    verifyCli();
    const ready = observation?.head === (r.head ?? r.main)
      && source.read('rev-parse', '--verify', 'refs/remotes/origin/main') === r.main
      && (r.mode === 'new' || observation.upstream_head === r.head);
    fresh();
    ambiguous = true; // Lost subprocess outcome must preserve coordination evidence.
    const bootstrapDigest = helper(r, helperBytes, observation, Boolean(ready));
    fresh();
    observation = inspectTarget(r, parsed, originalReceipt, originalRuntime);
    check(observation?.head === (r.head ?? r.main), 'PREPARATION_HEAD');
    const preflightDigest = helper(r, helperBytes, observation, true);
    verifyCli(true);
    fresh();
    observation = inspectTarget(r, parsed, originalReceipt, originalRuntime);
    check(observation?.head === (r.head ?? r.main), 'DELIVERY_HEAD');
    ambiguous = false; // All postconditions and final delivery pins observed.
    const summary = { disposition: 'PREPARATION_ONLY', issue: r.issue, body_sha256: r.body_sha256,
      directory: r.target, branch: r.branch, main: r.main, head: observation.head,
      cli_version: r.cli_version, cli_sha256: cli.sha256, runtime: r.runtime,
      profile: approvedProfile,
      receipt: observation.receipt.status, receipt_sha256: observation.receipt.digest ?? null,
      readiness: ready ? 'reobserved' : 'helper-prepared', bootstrap_sha256: bootstrapDigest,
      preflight_sha256: preflightDigest, hook_trust: 'unknown/approval-required', acceptance: 'unobserved',
      grant: false, reservation: false, native_effects: false };
    if (!launch) return summary;
    const argv = launchArguments(body);
    const confirmation = sha256(canonicalJson({ request: r, head: observation.head, argv: argv.slice(0, -1) }));
    foregroundTerminal(r);
    check(terminalConfirm({ ...summary, confirmation }, r.python) === true, 'HUMAN_CONFIRMATION_REQUIRED');
    ambiguous = true;
    fresh();
    inspectTarget(r, parsed, originalReceipt, originalRuntime);
    helper(r, helperBytes, observation, true); // policy lock released before CLI
    verifyCli(true);
    fresh();
    observation = inspectTarget(r, parsed, originalReceipt, originalRuntime);
    check(observation?.head === (r.head ?? r.main), 'DELIVERY_HEAD');
    verifyTools();
    foregroundTerminal(r);
    // One foreground interactive route. No retry, shell, pointer,
    // daemon, app-server, exec command, or hidden model session.
    const child = spawnSync(r.cli, argv, { cwd: r.target, stdio: 'inherit', env: process.env,
      timeout: 24 * 60 * 60 * 1000, killSignal: 'SIGKILL' });
    check(!child.error && child.status === 0 && !child.signal, 'CLI_OUTCOME_AMBIGUOUS');
    const receipt = receiptAt(r.target, r.branch);
    // Exit zero is not hook acceptance. Even a closed receipt needs independent
    // native/session review; active/prepared results must never admit a retry.
    check(receipt.status === 'closed' && receipt.digest !== originalReceipt.digest, 'CLI_RECEIPT_UNSETTLED');
    const terminalHistory = operatorRuntimeCheck(r);
    const runtime = join(r.target, '.codex/runtime');
    const pointer = JSON.parse(decode(readBoundedFile(join(runtime, 'latest-task.json'), 1024)));
    check(typeof pointer.path === 'string' && /^[A-Za-z0-9_.-]{1,200}\.json$/.test(pointer.path) && pointer.path !== 'latest-task.json'
      && pointer.sha256 === receipt.digest, 'RECEIPT_CHANGED');
    const bytes = readBoundedFile(join(runtime, pointer.path), 512 * 1024);
    const state = JSON.parse(decode(bytes));
    check(sha256(bytes) === receipt.digest && state.TASK_IDENTITY === parsed.inline_identity
      && state.BASE_HEAD === observation.head && state.ACTIVE === false && state.PREPARED === false
      && !Object.hasOwn(state, 'TASK_ISSUE') && !Object.hasOwn(state, 'TASK_ATTACHMENT')
      && receipt.authorization_id !== originalReceipt.authorization_id, 'CLI_RECEIPT_FOREIGN');
    const observeFinished = () => observeWorkspace({ directory: r.target, git: r.git, environment: 'operator-local',
      repository, base: observation.head });
    const finished = observeFinished();
    const published = finished.head !== observation.head;
    const featureHead = published ? finished.head : r.head;
    const localRef = `refs/heads/${r.branch}`;
    const tracking = `refs/remotes/origin/${r.branch}`;
    check(!finished.dirty && !finished.conflicted && finished.linked && finished.branch === r.branch
      && finished.upstream === (featureHead === null ? null : `origin/${r.branch}`)
      && finished.upstream_head === featureHead, 'CLI_CHECKPOINT_AMBIGUOUS');
    check(finished.paths.every((path) => parsed.allowedPaths.some((allowed) =>
      allowed === path || allowed.endsWith('/**') && path.startsWith(allowed.slice(0, -2)))), 'CLI_SCOPE');
    verifyTools();
    const terminalSource = sources(r, featureHead, 'CLI_CHECKPOINT_AMBIGUOUS');
    check(terminalSource.owner && terminalSource.owner.common === common
      && terminalSource.read('rev-parse', '--verify', 'refs/remotes/origin/main') === r.main
      && terminalSource.read('for-each-ref', '--format=%(objectname) %(refname) upstream=%(upstream)', localRef)
        === `${finished.head} ${localRef} upstream=${featureHead === null ? '' : tracking}`
      && terminalSource.read('for-each-ref', '--format=%(objectname) %(refname)', tracking)
        === (featureHead === null ? '' : `${featureHead} ${tracking}`)
      && same(observeFinished(), finished), 'CLI_CHECKPOINT_AMBIGUOUS');
    check(same(finished.receipt, receipt) && same(receiptAt(r.target, r.branch), receipt), 'RECEIPT_CHANGED');
    check(operatorRuntimeCheck(r) === terminalHistory, 'RUNTIME_HISTORY_CHANGED');
    ambiguous = false;
    return { ...summary, disposition: 'MANUAL_CLI_RETURNED', acceptance: 'requires-independent-hook-review',
      head: finished.head, checkpoint: published ? 'published' : 'no-write-clean-base',
      receipt: receipt.status, receipt_sha256: receipt.digest ?? null, native_effects: 'unobserved' };
  } finally {
    if (!ambiguous) rmdirSync(lock);
  }
}

function operatorRuntimeCheck(r) {
  // This check neither creates a lock file nor keeps the policy lock at launch.
  // Archives must all have finite, consistent closed provenance, even when the
  // current pointer is valid. A held lock is an unknown writer, never "stale".
  const output = command(r.python, ['-I', '-B', '-c', `
import fcntl, hashlib, json, os, re, stat, sys
root, branch = sys.argv[1:]
directory = os.path.join(root, '.codex', 'runtime')
history = []
def read(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as file:
        before = os.fstat(file.fileno())
        assert stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size <= limit
        data = file.read(limit + 1)
        fields = lambda s: (s.st_dev,s.st_ino,s.st_nlink,s.st_mode,s.st_uid,s.st_gid,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
        assert len(data) == before.st_size and fields(before) == fields(os.fstat(file.fileno())) == fields(os.lstat(path))
        return data
def unique(pairs):
    result = dict(pairs)
    assert len(result) == len(pairs)
    return result
if os.path.lexists(directory):
    assert os.path.realpath(directory) == directory and stat.S_ISDIR(os.lstat(directory).st_mode)
    lock = os.path.join(directory, 'policy.lock')
    held = None
    if os.path.lexists(lock):
        held = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        s = os.fstat(held)
        assert stat.S_ISREG(s.st_mode) and s.st_nlink == 1
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        with os.scandir(directory) as scan:
            count = 0
            total = 0
            for entry in scan:
                count += 1
                assert count <= 256
                if entry.name == 'policy.lock': continue
                assert re.fullmatch(r'[A-Za-z0-9_.-]{1,200}\\.json', entry.name)
                raw = read(entry.path, 1024 if entry.name == 'latest-task.json' else 512*1024)
                total += len(raw)
                assert total <= 4*1024*1024
                history.append([entry.name, hashlib.sha256(raw).hexdigest()])
                state = json.loads(raw, object_pairs_hook=unique)
                if entry.name == 'latest-task.json': continue
                assert state.get('WORKTREE') == root and state.get('TARGET_BRANCH') == branch
                assert state.get('ACTIVE') is False and state.get('PREPARED', False) is False
                assert all(isinstance(state.get(key), str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}', state[key]) for key in ('SESSION_ID','AUTHORIZATION_ID'))
                assert re.fullmatch(r'contract:[a-f0-9]{64}', state.get('TASK_IDENTITY', ''))
                assert 'TASK_ISSUE' not in state and 'TASK_ATTACHMENT' not in state
                assert re.fullmatch(r'[a-f0-9]{40}', state.get('BASE_HEAD', ''))
    finally:
        if held is not None: os.close(held)
print(hashlib.sha256(json.dumps(sorted(history), separators=(',', ':')).encode('ascii')).hexdigest())
`, r.target, r.branch], { limit: 1024 });
  const digest = decode(output).trim();
  check(hash.test(digest), 'RUNTIME_HISTORY_FORMAT');
  return digest;
}

function terminalConfirm(summary, python) {
  check(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY, 'FOREGROUND_TERMINAL_REQUIRED');
  process.stdout.write(`${JSON.stringify(summary)}\nKeep the issue frozen through the turn. Review hooks manually.\nType LAUNCH ${summary.confirmation} to confirm these exact pins and stopped prior writer:\n`);
  const result = spawnSync(python, ['-I', '-B', '-c', `
import os, select, sys
ready = select.select([0], [], [], 55)[0]
sys.exit(0 if ready and os.read(0, 256) == ('LAUNCH ' + sys.argv[1] + '\\n').encode('ascii') else 1)
`, summary.confirmation], { stdio: 'inherit', env: toolEnv(), timeout: 60000, killSignal: 'SIGKILL' });
  return !result.error && result.status === 0 && !result.signal;
}

function foregroundTerminal(r) {
  check(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY, 'FOREGROUND_TERMINAL_REQUIRED');
  const result = spawnSync(r.python, ['-I', '-B', '-c', `
import os, stat
assert all(os.isatty(fd) for fd in (0, 1, 2))
assert len({os.fstat(fd).st_rdev for fd in (0, 1, 2)}) == 1
assert all(stat.S_ISCHR(os.fstat(fd).st_mode) for fd in (0, 1, 2))
assert all(os.tcgetpgrp(fd) == os.getpgrp() for fd in (0, 1, 2))
fd = os.open('/dev/tty', os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
try:
    assert os.tcgetpgrp(fd) == os.getpgrp()
finally:
    os.close(fd)
`], { stdio: 'inherit', env: toolEnv(), timeout: 2000, killSignal: 'SIGKILL' });
  check(!result.error && result.status === 0 && !result.signal, 'FOREGROUND_TERMINAL_REQUIRED');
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
