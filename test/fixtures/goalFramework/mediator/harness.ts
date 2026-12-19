import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../../../", import.meta.url));
const tools = new URL("../../../../tools/codex/goal-framework/", import.meta.url);
const { digest } = await import(new URL("contracts.mjs", tools).href);
const { runNativeMediator, runOfflineMediator } = await import(new URL("adapters/codex-exec.mjs", tools).href);
const { disposableGit } = await import(new URL("../supervisor/disposable-git.mjs", import.meta.url).href);
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const pin = (path: string) => ({ path, digest: hash(readFileSync(path)) });
export const worker = { sessionId: "fixture-session", threadId: "fixture-thread", turnId: "fixture-turn" };
export const repair = { sessionId: "repair-session", threadId: "repair-thread", turnId: "repair-turn" };
export const branch = "codex/mediator-fixture";
export const primary = "src/primary.ts";
export const update = (before = "original", after = "updated", path = primary) =>
  ["*** Begin Patch", "*** Update File: " + path, "@@", "-" + before, "+" + after, "*** End Patch"].join("\n");

export type Operation = { tool: string; arguments: Record<string, unknown> };
export const publication: [Operation, Operation, Operation, Operation, Operation, Operation] = [
  { tool: "patch", arguments: { patch: update() } },
  { tool: "stage", arguments: { paths: [primary] } },
  { tool: "commit", arguments: { message: "Implement fixture update" } },
  { tool: "push", arguments: {} },
  { tool: "create_draft_pr", arguments: { title: "Fixture draft", body: "Synthetic change\n\nTest evidence" } },
  { tool: "finish", arguments: {} },
];

export function call(operation: Operation, order: number, authorization: string, identity = worker) {
  return { method: "call", ...identity, ...operation, authorization, order, rpcId: 100 + order,
    callId: "call-" + order, argumentDigest: digest(operation) };
}

