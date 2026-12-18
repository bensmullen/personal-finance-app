import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const adapters = new URL("../tools/codex/goal-framework/adapters/", import.meta.url);
const { bindLocalPilotInput, isLocalRoleSession, localAppServerPorts, openLocalRoles, readLocalReviewerKey,
  localForegroundInput, openLocalForegroundHost, verifyOfflineFixtureBilling, runLocalOfflineFixture,
  bindSavedLocalRepair, prepareLocalRepairCapability, localRepairNativeHost,
  readLocalNativePublication, retainLocalIndependentReview, verifyLocalIndependentReview, verifyLocalMediatorAdmission, verifyLocalPublishedRefs } =
  await import(new URL("local-pilot-host.mjs", adapters).href);
const { runSupervisedPilot } = await import(new URL("../supervised-pilot.mjs", adapters).href);

describe("local foreground role boundary", () => {
  it("rejects a fabricated signed foreground capability before role or credential access", async () => {
    const supplied = new Proxy({}, { get() { throw new Error("unexpected caller access"); } });
    expect(() => localForegroundInput(supplied)).toThrow("LOCAL_ACTIVATION_UNVERIFIED");
    await expect(openLocalForegroundHost(supplied, new AbortController().signal)).rejects.toThrow("LOCAL_ACTIVATION_UNVERIFIED");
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
