import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { canonicalJson, digest, inspectV3Body, planAlignedTask, validateGoal, validateScopeCensus } from './contracts.mjs';
import { resourceAttest, resourceRef, requireResource } from './resources.mjs';

const maxIssueBytes = 256 * 1024;
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const defaultParserPython = '/usr/bin/python3';

class ParserFailure extends Error {
  constructor(category, code = 'PINNED_PARSER_UNAVAILABLE') {
    super(code);
    this.category = category;
  }
}
export const parserFailureCategory = (error, fallback = 'PARSER_INPUT') =>
  error instanceof ParserFailure ? error.category : fallback;

// These are fixed codes from the restrictive inspection and path checks.
const inspectionCode = /^(?:ISSUE_BOUND|ISSUE_LINE_ENDINGS|V3_MARKER|V3_SCALARS|V3_PATH_LINE|V3_PATHS_BOUND|V3_DUPLICATE_PATH|UNSAFE_PATH|UNSAFE_BRANCH|UNSAFE_PATTERN|PROTECTED_RUNTIME_PATH|PROTECTED_FRAMEWORK_PATH|V3_(?:HEADER|SECTION) (?:TASK_KIND|TARGET_BRANCH|DEPENDENCY_POLICY|OBJECTIVE|ACCEPTANCE|ALLOWED_PATHS))$/;

// The caller obtains the expected digest through independent host review.
// Verify the canonical, single-link file and detect replacement during hashing.
export function verifyHostFile(path, expected, {
  executable = false, maxBytes = 128 * 1024 ** 2, deadline = performance.now() + 5000,
} = {}) {
  verifyPinnedFile(path, expected, { executable, maxBytes, deadline, hostIdentity: true });
}

// CI's already-running Node may be installed by a tool cache with ownership,
// permissions or link counts that do not meet native host provisioning rules.
// This observation is only for the credential-free foreground fixture. It
// cannot select a different interpreter or confer native file authority.
export function observeOfflineNodeExecutable(pin) {
  requireResource(pin?.path === realpathSync(process.execPath), 'LOCAL_HOST_RUNTIME_UNVERIFIED');
  return verifyPinnedFile(pin.path, pin.digest, { executable: true, maxBytes: 512 * 1024 ** 2,
    deadline: performance.now() + 5000, hostIdentity: false });
}

function verifyPinnedFile(path, expected, { executable, maxBytes, deadline, hostIdentity }) {
  requireResource(typeof path === 'string' && isAbsolute(path) && resolve(path) === path &&
    realpathSync(path) === path && /^[a-f0-9]{64}$/.test(expected), 'HOST_FILE_PIN');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    const same = (file) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'uid', 'gid', 'mode', 'nlink']
      .every((name) => before[name] === file[name]);
    const nativeIdentity = before.nlink === 1 && !(before.mode & 0o022) &&
      (!executable || (before.mode & 0o100) !== 0) && (before.uid === 0 || before.uid === process.getuid());
    requireResource(before.isFile() && before.size > 0 && before.size <= maxBytes &&
      (hostIdentity ? nativeIdentity : before.nlink > 0 && (before.mode & 0o111) !== 0), 'HOST_FILE_IDENTITY');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const hash = createHash('sha256');
    let remaining = before.size;
    while (remaining > 0) {
      const read = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      requireResource(read > 0 && performance.now() < deadline, 'HOST_FILE_BOUND');
      hash.update(buffer.subarray(0, read));
      remaining -= read;
    }
    requireResource(same(fstatSync(fd)) && same(lstatSync(path)) && hash.digest('hex') === expected, 'HOST_FILE_PIN');
    return { path, digest: expected, uid: before.uid, gid: before.gid, mode: before.mode, nlink: before.nlink,
      size: before.size, dev: before.dev, ino: before.ino, nativeIdentity };
  } finally { closeSync(fd); }
}

export function parserPythonOptions(args) {
  if (args.length === 0) return {};
  if (args.length !== 3 || args[0] !== '--python-pin') throw new ParserFailure('PYTHON_PIN');
  return { pythonPin: { path: args[1], digest: args[2] } };
}

function selectedPython(python, pythonPin, deadline) {
  if (pythonPin === undefined) return python;
  try {
    requireResource(python === defaultParserPython, 'PYTHON_PIN');
    verifyHostFile(pythonPin.path, pythonPin.digest, { executable: true, deadline });
    return pythonPin.path;
  } catch { throw new ParserFailure('PYTHON_PIN'); }
}

