import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { executeSupervisedCodex, harness, pin, ref } from "./fixtures/goalFramework/exec/harness.js";

const roots: string[] = [];
const newRoot = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pfm-codex-exec-")));
  roots.push(root);
  return root;
};
const run = (fixture: ReturnType<typeof harness>, signal = AbortSignal.timeout(20_000)) =>
  executeSupervisedCodex(fixture.request, fixture.host, signal);
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("starts and settles one review turn and refuses the same slot under a new reservation", async () => {
  const root = newRoot();
  const f = harness(root, "review");
  const result = await run(f);
  expect(result).toMatchObject({ status: "RECOMMENDATION", session: "fixture-thread", turn: "fixture-turn",
    observedTokenUsage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3 },
    outcome: { recommendation: "HUMAN_REVIEW", evidence: [ref("run")] } });
  expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "terminal", billed: 4 });
  expect(f.ledger.lookup("fixture-reservation").reservation.references)
    .toEqual([expect.objectContaining({ id: "gf-subject-" + f.request.advisory?.item.key })]);
  f.request.allocation.reservation.id = "fresh-reservation";
  expect(await run(f)).toMatchObject({ status: "HELD" });
  expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
});

it.each(["trust", "role", "stale", "partial-without-authority", "contradictory-partial", "held", "quiet", "head", "pin", "capacity", "budget"])(
  "refuses %s before any Codex process effect", async (fault) => {
    const root = newRoot();
    const f = harness(root, "review");
    if (fault === "trust") f.denied.add("supervised_exec_runtime");
    if (fault === "role") f.request.runtime.reviewer = f.request.runtime.worker;
    if (fault === "stale") f.request.advisory!.item.expiresAt = Date.now() - 1;
    if (fault === "partial-without-authority") {
      const { ci, unresolved } = f.request.advisory!.item;
      ci.evidenceStatus = "PARTIAL";
      unresolved.companionPartial = true;
      unresolved.related.plan = "MISSING";
    }
    if (fault === "contradictory-partial") f.request.advisory!.item.unresolved.companionPartial = true;
    if (fault === "held" || fault === "quiet") f.request.advisory!.status = fault.toUpperCase();
    if (fault === "head") f.request.advisory!.item.subject.head = "f".repeat(40);
    if (fault === "pin") f.request.runtime.cli.digest = "0".repeat(64);
    if (fault === "capacity") f.denied.add("foreground_capacity");
    if (fault === "budget") f.request.allocation.reservation.estimated_ceiling = 29;
    expect(await run(f)).toMatchObject({ status: "HELD",
      ...(fault === "partial-without-authority" && { reason: "PARTIAL_REVIEW_AUTHORITY_REQUIRED" }) });
    expect(existsSync(join(root, "effects"))).toBe(false);
  },
);

it.each(["empty", "malformed", "oversize", "stderr", "multiple", "two-terminals", "nonzero", "timeout", "descendant"])(
  "holds %s output or exit, with at most one actual child and no retained raw log", async (mode) => {
    const root = newRoot();
    const f = harness(root, "review", mode);
    const result = await run(f);
    expect(result).toMatchObject({ status: "HELD" });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_STDERR|PRIVATE_UNPARSEABLE/);
    expect(await run(f)).toMatchObject({ status: "HELD" });
    expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
    if (["empty", "multiple", "descendant", "malformed"].includes(mode)) {
      expect(f.ledger.lookup("fixture-reservation").liability).toBe(12);
    }
  },
);

it("settles an independently proven no-start at zero after a spawn refusal", async () => {
  const root = newRoot();
  const f = harness(root, "review", "spawn-error");
  expect(await run(f)).toMatchObject({ status: "HELD", reason: "SPAWN" });
  expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "terminal", billed: 0, liability: 0 });
  expect(existsSync(join(root, "effects"))).toBe(false);
});

it("requests stop for the identified child on operator cancellation and retains uncertain liability", async () => {
  const root = newRoot();
  const f = harness(root, "review", "timeout");
  const operator = new AbortController();
  const start = f.host.start;
  f.host.start = (binding) => {
    queueMicrotask(() => operator.abort());
    return start(binding);
  };
  expect(await run(f, operator.signal)).toMatchObject({ status: "HELD" });
  expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "stop_requested", billed: null, liability: 12 });
  expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
});

