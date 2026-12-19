#!/usr/bin/env node
// Foreground operator entrypoint. The signed manifest is private and its
// signature is checked against the machine's independently installed key.
import { createHash, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isBuiltin, registerHooks } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const framework = 'tools/codex/goal-framework/';
// Repository-relative, exact paths. The Python mediator mirrors this closed
// set. The protected parser and Python entrypoints are executable too.
export const foregroundHostFiles = Object.freeze([
  ...[
    'local-pilot.mjs', 'supervised-pilot.mjs', 'adapters/local-pilot-host.mjs', 'adapters/local-role-runner.py',
    'adapters/codex-app-server.mjs', 'adapters/codex-exec.mjs', 'authorization.mjs', 'contracts.mjs', 'resources.mjs',
    'review-dispatch.mjs', 'review-intake.mjs', 'review-evidence.mjs', 'scope-coordinator.mjs', 'snapshot-builder.mjs',
    'scheduler.mjs', 'decision-routing.mjs', 'workspace.mjs', 'manual-kickoff.py', 'mutation-mediator.py',
    'cli-entrypoint.mjs', 'context.mjs', 'events.mjs', 'orchestrator.mjs', 'schemas/v1.mjs', 'scope-discovery.mjs',
  ].map((name) => framework + name),
  'tools/ci/goal-framework-evidence.mjs', 'tools/ci/test-shard-config.mjs',
  'tools/ci/plan-test-shards.mjs', 'tools/ci/collect-test-durations.mjs',
  '.codex/hooks/pfm-policy.py', '.codex/hooks/pfm-hook-entry.py', '.codex/config.toml', 'tools/codex/bootstrap-pr.sh',
]);
const entry = fileURLToPath(import.meta.url);
const sourceRoot = dirname(dirname(dirname(dirname(entry))));
const reviewerRoot = '/private/etc/pfm-goal-framework/reviewer.pem';
const digestPattern = /^[a-f0-9]{64}$/;
let loadedAuthority;
let renderResult = JSON.stringify;

function require(condition, reason = 'LOCAL_DELEGATION_HOST_UNVERIFIED') {
  if (!condition) throw new Error(reason);
}

function pinnedBytes(pin, limit, owner, privateFile = false, executable = false) {
  require(pin && isAbsolute(pin.path) && resolve(pin.path) === pin.path && realpathSync(pin.path) === pin.path && digestPattern.test(pin.digest));
  for (let path = pin.path; ; path = dirname(path)) {
    const info = lstatSync(path);
    require(!info.isSymbolicLink() && (info.uid === 0 || info.uid === owner) && !(info.mode & 0o022));
    if (path === '/') break;
  }
  const fd = openSync(pin.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    require(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= limit &&
      (info.uid === 0 || info.uid === owner) && !(info.mode & 0o022) &&
      (!privateFile || (info.uid === owner && !(info.mode & 0o077))) && (!executable || (info.mode & 0o100)));
    const checksum = createHash('sha256');
    const chunks = [];
    const deadline = performance.now() + 5000;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let remaining = info.size;
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      require(count > 0 && performance.now() < deadline);
      checksum.update(buffer.subarray(0, count));
      if (!executable) chunks.push(Buffer.from(buffer.subarray(0, count)));
      remaining -= count;
    }
    const unchanged = (after) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((name) => info[name] === after[name]);
    require(unchanged(fstatSync(fd)) && unchanged(lstatSync(pin.path)) && checksum.digest('hex') === pin.digest);
    return executable ? undefined : Buffer.concat(chunks, info.size);
  } finally {
    closeSync(fd);
  }
}

export function verifyForegroundHostFiles(root, pins) {
  require(pins && Object.keys(pins).sort().join(' ') === [...foregroundHostFiles].sort().join(' ') &&
    isAbsolute(root) && realpathSync(root) === root);
  return new Map(foregroundHostFiles.map((name) => {
    const path = join(root, name);
    return [pathToFileURL(path).href, pinnedBytes({ path, digest: pins[name] }, 512 * 1024, process.getuid())];
  }));
}

export function decodeSignedForegroundRecord(bytes, signature, key, schema) {
  require(verify('sha256', bytes, key, signature), 'LOCAL_ACTIVATION_SIGNATURE');
  const record = JSON.parse(bytes.toString('utf8'));
  require(record.schema === schema && Number.isSafeInteger(record.expiresAt) && record.expiresAt > Date.now(),
    'LOCAL_ACTIVATION_UNVERIFIED');
  return record;
}