export function setupMediator(options: { fault?: string; wallMs?: number } = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "pfm-mediator-")));
  try {
    const repo = disposableGit(directory);
    const hostDir = join(directory, "host");
    mkdirSync(hostDir);
    const root = join(directory, "target");
    const git = (cwd: string, ...args: string[]) => repo.run(cwd, ...args);
    const gitRoot = (...args: string[]) => git(root, ...args);
    git(repo.checkout, "remote", "set-url", "origin", repo.remote);
    writeFileSync(join(repo.checkout, "package.json"), '{"dependencies":{"fixture":"1.0.0"}}\n');
    git(repo.checkout, "add", "package.json");
    git(repo.checkout, "commit", "-m", "Fixture manifest");
    git(repo.checkout, "push", "origin", "main");
    git(repo.checkout, "worktree", "add", "-b", branch, root);
    const gitExecutable = pin(repo.realGit);

    const policy = join(hostDir, "pfm-policy.py");
    const entry = join(hostDir, "mutation-mediator.py");
    const config = join(hostDir, "fixture.json");
    const liveIssue = join(hostDir, "issue.txt");
    const draftReceipt = join(hostDir, "draft.json");
    copyFileSync(join(source, ".codex/hooks/pfm-policy.py"), policy);
    copyFileSync(join(source, "tools/codex/goal-framework/mutation-mediator.py"), entry);
    const fault = options.fault;
    if (fault === "missing") rmSync(policy);
    if (fault === "invalid") writeFileSync(policy, "not Python syntax\n");
    if (fault === "deadline-after-admission" || fault === "failure-after-admission") {
      writeFileSync(policy, [
        readFileSync(policy, "utf8"),
        "_save = save_state",
        "def save_state(root, payload, state, durable=False):",
        "    _save(root, payload, state, durable)",
        "    if state.get('ACTIVE') and state.get('MEDIATOR', {}).get('pending'):",
        fault === "deadline-after-admission" ? "        time.sleep(60)" : "        raise ValueError('fixture failure')",
      ].join("\n") + "\n");
    }
    const runtime = join(root, ".codex", "runtime");
    const pointer = () => JSON.parse(readFileSync(join(runtime, "latest-task.json"), "utf8"));
    const receipt = () => JSON.parse(readFileSync(join(runtime, pointer().path), "utf8"));
    const issue = (label: string) => [
      "PFM_TASK_V3", "TASK_KIND: repair", "TARGET_BRANCH: " + branch, "DEPENDENCY_POLICY: locked", "",
      "ALLOWED_PATHS:", "- " + primary, "- src/new.ts", "- package.json", "",
      "OBJECTIVE:", "Implement synthetic update " + label, "", "ACCEPTANCE:", "Exercise the offline gated path.", "",
    ].join("\n");
    function configure(label: string, prior: string | null = null) {
      const text = issue(label);
      writeFileSync(liveIssue, text);
      writeFileSync(config, JSON.stringify({ profile: "offline-fixture", root, git: gitExecutable.path,
        gitDigest: gitExecutable.digest,
        policy, policyDigest: fault === "missing" ? "a".repeat(64) : pin(policy).digest,
        issue: 369, issueFile: liveIssue, issueDigest: hash(text), branch, head: gitRoot("rev-parse", "HEAD"),
        prior, remote: repo.remote, draftReceipt }));
    }
    configure("first");
    const running = new Set<Promise<any>>();
    let reaped = true;
    const invoke = (request: Record<string, unknown>, signal = new AbortController().signal) => {
      const pending = runOfflineMediator({
        profile: "offline-fixture", root, home: hostDir, python: pin(repo.python), entry: pin(entry),
        config: pin(config), wallMs: options.wallMs ?? 6000, cleanupMs: 1200,
      }, request, signal).then((result: any) => {
        if (result?.reason === "MEDIATOR_CLEANUP_UNVERIFIED") reaped = false;
        return result;
      });
      running.add(pending);
      return pending.finally(() => running.delete(pending));
    };
    const observe = () => ({
      head: gitRoot("rev-parse", "HEAD"),
      index: gitRoot("ls-files", "--stage", "-v"),
      worktree: gitRoot("status", "--porcelain", "--untracked-files=all"),
      remote: gitRoot("ls-remote", "origin"),
      content: readFileSync(join(root, primary), "utf8"),
    });
    const invokeNative = (request: Record<string, unknown>, signal = new AbortController().signal) => {
      const pending = runNativeMediator({ profile: "native-local", root, home: hostDir, python: pin(repo.python),
        entry: pin(entry), config: pin(config), wallMs: options.wallMs ?? 6000, cleanupMs: 1200 }, request, signal)
        .then((result: any) => {
          if (result?.reason === "MEDIATOR_CLEANUP_UNVERIFIED") reaped = false;
          return result;
        });
      running.add(pending);
      return pending.finally(() => running.delete(pending));
    };
    const joinWork = async () => {
      await Promise.allSettled([...running]);
      return reaped;
    };
    const native = (event: Record<string, unknown>) => JSON.parse(execFileSync(repo.python, ["-I", "-B", policy], {
      cwd: root, env: repo.env, timeout: 5000, maxBuffer: 8192,
      input: JSON.stringify({ cwd: root, session_id: worker.sessionId, turn_id: worker.turnId, ...event }),
    }).toString("utf8"));
    return { root, runtime, liveIssue, draftReceipt, policy, config, configure, issue, pointer, receipt, gitRoot,
      observe, invoke, invokeNative, native, joinWork, prepare: (identity = worker) => invoke({ method: "prepare", ...identity }),
      close: (authorization: string, identity = worker, terminal = "completed") =>
        invoke({ method: "close", authorization, ...identity, terminal }),
      dispose: async () => {
        if (!await joinWork()) throw new Error("fixture process cleanup unverified");
        rmSync(directory, { recursive: true, force: true });
      } };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
