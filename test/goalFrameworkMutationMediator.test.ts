import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { call, primary, publication, repair, setupMediator, update, worker } from "./fixtures/goalFramework/mediator/harness.js";

describe("offline V3 mutation mediator", () => {
  it("cross-checks authenticated ref responses with the original Git policy before and after publication", async () => {
    const f = setupMediator();
    const entry = fileURLToPath(new URL("../tools/codex/goal-framework/mutation-mediator.py", import.meta.url));
    const probe = fileURLToPath(new URL("./fixtures/goalFramework/mediator/ref-evidence.py", import.meta.url));
    const checkRefs = () => {
      const child = spawnSync("/usr/bin/python3", ["-I", "-B", probe, entry, f.policy, f.config], {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", timeout: 20_000, maxBuffer: 4096,
      });
      expect(child.error).toBeUndefined();
      expect(child.stderr).toBe("");
      expect(child.status).toBe(0);
    };
    try {
      const before = f.observe();
      checkRefs();
      expect(f.observe()).toEqual(before);
      const prepared = await f.prepare();
      expect(prepared.status).toBe("prepared");
      for (const [index, operation] of publication.entries()) {
        expect(await f.invoke(call(operation, index + 1, prepared.authorization))).toMatchObject({ status: "applied" });
      }
      expect(await f.close(prepared.authorization)).toMatchObject({ status: "published" });
      f.configure("amended", f.pointer().sha256);
      const published = f.observe();
      const receipt = f.pointer();
      checkRefs();
      expect(f.observe()).toEqual(published);
      expect(f.pointer()).toEqual(receipt);
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it("checks delegated scope against the actual V3 parser before admitting any changed paths or policy", () => {
    const entry = fileURLToPath(new URL("../tools/codex/goal-framework/mutation-mediator.py", import.meta.url));
    const policy = fileURLToPath(new URL("../.codex/hooks/pfm-policy.py", import.meta.url));
    const source = `
import importlib.util
import os
from pathlib import Path
import sys
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
mediator = load('mediator', sys.argv[1])
policy = load('policy', sys.argv[2])
body = '''PFM_TASK_V3
TASK_KIND: product
TARGET_BRANCH: codex/mediator-fixture
DEPENDENCY_POLICY: locked

ALLOWED_PATHS:
- src/primary.ts

OBJECTIVE:
Fixture change.

ACCEPTANCE:
Fixture acceptance.
'''
scope = {'dependencyPolicy': 'locked', 'taskKind': 'product', 'paths': ['src/primary.ts']}
errors, values, paths = policy.validate_task(body)
assert not errors, errors
mediator.verify_delegated_scope(scope, values, paths)
for changed in [body.replace('src/primary.ts', 'src/**'), body.replace('locked', 'manifest_edit'),
                body.replace('TASK_KIND: product', 'TASK_KIND: repair')]:
    errors, values, paths = policy.validate_task(changed)
    assert not errors, errors
    try:
        mediator.verify_delegated_scope(scope, values, paths)
    except mediator.Hold as error:
        assert str(error) == 'MEDIATOR_DELEGATION_SCOPE_CHANGED'
    else:
        raise AssertionError('Changed scope accepted')
delegation = dict(scope, inputDigest='a' * 64, activationBinding='b' * 64, controlRoot='/private-control',
                  implementationUid=os.getuid() + 1001, reviewUid=os.getuid() + 1002, revision=1,
                  goal={'issue': 10, 'revision': 1, 'control': 'c' * 64}, lineage='fixture-lineage',
                  maxRepairs=1, maxWorkerTurns=2, hostFiles={})
for altered, expected in [(dict(delegation, maxRepairs=2), 'MEDIATOR_DELEGATION_UNVERIFIED'),
                          (dict(delegation, reviewUid=delegation['implementationUid']), 'MEDIATOR_DELEGATION_UNVERIFIED'),
                          (delegation, 'MEDIATOR_DELEGATION_HOST_UNVERIFIED')]:
    try:
        mediator.native_initial_delegation({'delegation': altered}, {}, Path('/fixture-target'))
    except mediator.Hold as error:
        assert str(error) == expected
    else:
        raise AssertionError('Unverified delegation accepted')
`;
    const child = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", source, entry, policy], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8", timeout: 5000, maxBuffer: 4096,
    });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
  });
  it("refuses to promote a disposable fixture to native authority", async () => {
    const f = setupMediator();
    try {
      const before = f.observe();
      expect(await f.invokeNative({ method: "prepare", ...worker })).toMatchObject({ status: "held" });
      const config = JSON.parse(readFileSync(f.config, "utf8"));
      writeFileSync(f.config, JSON.stringify({ ...config, profile: "native-local" }));
      expect(await f.invokeNative({ method: "prepare", ...worker })).toMatchObject({ status: "held" });
      expect(await f.prepare()).toMatchObject({ status: "held" });
      expect(f.observe()).toEqual(before);
      expect(existsSync(f.draftReceipt)).toBe(false);
    } finally {
      await f.dispose();
    }
  }, 20_000);

  it("reads back the actual first call, publishes one draft, and binds a fresh repair to the closed receipt", async () => {
    const f = setupMediator();
    try {
      const prepared = await f.prepare();
      expect(prepared.status).toBe("prepared");
      const first = prepared.authorization;
      const baseConfig = f.gitRoot("config", "--local", "--list").split("\n");
      expect(f.receipt()).toMatchObject({ ACTIVE: false, PREPARED: true });
      for (const [index, operation] of publication.entries()) {
        expect(await f.invoke(call(operation, index + 1, first))).toEqual({
          status: "applied", authorization: first, callId: "call-" + (index + 1),
        });
        expect(f.receipt()).toMatchObject({ ACTIVE: true, PREPARED: false, ADMISSION_TOOL_USE_ID: "call-1",
          MEDIATOR: { pending: null, transport: worker } });
      }
      const published = await f.close(first);
      expect(published).toMatchObject({ status: "published", authorization: first,
        head: f.gitRoot("rev-parse", "@{u}") });
      expect(f.receipt()).toMatchObject({ ACTIVE: false, PREPARED: false, CLOSED_HEAD: published.head,
        STOP_DISPOSITION: "published", ADMISSION_TOOL_USE_ID: "call-1" });
      const draft = readFileSync(f.draftReceipt, "utf8");
      expect(JSON.parse(draft)).toMatchObject({ number: 1, base: "main", head: "codex/mediator-fixture", draft: true });
      const pushedConfig = f.gitRoot("config", "--local", "--list").split("\n");
      const nonTracking = (line: string) => !line.startsWith("branch.codex/mediator-fixture.");
      expect(pushedConfig.filter(nonTracking)).toEqual(baseConfig.filter(nonTracking));
      expect(pushedConfig.some((line: string) => line.startsWith("credential."))).toBe(false);

      f.configure("amended", f.pointer().sha256);
      const second = await f.prepare(repair);
      expect(second).toMatchObject({ status: "prepared" });
      expect(second.authorization).not.toBe(first);
      const beforeRepair = f.observe();
      expect(await f.invoke(call(publication[0], 1, first))).toMatchObject({ status: "held" });
      expect(await f.close(first)).toMatchObject({ status: "held" });
      expect(f.observe()).toEqual(beforeRepair);
      const followUp = [{ tool: "patch", arguments: { patch: update("updated", "repaired") } }, ...publication.slice(1)];
      for (const [index, operation] of followUp.entries()) {
        expect(await f.invoke(call(operation, index + 1, second.authorization, repair))).toMatchObject({ status: "applied" });
      }
      expect(await f.close(second.authorization, repair)).toMatchObject({ status: "published" });
      expect(f.receipt()).toMatchObject({ MEDIATOR: { transport: repair }, STOP_DISPOSITION: "published" });
      expect(f.observe()).toMatchObject({ worktree: "", content: "repaired\n" });
      expect(readFileSync(f.draftReceipt, "utf8")).toBe(draft);
      expect(f.gitRoot("config", "--local", "--list").split("\n")).toEqual(pushedConfig);
    } finally {
      await f.dispose();
    }
  }, 40_000);

  it("refuses persisted even allowlisted Git credential helpers before preparation", async () => {
    const f = setupMediator();
    try {
      f.gitRoot("config", "credential.https://github.com.helper", "!/usr/local/bin/gh auth git-credential");
      const before = f.observe();
      expect(await f.prepare()).toMatchObject({ status: "held" });
      expect(f.observe()).toEqual(before);
      expect(existsSync(f.draftReceipt)).toBe(false);
    } finally {
      await f.dispose();
    }
  });

  it("cannot treat an unwritten or active partial task as published", async () => {
    const f = setupMediator();
    try {
      const before = f.observe();
      const prepared = await f.prepare();
      expect(await f.prepare(repair)).toMatchObject({ status: "held" });
      expect(await f.close(prepared.authorization, worker, "interrupted")).toMatchObject({ status: "blocked", head: before.head });
      expect(f.receipt()).toMatchObject({ ACTIVE: false, PREPARED: false, STOP_DISPOSITION: "blocked" });
      expect(f.observe()).toEqual(before);
      f.configure("amended", f.pointer().sha256);
      const repaired = await f.prepare(repair);
      expect(await f.invoke(call(publication[0], 1, repaired.authorization, repair))).toMatchObject({ status: "applied" });
      const partial = f.observe();
      const heldReceipt = f.pointer();
      expect(await f.close(repaired.authorization, repair, "failed")).toMatchObject({ status: "held" });
      expect(f.pointer()).toEqual(heldReceipt);
      expect(f.observe()).toEqual(partial);
    } finally {
      await f.dispose();
    }
  }, 20_000);

  it("refuses native alternate effects and repeated calls while preserving the same writer", async () => {
    const f = setupMediator();
    try {
      const prepared = await f.prepare();
      const first = call(publication[0], 1, prepared.authorization);
      expect(await f.invoke(first)).toMatchObject({ status: "applied" });
      const observed = f.observe();
      const pointer = f.pointer();
      for (const [tool_name, command] of [["Bash", "git add -A"], ["apply_patch", update("updated", "alternate")]]) {
        expect(f.native({ hook_event_name: "PreToolUse", tool_name, tool_input: { command }, tool_use_id: "alternate" }))
          .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      }
      expect(f.native({ hook_event_name: "Stop", last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: fixture" }))
        .toMatchObject({ decision: "block" });
      expect(await f.invoke(first)).toMatchObject({ status: "held", reason: "MEDIATOR_CALL_IDENTITY" });
      expect(await f.invoke({ ...call(publication[1], 2, prepared.authorization), callId: first.callId }))
        .toMatchObject({ status: "held", reason: "MEDIATOR_CALL_IDENTITY" });
      expect(await f.invoke({ ...call(publication[1], 2, prepared.authorization), argumentDigest: first.argumentDigest }))
        .toMatchObject({ status: "held", reason: "MEDIATOR_CALL_IDENTITY" });
      expect(f.observe()).toEqual(observed);
      expect(f.pointer()).toEqual(pointer);
    } finally { await f.dispose(); }
  }, 20_000);

  it.each(["mixed", "alias", "traversal", "protected", "unexpected-directive", "no-op", "manifest", "hardlink",
    "head", "index", "config", "changed-issue", "wrong-thread", "wrong-turn", "unknown-tool", "extra-argument",
    "missing-receipt", "foreign-receipt", "non-patch-first"])("denies %s before any target or remote effect", async (kind) => {
    const f = setupMediator();
    try {
      const prepared = await f.prepare();
      expect(prepared.status).toBe("prepared");
      let op = publication[0];
      let identity = worker;
      if (kind === "mixed") {
        op = { tool: "patch", arguments: { patch: update().replace("*** End Patch", "*** Add File: outside.txt\n+fixture\n*** End Patch") } };
      } else if (kind === "alias") {
        op = { tool: "patch", arguments: { patch: update("original", "updated", "./" + primary) } };
      } else if (kind === "traversal") {
        op = { tool: "patch", arguments: { patch: update("original", "updated", "src/../" + primary) } };
      } else if (kind === "protected") {
        op = { tool: "patch", arguments: { patch: update("original", "updated", ".codex/runtime/latest-task.json") } };
      } else if (kind === "unexpected-directive") {
        op = { tool: "patch", arguments: { patch: update().replace("@@", "*** Run: git status") } };
      } else if (kind === "no-op") {
        op = { tool: "patch", arguments: { patch: update("original", "original") } };
      } else if (kind === "manifest") {
        op = { tool: "patch", arguments: { patch: update('{"dependencies":{"fixture":"1.0.0"}}',
          '{"dependencies":{"fixture":"2.0.0"}}', "package.json") } };
      } else if (kind === "hardlink") {
        linkSync(join(f.root, primary), join(f.root, "src", "new.ts"));
      } else if (kind === "head") {
        f.gitRoot("commit", "--allow-empty", "-m", "Unexpected fixture move");
      } else if (kind === "index") {
        f.gitRoot("update-index", "--assume-unchanged", primary);
      } else if (kind === "config") {
        f.gitRoot("config", "user.email", "changed@example.invalid");
      } else if (kind === "changed-issue") {
        writeFileSync(f.liveIssue, f.issue("changed"));
      } else if (kind === "wrong-thread") {
        identity = { ...worker, threadId: "different-thread" };
      } else if (kind === "wrong-turn") {
        identity = { ...worker, turnId: "different-turn" };
      } else if (kind === "unknown-tool") {
        op = { tool: "shell", arguments: {} };
      } else if (kind === "extra-argument") {
        op = { ...op, arguments: { ...op.arguments, argv: ["git", "status"] } };
      } else if (kind === "missing-receipt") {
        unlinkSync(join(f.runtime, "latest-task.json"));
      } else if (kind === "foreign-receipt") {
        writeFileSync(join(f.runtime, "latest-task.json"), JSON.stringify({ ...f.pointer(), sha256: "f".repeat(64) }));
      } else if (kind === "non-patch-first") {
        op = publication[1];
      }
      const before = f.observe();
      const durable = readFileSync(join(f.runtime, worker.sessionId + "-" + worker.turnId + ".json"), "utf8");
      expect(await f.invoke(call(op, 1, prepared.authorization, identity))).toMatchObject({ status: "held" });
      expect(f.observe()).toEqual(before);
      expect(readFileSync(join(f.runtime, worker.sessionId + "-" + worker.turnId + ".json"), "utf8")).toBe(durable);
      expect(existsSync(join(f.root, "outside.txt"))).toBe(false);
    } finally {
      await f.dispose();
    }
  }, 15_000);

  it.each(["failure-after-admission", "deadline-after-admission"])("retains the first-write receipt on %s", async (fault) => {
    const f = setupMediator({ fault, wallMs: 4500 });
    try {
      const prepared = await f.prepare();
      expect(prepared.status).toBe("prepared");
      const before = f.observe();
      const request = call(publication[0], 1, prepared.authorization);
      expect(await f.invoke(request)).toMatchObject({ status: "held", reason: fault.startsWith("deadline") ?
        "MEDIATOR_DEADLINE" : "MEDIATOR_POLICY_FAILED" });
      expect(f.observe()).toEqual(before);
      expect(f.receipt()).toMatchObject({ ACTIVE: true, ADMISSION_TOOL_USE_ID: "call-1",
        MEDIATOR: { pending: { callId: "call-1", argumentDigest: request.argumentDigest } } });
      const heldReceipt = f.pointer();
      expect(await f.invoke(request)).toMatchObject({ status: "held", reason: "MEDIATOR_EFFECT_UNCERTAIN" });
      expect(await f.prepare(repair)).toMatchObject({ status: "held" });
      expect(f.pointer()).toEqual(heldReceipt);
      expect(f.observe()).toEqual(before);
    } finally {
      await f.dispose();
    }
  }, 20_000);
});