// The only way to install native code authority is the foreground bootstrap.
// Resolve hooks deny all unlisted modules (including packages and dynamic
// imports). Load hooks execute the verified bytes, independent of later edits.
function bootstrap(pins) {
  require(process.platform === 'darwin' && process.getuid() > 0 && process.versions.node === '22.23.3' &&
    !process.env.NODE_OPTIONS && !process.env.NODE_PATH && process.execArgv.length === 0, 'LOCAL_HOST_RUNTIME_UNVERIFIED');
  require(pins.reviewerKey.path === reviewerRoot, 'LOCAL_REVIEWER_TRUST_ROOT');
  const key = pinnedBytes(pins.reviewerKey, 4096, 0);
  const owner = process.getuid();
  const readSigned = (record, signature, limit, schema) => decodeSignedForegroundRecord(
    pinnedBytes(record, limit, owner, true), pinnedBytes(signature, 4096, owner, true), key, schema);
  const manifest = readSigned(pins.record, pins.signature, 1024 ** 2, 'GF_LOCAL_FOREGROUND_V1');
  require(manifest.input.runtimes.implementation.source === sourceRoot && manifest.node.path === realpathSync(process.execPath));
  pinnedBytes(manifest.node, 512 * 1024 ** 2, owner, false, true);
  const admission = readSigned(manifest.mediator.admission, manifest.mediator.admissionSignature, 64 * 1024, 'GF_LOCAL_NATIVE_ADMISSION_V3');
  const files = verifyForegroundHostFiles(sourceRoot, admission.delegation.hostFiles);
  const kickoff = manifest.input.runtimes.implementation.kickoff;
  require(manifest.roles.runner.path === join(sourceRoot, framework, 'adapters/local-role-runner.py') &&
    manifest.roles.runner.digest === admission.delegation.hostFiles[framework + 'adapters/local-role-runner.py'] &&
    manifest.mediator.entry.path === join(sourceRoot, framework, 'mutation-mediator.py') &&
    manifest.mediator.entry.digest === admission.delegation.hostFiles[framework + 'mutation-mediator.py'] &&
    kickoff.path === join(sourceRoot, framework, 'manual-kickoff.py') &&
    kickoff.digest === admission.delegation.hostFiles[framework + 'manual-kickoff.py'] &&
    manifest.input.task.parser.digest === admission.delegation.hostFiles['.codex/hooks/pfm-policy.py'] &&
    manifest.input.task.configDigest === admission.delegation.hostFiles['.codex/config.toml']);
  const hooks = registerHooks(foregroundImportHooks(files));
  loadedAuthority = { root: sourceRoot, admission: manifest.mediator.admission.digest };
  return hooks;
}

export function foregroundImportHooks(files) {
  return {
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('node:') && isBuiltin(specifier)) return nextResolve(specifier, context);
      require(specifier.startsWith('./') || specifier.startsWith('../'));
      const url = new URL(specifier, context.parentURL).href;
      require(files.has(url) && url.endsWith('.mjs'));
      return { url, shortCircuit: true };
    },
    load(url, context, nextLoad) {
      if (url.startsWith('node:') && isBuiltin(url)) return nextLoad(url, context);
      require(files.has(url) && url.endsWith('.mjs'));
      return { format: 'module', source: files.get(url), shortCircuit: true };
    },
  };
}

export function requireForegroundCode(root, admission) {
  require(loadedAuthority && loadedAuthority.root === root && loadedAuthority.admission === admission);
}

export async function runLocalForeground(pins, stop) {
  require(isEntrypoint && !loadedAuthority, 'LOCAL_FOREGROUND_REQUIRED');
  const hooks = bootstrap(pins);
  try {
    return await runVerifiedForeground(pins, stop);
  } finally {
    loadedAuthority = undefined;
    hooks.deregister();
  }
}

async function runVerifiedForeground(pins, stop) {
  const { readLocalForegroundManifest, localForegroundInput, openLocalForegroundHost } = await import('./adapters/local-pilot-host.mjs');
  const { runSupervisedPilot } = await import('./supervised-pilot.mjs');
  const { canonicalJson } = await import('./contracts.mjs');
  renderResult = (result) => canonicalJson(result, 1024 ** 2);
  const authority = readLocalForegroundManifest(pins);
  const input = localForegroundInput(authority);
  const deadline = AbortSignal.timeout(input.limits.wallMs);
  const signal = AbortSignal.any([stop, deadline]);
  const host = await openLocalForegroundHost(authority, signal);
  let result;
  let cleanup = 'verified';
  try {
    result = await runSupervisedPilot(input, host, signal);
  } finally {
    try {
      await host.close(AbortSignal.timeout(input.limits.cleanupMs));
    } catch {
      cleanup = 'unknown';
      result = { ...result, status: 'HELD', reason: 'LOCAL_ROLE_CLEANUP_UNVERIFIED' };
    }
  }
  if (deadline.aborted && !stop.aborted && result.reason === 'OPERATOR_STOP') result = { ...result, reason: 'PILOT_DEADLINE' };
  try {
    return { ...result, retention: host.recordResult(result, cleanup) };
  } catch {
    return { ...result, status: 'HELD', reason: 'LOCAL_RESULT_RETENTION_UNKNOWN' };
  }
}

const isEntrypoint = Boolean(process.argv[1] && resolve(process.argv[1]) === entry);

async function main() {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  try {
    const [record, recordDigest, signature, signatureDigest, keyDigest, ...extra] = process.argv.slice(2);
    if (extra.length || !record || !signature || ![recordDigest, signatureDigest, keyDigest].every((pin) => /^[a-f0-9]{64}$/.test(pin ?? '')) ||
      !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) throw new Error('LOCAL_FOREGROUND_REQUIRED');
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    process.once('SIGHUP', cancel);
    process.stdin.once('end', cancel);
    process.stdin.resume();
    const result = await runLocalForeground({ record: { path: record, digest: recordDigest },
      signature: { path: signature, digest: signatureDigest },
      reviewerKey: { path: '/private/etc/pfm-goal-framework/reviewer.pem', digest: keyDigest } }, stop.signal);
    process.stdout.write(renderResult(result) + '\n');
    process.exitCode = result.status === 'PM_MERGE_HANDOFF' ? 0 : 1;
  } catch (error) {
    const reason = /^LOCAL_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'LOCAL_FOREGROUND_AUTHORITY_OR_ACK_UNKNOWN';
    process.stdout.write(JSON.stringify({ status: 'HELD', reason }) + '\n');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    process.removeListener('SIGHUP', cancel);
    process.stdin.removeListener('end', cancel);
    process.stdin.pause();
  }
}

if (isEntrypoint) void main();
