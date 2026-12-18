import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { branch, publication, setupMediator, worker } from "./fixtures/goalFramework/mediator/harness.js";

const adapters = new URL("../tools/codex/goal-framework/adapters/", import.meta.url);
const { runNativeAppServer, runOfflineAppServer } = await import(new URL("codex-app-server.mjs", adapters).href);
const { executeSupervisedCodex } = await import(new URL("codex-exec.mjs", adapters).href);

type Fixture = ReturnType<typeof setupMediator>;
type Chunk = { stream: "stdout" | "stderr"; bytes: Buffer };
type RecordValue = Record<string, any>;

function server(f: Fixture, options: {
  batch?: boolean; fault?: string; cleanup?: boolean; controller?: AbortController;
} = {}) {
  const thread = { cliVersion: "0.172.0", createdAt: 0, updatedAt: 0, cwd: f.root, ephemeral: true,
    id: worker.threadId, sessionId: worker.sessionId, model: "test-model", modelProvider: "test-provider",
    preview: "", projectId: null, source: "appServer", status: { type: "idle" }, turns: [] };
  const turn = { id: worker.turnId, status: "inProgress", items: [] };
  const session = { threadId: worker.threadId, turnId: worker.turnId };
  const messageItem = { type: "agentMessage", id: "fixture-message", text: "Fixture message" };
  const task = { profile: "offline-fixture", cwd: f.root, model: "test-model", provider: "test-provider",
    prompt: "Approved fixture task", workerEnvironment: {} };
  const received: RecordValue[] = [];
  const writes: RecordValue[] = [];
  const chunks: (Chunk | null)[] = [];
  let deliver: ((value: Chunk | null) => void) | undefined;
  let active = 0;
  let maximumActive = 0;
  let next = 0;
  const settlement: string[] = [];
  const emit = (chunk: Chunk | null) => deliver ? deliver(chunk) : chunks.push(chunk);
  const raw = (data: string, stream: Chunk["stream"] = "stdout") => emit({ stream, bytes: Buffer.from(data) });
  const packet = (...values: unknown[]) => raw(values.map((value) => JSON.stringify(value) + "\n").join(""));
  const complete = (status = "completed", items: RecordValue[] = []) => ({
    method: "turn/completed", params: { threadId: worker.threadId, turn: { ...turn, status, items } },
  });
  function operation(index: number) {
    const step = publication[index]!;
    const item = { type: "dynamicToolCall", namespace: "pfm", tool: step.tool, arguments: step.arguments,
      id: "tool-call-" + index, status: "inProgress" };
    return {
      item,
      start: { method: "item/started", params: { ...session, startedAtMs: 1, item } },
      call: { id: 50 + index, method: "item/tool/call",
        params: { ...session, callId: item.id, namespace: item.namespace, tool: item.tool, arguments: item.arguments } },
    };
  }
  function firstOperation(clientId: number) {
    const first = operation(next++);
    const reply = { id: clientId, result: { turn } };
    const start = { method: "turn/started", params: { threadId: worker.threadId, turn } };
    if (options.fault === "duplicate-key") {
      raw('{"id":3,"id":3,"result":{"turn":{"id":"fixture-turn","items":[],"status":"inProgress"}}}\n');
    } else if (options.fault === "approval") {
      packet(start, reply, { id: 92, method: "item/permissions/requestApproval", params: session });
    } else if (options.fault === "native-item") {
      packet(start, reply, { method: "item/started", params: { ...session, startedAtMs: 0,
        item: { type: "fileChange", id: "alternate-write", changes: [], status: "inProgress" } } });
    } else if (options.fault === "wrong-thread") {
      packet(start, reply, { ...first.call, params: { ...first.call.params, threadId: "other-thread" } });
    } else if (options.fault === "wrong-turn") {
      packet(start, reply, { ...first.call, params: { ...first.call.params, turnId: "other-turn" } });
    } else if (options.fault === "duplicate-call" || options.fault === "duplicate-rpc") {
      const other = operation(1).call;
      packet(start, reply, first.call, options.fault === "duplicate-call" ?
        { ...first.call, id: first.call.id + 1 } : { ...other, id: first.call.id });
    } else if (options.fault === "unknown-args") {
      packet(start, reply, { ...first.call, params: { ...first.call.params,
        arguments: { ...first.call.params.arguments, ref: "main" } } });
    } else if (options.fault === "telemetry-before-rpc" || options.fault === "telemetry-after-rpc" ||
        options.fault === "delta-call-identity") {
      const messageItem = { method: "item/started", params: { ...session, startedAtMs: 1,
        item: { type: "agentMessage", id: first.item.id, text: "Fixture message" } } };
      const messageDelta = { method: "item/agentMessage/delta", params: { ...session,
        itemId: first.item.id, delta: "Fixture message" } };
      packet(start, reply, ...(options.fault === "telemetry-before-rpc" ? [messageItem, first.call] :
        [first.call, options.fault === "delta-call-identity" ? messageDelta : messageItem]));
    } else if (["missing-item-type", "unknown-item-type", "extra-item-field", "wrong-item-namespace",
      "wrong-item-digest", "wrong-rpc-digest"].includes(options.fault ?? "")) {
      const item: RecordValue = { ...first.item };
      if (options.fault === "missing-item-type") delete item.type;
      if (options.fault === "unknown-item-type") item.type = "unknown";
      if (options.fault === "extra-item-field") item.rpcId = first.call.id;
      if (options.fault === "wrong-item-namespace") item.namespace = "other";
      if (options.fault === "wrong-item-digest" || options.fault === "wrong-rpc-digest") {
        item.arguments = { patch: "different valid argument" };
      }
      const event = { ...first.start, params: { ...first.start.params, item } };
      packet(start, reply, ...(options.fault === "wrong-rpc-digest" ? [event, first.call] : [first.call, event]));
    } else if (options.fault === "item-cap" || options.fault === "existing-at-cap") {
      const starts = Array.from({ length: 31 }, (_, index) => ({
        ...first.start, params: { ...first.start.params, item: { ...first.item, id: "item-" + index } },
      }));
      packet(start, reply, first.start, ...starts, ...(options.fault === "item-cap" ?
        [{ ...first.start, params: { ...first.start.params, item: { ...first.item, id: "overflow-item" } } }] :
        [first.call, complete()]));
    } else if (options.fault === "premature-terminal") {
      packet(start, reply, first.start, first.call, complete());
    } else if (options.fault === "item-without-rpc") {
      packet(start, reply, first.start, complete());
    } else if (options.fault === "foreign-resolved-rpc") {
      packet(start, reply, first.start, first.call, { method: "serverRequest/resolved",
        params: { threadId: worker.threadId, requestId: String(first.call.id) } });
    } else if (options.fault === "stderr") {
      raw("x".repeat(33 * 1024), "stderr");
    } else if (options.fault === "line") {
      raw("x".repeat(385 * 1024));
    } else if (options.fault === "aggregate") {
      raw("x".repeat(2 * 1024 * 1024 + 1));
    } else if (options.fault === "deadline") {
      // Keep the read pending until the adapter cancels it.
    } else if (options.fault === "cancel") {
      packet(start, reply);
    } else if (options.batch) {
      const second = operation(next++);
      packet(start, first.start, first.call, second.call, second.start,
        { method: "item/started", params: { ...session, startedAtMs: 1, item: messageItem } },
        { method: "item/agentMessage/delta", params: { ...session, itemId: messageItem.id, delta: messageItem.text } },
        { method: "item/completed", params: { ...session, completedAtMs: 2, item: messageItem } }, reply);
    } else {
      // Early frames are intentionally split across chunks.
      const bytes = JSON.stringify(start) + "\n";
      raw(bytes.slice(0, 13));
      raw(bytes.slice(13));
      packet(first.start, first.call, reply);
    }
  }
  const transport = {
    receive(signal: AbortSignal) {
      if (chunks.length) return Promise.resolve(chunks.shift()!);
      return new Promise<Chunk | null>((resolve, reject) => {
        signal.throwIfAborted();
        function cancel() {
          deliver = undefined;
          reject(signal.reason);
        }
        signal.addEventListener("abort", cancel, { once: true });
        deliver = (value) => {
          deliver = undefined;
          signal.removeEventListener("abort", cancel);
          resolve(value);
        };
      });
    },
    async send(line: string) {
      const message = JSON.parse(line);
      writes.push(message);
      if (message.method === "initialize") {
        packet({ id: message.id, result: { codexHome: "/fixture/codex", platformFamily: "unix",
          platformOs: "test", userAgent: "offline fixture" } });
      } else if (message.method === "thread/start") {
        packet({ method: "thread/started", params: { thread } },
          { id: message.id, result: { thread, cwd: f.root, model: task.model, modelProvider: task.provider,
            approvalPolicy: "never", approvalsReviewer: "user",
            sandbox: options.fault === "writable" ? { type: "workspaceWrite" } : { type: "readOnly", networkAccess: false } } });
      } else if (message.method === "turn/start") {
        firstOperation(message.id);
      } else if (message.method === "turn/interrupt") {
        packet({ id: message.id, result: {} }, complete("interrupted"));
        emit(null);
      } else if (message.result?.success === true) {
        const index = message.id - 50;
        const { item } = operation(index);
        const completedItem = { ...item, status: "completed", ...message.result };
        const resolved = { method: "serverRequest/resolved",
          params: { threadId: worker.threadId, requestId: message.id } };
        if (options.fault === "duplicate-resolved-rpc") {
          packet(resolved, resolved);
          return;
        }
        packet(resolved);
        if (options.fault === "foreign-completed-item" || options.fault === "different-completed-item") {
          packet({ method: "item/completed", params: { ...session, completedAtMs: 2,
            item: options.fault === "foreign-completed-item" ? { ...completedItem, id: "foreign-call" } :
              { ...completedItem, arguments: { patch: "different valid argument" } } } });
          return;
        }
        if (options.fault === "invalid-completed-token-count") {
          packet({ method: "item/completed", params: { ...session, completedAtMs: 2,
            contentTokenCount: -1, item: completedItem } });
          return;
        }
        packet({ method: "item/completed", params: { ...session, completedAtMs: 2,
          item: completedItem } });
        const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
        packet({ method: "thread/tokenUsage/updated", params: { ...session,
          tokenUsage: { last: usage, total: options.fault === "invalid-token-telemetry" ? { ...usage, inputTokens: -1 } : usage } } });
        if (options.fault === "invalid-token-telemetry") return;
        if (options.fault === "duplicate-terminal-item") {
          packet(complete("completed", [completedItem, completedItem]));
          emit(null);
        } else if (index === publication.length - 1) {
          const terminalItem = options.fault === "terminal-item-type-changed" ?
            { type: "agentMessage", id: completedItem.id, text: "Fixture message" } : completedItem;
          packet(complete("completed", options.batch ? [messageItem, terminalItem] : [terminalItem]));
          emit(null);
        } else if (next === index + 1) {
          const following = operation(next++);
          packet(following.start, following.call);
        }
      }
    },
    async shutdown() {
      const groupEmpty = await f.joinWork();
      const afterClose = received.some(({ method }) => method === "close");
      settlement.push(afterClose ? "post-close" : "pre-close");
      return { processExited: true,
        groupEmpty: groupEmpty && options.cleanup !== false && !(afterClose && options.fault === "residual-close-group"),
        settled: true };
    },
  };
  const mediator = async (request: RecordValue, signal: AbortSignal) => {
    received.push(request);
    active++;
    maximumActive = Math.max(maximumActive, active);
    try {
      if (options.fault === "terminal-during-effect" && request.tool === "patch") {
        packet(complete());
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => setImmediate(resolve), { once: true });
        });
        throw new Error("fixture effect cancelled before writing");
      }
      if (request.method === "close") {
        if (options.fault === "rejected-close") throw new Error("fixture port rejected before close");
        if (options.fault === "held-close") return { status: "held", reason: "MEDIATOR_PROCESS_UNVERIFIED" };
        if (options.fault === "unreaped-close") return { status: "held", reason: "MEDIATOR_CLEANUP_UNVERIFIED" };
        if (options.fault === "invalid-close") return { status: "published", authorization: request.authorization };
        if (options.fault === "timed-out-close") {
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => setImmediate(resolve), { once: true });
          });
          throw new Error("fixture close cancelled after caller deadline");
        }
      }
      const result = await f.invoke(request, signal);
      if (options.fault === "cancel" && request.method === "prepare") options.controller?.abort();
      if ((options.fault === "lost-commit" && request.tool === "commit") ||
          (options.fault === "lost-push" && request.tool === "push") ||
          (options.fault === "lost-pr" && request.tool === "create_draft_pr")) return { result: "lost acknowledgement" };
      if (options.fault === "lost-close" && request.method === "close" && result.status === "published") {
        throw new Error("fixture acknowledgement lost after closure");
      }
      return result;
    } finally { active--; }
  };
  const run = (wallMs = 45_000) => runOfflineAppServer({ task, transport, mediator, wallMs,
    cleanupMs: options.fault === "timed-out-close" ? 250 : 2500,
    signal: options.controller?.signal ?? new AbortController().signal });
  return { task, run, writes, received, settlement, active: () => active, maximumActive: () => maximumActive };
}

