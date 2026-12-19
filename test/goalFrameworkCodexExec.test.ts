import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { digest, executeSupervisedCodex, harness, independentDispositionVersion,
  independentReviewerOutputSchema, pin, pinKickoffProxy, ref } from "./fixtures/goalFramework/exec/harness.js";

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

it("settles one review per exact ordinary outcome across refreshed advisory and reservation identities", async () => {
  const root = newRoot();
  const f = harness(root, "review");
  const result = await run(f);
  expect(result).toMatchObject({ status: "RECOMMENDATION", session: "fixture-thread", turn: "fixture-turn",
    observedTokenUsage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 3 },
    outcome: { recommendation: "HUMAN_REVIEW", evidence: [ref("run")] } });
  expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "terminal", billed: 4 });
  const item = f.request.advisory!.item;
  const { repository, repositoryId, workflowId, pr, head, base, run: runId, attempt } = item.subject;
  const slot = digest({ role: "review", repository, repositoryId, workflowId, pr, head, base, run: runId, attempt });
  expect(f.ledger.lookup("fixture-reservation").reservation.references)
    .toEqual([expect.objectContaining({ id: "gf-subject-" + slot })]);
  f.request.allocation.reservation.id = "fresh-reservation";
  expect(await run(f)).toMatchObject({ status: "HELD", phase: "RESERVATION" });

  const originalKey = item.key;
  const authenticate = () => {
    const { publisherWorkflowId: _publisher, parser, ...current } = item.subject;
    item.key = digest({ ...current, parser: parser.digest });
    const exact = digest(item);
    f.host.verify = vi.fn((boundary: string, binding?: unknown) => {
      if (boundary === "supervised_exec_current_review_item") {
        return digest((binding as { item: unknown }).item) === exact;
      }
      if (boundary === "supervised_exec_pilot_approval") {
        return (binding as { workItem: { digest: string } }).workItem.digest === exact;
      }
      return true;
    });
  };
  item.evidence.issue = { id: item.evidence.issue.id, digest: digest("refreshed-saved-body") };
  Object.assign(item.subject, { body: item.evidence.issue.digest, revision: 2,
    observation: { id: digest("refreshed-observation-id"), digest: digest("refreshed-observation") } });
  f.request.allocation.reservation.task_revision = item.subject.revision;
  authenticate();
  expect(item.key).not.toBe(originalKey);
  expect(await run(f)).toMatchObject({ status: "HELD", phase: "RESERVATION" });
  expect(f.host.verify).toHaveBeenCalledWith("supervised_exec_current_review_item", expect.objectContaining({ item }));
  expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");

  item.subject.attempt += 1;
  item.subject.observation = { id: digest("rerun-id"), digest: digest("rerun-observation") };
  authenticate();
  expect(await run(f)).toMatchObject({ status: "RECOMMENDATION" });
  expect(f.ledger.lookup("fresh-reservation")).toMatchObject({ status: "terminal", billed: 4 });
  expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\nchild\n");
});

it.each(["independent-review", "independent-review-missing", "independent-review-conflict"])(
  "requires complete independent gate evidence and explicit applicability (%s)", async (mode) => {
    const root = newRoot();
    const f = harness(root, "review", mode);
    const schema = f.request.runtime.schema.path;
    writeFileSync(schema, independentReviewerOutputSchema);
    f.request.runtime.schema = pin(schema);
    Object.assign(f.request, { diagnosticProposal: { version: "GF_DIAGNOSTIC_PROPOSAL_V1", taskKind: "framework" },
      independentDisposition: independentDispositionVersion });
    const result = await run(f);
    if (mode === "independent-review") {
      expect(result).toMatchObject({ status: "RECOMMENDATION", outcome: { closure: {
        status: "ACCEPTED", gates: { plan: { status: "NOT_APPLICABLE", applicability: {
          selected: false, independentlyRequired: false, selectionEvidence: ref("plan"),
        } } }, contractAndSiblings: [ref("artifact")],
      } } });
    } else expect(result).toMatchObject({ status: "HELD", reason: "INDEPENDENT_REVIEW_CLOSURE" });
    expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "terminal", billed: 4 });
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

