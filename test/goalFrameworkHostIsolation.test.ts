import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const load = (name: string) => import(new URL(`../tools/codex/goal-framework/${name}.mjs`, import.meta.url).href);
const adapter = await load("adapters/host-isolation-evidence");
const { reviewHostIsolation } = adapter;
const { canonicalJson, validateRecord } = await load("contracts");
const { exactFields } = await load("adapters/bootstrap-host");

const serial = readFileSync(new URL("./fixtures/goalFramework/hostIsolation/serial.txt", import.meta.url));
const id = "2e1ab834927b4125b017cc0ae5a7e3e0";
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const encode = (record: object) => Buffer.from(canonicalJson(record), "utf8");
const ref = (bytes: Buffer) => ({ id, digest: hash(bytes) });
const host = hash("fixture host");
const canary = hash("fixture canary identity and content");
const configuration = {
  audio: 0, consoles: 0, entropy: 0, graphics: 0, keyboards: 0, memory_balloons: 0, network: 0,
  pointing: 0, sockets: 0, storage: 0, usb: 0, cpus: 2, memory_bytes: 2 ** 31,
  serial: "output-only", share: "pfm-canary:single-directory:read-only",
};

function fixture(overrides: { request?: object; report?: object; capture?: Buffer } = {}) {
  const request = {
    schema: "PFM_HOST_ISOLATION_REQUEST_V1", id, host, arch: "arm64", purpose: "run",
    issued_at: at(0), expires_at: at(120), boot_ms: 60_000, cleanup_ms: 30_000, kernel: hash("kernel"),
    initramfs: hash("initramfs"), probe: hash("probe"), helper: hash("helper"), control: hash("control"),
    ...overrides.request,
  };
  const requestBytes = encode(request);
  const expectedRequest = ref(requestBytes);
  const captureBytes = overrides.capture ?? serial;
  const report = {
    schema: "PFM_HOST_ISOLATION_REPORT_V1", id, host, request: expectedRequest, mode: "fixture",
    status: "observed", reason: null, started_at: at(1), observed_at: at(4), elapsed_ms: 3000, configuration,
    terminal: "stopped", capture: hash(captureBytes), canary_before: canary, canary_after: canary,
    ...overrides.report,
  };
  const reportBytes = encode(report);
  const expectedReport = ref(reportBytes);
  const now = at(5);
  // This is a simulated independent record keyed by the exact observation.
  // The fixture verifies contract plumbing and makes no claim about a Darwin host.
  const binding = { request, report, expectedRequest, expectedReport, capture_digest: hash(captureBytes), host, now };
  const verify = vi.fn((boundary: string, observation: object) =>
    boundary === "independent_host_isolation_observation" && canonicalJson(observation) === canonicalJson(binding));
  return { input: { requestBytes, reportBytes, captureBytes }, authority: {
    expectedRequest, expectedReport, host, now, reviewedRuns: new Set<string>(), verify,
  } };
}