it.each(["resource_start_ack", "resource_terminal_ack", "supervised_exec_final_usage", "resource_final_billing"])(
  "quarantines a missing %s acknowledgement", async (boundary) => {
    const root = newRoot();
    const f = harness(root, "review");
    f.denied.add(boundary);
    expect(await run(f)).toMatchObject({ status: "HELD" });
    expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ billed: null, liability: 12 });
    f.denied.clear();
    expect(await run(f)).toMatchObject({ status: "HELD" });
    expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
  },
);

it("keeps a lost durable intent acknowledgement from reaching spawn", async () => {
  const root = newRoot();
  let renames = 0;
  const f = harness(root, "review", "normal", (phase) => {
    if (phase === "after-rename" && ++renames === 2) throw new Error("PRIVATE_ACK");
  });
  expect(await run(f)).toMatchObject({ status: "HELD" });
  expect(await run(f)).toMatchObject({ status: "HELD" });
  expect(existsSync(join(root, "effects"))).toBe(false);
});

it.each(["normal", "missing-receipt", "stale-body"])(
  "composes an actual prepared linked worktree and reconciles the worker receipt (%s)", async (mode) => {
    const root = newRoot();
    const f = harness(root, "implementation", mode);
    const gitRoot = join(root, "repo");
    mkdirSync(gitRoot);
    const fixture = fileURLToPath(new URL("./fixtures/goalFramework/scheduler/manual-kickoff.py", import.meta.url));
    const evidence = JSON.parse(execFileSync("python3", ["-B", fixture, "exec-setup", gitRoot],
      { encoding: "utf8", maxBuffer: 32 * 1024, timeout: 20_000 }));
    const { report, configDigest } = evidence;
    // The disposable host redirects only provider/origin reads to its own
    // fixture data. The actual kickoff verifier still reads the scoped Git
    // worktree, controls, issue and receipt using the real verification code.
    const shim = join(root, "python");
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    writeFileSync(shim, "#!/bin/sh\nshift 3\nexec /usr/bin/env python3 -B " +
      quote(fixture) + " exec-read " + quote(gitRoot) + ' "$@"\n', { mode: 0o700 });
    const pinnedPython = realpathSync(execFileSync("python3", ["-c", "import sys; print(sys.executable)"],
      { encoding: "utf8" }).trim());
    writeFileSync(shim, readFileSync(shim, "utf8").replace("/usr/bin/env python3", quote(pinnedPython)));
    Object.assign(f.request.runtime, {
      source: report.source, cwd: report.worktree, python: pin(shim), gh: f.request.runtime.cli,
      kickoff: pin(join(report.source, "tools/codex/goal-framework/manual-kickoff.py")),
    });
    const { body_sha256: bodyDigest, parser_sha256: parserDigest } = report;
    const { reservation } = f.request.allocation;
    const workerTask = { issue: report.issue, revision: reservation.task_revision,
      goal: { issue: reservation.goal_issue, revision: reservation.goal_revision, control: reservation.goal_control_digest },
      branch: report.branch, base: report.main, head: report.head, lineage: reservation.lineage_id, mode: "new",
      body: { id: "github-issue:" + report.issue, digest: mode === "stale-body" ? "0".repeat(64) : bodyDigest },
      parser: { id: "parser-" + report.main, digest: parserDigest }, preparation: ref("actual-fixture-preflight"),
      configDigest, receipt: "absent", model: "gpt-6.2-sol", reasoning: "medium" };
    Object.assign(f.request, { workerTask });
    writeFileSync(join(root, "receipt"), JSON.stringify({
      WORKTREE: report.worktree, TARGET_BRANCH: report.branch, BASE_HEAD: report.head, TASK_IDENTITY: report.task_identity,
      TASK_ISSUE: { number: report.issue, sha256: bodyDigest }, ACTIVE: false, PREPARED: false,
      SESSION_ID: "fixture-thread", TURN_ID: "fixture-turn", AUTHORIZATION_ID: "fixture-authorization",
    }));
    const result = await run(f);
    if (mode === "normal") {
      expect(result).toMatchObject({ status: "CHECKPOINT", outcome: { disposition: "blocked", head: report.head } });
      expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "terminal", billed: 4 });
    } else {
      expect(result).toMatchObject({ status: "HELD" });
      expect(f.ledger.lookup("fixture-reservation").billed).toBeNull();
    }
    expect(existsSync(join(root, "effects"))).toBe(mode !== "stale-body");
  }, 25_000,
);