describe("offline 0.172.0 app-server profile", () => {
  it("uses early server identities, correlates concurrent calls, and closes through the real policy", async () => {
    const f = setupMediator();
    try {
      const fixture = server(f, { batch: true });
      const result = await fixture.run();
      expect(result, result.reason).toMatchObject({ status: "OFFLINE_CHECKPOINT", terminal: "completed" });
      const after = f.observe();
      expect(result.head).toBe(after.head);
      expect(f.gitRoot("rev-parse", "@{u}")).toBe(after.head);
      expect(after.remote.split("\n")).toContain(after.head + "\trefs/heads/" + branch);
      expect(after.worktree).toBe("");
      const pointer = f.pointer();
      const stateBytes = readFileSync(join(f.runtime, pointer.path));
      expect(createHash("sha256").update(stateBytes).digest("hex")).toBe(pointer.sha256);
      expect(fixture.settlement).toEqual(["pre-close", "post-close"]);
      expect(fixture.active()).toBe(0);
      expect(fixture.maximumActive()).toBe(1);
      expect(fixture.received.map(({ method, tool }) => tool ?? method)).toEqual([
        "prepare", "patch", "stage", "commit", "push", "create_draft_pr", "finish", "close",
      ]);
      const start = fixture.writes.find(({ method }) => method === "thread/start");
      expect(start?.params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only",
        dynamicTools: [{ type: "namespace", name: "pfm" }] });
      expect(start?.params.dynamicTools[0].tools.map(({ name }: { name: string }) => name))
        .toEqual(publication.map(({ tool }) => tool));
      expect(f.receipt()).toMatchObject({ ACTIVE: false, PREPARED: false, CLOSED_HEAD: after.head,
        STOP_DISPOSITION: "published", ADMISSION_TOOL_USE_ID: "tool-call-0",
        MEDIATOR: { transport: worker, phase: "finish" } });
    } finally { await f.dispose(); }
  }, 50_000);

  it.each([
    ["duplicate-key", "APP_SERVER_DUPLICATE_KEY"], ["approval", "APP_SERVER_SERVER_REQUEST_REFUSED"],
    ["native-item", "APP_SERVER_ITEM_UNSUPPORTED"], ["wrong-thread", "APP_SERVER_THREAD_IDENTITY"],
    ["wrong-turn", "APP_SERVER_TURN_IDENTITY"], ["duplicate-call", "APP_SERVER_CALL_IDENTITY"],
    ["duplicate-rpc", "APP_SERVER_CALL_IDENTITY"], ["unknown-args", "APP_SERVER_ARGUMENTS_REFUSED"],
    ["telemetry-before-rpc", "APP_SERVER_CALL_IDENTITY"], ["telemetry-after-rpc", "APP_SERVER_CALL_IDENTITY"],
    ["delta-call-identity", "APP_SERVER_CALL_IDENTITY"],
    ["missing-item-type", "APP_SERVER_ITEM_UNSUPPORTED"], ["unknown-item-type", "APP_SERVER_ITEM_UNSUPPORTED"],
    ["extra-item-field", "APP_SERVER_PROTOCOL_UNSUPPORTED"], ["wrong-item-namespace", "APP_SERVER_PROTOCOL_UNSUPPORTED"],
    ["wrong-item-digest", "APP_SERVER_CALL_IDENTITY"], ["wrong-rpc-digest", "APP_SERVER_CALL_IDENTITY"],
    ["item-cap", "APP_SERVER_CALL_IDENTITY"], ["existing-at-cap", "APP_SERVER_TURN_STATE"],
    ["item-without-rpc", "APP_SERVER_CALL_STATE"], ["foreign-resolved-rpc", "APP_SERVER_CALL_IDENTITY"],
    ["premature-terminal", "APP_SERVER_TURN_STATE"],
    ["stderr", "APP_SERVER_STDERR_LIMIT"], ["line", "APP_SERVER_LINE_LIMIT"], ["aggregate", "APP_SERVER_STDOUT_LIMIT"],
    ["deadline", "APP_SERVER_DEADLINE"], ["writable", "APP_SERVER_EFFECTIVE_POLICY_CHANGED"],
  ])("holds %s before mediation", async (fault, reason) => {
    const f = setupMediator();
    try {
      const before = f.observe();
      const fixture = server(f, { fault });
      expect(await fixture.run(1000)).toMatchObject({ status: "HELD", reason, cleanup: "verified" });
      expect(fixture.received).toEqual([]);
      expect(f.observe()).toEqual(before);
    } finally { await f.dispose(); }
  }, 10_000);

  it.each([
    ["foreign-completed-item", "APP_SERVER_CALL_STATE"],
    ["different-completed-item", "APP_SERVER_CALL_IDENTITY"],
    ["invalid-completed-token-count", "APP_SERVER_PROTOCOL_UNSUPPORTED"],
    ["invalid-token-telemetry", "APP_SERVER_PROTOCOL_UNSUPPORTED"],
    ["duplicate-terminal-item", "APP_SERVER_CALL_IDENTITY"],
    ["duplicate-resolved-rpc", "APP_SERVER_CALL_IDENTITY"],
  ])("holds %s after a single admitted patch", async (fault, reason) => {
    const f = setupMediator();
    try {
      const before = f.observe();
      const fixture = server(f, { fault });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason, cleanup: "verified" });
      expect(fixture.received.map(({ tool, method }) => tool ?? method)).toEqual(["prepare", "patch"]);
      expect(f.receipt()).toMatchObject({ ACTIVE: true, MEDIATOR: { phase: "patch" } });
      expect(f.observe()).toMatchObject({ head: before.head, index: before.index, remote: before.remote, content: "updated\n" });
    } finally { await f.dispose(); }
  }, 15_000);

  it("holds a terminal received during an outstanding effect and joins that effect", async () => {
    const f = setupMediator();
    try {
      const before = f.observe();
      const fixture = server(f, { fault: "terminal-during-effect" });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason: "APP_SERVER_TURN_STATE", cleanup: "verified" });
      expect(fixture.received.map(({ tool, method }) => tool ?? method)).toEqual(["prepare", "patch"]);
      expect(fixture.active()).toBe(0);
      expect(f.receipt()).toMatchObject({ ACTIVE: false, PREPARED: true });
      expect(f.observe()).toEqual(before);
    } finally { await f.dispose(); }
  }, 15_000);

  it.each(["missing", "invalid"])("holds on %s policy without a write", async (fault) => {
    const f = setupMediator({ fault });
    try {
      const before = f.observe();
      expect(await server(f).run()).toMatchObject({ status: "HELD", reason: "MEDIATOR_POLICY_FAILED" });
      expect(f.observe()).toEqual(before);
      expect(existsSync(join(f.runtime, "latest-task.json"))).toBe(false);
    } finally { await f.dispose(); }
  }, 15_000);

  it.each([
    ["lost-commit", "commit"], ["lost-push", "push"], ["lost-pr", "create_draft_pr"],
  ])("holds %s without repeating the mediated effect or closing", async (fault, phase) => {
    const f = setupMediator();
    try {
      const before = f.observe();
      const fixture = server(f, { fault });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason: "APP_SERVER_EFFECT_UNCERTAIN" });
      expect(f.receipt()).toMatchObject({ ACTIVE: true, ADMISSION_TOOL_USE_ID: "tool-call-0", MEDIATOR: { phase } });
      expect(fixture.received.filter(({ tool }) => tool === phase)).toHaveLength(1);
      expect(fixture.received.some(({ method }) => method === "close")).toBe(false);
      expect(f.observe().head).not.toBe(before.head);
      if (phase === "commit") expect(f.observe().remote).toBe(before.remote);
      else expect(f.observe().remote).not.toBe(before.remote);
      expect(existsSync(f.draftReceipt)).toBe(phase === "create_draft_pr");
    } finally { await f.dispose(); }
  }, 35_000);

  it.each([
    ["rejected-close", "APP_SERVER_CHECKPOINT_UNVERIFIED", "verified", false],
    ["timed-out-close", "APP_SERVER_CHECKPOINT_UNVERIFIED", "verified", false],
    ["invalid-close", "APP_SERVER_CHECKPOINT_UNVERIFIED", "verified", false],
    ["held-close", "MEDIATOR_PROCESS_UNVERIFIED", "verified", false],
    ["unreaped-close", "MEDIATOR_CLEANUP_UNVERIFIED", "unverified", false],
    ["residual-close-group", "APP_SERVER_CLEANUP_UNVERIFIED", "unverified", true],
    ["lost-close", "APP_SERVER_CHECKPOINT_UNVERIFIED", "verified", true],
  ] as const)("holds %s with one close attempt and fresh settlement", async (fault, reason, cleanup, published) => {
    const f = setupMediator();
    try {
      const fixture = server(f, { fault });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason, cleanup, terminal: "completed" });
      expect(fixture.received.map(({ method, tool }) => tool ?? method)).toEqual([
        "prepare", "patch", "stage", "commit", "push", "create_draft_pr", "finish", "close",
      ]);
      expect(fixture.settlement).toEqual(["pre-close", "post-close"]);
      expect(fixture.active()).toBe(0);
      const { head, worktree, remote } = f.observe();
      expect(worktree).toBe("");
      expect(remote.split("\n")).toContain(head + "\trefs/heads/" + branch);
      expect(f.receipt()).toMatchObject({ ACTIVE: !published, MEDIATOR: { phase: "finish" },
        ...(published ? { STOP_DISPOSITION: "published", CLOSED_HEAD: head } : {}) });
    } finally { await f.dispose(); }
  }, 50_000);

  it("interrupts the matching turn and preserves a prepared receipt on abort", async () => {
    const f = setupMediator();
    try {
      const before = f.observe();
      const fixture = server(f, { fault: "cancel", controller: new AbortController() });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason: "APP_SERVER_CANCELLED",
        terminal: "interrupted", cleanup: "verified" });
      expect(fixture.writes.at(-1)).toMatchObject({ method: "turn/interrupt",
        params: { threadId: worker.threadId, turnId: worker.turnId } });
      expect(fixture.received.map(({ method }) => method)).toEqual(["prepare"]);
      expect(f.receipt()).toMatchObject({ ACTIVE: false, PREPARED: true });
      expect(f.observe()).toEqual(before);
    } finally { await f.dispose(); }
  }, 15_000);

  it("requires independent cleanup evidence even after a matching terminal", async () => {
    const f = setupMediator();
    try {
      const fixture = server(f, { cleanup: false });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason: "APP_SERVER_CLEANUP_UNVERIFIED" });
      expect(f.receipt()).toMatchObject({ ACTIVE: true, MEDIATOR: { phase: "finish" } });
      expect(fixture.received.some(({ method }) => method === "close")).toBe(false);
    } finally { await f.dispose(); }
  }, 35_000);

  it("holds a terminal snapshot that changes a completed dynamic call's item type", async () => {
    const f = setupMediator();
    try {
      const fixture = server(f, { fault: "terminal-item-type-changed" });
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason: "APP_SERVER_CALL_IDENTITY", cleanup: "verified" });
      expect(fixture.received.map(({ method, tool }) => tool ?? method)).toEqual([
        "prepare", "patch", "stage", "commit", "push", "create_draft_pr", "finish",
      ]);
      expect(fixture.settlement).toEqual(["pre-close"]);
      expect(fixture.active()).toBe(0);
      const { head, worktree, remote } = f.observe();
      expect(worktree).toBe("");
      expect(remote.split("\n")).toContain(head + "\trefs/heads/" + branch);
      expect(f.receipt()).toMatchObject({ ACTIVE: true, MEDIATOR: { phase: "finish" } });
    } finally { await f.dispose(); }
  }, 50_000);

  it("holds native selection and rejects ambient fixture credentials before any dispatch", async () => {
    const profile = { runtime: "codex-app-server-0.172.0" };
    const { signal } = new AbortController();
    expect(await executeSupervisedCodex({ runtime: { profile } }, {}, signal)).toMatchObject({
      status: "HELD", reason: "WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE", publication: "NATIVE_PUBLICATION_UNSUPPORTED",
    });
    expect(await runNativeAppServer({ transport: {}, mediator: () => ({ status: "published" }) })).toEqual({
      status: "HELD", reason: "APP_SERVER_NATIVE_HOST_UNVERIFIED",
    });
    const f = setupMediator();
    try {
      const fixture = server(f);
      fixture.task.workerEnvironment = { GH_TOKEN: "synthetic-fixture-token" };
      expect(await fixture.run()).toMatchObject({ status: "HELD", reason: "APP_SERVER_FIXTURE_UNVERIFIED" });
      expect(fixture.writes).toEqual([]);
      expect(fixture.received).toEqual([]);
    } finally { await f.dispose(); }
  });
});
