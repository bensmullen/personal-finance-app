import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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

function requiredCapture(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Missing required Swift source capture");
  }
  return value;
}

describe("Darwin admission source contract (no native execution)", () => {
  const source = readFileSync(new URL(
    "../tools/codex/goal-framework/host-qualification/darwin-isolation.swift", import.meta.url,
  ), "utf8");
  const main = source.slice(source.indexOf("private func main()"));

  it("binds each admission seam to the extracted POSIX predicate", () => {
    const sections = [...source.matchAll(
      /^\/\/ BEGIN HOST ISOLATION NATIVE PATH FIXTURE\n([\s\S]*?)^\/\/ END HOST ISOLATION NATIVE PATH FIXTURE$/gm,
    )].map((match) => requiredCapture(match[1]));
    expect(sections).toHaveLength(2);
    const extracted = sections.join("");
    expect(extracted.split("\n").length).toBeLessThanOrEqual(110);
    expect(extracted).not.toMatch(/\b(import|Virtualization|_NSGetExecutablePath)\b/);
    expect(extracted).toContain("let resolved = realpath(path, nil)");
    expect(extracted).toContain("defer { free(resolved) }");
    expect(extracted).toContain("path.utf8.elementsEqual(expected.utf8)");
    expect(extracted).toContain("String(validatingUTF8: resolved)");
    expect(extracted).toContain("return canonical.utf8.elementsEqual(expected.utf8)");
    expect(source).not.toMatch(/resolvingSymlinksInPath|standardizedFileURL/);
    expect(source).toContain('isExactCanonicalPath("/private/tmp", expected: "/private/tmp")');
    expect(extracted).toContain("isExactCanonicalPath(path, expected: path)");
    expect(source).toContain("try privateDirectory(share)");
    expect(source).toContain("_NSGetExecutablePath(&bytes, &capacity) == 0");
    expect(source).toContain("String(validatingUTF8: bytes)");
    expect(source).toContain('let binary = input + "/darwin-isolation"');
    expect(source).toContain("try require(isExactCanonicalPath(selfPath(), expected: binary))\n"
      + "        _ = try pinned(binary, bootArtifactLimit, request.helper)");
    expect(extracted).toContain("entry.st_uid == geteuid()");
    expect(extracted).toContain("entry.st_nlink == 1");
    expect(extracted).toContain("O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK");
    expect(extracted).toContain("identity(entry) == identity(info)");
    expect(extracted).toContain("identity(info) == identity(after)");
  });

  it("reports ordered redacted admission failures without changing normal report outcomes", () => {
    const failures = [
      ["argumentsOrIdentity", 10], ["temporaryDirectory", 11], ["inputDirectory", 12],
      ["requestBytes", 13], ["requestBinding", 14], ["exclusiveOutput", 15], ["prebootReport", 16],
    ] as const;
    let previous = -1;
    for (const [name, code] of failures) {
      expect(source).toContain(`case ${name} = ${code}\n`);
      const position = main.indexOf(`throw AdmissionFailure.${name}`);
      expect(position).toBeGreaterThan(previous);
      previous = position;
    }
    expect(main).toContain('let input = "/private/tmp/pfm-host-input-" + args[2]');
    expect(main).toContain('let root = "/private/tmp/pfm-host-run-" + request.id');
    expect(main).toContain('try pinned(input + "/request.json", requestLimit, args[3])');
    expect(main).toContain([
      "        try require(encoder.encode(request) == bytes)",
      "    } catch {",
      "        throw AdmissionFailure.requestBytes",
      "    }",
      '    guard request.schema == "PFM_HOST_ISOLATION_REQUEST_V1"',
      "        && request.id == args[2] && request.purpose == args[1]",
      '        && ["arm64", "x86_64"].contains(request.arch)',
      "        && (1...60_000).contains(request.boot_ms) && (1...30_000).contains(request.cleanup_ms)",
      "        && [request.host, request.kernel, request.initramfs, request.probe, request.helper, request.control]",
      "            .allSatisfy({ hex($0, 64) })",
      "        && request.windowAllows(Date()) && request.host == hostIdentity()",
      "    else { throw AdmissionFailure.requestBinding }",
      '    let root = "/private/tmp/pfm-host-run-" + request.id',
      "    guard mkdir(root, 0o700) == 0 else { throw AdmissionFailure.exclusiveOutput }",
    ].join("\n"));
    expect(main).toContain('try run.report(status, reason, "not-started"');
    expect(main).toContain("catch let failure as AdmissionFailure {\n    exit(failure.rawValue)");
    expect(main).not.toMatch(/\b(print|debugPrint|fputs|perror)\(/);
    for (const [status, reason] of [
      ["unsupported", "platform"], ["unsupported", "entitlement"],
      ["refused", "preboot"], ["unsupported", "framework-configuration"],
    ]) {
      expect(main).toContain(`try preboot("${status}", "${reason}")\n        exit(2)`);
    }
    expect(source).toContain('try createFile(root + "/report.next", data)\n'
      + '        try require(rename(root + "/report.next", root + "/report.json") == 0)');
    expect(source).not.toMatch(/\b(unlink|removeItem)\b/);
  });

  it("checks the actual framework configuration and returns before capture or VM creation", () => {
    expect(source).toContain("boot.kernelURL == run.kernel && boot.initialRamdiskURL == run.ramdisk");
    expect(source).toContain("single.directory.url.path == run.share && single.directory.isReadOnly");
    expect(source).toContain("attachment.fileHandleForReading == nil && attachment.fileHandleForWriting === output");
    const check = 'if request.purpose == "check" {\n'
      + '        try preboot("refused", "configuration-only", inventory)\n        return\n    }';
    expect(main).toContain(check);
    const stages = [
      "inventory = try inspect(", "try config.validate()", check, 'open(root + "/serial.capture"',
      "_ = try pinned(run.kernel.path", "_ = try pinned(run.ramdisk.path", "run.canary() == before",
      "_ = try inspect(", "try config.validate()", "let vm = VZVirtualMachine(configuration:", ".start()",
    ];
    let previous = -1;
    for (const stage of stages) {
      const position = main.indexOf(stage, previous + 1);
      expect(position).toBeGreaterThan(previous);
      previous = position;
    }
  });
});

describe("boot diagnostic variant (offline contracts only)", () => {
  const directory = new URL("../tools/codex/goal-framework/host-qualification/", import.meta.url);
  const source = readFileSync(new URL("darwin-isolation.swift", directory), "utf8");
  const variant = (diagnostic: boolean) => {
    const extracted = source.replace(
      /^ *#if PFM_BOOT_DIAGNOSTIC\n([\s\S]*?)^ *#endif\n/gm, (_match, capture: unknown) => {
        const branches = requiredCapture(capture).split(/^ *#else\n/m);
        if (branches.length > 2 || branches.some((branch) =>
          branch.trim() === "" || /^\s*#(?:if|elseif|else|endif)\b/m.test(branch))) {
          throw new Error("Malformed PFM_BOOT_DIAGNOSTIC branches");
        }
        const enabled = requiredCapture(branches[0]);
        const disabled = branches.length === 2 ? requiredCapture(branches[1]) : "";
        return diagnostic ? enabled : disabled;
      },
    );
    if (extracted === source || /^\s*#if\b[^\n]*\bPFM_BOOT_DIAGNOSTIC\b/m.test(extracted)) {
      throw new Error("Incomplete PFM_BOOT_DIAGNOSTIC extraction");
    }
    return extracted;
  };
  const normal = variant(false);
  const diagnostic = variant(true);

  it("keeps the original witness exclusive to the normal build", () => {
    expect(normal).toContain("console=ttynull quiet loglevel=0 rdinit=/init ipv6.disable=1 pfm_run=");
    expect(normal).toContain('try run.report(pass ? "observed" : "refused", pass ? nil : "probe-failed", "stopped",');
    expect(normal).toContain("let pass = startedVM && guestStopped && !forcedStop && !failedCapture && eof");
    expect(normal).toContain("&& before == after && capture == frame(run.request.id)");
    expect(normal).toContain("_exit(pass ? 0 : 2)");
    expect(diagnostic).toContain("console=hvc0 loglevel=5 rdinit=/init ipv6.disable=1 pfm_run=");
    expect(diagnostic).not.toMatch(/console=ttynull|PFM_HOST_ISOLATION_GUEST_V1|capture == frame|"observed"|_?exit\(0\)/);
    expect(diagnostic).toMatch(/try run\.report\("refused", "probe-failed", "stopped",[\s\S]*?_exit\(2\)/);
    expect(diagnostic).not.toMatch(/\b(print|debugPrint|fputs|perror)\(/);
    for (const build of [normal, diagnostic]) {
      const check = build.indexOf('if request.purpose == "check" {');
      const capture = build.indexOf('open(root + "/serial.capture"');
      expect(check).toBeGreaterThan(build.indexOf("try config.validate()"));
      expect(capture).toBeGreaterThan(check);
      expect(build.indexOf("let vm = VZVirtualMachine(configuration:")).toBeGreaterThan(capture);
      expect(build.slice(check, capture)).toMatch(/"configuration-only"[\s\S]*return/);
      expect(build).toContain("fileHandleForReading: nil, fileHandleForWriting: pipe.fileHandleForWriting");
      expect(build).toContain('try require(rename(root + "/report.next", root + "/report.json") == 0)');
    }
  });

  it("binds a finite redacted sidecar to the run and preserves the stop boundary", () => {
    expect(normal).not.toContain("boot-diagnostic.jsonl");
    const sidecar = diagnostic.slice(diagnostic.indexOf("private final class Lifecycle"), diagnostic.indexOf("private final class Probe"));
    const cases = [...sidecar.matchAll(/^ +case ([A-Za-z, ]+)$/gm)]
      .flatMap((match) => requiredCapture(match[1]).split(", "));
    expect(cases).toEqual([
      "startRequested", "startSucceeded", "startFailed", "running", "guestDidStop", "stoppedWithError",
      "firstSerialByte", "serialReadFailed", "serialWriteFailed", "serialOverflow", "serialEOF",
      "bootDeadline", "forceStopRequested", "forceStopSucceeded", "forceStopFailed",
      "terminalStopped", "terminalUnknown",
    ]);
    for (const event of cases) expect(diagnostic).toContain(`.${event}`);
    expect(sidecar).toContain("seen.count < 32 && !seen.contains(event)");
    expect(sidecar).toContain("bytesWritten + data.count <= outputLimit");
    expect(sidecar).toContain("DispatchTime.now().uptimeNanoseconds - clock.uptimeNanoseconds");
    expect(sidecar).toContain('"authority": "none", "id": run.request.id, "digest": run.requestDigest');
    expect(sidecar).toContain('"variant": "PFM_BOOT_DIAGNOSTIC"');
    expect(sidecar).toContain('"terminal": "unknown"');
    expect(sidecar).toContain("O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600");
    expect(sidecar).toContain("try file.synchronize()");
    expect(sidecar).toContain("catch { failed = true }");
    expect(sidecar).not.toMatch(/localizedDescription|userInfo|request\.host|serial\.capture|UUID/);
    expect(diagnostic).toMatch(/try Lifecycle\(run\) } catch \{\s+try run\.report\("refused", "preboot", "not-started"/);
    expect(diagnostic.indexOf("try Lifecycle(run)")).toBeLessThan(diagnostic.indexOf("vm.start { result"));
    const start = diagnostic.slice(diagnostic.indexOf("func start() throws -> Never"), diagnostic.indexOf("func guestDidStop"));
    const provisional = start.indexOf('try run.report("cleanup_uncertain", "terminal-unproven", "unknown"');
    const watchdog = start.indexOf("watchdog.resume()");
    const request = start.indexOf("try lifecycle.recordRequired(.startRequested, clock)");
    const launch = start.indexOf("vm.start { result");
    expect(provisional).toBeGreaterThanOrEqual(0);
    expect(watchdog).toBeGreaterThan(provisional);
    expect(request).toBeGreaterThan(watchdog);
    expect(launch).toBeGreaterThan(request);
    expect(start.slice(request, launch).trimEnd()).toBe([
      "try lifecycle.recordRequired(.startRequested, clock)",
      "        try require(run.request.windowAllows(Date())",
      "            && DispatchTime.now() < clock + .milliseconds(run.request.boot_ms))",
    ].join("\n"));
    expect(sidecar).toMatch(/func recordRequired\(_ event: Event, _ clock: DispatchTime\) throws \{\s+try append\(/);
    expect(start).not.toMatch(/try\?|\.record\(\.startRequested/);
    expect(start.slice(launch)).not.toMatch(/\btry\b|recordRequired/);
    expect(sidecar).toContain("func record(_ event: Event, _ clock: DispatchTime) {");
    expect(sidecar).toContain("do { try recordRequired(event, clock) } catch { failed = true }");
    expect(diagnostic).toContain("try Probe(run, vm, pipe, file, inventory, before).start()\n}");
    expect(diagnostic).toContain("catch {\n    // Preserve any capture and provisional uncertainty report. Never retry.\n    exit(2)\n}");
    expect(diagnostic).toMatch(/didStopWithError error: Error\) \{\s+lifecycle\?\.record\(\.stoppedWithError, clock\)\s+}/);
    expect(diagnostic).toContain("vm.state == .stopped && (guestStopped || forcedStopConfirmed)");
    expect(diagnostic).toContain("self.forcedStopConfirmed = error == nil");
    expect(diagnostic).toContain("watchdog.setEventHandler { _exit(3) }");
    expect(diagnostic).toContain("watchdog.schedule(deadline: clock + .milliseconds(run.request.total)");
    expect(diagnostic).toContain('(1...60_000).contains(request.boot_ms) && (1...30_000).contains(request.cleanup_ms)');
    expect(diagnostic).toContain("private let outputLimit = 16 * 1024");
    expect(diagnostic).toContain("min(buffer.count, remaining + 1)");
    expect(diagnostic).toContain("if count > remaining { failedCapture = true }");
    expect(diagnostic).toContain("|| failedCapture) && !forcedStop && vm.canStop");
    expect(diagnostic).toContain("capture.append(contentsOf: buffer[written..<(written + size)])");
    expect(diagnostic).toContain("try captureFile.synchronize()");
    expect(diagnostic).toContain('try run.report("cleanup_uncertain", "terminal-unproven", "unknown"');
    expect(diagnostic).not.toMatch(/\b(unlink|removeItem)\b/);
  });

  it.skipIf(process.platform !== "linux").each(["Derivation", "Refusals"])(
    "exercises diagnostic candidate %s against inert inputs",
    (selection) => {
      const script = fileURLToPath(new URL("./fixtures/goalFramework/hostIsolation/diagnostic_candidate.py", import.meta.url));
      const builder = fileURLToPath(new URL("diagnostic-candidate.py", directory));
      const result = spawnSync("python3", ["-IB", script, builder, selection], {
        encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024,
      });
      expect(result.error?.message, result.stderr).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(0);
    },
  );
});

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
  it("keeps a diagnostic refusal advisory even with the exact original frame", () => {
    const { input, authority } = fixture({ report: { mode: "darwin", status: "refused", reason: "probe-failed" } });
    expect(reviewHostIsolation(input, authority)).toEqual({
      disposition: "refused", reference: authority.expectedReport, authority: "none",
    });
    const diagnostic = fixture({ capture: Buffer.from(`PFM_BOOT_DIAGNOSTIC_COMPLETE_V1 ${id}\n`) });
    expect(() => reviewHostIsolation(diagnostic.input, diagnostic.authority)).toThrow("HOST_ISOLATION_GUEST_WITNESS");
    expect(diagnostic.authority.verify).not.toHaveBeenCalled();
  });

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
