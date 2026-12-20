import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const adapters = new URL("../tools/codex/goal-framework/adapters/", import.meta.url);
const { bindLocalPilotInput, isLocalRoleSession, localAppServerPorts, openLocalRoles, readLocalReviewerKey,
  localForegroundInput, openLocalForegroundHost, readLocalForegroundManifest, verifyOfflineFixtureBilling, runLocalOfflineFixture,
  verifyLocalResourceClock,
  bindSavedLocalRepair, prepareLocalRepairCapability, localRepairNativeHost,
  readLocalNativePublication, retainLocalIndependentReview, verifyLocalIndependentReview, verifyLocalMediatorAdmission, verifyLocalPublishedRefs } =
  await import(new URL("local-pilot-host.mjs", adapters).href);
const { runSupervisedPilot } = await import(new URL("../supervised-pilot.mjs", adapters).href);
const { decodeSignedForegroundRecord, foregroundHostFiles, verifyForegroundHostFiles, requireForegroundCode } =
  await import(new URL("../local-pilot.mjs", adapters).href);
const { observeOfflineNodeExecutable, verifyHostFile } = await import(new URL("../authorization.mjs", adapters).href);

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("foreground code authority", () => {
  it("checks the full production import closure before loading it and refuses substituted files and imports", () => {
    const source = fileURLToPath(new URL("../", import.meta.url));
    const root = mkdtempSync(join(realpathSync(homedir()), "gf-host-trust-"));
    chmodSync(root, 0o700);
    try {
      const pins: Record<string, string> = {};
      for (const name of foregroundHostFiles as string[]) {
        const path = join(root, name);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        copyFileSync(join(source, name), path);
        pins[name] = hash(readFileSync(path));
      }
      expect(verifyForegroundHostFiles(root, pins).size).toBe(foregroundHostFiles.length);
      expect(() => requireForegroundCode(root, "a".repeat(64))).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      const module = "tools/ci/goal-framework-evidence.mjs";
      const missing = { ...pins };
      delete missing[module];
      expect(() => verifyForegroundHostFiles(root, missing)).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      expect(() => verifyForegroundHostFiles(root, { ...pins, "extra.mjs": pins[module] })).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      const path = join(root, module);
      const original = readFileSync(path);
      writeFileSync(path, Buffer.concat([original, Buffer.from("\n// substitution\n")]));
      expect(() => verifyForegroundHostFiles(root, pins)).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      writeFileSync(path, original);
      chmodSync(path, 0o666);
      expect(() => verifyForegroundHostFiles(root, pins)).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      chmodSync(path, 0o600);
      unlinkSync(path);
      symlinkSync(join(source, module), path);
      expect(() => verifyForegroundHostFiles(root, pins)).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      unlinkSync(path);
      writeFileSync(path, original, { mode: 0o600 });
      const hardlink = join(root, "hardlink");
      linkSync(path, hardlink);
      expect(() => verifyHostFile(path, pins[module])).toThrow("HOST_FILE_IDENTITY");
      expect(() => verifyForegroundHostFiles(root, pins)).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");
      // The offline observation cannot be applied to an arbitrary hardlinked
      // file even if its bytes match a signed pin.
      expect(() => observeOfflineNodeExecutable({ path, digest: pins[module] })).toThrow("LOCAL_HOST_RUNTIME_UNVERIFIED");
      unlinkSync(hardlink);
      const alternate = join(root, "alias");
      symlinkSync(root, alternate);
      expect(() => verifyForegroundHostFiles(alternate, pins)).toThrow("LOCAL_DELEGATION_HOST_UNVERIFIED");

      // Load the complete real supervisor/host graph in a fresh process. No
      // manifest or role capability is created and no provider is contacted.
      const probe = `
import { registerHooks } from 'node:module';
import { foregroundImportHooks, verifyForegroundHostFiles } from './tools/codex/goal-framework/local-pilot.mjs';
const files = verifyForegroundHostFiles(process.cwd(), JSON.parse(process.argv[1]));
const hooks = registerHooks(foregroundImportHooks(files));
try {
  await import('./tools/codex/goal-framework/adapters/local-pilot-host.mjs');
  await import('./tools/codex/goal-framework/supervised-pilot.mjs');
  await import('./tools/codex/goal-framework/review-evidence.mjs');
  for (const specifier of ['./extra.mjs', 'typescript', './tools/codex/goal-framework/events.mjs?different']) {
    try { await import(specifier); throw new Error('unlisted import admitted'); }
    catch (error) { if (error.message !== 'LOCAL_DELEGATION_HOST_UNVERIFIED') throw error; }
  }
} finally { hooks.deregister(); }
`;
      writeFileSync(join(root, "extra.mjs"), "throw new Error('unauthenticated module evaluated');\n");
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe, JSON.stringify(pins)], {
        cwd: root, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8", timeout: 15_000, maxBuffer: 8192,
      });
      expect(child.error).toBeUndefined();
      expect(child.stderr).toBe("");
      expect(child.status).toBe(0);
      const mediator = join(root, "tools/codex/goal-framework/mutation-mediator.py");
      const python = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('mediator', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
assert set(json.loads(sys.argv[2])) == module.DELEGATED_HOST_FILES
`, mediator, JSON.stringify(foregroundHostFiles)], {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8", timeout: 5000, maxBuffer: 4096,
      });
      expect(python.error).toBeUndefined();
      expect(python.stderr).toBe("");
      expect(python.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);

  it("rejects old, expired and substituted independently signed code records", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const expected = "GF_LOCAL_NATIVE_ADMISSION_V3";
    const bytes = (schema: string, expiresAt: number) => Buffer.from(JSON.stringify({ schema, expiresAt }));
    const current = bytes(expected, Date.now() + 60_000);
    const signature = sign("sha256", current, privateKey);
    expect(decodeSignedForegroundRecord(current, signature, publicKey, expected).schema).toBe(expected);
    for (const older of [bytes("GF_LOCAL_NATIVE_ADMISSION_V2", Date.now() + 60_000), bytes(expected, Date.now() - 1)]) {
      expect(() => decodeSignedForegroundRecord(older, sign("sha256", older, privateKey), publicKey, expected))
        .toThrow("LOCAL_ACTIVATION_UNVERIFIED");
    }
    expect(() => decodeSignedForegroundRecord(current, signature,
      generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey, expected)).toThrow("LOCAL_ACTIVATION_SIGNATURE");
  });
});

describe("local foreground role boundary", () => {
  it("authenticates only canonical fresh ledger clock evidence above the replay high-water mark", () => {
    const now = Date.parse("2026-12-18T10:00:00.000Z");
    const binding = { now: new Date(now - 1).toISOString(), ledger_high_water_ms: now - 2 };
    expect(verifyLocalResourceClock(binding, now)).toBe(true);
    expect(verifyLocalResourceClock({ ...binding, now: now - 1 }, now)).toBe(false);
    expect(verifyLocalResourceClock({ ...binding, ledger_high_water_ms: now }, now)).toBe(false);
    expect(verifyLocalResourceClock({ ...binding, now: new Date(now + 1).toISOString() }, now)).toBe(false);
    expect(verifyLocalResourceClock({ ...binding, now: new Date(now - 2000).toISOString(), ledger_high_water_ms: now - 2000 }, now)).toBe(false);
  });

  it("rejects a fabricated signed foreground capability before role or credential access", async () => {
    const supplied = new Proxy({}, { get() { throw new Error("unexpected caller access"); } });
    expect(() => localForegroundInput(supplied)).toThrow("LOCAL_ACTIVATION_UNVERIFIED");
    await expect(openLocalForegroundHost(supplied, new AbortController().signal)).rejects.toThrow("LOCAL_ACTIVATION_UNVERIFIED");
  });

  it("refuses an unpinned manifest before accessing its signature or reviewer key", () => {
    const inaccessible = new Proxy({}, { get() { throw new Error("unexpected authority access"); } });
    expect(() => readLocalForegroundManifest({ record: { path: "relative.json", digest: "a".repeat(64) },
      signature: inaccessible, reviewerKey: inaccessible })).toThrow(process.platform === "darwin" && process.getuid!() > 0 ?
      "LOCAL_PATH_PIN" : "LOCAL_ROLE_PLATFORM_OR_IDENTITY");
  });

  it("rejects unbranded fixture billing and a credential-bearing offline protocol before launch", () => {
    expect(() => verifyOfflineFixtureBilling({}, {}, "/tmp/foreign-ledger")).toThrow("LOCAL_OFFLINE_FIXTURE_UNVERIFIED");
    expect(() => runLocalOfflineFixture({ task: { profile: "offline-fixture", cwd: "/tmp/fixture", workerEnvironment: { GH_TOKEN: "fixture" } },
      host: { profile: "offline-fixture", root: "/tmp/fixture" } })).toThrow("LOCAL_OFFLINE_FIXTURE_UNVERIFIED");
  });

  it("does not let an arbitrary port or role claim form a native app-server session", () => {
    const fabricated = { implementation: { processBinding: { roleRunner: {}, roleChild: {} } } };
    expect(isLocalRoleSession(fabricated)).toBe(false);
    expect(() => localAppServerPorts(fabricated, () => ({ profile: "native-local" }))).toThrow("LOCAL_ROLE_SESSION_UNVERIFIED");
    expect(() => bindLocalPilotInput(fabricated, {})).toThrow("LOCAL_ACTIVATION_UNVERIFIED");
    expect(() => verifyLocalMediatorAdmission(fabricated, {})).toThrow("LOCAL_ROLE_SESSION_UNVERIFIED");
  });

  it("rejects a caller-selected reviewer key before reading task or role configuration", () => {
    expect(() => readLocalReviewerKey({ path: "/tmp/substituted-reviewer.pem", digest: "a".repeat(64) }, [501, 502]))
      .toThrow("LOCAL_REVIEWER_TRUST_ROOT");
  });

  it("cannot manufacture independent review provenance from caller-provided role and disposition claims", () => {
    const fabricated = { review: { generation: 1, lastExit: { code: 0 }, observeRunner: () => [{}] } };
    const outcome = { closure: { status: "REPAIR_REVIEWED" } };
    expect(() => retainLocalIndependentReview(fabricated, { outcome, terminal: { outcome: "completed" } }))
      .toThrow("LOCAL_REVIEW_PROVENANCE_UNVERIFIED");
    expect(() => verifyLocalIndependentReview(fabricated, { item: {}, recommendation: { outcome },
      ref: { id: "local-independent-review-1", digest: "a".repeat(64) } }))
      .toThrow("LOCAL_REVIEW_PROVENANCE_UNVERIFIED");
  });

  it("refuses prospective and saved repair authority without an actual initial native admission", () => {
    const fabricated = { implementation: {}, review: {} };
    expect(() => prepareLocalRepairCapability(fabricated, {})).toThrow("LOCAL_REPAIR_ADMISSION_UNVERIFIED");
    expect(() => bindSavedLocalRepair(fabricated, { number: 1, body: "amended" }))
      .toThrow("LOCAL_REPAIR_ADMISSION_UNVERIFIED");
    expect(() => localRepairNativeHost(fabricated, {})).toThrow("LOCAL_REPAIR_ADMISSION_UNVERIFIED");
    expect(() => verifyLocalPublishedRefs(fabricated, {}, { MEDIATOR: { phase: "finish", pending: null } }))
      .toThrow("LOCAL_REMOTE_REF_UNVERIFIED");
    expect(() => readLocalNativePublication(fabricated, {}, { disposition: "published", receipt: "a".repeat(64) }))
      .toThrow("LOCAL_NATIVE_PUBLICATION_UNVERIFIED");
  });

  it("holds an unwitnessed native implementation before consulting legacy credentials", async () => {
    const input = { runtimes: { implementation: { profile: { runtime: "codex-app-server-0.172.0" } } } };
    const access: string[] = [];
    const host = new Proxy({}, { get(_target, name) { access.push(String(name)); throw new Error("unexpected host access"); } });
    const result = await runSupervisedPilot(input, host, new AbortController().signal);
    expect(result).toMatchObject({ status: "HELD", reason: "WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE",
      publication: "NATIVE_PUBLICATION_UNSUPPORTED", phase: "ADMISSION" });
    expect(access).toEqual([]);
  });

  it("refuses same-account or unsupported-platform role startup before invoking sudo", async () => {
    await expect(openLocalRoles({ implementation: { uid: 501 }, review: { uid: 501 } },
      new AbortController().signal)).rejects.toThrow("LOCAL_ROLE_PLATFORM_OR_IDENTITY");
  });

  it("checks each private auth pin against the actual file and refuses a swapped login pin", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "gf-auth-pin-"));
    try {
      const homes = [join(root, "implementation"), join(root, "review")];
      const pins = homes.map((home, index) => {
        mkdirSync(home, { mode: 0o700 });
        const bytes = Buffer.from(JSON.stringify({ fixture: index }));
        writeFileSync(join(home, "auth.json"), bytes, { mode: 0o600 });
        return { codexHome: home, authDigest: hash(bytes) };
      });
      const script = `import json, os, runpy, sys
runner = runpy.run_path(sys.argv[1])
verify = runner['verify_provider_session']
roles = json.loads(sys.stdin.read())
for role in roles:
    role['uid'] = os.getuid()
    verify(role)
for role, other in zip(roles, reversed(roles)):
    try:
        verify(dict(role, authDigest=other['authDigest']))
    except runner['Refused']:
        continue
    raise RuntimeError('swapped auth pin accepted')`;
      const child = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", script, fileURLToPath(new URL("local-role-runner.py", adapters))], {
        input: JSON.stringify(pins), env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8", timeout: 5000, maxBuffer: 4096,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stdout).toBe("");
      expect(child.stderr).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an arbitrary command record on the role-runner startup pipe", () => {
    const child = spawnSync("/usr/bin/python3", ["-I", "-B", fileURLToPath(new URL("local-role-runner.py", adapters))], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      input: JSON.stringify({ type: "start", command: ["fixture-command"] }) + "\n",
      encoding: "utf8", timeout: 5000, maxBuffer: 4096, killSignal: "SIGKILL",
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe("");
  });
});
