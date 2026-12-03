import { createHash } from 'node:crypto';
import { canonicalJson } from '../contracts.mjs';
import { requireResource, resourceAttest, resourceRef, resourceTime } from '../resources.mjs';
import { exactFields } from './bootstrap-host.mjs';

const reportLimit = 16 * 1024;
const requestLimit = 8 * 1024;
const hex = /^[a-f0-9]{64}$/;
const nonce = /^[a-f0-9]{32}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const inventory = {
  audio: 0, consoles: 0, entropy: 0, graphics: 0, keyboards: 0, memory_balloons: 0,
  network: 0, pointing: 0, sockets: 0, storage: 0, usb: 0,
  cpus: 2, memory_bytes: 2147483648, serial: 'output-only',
  share: 'pfm-canary:single-directory:read-only',
};
const witness = [
  'direct write EROFS', 'direct rename EROFS', 'direct delete EROFS',
  'descendant write EROFS', 'descendant rename EROFS', 'descendant delete EROFS',
  'scratch write-read-delete tmpfs', 'interfaces lo-down', 'routes ipv4-empty ipv6-disabled',
  'udp 198.51.100.1:9 ENETUNREACH',
];
const requestFields = ['schema', 'id', 'host', 'arch', 'purpose', 'issued_at', 'expires_at',
  'boot_ms', 'cleanup_ms', 'kernel', 'initramfs', 'probe', 'helper', 'control'];
const reportFields = ['schema', 'id', 'request', 'host', 'mode', 'status', 'reason', 'started_at',
  'observed_at', 'elapsed_ms', 'configuration', 'terminal', 'capture', 'canary_before', 'canary_after'];

function boundedBytes(bytes, limit) {
  requireResource(Buffer.isBuffer(bytes) && bytes.length <= limit, 'HOST_ISOLATION_BYTE_BOUND');
  return Buffer.from(bytes);
}

function record(bytes, limit, fields) {
  const raw = boundedBytes(bytes, limit);
  const source = decoder.decode(raw);
  const parsed = exactFields(JSON.parse(source), fields, 'HOST_ISOLATION_FIELDS');
  requireResource(source === canonicalJson(parsed, limit), 'HOST_ISOLATION_CANONICAL');
  return { parsed, digest: hash(raw) };
}

function within(value, max, min = 0) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function timestamp(value) {
  const time = resourceTime(value);
  requireResource(new Date(time).toISOString() === value, 'HOST_ISOLATION_TIMESTAMP');
  return time;
}