// The supervisor supplies the immutable merged source, never a worker path.
// Execute only after the exact reviewed source and interpreter are attested.
const parserBridge = `
import json, sys
if sys.version_info < (3, 9):
    sys.exit(78)
source, body, include_inline_identity = json.load(sys.stdin)
scope = {'__name__': 'pfm_pinned_policy'}
exec(compile(source, '<trusted-pfm-policy>', 'exec'), scope)
errors, values, writes = scope['validate_task'](body)
result = {'errors': errors, 'values': values, 'writes': writes}
if include_inline_identity and not errors:
    result['inline_identity'] = scope['task_identity'](body, None)
print(json.dumps(result))
`;

export function pinnedV3Parser({ source, revision, python = defaultParserPython, pythonPin, verify }) {
  const parse = mergedV3Parser({ source, revision, python, pythonPin });
  const pin = { revision, digest: sha256(source), python: pythonPin?.path ?? python,
    ...(pythonPin === undefined ? {} : { python_digest: pythonPin.digest }) };
  return (issue) => {
    resourceAttest(verify, 'merged_v3_parser', pin);
    return parse(issue);
  };
}

// Facts only: the operator establishes merged source and interpreter identity.
export function mergedV3Parser({ source, revision, python = defaultParserPython, pythonPin, includeInlineIdentity = false }) {
  if (!(typeof source === 'string' && Buffer.byteLength(source) <= maxIssueBytes
    && /^[a-f0-9]{40}$/.test(revision) && typeof python === 'string' && isAbsolute(python))) {
    throw new ParserFailure('PARSER_INPUT', 'PINNED_PARSER_INPUT');
  }
  const pin = { revision, digest: sha256(source), python };
  return (issue) => {
    const deadline = performance.now() + 2000;
    let offline;
    try {
      offline = inspectV3Body(issue.body);
      requireResource(!offline.allowedPaths.some((path) => /^\.codex\/logs(?:\/|$)/i.test(path)), 'PROTECTED_RUNTIME_PATH');
    } catch (error) {
      const code = inspectionCode.test(error?.message) ? error.message : 'PINNED_PARSER_INPUT';
      throw new ParserFailure('V3_INSPECTION', code);
    }
    const interpreter = selectedPython(python, pythonPin, deadline);
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) throw new ParserFailure('PARSER_TIMEOUT');
    let result;
    try {
      result = spawnSync(interpreter, ['-I', '-B', '-c', parserBridge], {
        input: JSON.stringify([source, issue.body, includeInlineIdentity]), encoding: 'utf8', timeout,
        killSignal: 'SIGKILL', maxBuffer: 64 * 1024, env: { LC_ALL: 'C' },
      });
    } catch { throw new ParserFailure('PARSER_SPAWN'); }
    if (result.error) {
      const category = { ETIMEDOUT: 'PARSER_TIMEOUT', ENOBUFS: 'PARSER_OUTPUT_BOUND' }[result.error.code];
      throw new ParserFailure(category ?? 'PARSER_SPAWN');
    }
    if (result.status !== 0) throw new ParserFailure(result.status === 78 ? 'PYTHON_INCOMPATIBLE' : 'PARSER_EXIT');
    let response;
    try {
      response = JSON.parse(result.stdout);
      const { errors, values, writes } = response;
      requireResource(Array.isArray(errors) && errors.every((error) => typeof error === 'string') &&
        values && typeof values === 'object' && !Array.isArray(values) &&
        Array.isArray(writes) && writes.every((path) => typeof path === 'string'), 'PARSER_RESPONSE');
    } catch { throw new ParserFailure('PARSER_RESPONSE'); }
    const { errors, values, writes, inline_identity } = response;
    if (errors.length || values.TARGET_BRANCH !== offline.branch ||
        values.TASK_KIND !== offline.taskKind || values.DEPENDENCY_POLICY !== offline.dependencyPolicy ||
        writes.length !== offline.allowedPaths.length || writes.some((path, index) => path !== offline.allowedPaths[index])) {
      throw new ParserFailure('PARSER_DISAGREEMENT', 'PINNED_PARSER_DISAGREEMENT');
    }
    const parsed = { ...offline, parser_revision: revision, parser_digest: pin.digest };
    if (!includeInlineIdentity) return parsed;
    if (typeof inline_identity !== 'string' || !/^contract:[a-f0-9]{64}$/.test(inline_identity)) {
      throw new ParserFailure('PARSER_RESPONSE', 'INLINE_IDENTITY');
    }
    return { ...parsed, inline_identity };
  };
}

