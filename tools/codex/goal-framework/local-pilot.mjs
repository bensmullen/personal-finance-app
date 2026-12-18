#!/usr/bin/env node
// Foreground operator entrypoint. The signed manifest is private and its
// signature is checked against the machine's independently installed key.
import { readLocalForegroundManifest, localForegroundInput, openLocalForegroundHost } from './adapters/local-pilot-host.mjs';
import { runSupervisedPilot } from './supervised-pilot.mjs';
import { canonicalJson } from './contracts.mjs';
import { isCliEntrypoint } from './cli-entrypoint.mjs';

export async function runLocalForeground(pins, stop) {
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

if (isCliEntrypoint(import.meta.url)) {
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
    process.stdout.write(canonicalJson(result, 1024 ** 2) + '\n');
    process.exitCode = result.status === 'PM_MERGE_HANDOFF' ? 0 : 1;
  } catch (error) {
    const reason = /^LOCAL_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'LOCAL_FOREGROUND_AUTHORITY_OR_ACK_UNKNOWN';
    process.stdout.write(canonicalJson({ status: 'HELD', reason }) + '\n');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    process.removeListener('SIGHUP', cancel);
    process.stdin.removeListener('end', cancel);
    process.stdin.pause();
  }
}