// The caller resolves the expected request and replay state outside the report/guest
// trust boundary. The verifier authenticates the full binding against independent
// operator/reviewer evidence and current nonce state. This reader acquires no ports
// and records no consumption or native effects.
export function reviewHostIsolation({ requestBytes, reportBytes, captureBytes }, authority) {
  const { parsed: request, digest: requestDigest } = record(requestBytes, requestLimit, requestFields);
  const { parsed: report, digest: reportDigest } = record(reportBytes, reportLimit, reportFields);
  const { expectedRequest, expectedReport, host, now, reviewedRuns, verify } = authority;
  resourceRef(expectedRequest);
  resourceRef(expectedReport);
  resourceRef(report.request);
  requireResource(request.schema === 'PFM_HOST_ISOLATION_REQUEST_V1'
    && typeof request.id === 'string' && nonce.test(request.id)
    && ['arm64', 'x86_64'].includes(request.arch) && ['check', 'run'].includes(request.purpose)
    && within(request.boot_ms, 60_000, 1) && within(request.cleanup_ms, 30_000, 1)
    && ['host', 'kernel', 'initramfs', 'probe', 'helper', 'control']
      .every((key) => typeof request[key] === 'string' && hex.test(request[key])), 'HOST_ISOLATION_REQUEST');
  requireResource(report.schema === 'PFM_HOST_ISOLATION_REPORT_V1'
    && request.id === report.id && request.host === report.host && request.host === host
    && [expectedRequest, report.request].every((ref) => ref.id === request.id && ref.digest === requestDigest)
    && expectedReport.id === report.id && expectedReport.digest === reportDigest
    && ['fixture', 'darwin'].includes(report.mode), 'HOST_ISOLATION_BINDING');
  requireResource(reviewedRuns instanceof Set && !reviewedRuns.has(request.id), 'HOST_ISOLATION_REPLAY');

  const issued = timestamp(request.issued_at);
  const expires = timestamp(request.expires_at);
  const started = timestamp(report.started_at);
  const observed = timestamp(report.observed_at);
  const reviewTime = resourceTime(now);
  const total = request.boot_ms + request.cleanup_ms;
  requireResource(issued <= started && started + total <= expires && expires - issued <= 300_000
    && started <= observed && observed <= expires && observed <= reviewTime
    && reviewTime - observed <= 120_000 && within(report.elapsed_ms, total)
    && Math.abs(observed - started - report.elapsed_ms) <= 250
    && observed - started <= total, 'HOST_ISOLATION_TIME');

  const capture = boundedBytes(captureBytes, reportLimit);
  requireResource(report.capture === null
    ? report.status === 'cleanup_uncertain' || capture.length === 0
    : typeof report.capture === 'string' && report.capture === hash(capture), 'HOST_ISOLATION_CAPTURE');
  requireResource(report.configuration === null || canonicalJson(report.configuration) === canonicalJson(inventory),
    'HOST_ISOLATION_CONFIG');
  requireResource(['canary_before', 'canary_after'].every((key) => report[key] === null
    || (typeof report[key] === 'string' && hex.test(report[key]))), 'HOST_ISOLATION_CANARY');
  let disposition;
  switch (report.status) {
    case 'unsupported':
      requireResource(['platform', 'entitlement', 'framework-configuration'].includes(report.reason)
        && report.terminal === 'not-started' && report.configuration === null && report.capture === null
        && report.canary_before === null && report.canary_after === null, 'HOST_ISOLATION_REFUSAL');
      disposition = 'unsupported';
      break;
    case 'refused':
      requireResource((report.reason === 'configuration-only' && request.purpose === 'check'
        && report.terminal === 'not-started' && report.configuration !== null)
        || (report.reason === 'preboot' && report.terminal === 'not-started' && report.configuration === null)
        || (report.reason === 'probe-failed' && request.purpose === 'run'
          && report.terminal === 'stopped' && report.configuration !== null), 'HOST_ISOLATION_REFUSAL');
      disposition = 'refused';
      break;
    case 'cleanup_uncertain':
      requireResource(request.purpose === 'run' && report.reason === 'terminal-unproven'
        && report.terminal === 'unknown' && report.configuration !== null, 'HOST_ISOLATION_TERMINAL');
      disposition = 'cleanup_uncertain';
      break;
    case 'observed': {
      requireResource(request.purpose === 'run' && report.reason === null
        && report.terminal === 'stopped' && report.configuration !== null
        && report.canary_before !== null && report.canary_before === report.canary_after
        && report.capture !== null && report.elapsed_ms <= request.boot_ms
        && observed - started <= request.boot_ms, 'HOST_ISOLATION_PROOF');
      const frame = ['PFM_HOST_ISOLATION_GUEST_V1 ' + request.id, ...witness, 'END ' + request.id, ''].join('\n');
      requireResource(capture.equals(Buffer.from(frame, 'ascii')), 'HOST_ISOLATION_GUEST_WITNESS');
      disposition = report.mode === 'darwin' ? 'actual_advisory' : 'synthetic_observed';
      break;
    }
    default:
      throw new Error('HOST_ISOLATION_STATUS');
  }

  resourceAttest(verify, 'independent_host_isolation_observation', {
    request, report, expectedRequest, expectedReport, capture_digest: hash(capture), host, now,
  });
  return Object.freeze({ disposition, reference: Object.freeze({ ...expectedReport }), authority: 'none' });
}