describe("bounded host isolation evidence", () => {
  it.each([
    ["fixture", "synthetic_observed"], ["darwin", "actual_advisory"],
  ])("keeps %s evidence advisory in composition", (mode, disposition) => {
    const { input, authority } = fixture({ report: { mode } });
    const result = reviewHostIsolation(input, authority);
    expect(result).toEqual({ disposition, reference: authority.expectedReport, authority: "none" });
    expect(authority.verify).toHaveBeenCalledTimes(1);
    expect(Object.keys(adapter)).toEqual(["reviewHostIsolation"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.reference)).toBe(true);
    for (const schema of ["RUNNER_CAPABILITIES_V1", "EXECUTION_GRANT_V1"]) {
      expect(() => validateRecord(result, schema)).toThrow("UNKNOWN_SCHEMA");
      expect(() => validateRecord(JSON.parse(input.reportBytes.toString()), schema)).toThrow("UNKNOWN_SCHEMA");
    }
    const barrierFields = ["schema", "id", "phase", "status", "scope", "no_model_egress",
      "no_repository_write", "policy", "binding_digest", "issued_at", "expires_at",
      "session", "turn", "process_tree", "stage"];
    expect(() => exactFields(result, barrierFields, "STAGED_BARRIER_FIELDS")).toThrow("STAGED_BARRIER_FIELDS");
    expect(() => exactFields(JSON.parse(input.reportBytes.toString()), barrierFields, "STAGED_BARRIER_FIELDS"))
      .toThrow("STAGED_BARRIER_FIELDS");
  });

  it.each([
    { command: "arbitrary" }, { host: "wrong-host" }, { id: "other-run" }, { boot_ms: 60_001 },
    { cleanup_ms: 30_001 }, { probe: null }, { helper: "different-helper" }, { control: "wrong-control" },
    { purpose: "check" }, { expires_at: at(20) },
  ])("refuses malformed or inapplicable closed requests (%j)", (request) => {
    const { input, authority } = fixture({ request });
    expect(() => reviewHostIsolation(input, authority)).toThrow();
    expect(authority.verify).not.toHaveBeenCalled();
  });

  it("rejects noncanonical input, duplicate keys and oversized records", () => {
    const { input, authority } = fixture();
    const raw = input.requestBytes.toString();
    for (const requestBytes of [Buffer.from(raw + "\n"), Buffer.from('{"arch":"arm64",' + raw.slice(1)),
      Buffer.alloc(8193)]) {
      expect(() => reviewHostIsolation({ ...input, requestBytes }, authority)).toThrow();
    }
    expect(() => reviewHostIsolation({ ...input, reportBytes: Buffer.alloc(16385) }, authority))
      .toThrow("HOST_ISOLATION_BYTE_BOUND");
  });

  it.each([
    { network: 1 }, { sockets: 1 }, { usb: 1 }, { serial: "bidirectional" }, { arbitrary_rpc: 1 },
    { share: "pfm-canary:single-directory:writable" }, { storage: 1 }, { cpus: 3 }, { memory_bytes: 2 ** 32 },
  ])("rejects a changed actual inventory (%j)", (changed) => {
    const { input, authority } = fixture({ report: { configuration: { ...configuration, ...changed } } });
    expect(() => reviewHostIsolation(input, authority)).toThrow("HOST_ISOLATION_CONFIG");
    expect(authority.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["missing denial", Buffer.from(serial.toString().replace("descendant delete EROFS\n", ""))],
    ["unproven errno", Buffer.from(serial.toString().replace("write EROFS", "write ENOENT"))],
    ["missing scratch", Buffer.from(serial.toString().replace("scratch write-read-delete tmpfs\n", ""))],
    ["wrong route result", Buffer.from(serial.toString().replace("ENETUNREACH", "ETIMEDOUT"))],
    ["substituted nonce", Buffer.from(serial.toString().replaceAll(id, "f".repeat(32)))],
    ["extra frame", Buffer.concat([serial, serial])],
    ["malformed byte", Buffer.concat([serial, Buffer.from([0xff])])],
    ["truncated", serial.subarray(0, -1)],
    ["oversized", Buffer.alloc(16_385)],
  ] as const)("rejects %s even with a matching capture digest", (_label, capture) => {
    const { input, authority } = fixture({ capture });
    expect(() => reviewHostIsolation(input, authority)).toThrow();
    expect(authority.verify).not.toHaveBeenCalled();
  });

  it.each([
    { terminal: "unknown" }, { terminal: "request-stop-sent" }, { canary_after: hash("changed") },
    { elapsed_ms: 60_001 }, { observed_at: at(61.001) }, { configuration: null },
    { capture: null }, { host: hash("other host") }, { release: true },
  ])("rejects an inconsistent observation (%j)", (report) => {
    const { input, authority } = fixture({ report });
    expect(() => reviewHostIsolation(input, { ...authority, now: at(65) })).toThrow();
    expect(authority.verify).not.toHaveBeenCalled();
  });

  it("rejects stale, unbound, replayed, or unauthenticated observations", () => {
    const { input, authority } = fixture();
    const other = fixture({ request: { kernel: hash("different pinned kernel") } });
    expect(() => reviewHostIsolation(input, { ...authority, expectedRequest: other.authority.expectedRequest }))
      .toThrow("HOST_ISOLATION_BINDING");
    expect(() => reviewHostIsolation({ ...other.input }, { ...other.authority, verify: authority.verify }))
      .toThrow("UNAUTHENTICATED");
    expect(() => reviewHostIsolation(input, { ...authority, expectedReport: other.authority.expectedReport }))
      .toThrow("HOST_ISOLATION_BINDING");
    expect(() => reviewHostIsolation(input, { ...authority, now: at(125) })).toThrow("HOST_ISOLATION_TIME");
    expect(() => reviewHostIsolation(input, { ...authority, reviewedRuns: new Set([id]) })).toThrow("HOST_ISOLATION_REPLAY");
    expect(() => reviewHostIsolation(input, { ...authority, verify: undefined })).toThrow("UNAUTHENTICATED");
    expect(() => reviewHostIsolation(input, { ...authority, verify: () => ({ verified: true }) }))
      .toThrow("UNAUTHENTICATED");
    expect(() => reviewHostIsolation({ ...input, captureBytes: Buffer.from("substituted") }, authority))
      .toThrow("HOST_ISOLATION_CAPTURE");
  });

  it.each([
    { status: "unsupported", reason: "platform", terminal: "not-started", configuration: null },
    { status: "refused", reason: "preboot", terminal: "not-started", configuration: null },
    { status: "refused", reason: "configuration-only", terminal: "not-started" },
    { status: "cleanup_uncertain", reason: "terminal-unproven", terminal: "unknown" },
  ])("preserves %j without promoting it", (report) => {
    const { input, authority } = fixture({
      request: { purpose: report.reason === "configuration-only" ? "check" : "run" },
      report: { ...report, capture: null, canary_before: null, canary_after: null },
      capture: Buffer.alloc(0),
    });
    expect(reviewHostIsolation(input, authority)).toEqual({
      disposition: report.status, reference: authority.expectedReport, authority: "none",
    });
    expect(authority.verify).toHaveBeenCalledTimes(1);
    expect(() => reviewHostIsolation(input, { ...authority, verify: () => false })).toThrow("UNAUTHENTICATED");
  });
});
