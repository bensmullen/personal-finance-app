import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const adapters = new URL("../tools/codex/goal-framework/adapters/", import.meta.url);
const { isLocalRoleSession, localAppServerPorts, openLocalRoles } = await import(new URL("local-pilot-host.mjs", adapters).href);

describe("local foreground role boundary", () => {
  it("does not let an arbitrary port or role claim form a native app-server session", () => {
    const fabricated = { implementation: { processBinding: { roleRunner: {}, roleChild: {} } } };
    expect(isLocalRoleSession(fabricated)).toBe(false);
    expect(() => localAppServerPorts(fabricated, () => ({ profile: "native-local" }))).toThrow("LOCAL_ROLE_SESSION_UNVERIFIED");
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