export function savedAuthorization(issue, identity, { parseSaved, verify }) {
  requireResource(issue?.repository === identity.repository && issue.number === identity.task_issue
    && issue.state === 'open' && issue.kind === 'issue' && typeof issue.body === 'string'
    && Buffer.byteLength(issue.body) <= maxIssueBytes, 'SAVED_ISSUE_IDENTITY');
  resourceRef(issue.evidence);
  const bodyDigest = sha256(issue.body);
  resourceAttest(verify, 'live_saved_issue', { ...identity, body_digest: bodyDigest, evidence: issue.evidence });
  const parsed = parseSaved(issue);
  requireResource(parsed.issueBodyDigest === bodyDigest && /^[a-f0-9]{40}$/.test(parsed.parser_revision)
    && /^[a-f0-9]{64}$/.test(parsed.parser_digest), 'SAVED_PARSER_IDENTITY');
  return parsed;
}

export function reviewPreparation(identity, input, host) {
  const { verify, now, consumedNonces } = host;
  const v3 = savedAuthorization(input.issue, identity, host);
  const authority = { verify, now, consumedNonces };
  const goal = validateGoal(input.goal, input.approval, authority);
  const alignment = planAlignedTask(goal, input.approval, input.alignment, authority);
  requireResource(goal.repository === identity.repository && goal.goal_issue === identity.goal_issue
    && goal.control_revision === identity.goal_revision && alignment.disposition === 'aligned'
    && alignment.sizing !== 'reuse', 'PREPARATION_GOAL');
  const census = validateScopeCensus(input.census, {
    v3, requirements: input.routes, implementer: input.workspace.receipt_owner, verify,
  });
  requireResource(census.repository === identity.repository && census.task_issue === identity.task_issue
    && census.goal_issue === goal.goal_issue && census.goal_revision === goal.control_revision
    && census.goal_control_digest === input.alignment.goal_control_digest
    && census.risk === input.alignment.risk && census.baseline_sha === identity.head_sha, 'PREPARATION_CENSUS');
  resourceAttest(verify, 'task_dependencies_satisfied', { ...identity, body_digest: v3.issueBodyDigest });
  return { ...v3, census_digest: digest(census), required_paths: census.required_write_paths,
    goal_control_digest: census.goal_control_digest, risk: census.risk, budget_policy: goal.budget_policy,
    writer_limit: goal.concurrency_policy.implementation_writers,
    review_limit: goal.concurrency_policy.review_backlog };
}

// Replace only the exact machine sections. Preserve other bytes, including metadata,
// comments, objective and line endings. Review must approve the full before/after.
export function levelOneBody(body, { paths, acceptance }) {
  inspectV3Body(body);
  requireResource(Array.isArray(paths) && paths.length >= 1 && paths.length <= 128
    && paths.every((path) => typeof path === 'string' && /^\S{1,240}$/.test(path)), 'CORRECTION_PATHS');
  const newline = body.includes('\r\n') ? '\r\n' : '\n';
  requireResource(newline === '\n' || !/(^|[^\r])\n/.test(body), 'CORRECTION_LINE_ENDINGS');
  requireResource(typeof acceptance === 'string' && acceptance.length <= 16 * 1024 && acceptance.trim() === acceptance
    && acceptance.length > 0 && !/\r|^[ \t]*(?:<!--|#{1,6}[ \t])|^[A-Z][A-Z0-9_]*:\s*$/m.test(acceptance), 'CORRECTION_ACCEPTANCE');
  function replaceSection(text, key, replacement) {
    const start = text.indexOf(`${newline}${key}:${newline}`) + newline.length + key.length + 1 + newline.length;
    const tail = text.slice(start);
    const boundary = /^(?:[A-Z][A-Z0-9_]*:[ \t]*\r?$|[ \t]*(?:<!--|#{1,6}[ \t]))/m.exec(tail);
    const section = tail.slice(0, boundary?.index ?? tail.length);
    const content = section.trimEnd();
    requireResource(content.length !== 0, 'CORRECTION_SECTION');
    return text.slice(0, start) + replacement + tail.slice(content.length);
  }
  const next = replaceSection(replaceSection(body, 'ALLOWED_PATHS', paths.map((path) => '- ' + path).join(newline)),
    'ACCEPTANCE', acceptance.replaceAll('\n', newline));
  inspectV3Body(next);
  requireResource(next !== body, 'CORRECTION_NO_CHANGE');
  return next;
}