it.each(["empty", "malformed", "oversize", "stderr", "multiple", "two-terminals", "nonzero", "timeout"])(
  "holds %s output or exit, with at most one actual child and no retained raw log", async (mode) => {
    const root = newRoot();
    const f = harness(root, "review", mode);
    const result = await run(f);
    expect(result).toMatchObject({ status: "HELD" });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_STDERR|PRIVATE_UNPARSEABLE/);
    expect(await run(f)).toMatchObject({ status: "HELD" });
    expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
    if (["empty", "multiple", "malformed"].includes(mode)) {
      expect(f.ledger.lookup("fixture-reservation").liability).toBe(12);
    }
  },
);

it.each(["descendant", "descendant-pipes", "exit-on-term"])(
  "retains the fence after leader exit with uncertain descendants (%s)", async (mode) => {
    const root = newRoot();
    const f = harness(root, "review", mode);
    const signals = vi.spyOn(process, "kill");
    try {
      const operator = new AbortController();
      if (mode === "exit-on-term") {
        const start = f.host.start;
        f.host.start = (binding) => {
          queueMicrotask(() => operator.abort());
          return start(binding);
        };
      }
      expect(await run(f, operator.signal)).toMatchObject({ status: "HELD", reason: "CLEANUP_UNKNOWN",
        processReaped: false });
      expect(signals.mock.calls.filter(([pid, sig]) => pid < 0 && sig !== 0).map(([, sig]) => sig))
        .toEqual(mode === "exit-on-term" ? ["SIGTERM"] : []);
      expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "stop_requested", billed: null, liability: 12 });
      f.request.allocation.reservation.id = "fresh-reservation";
      expect(await run(f)).toMatchObject({ status: "HELD" });
      expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
    } finally { signals.mockRestore(); }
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
  const reconcile = vi.spyOn(f.host, "reconcile");
  const start = f.host.start;
  f.host.start = (binding) => {
    queueMicrotask(() => operator.abort());
    return start(binding);
  };
  expect(await run(f, operator.signal)).toMatchObject({ status: "HELD" });
  expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
    facts: expect.objectContaining({ reaped: true, reason: "OPERATOR_STOP", exitSignal: "SIGKILL" }),
  }));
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

it.each(["normal", "admitted-writer", "mismatched-first-write", "missing-receipt", "stale-body", "missing-enforcement", "denied-enforcement",
  "stale-enforcement", "mismatched-enforcement", "unsupported-publication", "shared-publication-evidence", "revoked-publication", "substituted-at-effect"])(
  "composes an actual prepared linked worktree and reconciles the worker receipt (%s)", async (mode) => {
    const root = newRoot();
    const f = harness(root, "implementation", mode === "mismatched-first-write" ? "admitted-writer" : mode);
    const gitRoot = join(root, "repo");
    mkdirSync(gitRoot);
    const fixture = fileURLToPath(new URL("./fixtures/goalFramework/scheduler/manual-kickoff.py", import.meta.url));
    const evidence = JSON.parse(execFileSync("python3", ["-B", fixture, "exec-setup", gitRoot],
      { encoding: "utf8", maxBuffer: 32 * 1024, timeout: 20_000 }));
    const { report, configDigest, body, remote } = evidence;
    Object.assign(f.request.runtime, {
      source: report.source, cwd: report.worktree, python: pinKickoffProxy(root, gitRoot), gh: f.request.runtime.cli,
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
    const witness = f.host.writerAdmission;
    let witnessReads = 0;
    if (mode === "missing-enforcement") Object.assign(f.host, { writerAdmission: undefined });
    if (mode === "denied-enforcement") f.denied.add("supervised_exec_writer_admission");
    if (mode === "stale-enforcement") f.host.writerAdmission = (binding) => ({ ...witness(binding), expiresAt: 1 });
    if (mode === "mismatched-enforcement") f.host.writerAdmission = (binding) => ({ ...witness(binding), binding: digest("other-task") });
    if (mode === "unsupported-publication") f.host.writerAdmission = (binding) => ({ ...witness(binding), publication: "unknown" });
    if (mode === "shared-publication-evidence") f.host.writerAdmission = (binding) => {
      const current = witness(binding);
      return { ...current, publicationEvidence: current.evidence };
    };
    if (mode === "revoked-publication" || mode === "substituted-at-effect") {
      f.host.writerAdmission = (binding) => {
        const current = witness(binding);
        if (++witnessReads === 1) return current;
        return mode === "revoked-publication" ? { ...current, publication: "unknown" }
          : { ...current, effectiveHooks: digest("substituted-effective-hooks") };
      };
    }
    if (mode === "admitted-writer" || mode === "mismatched-first-write") {
      const bodyFile = join(root, "synthetic-issue");
      writeFileSync(bodyFile, body);
      writeFileSync(join(root, "hook-fixture.json"), JSON.stringify({ body: bodyFile, remote,
        policy: join(report.source, ".codex/hooks/pfm-policy.py"),
        entry: fileURLToPath(new URL("../.codex/hooks/pfm-hook-entry.py", import.meta.url)) }));
      f.host.checkpoint = ({ observation }) => ({ disposition: "blocked", head: observation.head, receipt: observation.receipt.digest,
        remoteHead: execFileSync("git", ["ls-remote", remote, "refs/heads/" + report.branch], { encoding: "utf8" }).split("\t")[0]!,
        firstWrite: mode === "mismatched-first-write" ? "unrelated-tool-use" : "fixture-native-first-edit",
        evidence: ref("actual-admitted-checkpoint") });
    }
    writeFileSync(join(root, "receipt"), JSON.stringify({
      WORKTREE: report.worktree, TARGET_BRANCH: report.branch, BASE_HEAD: report.head, TASK_IDENTITY: report.task_identity,
      TASK_ISSUE: { number: report.issue, sha256: bodyDigest }, ACTIVE: false, PREPARED: false,
      SESSION_ID: "fixture-thread", TURN_ID: "fixture-turn", AUTHORIZATION_ID: "fixture-authorization",
      CLOSED_HEAD: report.head, STOP_DISPOSITION: "blocked",
    }));
    const before = f.ledger.summary().records;
    const result = await run(f);
    if (["unsupported-publication", "shared-publication-evidence", "revoked-publication", "substituted-at-effect"].includes(mode)) {
      const beforeReservation = mode === "unsupported-publication" || mode === "shared-publication-evidence";
      expect(result).toMatchObject({ status: "HELD", phase: beforeReservation ? "ADMISSION" : "FINAL_PREFLIGHT",
        reservationId: beforeReservation ? null : "fixture-reservation", reason: mode === "substituted-at-effect"
          ? "WRITER_ADMISSION_ENFORCEMENT_CHANGED" : "NATIVE_PUBLICATION_UNSUPPORTED" });
      expect(existsSync(join(root, "effects"))).toBe(false);
      if (beforeReservation) expect(f.ledger.summary().records).toBe(before);
      else expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "ambiguous", billed: null });
      return;
    }
    if (mode.endsWith("-enforcement")) {
      expect(result).toMatchObject({ status: "HELD", phase: "ADMISSION", reservationId: null,
        reason: "WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE" });
      expect(existsSync(join(root, "effects"))).toBe(false);
      expect(f.ledger.summary().records).toBe(before);
      return;
    }
    if (mode === "admitted-writer" || mode === "mismatched-first-write") {
      if (mode === "admitted-writer") expect(result).toMatchObject({ status: "CHECKPOINT", outcome: { disposition: "blocked" } });
      else {
        expect(result).toMatchObject({ status: "HELD", phase: "RECONCILIATION", reason: "WORKER_CHECKPOINT" });
        expect(f.ledger.lookup("fixture-reservation").billed).toBeNull();
      }
      const runtime = join(report.worktree, ".codex/runtime");
      const pointer = JSON.parse(readFileSync(join(runtime, "latest-task.json"), "utf8"));
      expect(JSON.parse(readFileSync(join(runtime, pointer.path), "utf8"))).toMatchObject({ ACTIVE: false,
        PREPARED: false, ADMISSION_TOOL_USE_ID: "fixture-native-first-edit" });
      expect(readFileSync(join(report.worktree, "src/fixture.txt"), "utf8")).toBe("fixture repair\n");
    } else if (mode === "normal") {
      expect(result).toMatchObject({ status: "CHECKPOINT", outcome: { disposition: "blocked", head: report.head } });
      expect(f.ledger.lookup("fixture-reservation")).toMatchObject({ status: "terminal", billed: 4 });
    } else {
      expect(result).toMatchObject({ status: "HELD" });
      expect(f.ledger.lookup("fixture-reservation").billed).toBeNull();
    }
    expect(existsSync(join(root, "effects"))).toBe(mode !== "stale-body");
  }, 25_000,
);
