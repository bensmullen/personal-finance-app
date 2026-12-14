import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { approval, publisherFixture, zip } from "./fixtures/goalFramework/evidence/observerPublisher.js";

const {
  artifactEvidence, browserInventory, collectGoalEvidence, githubEvidenceProvider, householdReadiness, inspectEvidenceZip, parseEvidenceJson,
  stopHouseholdChildren, verificationDraft, watchHousehold,
} = await import(new URL("../tools/ci/goal-framework-evidence.mjs", import.meta.url).href);
const { digest } = await import(new URL("../tools/codex/goal-framework/contracts.mjs", import.meta.url).href);
const { classifyObservation } = await import(new URL("../tools/codex/goal-framework/events.mjs", import.meta.url).href);
const { prepareReviewEvidence } = await import(new URL("../tools/codex/goal-framework/review-evidence.mjs", import.meta.url).href);
const { reviewIntake } = await import(new URL("../tools/codex/goal-framework/review-intake.mjs", import.meta.url).href);
const { projectReviewEvidence, buildSnapshot } = await import(new URL("../tools/codex/goal-framework/snapshot-builder.mjs", import.meta.url).href);
const { mergedV3Parser } = await import(new URL("../tools/codex/goal-framework/authorization.mjs", import.meta.url).href);
const { canonicalJson } = await import(new URL("../tools/codex/goal-framework/contracts.mjs", import.meta.url).href);
const refusals = JSON.parse(readFileSync(new URL("./fixtures/goalFramework/evidence/refusals.json", import.meta.url), "utf8")) as {
  unsafe_zip_paths: string[];
  provider_outcomes: { conclusion: string; outcome: string }[];
};
const raw = (path: string) => readFileSync(new URL("../" + path, import.meta.url));
const providerShape = JSON.parse(raw("test/fixtures/goalFramework/evidence/ordinary-pr.json").toString("utf8")) as {
  skipped_matrix_name: string; checkout_step: string[]; timeout: string; assertion: string;
  unit_files: number[]; browser_cases: number[];
};
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const repo = "bensmullen/personal-finance-app";
const branch = "codex/fixture-evidence";
const issueBody = [
  "PFM_TASK_V3", "TASK_KIND: framework", "TARGET_BRANCH: " + branch, "DEPENDENCY_POLICY: locked",
  "ALLOWED_PATHS:", "- tools/ci/goal-framework-evidence.mjs", "OBJECTIVE:", "Synthetic fixture",
  "ACCEPTANCE:", "Exact evidence fixture",
].join("\n");
const goalBody = "Synthetic goal authority";
const base = "1".repeat(40), head = "2".repeat(40), merge = "3".repeat(40);
const now = Date.parse("2026-01-02T00:00:00Z");
const registry = "docs/development/goal-framework/households.json";
const spec = "e2e/framework-household-readiness.spec.ts";
const workflow = { id: 19, path: ".github/workflows/engineering-validation.yml",
  digest: hash(raw(".github/workflows/engineering-validation.yml")), ref: "refs/heads/review/merge-candidate" };
const ordinary = { id: 20, path: ".github/workflows/test.yml", digest: hash(raw(".github/workflows/test.yml")) };
const registryData = JSON.parse(raw(registry).toString("utf8")) as {
  applicable: { id: string; evidence: { path: string; oracle: string; fixtures: string[]; cases: string[] }[] }[];
};
const shardInputPaths = ["tools/ci/test-shard-config.mjs", "tools/ci/test-duration-baseline.json"];
const pins = [...new Set([
  "package-lock.json", "playwright.config.ts", "tools/ci/verification-plan.mjs",
  "tools/ci/plan-test-shards.mjs", "tools/ci/collect-test-durations.mjs", ...shardInputPaths,
  "tools/codex/quiet-playwright.mjs", "tools/codex/quiet-vitest.mjs", registry, spec,
  "test/fixtures/goalFramework/households/guided.json", "test/d2/integrated/jointHousehold/s8Five/oracle.ts",
  ...registryData.applicable.flatMap(({ evidence }) => evidence.flatMap(({ path, oracle, fixtures }) => [path, oracle, ...fixtures])),
])].map((path) => ({ path, digest: hash(raw(path)) }));
const files = ["inventory.json", "execution.json", "server.log", "progress.jsonl", "report.json", "resources.json", "resources.txt", "guided-desktop.png",
  "guided-mobile-200.png", "guided-trace.zip"];
const plan = [
  { id: "household-readiness", workflow: workflow.id, job: "household-readiness", required: true,
    artifact_required: true, selection: "selected", artifact: "household-readiness-{run}-{attempt}", files },
  ...["validate", "agent-incident"].map((job) =>
    ({ id: job, workflow: workflow.id, job, required: false, artifact_required: false, selection: "excluded" })),
];
const selection = {
  task: { repository: repo, goal_issue: 362, goal_revision: 1, task_issue: 366, task_revision: 1,
    goal_control_digest: "a".repeat(64), issue_body_digest: hash(Buffer.from(issueBody)) },
  candidate: { pr: 51, head_sha: head, base_sha: base, merge_candidate_sha: merge, verification_plan_digest: digest(plan) },
  implementer: { actor: "writer", session: "writer-session" }, plan, workflows: [workflow], inputs: pins,
};
const ordinaryJobs = ["verification-plan", "spec", "architecture", "codex-tooling", "typecheck", "build",
  "forecast-feasibility", "test", "deploy",
  ...providerShape.unit_files.map((_, index) => `unit (shard ${index + 1}/6)`),
  ...providerShape.browser_cases.map((_, index) => `e2e (shard ${index + 1}/8)`)];
const ordinaryPlan = ordinaryJobs.map((job, index) => {
  const shard = /^(unit|e2e) \(shard (\d)/.exec(job);
  const required = job !== "deploy";
  return { id: "ordinary-" + index, workflow: ordinary.id, job, required, artifact_required: !!shard,
    selection: required ? "selected" : "excluded",
    ...(shard ? { artifact: shard[1] + "-diagnostics-" + shard[2] + "-" + merge } : {}) };
});
function ordinarySelection(browser = true, manual = false) {
  const selected = ordinaryPlan.map((check) => !browser && check.job.startsWith("e2e ") ?
    { id: check.id, workflow: ordinary.id, job: check.job, required: false, artifact_required: false, selection: "excluded" } :
    check);
  const entries = manual ? [...plan, ...selected] : selected;
  return { ...selection, plan: entries, workflows: manual ? [ordinary, workflow] : [ordinary],
    candidate: { ...selection.candidate, verification_plan_digest: digest(entries) } };
}
const verifyPlan = (expected: Pick<typeof selection, "task" | "candidate" | "inputs"> & { plan: unknown[] }) =>
  (boundary: string, binding: Record<string, unknown>) => boundary === "live_selected_evidence_plan" &&
    digest(binding.task) === digest(expected.task) && digest(binding.candidate) === digest(expected.candidate) &&
    digest(binding.plan) === digest(expected.plan) && digest(binding.inputs) === digest(expected.inputs) &&
    binding.target_branch === branch &&
    binding.goal_issue_body_digest === hash(Buffer.from(goalBody));

function browserReport(path: string, titles: string[], variant?: "flaky" | "empty") {
  const file = path.slice(4);
  return {
    config: { rootDir: "/other/host/e2e" }, errors: [],
    stats: { expected: titles.length - Number(variant === "flaky"), skipped: 0, unexpected: 0,
      flaky: Number(variant === "flaky") },
    suites: [{ title: file, specs: titles.map((title, index) => {
      const retry = variant === "flaky" && index === 0;
      const results = retry ? [{ retry: 0, status: "failed" }, { retry: 1, status: "passed" }] :
        [{ retry: 0, status: "passed" }];
      return { title, file, line: index + 1, column: 1,
        tests: [{ status: retry ? "flaky" : "expected", expectedStatus: "passed", results }] };
    }) }],
  };
}

const browserShards = providerShape.browser_cases.map((count, shard) => {
  const path = shard === 0 ? "e2e/u1b-low-input-forecast.spec.ts" : `e2e/fixture-${shard}.spec.ts`;
  const titles = Array.from({ length: count }, (_, i) => "synthetic browser case " + (i + 1));
  return { path, titles, selected: titles.map((title, i) => ({ id: path + `:${i + 1}:1 › ` + title })) };
});
const browserIds = browserShards.flatMap(({ selected }) => selected.map(({ id }) => id)).sort();

type ManualDiagnostic = "startup-exit" | "early-exit" | "disk" | "deadline" | "truncated" | "assertion" | "missing" |
  "wrong-receipt" | "cleanup-pending" | "cleanup-false-stopped" | "cleanup-mismatched-result" | "cleanup-unreaped";
type ProgressEvent = { phase: string; id?: string; ids?: string[]; attempt?: number; status?: string };
const progressJson = (events: ProgressEvent[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
type ManualProgress = (events: ProgressEvent[]) => string | null;
const diagnosticReasons: Partial<Record<ManualDiagnostic, "server-startup-exit" | "server-exit" | "disk-budget" | "deadline">> = {
  "startup-exit": "server-startup-exit", "early-exit": "server-exit", disk: "disk-budget", deadline: "deadline",
};

function archive(attempt: number, variant?: "flaky" | "empty", wrongInventory = false,
  manualOrdinaryCount = browserIds.length, diagnostic?: ManualDiagnostic, manualProgress: ManualProgress = progressJson) {
  const titles = registryData.applicable
    .flatMap(({ evidence }) => evidence.filter(({ path }) => path === spec).flatMap(({ cases }) => cases));
  const cases = [...new Set(titles)];
  const ids = cases.map((title, index) => spec + `:${index + 1}:1 › ` + title);
  const identity = { sha: merge, attempt, ref: workflow.ref, run_id: 23 };
  const report = browserReport(spec, variant === "empty" ? [] : cases, variant);
  if (diagnostic === "assertion") {
    const test = report.suites[0]!.specs[0]!.tests[0]!;
    test.status = "unexpected";
    Object.assign(test.results[0]!, { status: "failed", errors: [{ message: "Error: expect(value).toBe(SECRET_FIXTURE)" }] });
    Object.assign(report.stats, { expected: cases.length - 1, unexpected: 1 });
  }
  const reason = (diagnostic && diagnosticReasons[diagnostic]) ?? "browser-exit";
  const ready = !["server-startup-exit", "disk-budget"].includes(reason);
  const finished = (exit: number | null, signal: string | null = null) => ({ exit, signal, spawn_error: null });
  const server = reason.startsWith("server-") ? finished(null, "SIGKILL") : null;
  const browser = reason === "browser-exit" ? finished(diagnostic === "assertion" ? 1 : 0) : null;
  const captureNames = ["progress.jsonl", "report.json", "guided-trace.zip", "guided-desktop.png", "guided-mobile-200.png"];
  const captures = Object.fromEntries(captureNames.map((name) => [name,
    reason !== "browser-exit" && !(reason === "server-exit" && name === "progress.jsonl") ? "missing" :
      name === "report.json" && diagnostic === "truncated" ? "truncated" : "retained"]));
  const progressIds = reason === "server-exit" ? ids.slice(0, 1) : ids;
  const progress = manualProgress([
    { phase: "inventory", ids },
    ...progressIds.flatMap((id) => [{ phase: "start", id, attempt: 0 }, { phase: "end", id, attempt: 0,
      status: diagnostic === "assertion" && id === ids[0] ? "failed" : "passed" }]),
    ...(reason === "server-exit" ? [{ phase: "start", id: ids[1]!, attempt: 0 }] : []),
  ]);
  if (progress === null) captures["progress.jsonl"] = "missing";
  const group = (pid: number, observed: ReturnType<typeof finished> | null) => ({
    pid, observed, terminal: observed ?? finished(null, "SIGTERM"), group: "gone", signal_error: false,
  });
  const processes = {
    server: { ...group(100, server),
      ...(diagnostic === "cleanup-unreaped" ? { terminal: null } : {}),
      ...(["cleanup-pending", "cleanup-false-stopped"].includes(diagnostic ?? "") ? { group: "present" } : {}) },
    browser: ready ? { ...group(101, browser),
      ...(diagnostic === "cleanup-mismatched-result" ? { terminal: finished(1) } : {}) } : null,
  };
  const cleanup = diagnostic === "cleanup-pending" || diagnostic === "cleanup-unreaped" ? "incomplete" : "stopped";
  const contents: Record<string, string> = {
    "inventory.json": JSON.stringify({ ...identity,
      ordinary_count: manualOrdinaryCount, ux_count: manualOrdinaryCount + 1,
      ordinary_digest: wrongInventory ? "9".repeat(64) : hash(Buffer.from(JSON.stringify(browserIds))), ux_digest: "1".repeat(64),
      manual: ids }),
    "report.json": JSON.stringify(report),
    "execution.json": JSON.stringify({ schema: 2, ...identity, ...(diagnostic === "wrong-receipt" ? { attempt: 77 } : {}),
      elapsed_ms: 1500, reason, ready, processes, cleanup, log_truncated: false, captures }),
    "server.log": "SECRET_FIXTURE",
    "progress.jsonl": progress ?? "",
  };
  return zip(files.filter((name) => (captures[name] === undefined || captures[name] === "retained") &&
    !(name === "execution.json" && diagnostic === "missing")).map((name) => ({ name, data: contents[name] ?? "{}" })));
}

type ShardFault = "index" | "denominator" | "run" | "attempt" | "drift" | "report" | "cancelled";
type UnitTitle = "long" | "boundary" | "deep" | "component-limit" | "joined-limit" | "wrong-shape" | "wrong-type" |
  "invalid-unicode" | "ambiguous-header" | "unknown-header";
const longPrefix = "synthetic SHA-256 input ".padEnd(1027, "a");
const longTitles = [longPrefix + "1", longPrefix + "2"];
const unitShards = providerShape.unit_files.map((files, shard) =>
  Array.from({ length: files }, (_, i) => ({ id: `test/fixture-${shard}-${i}.test.ts` })));

function shardArchive(kind: string, index: number, failure?: "timeout" | "assertion" | "ambiguous", wrongSha = false,
  fault?: ShardFault, unitTitle?: UnitTitle) {
  const title = "synthetic test case";
  const firstTitle = unitTitle === "component-limit" ? "é".repeat(2049) :
    unitTitle === "boundary" ? "é".repeat(2048) : unitTitle === "wrong-type" ? 12 :
    unitTitle === "invalid-unicode" ? "\ud800" : unitTitle ? longTitles[0] : title;
  const ancestors = unitTitle === "deep" ? Array(12).fill("group") :
    unitTitle === "joined-limit" ? Array(4).fill("b".repeat(4096)) :
    unitTitle === "wrong-shape" ? "group" : unitTitle ? ["parameterized > data"] : [];
  const ambiguous = unitTitle === "ambiguous-header";
  const shards = kind === "unit" ? [...unitShards] : browserShards.map(({ selected }) => selected);
  const count = shards.length;
  const chosen = shards[index - 1]!;
  const path = chosen[0]!.id.split(":")[0]!;
  if (fault === "drift") [shards[1], shards[2]] = [shards[2]!, shards[1]!];
  const status = failure ? "failed" : "passed";
  const report = kind === "unit" ? {
    success: !failure, numTotalTests: chosen.length * 22, numFailedTests: Number(!!failure),
    testResults: chosen.map(({ id }, file) => ({
      name: "/home/runner/work/personal-finance-app/personal-finance-app/" + (fault === "report" && file === 0 ? "test/other.test.ts" : id),
      status: file === 0 ? status : "passed",
      assertionResults: Array.from({ length: 22 }, (_, i) => {
        const name = file === 0 && i === 0 ? firstTitle : file === 0 && i === 1 && unitTitle ?
          (ambiguous ? longTitles[0] : longTitles[1]) : i === 0 ? title : title + " " + i;
        const failed = file === 0 && i === 0 && !!failure;
        const groups = file === 0 && i === 0 ? ancestors :
          file === 0 && i === 1 && unitTitle ? (ambiguous ? ["parameterized", "data"] : ["parameterized > data"]) : [];
        return { title: name, fullName: [...(Array.isArray(groups) ? groups : []), name].join(" "), ancestorTitles: groups,
          status: failed ? "failed" : "passed",
          failureMessages: failed ? ["STACK_TRACE_ERROR"] : [] };
      }),
    })),
  } : browserReport(path, browserShards[index - 1]!.titles);
  const rendered = [...(Array.isArray(ancestors) ? ancestors : []),
    unitTitle === "unknown-header" ? longTitles[1] : firstTitle].join(" > ");
  const log = failure && failure !== "ambiguous" ?
    `⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  ${path} > ${rendered}\n${providerShape[failure]}\n` : "";
  return zip([
    { name: "assignment.json", data: JSON.stringify({ schema: 1, sha: merge, kind, count, shards, inventory: shards.flat() }) },
    { name: "execution.json", data: JSON.stringify({ schema: 1, sha: wrongSha ? head : merge, kind,
      runId: fault === "run" ? "25" : "24", runAttempt: fault === "attempt" ? "2" : "1",
      shard: { index: fault === "index" ? 2 : index, count: fault === "denominator" ? 3 : count },
      status: fault === "cancelled" ? "cancelled" : status, reportValid: !failure,
      exit: Number(!!failure), signal: null, context: null }) },
    { name: "report.json", data: JSON.stringify(report) }, { name: "runner.log", data: log },
  ]);
}

function provider(options: {
  conclusions?: string[]; forgedApp?: boolean; expired?: boolean; stale?: boolean; missing?: boolean;
  tamper?: boolean; variant?: "flaky" | "empty";
  manualDiagnostic?: ManualDiagnostic;
  manualProgress?: ManualProgress;
  ordinary?: boolean; noBrowser?: boolean; wrongAssociation?: boolean; wrongCheckout?: boolean;
  forgedCheckHead?: boolean; wrongAttempt?: boolean; wrongShard?: boolean; wrongBranch?: boolean;
  changedGoal?: boolean; omitAggregateProof?: boolean; duplicateCheckout?: boolean; workerCheckout?: boolean;
  wrongBrowserInventory?: boolean; manualOrdinaryCount?: number; omitBrowserAssignment?: boolean;
  unitFailure?: "timeout" | "assertion" | "ambiguous"; unitTitle?: UnitTitle; ordinaryOutcome?: string; ordinaryAttempts?: number;
  shardFault?: ShardFault; omitBrowserSetup?: boolean;
  duplicateShardArtifact?: boolean;
  matrixFault?: "missing" | "duplicate" | "old-placeholder" | "selected-placeholder" | "executed-placeholder";
} = {}) {
  const conclusions = options.conclusions ?? ["success"];
  const repoData = { id: 99, full_name: repo };
  const run = (number: number) => ({
    id: 23, workflow_id: workflow.id, path: workflow.path, event: "workflow_dispatch", head_sha: merge,
    head_branch: "review/merge-candidate",
    display_title: "engineering-validation / household-readiness",
    repository: repoData, head_repository: repoData, check_suite_id: 17, run_attempt: number,
    status: "completed", conclusion: conclusions[number - 1],
  });
  const step = (name: string, number: number) => ({
    name, number, status: "completed", conclusion: "success",
    started_at: "2026-01-01T00:00:02Z", completed_at: "2026-01-01T00:00:03Z",
  });
  const job = (id: number, runId: number, attempt: number, name: string, conclusion?: string) => ({
    id, run_id: runId, run_attempt: attempt, head_sha: runId === 23 ? merge : head, name,
    check_run_url: "https://api.github.com/repos/" + repo + "/check-runs/" + (1000 + id),
    status: "completed", conclusion,
    steps: conclusion === "skipped" && options.matrixFault === "executed-placeholder" && name === providerShape.skipped_matrix_name ?
      [step("Run actions/checkout@v4", 2)] : conclusion === "skipped" ? [] : name === "test" ? [
      step("Require every selected gate", 2), step("Checkout shard evidence verifier", 3),
      ...(options.omitAggregateProof ? [] : [step("Require exact-head successful receipts from every selected child", 6)]),
    ] : [step("Run actions/checkout@v4", 2),
      ...(name.startsWith("e2e (shard ") && !options.omitBrowserSetup ? [step("Verify pinned Chromium provisioning", 6)] : [])],
  });
  const ordinaryRun = (number: number) => ({
    id: 24, run_number: 11, workflow_id: ordinary.id, path: ordinary.path, event: "pull_request", head_sha: head, head_branch: branch,
    pull_requests: [{ number: 51, head: { sha: head, ref: branch, repo: { id: repoData.id } },
      base: { sha: options.wrongAssociation ? head : base, ref: "main", repo: { id: repoData.id } } }],
    repository: repoData, head_repository: repoData, check_suite_id: 18, run_attempt: number,
    status: "completed", conclusion: (options.unitFailure || options.ordinaryOutcome) && number === 1 ? "failure" : "success",
  });
  const rounds = options.ordinaryAttempts ?? 1;
  const jobs = ordinaryJobs.filter((name) => !options.noBrowser || !name.startsWith("e2e "));
  if (options.matrixFault === "missing") jobs.pop();
  if (options.matrixFault === "duplicate") jobs.push("unit (shard 6/6)");
  if (options.noBrowser || options.matrixFault === "selected-placeholder") {
    jobs.push(options.matrixFault === "old-placeholder" ? "e2e (shard /4)" : providerShape.skipped_matrix_name);
  }
  const perAttempt = Array.from({ length: rounds }, (_, round) => jobs.map((name, index) => {
    let conclusion = "success";
    if (name === "deploy" || name === providerShape.skipped_matrix_name || name === "e2e (shard /4)") conclusion = "skipped";
    if (round === 0 && name === "unit (shard 2/6)" && options.unitFailure) conclusion = "failure";
    if (round === 0 && name === "typecheck" && options.ordinaryOutcome) conclusion = options.ordinaryOutcome;
    return job(400 + round * 30 + index, 24, options.wrongAttempt ? round + 2 : round + 1, name, conclusion);
  }));
  const manualJobs = conclusions.map((conclusion, i) => job(101 + i, 23, i + 1, "household-readiness", conclusion));
  const archives = conclusions.map((_, i) => archive(i + 1, options.variant, options.wrongBrowserInventory,
    options.manualOrdinaryCount, options.manualDiagnostic, options.manualProgress));
  const shardArtifacts = ordinaryPlan.flatMap(({ job: name, artifact }) => {
    const shard = /^(unit|e2e) \(shard (\d)/.exec(name);
    if (!shard || !artifact || (shard[1] === "e2e" && options.noBrowser) ||
      (name === "e2e (shard 8/8)" && options.omitBrowserAssignment)) return [];
    const failure = name === "unit (shard 2/6)" ? options.unitFailure : undefined;
    const fault = name === "unit (shard 1/6)" ? options.shardFault : undefined;
    return [{ name: artifact, data: shardArchive(shard[1]!, Number(shard[2]), failure, options.wrongShard, fault,
      name === "unit (shard 2/6)" ? options.unitTitle : undefined) }];
  });
  const artifact = (id: number, name: string, data: Buffer, runId: number) => ({
    id, name, size_in_bytes: data.length, digest: "sha256:" + hash(data), expired: options.expired ?? false,
    created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-07T00:00:00Z",
    workflow_run: { id: runId, repository_id: 99, head_repository_id: 99, head_sha: runId === 23 ? merge : head },
  });
  let requests = 0, logBytes = 0, archiveBytes = 0;
  return {
    async json(route: string) {
      requests++;
      if (route === "/pulls/51") return {
        number: 51, state: "open", merge_commit_sha: options.stale ? head : merge,
        head: { sha: head, ref: options.wrongBranch ? "codex/other" : branch, repo: repoData },
        base: { ref: "main", sha: base, repo: repoData },
      };
      if (route === "/commits/" + merge) return { sha: merge, parents: [{ sha: base }, { sha: head }] };
      if (route === "/issues/362") return { number: 362, state: "open", body: options.changedGoal ? "Changed goal" : goalBody };
      if (route === "/issues/366") return { number: 366, state: "open", body: issueBody };
      if (route.startsWith("/contents/")) {
        const path = route.slice(10).split("?")[0]!;
        if (route !== "/contents/" + path + "?ref=" + merge) throw new Error("Unexpected fixture content ref " + route);
        const contents = raw(path);
        return { type: "file", path, size: contents.length, content: contents.toString("base64"), encoding: "base64" };
      }
      if (route === "/actions/workflows/19") return workflow;
      if (route === "/actions/workflows/20") return ordinary;
      if (route === "/actions/runs/23") return run(conclusions.length);
      if (route === "/actions/runs/24") return ordinaryRun(rounds);
      if (route.startsWith("/actions/runs/23/attempts/")) return run(Number(route.split("/").at(-1)));
      if (route.startsWith("/actions/runs/24/attempts/")) return ordinaryRun(Number(route.split("/").at(-1)));
      if (route.startsWith("/check-runs/")) {
        const id = Number(route.split("/").at(-1));
        const observed = [...manualJobs, ...perAttempt.flat()].find((job) => job.id === id - 1000)!;
        return { ...observed, id, head_sha: options.forgedCheckHead ? merge : observed.head_sha,
          details_url: "https://github.com/" + repo + "/actions/runs/" + observed.run_id + "/job/" + observed.id,
          check_suite: { id: observed.run_id === 23 ? 17 : 18 },
          app: { id: options.forgedApp ? 999 : 15368, slug: "github-actions" } };
      }
      throw new Error("Unexpected fixture endpoint " + route);
    },
    async list(route: string, field: string) {
      requests++;
      if (field === "workflow_runs") return route.includes("/20/") ?
        options.ordinary ? [ordinaryRun(rounds)] : [] : [run(conclusions.length)];
      if (field === "jobs") {
        const attempt = Number(route.split("/").at(-2));
        return options.missing ? [] : route.includes("/24/") ? perAttempt[attempt - 1]! : [manualJobs[attempt - 1]!];
      }
      if (field === "artifacts") {
        if (!route.includes("/24/")) return archives.map((data, i) => artifact(300 + i, "household-readiness-23-" + (i + 1), data, 23));
        const entries = shardArtifacts.map(({ name, data }, i) => artifact(500 + i, name, data, 24));
        if (options.duplicateShardArtifact) entries.push({ ...entries[0]!, id: 999 });
        return entries;
      }
      throw new Error("Unexpected fixture list " + route);
    },
    async download(id: number) {
      requests++;
      const bytes = options.tamper ? Buffer.from("tampered") : id >= 500 ? shardArtifacts[id - 500]!.data : archives[id - 300]!;
      archiveBytes += bytes.length;
      return bytes;
    },
    async jobLog(id: number) {
      requests++;
      const name = perAttempt.flat().find((job) => job.id === id)?.name;
      const lines = providerShape.checkout_step.map((line) => line.replace("{checkout}", options.wrongCheckout ? head : merge));
      if (options.duplicateCheckout) lines.splice(1, 0, lines[0]!);
      if (options.workerCheckout) lines.unshift("2026-01-01T00:00:02.0000000Z ##[group]Run node untrusted-worker");
      if (name === "test") lines.unshift('2026-01-01T00:00:01.0001000Z ##[group]Run test "$PLAN" = success');
      const bytes = Buffer.from(lines.join("\n") + "\n");
      logBytes += bytes.length;
      return bytes;
    },
    measurements: () => ({ requests, job_log_bytes: logBytes, archive_bytes: archiveBytes }),
  };
}

type HostedFault = "no-selection" | "wrong-parents" | "head-drift" | "base-drift" | "run-drift" | "attempt-drift" |
  "skipped-unit" | "ambiguous-plan" | "two-failures" | "no-plan" | "redirect" | "unsafe-zip" | "bad-zip" |
  "large-zip" | "time-bound" | "api-bound" | "aggregate-fallback" | "selection-conflict" | "pending-plan";

function hosted(options: Parameters<typeof provider>[0] = {}, fault?: HostedFault) {
  const source = provider({ ordinary: true, ...options });
  const transfers = new Map<string, Buffer>();
  const requests: string[] = [];
  const counts = new Map<string, number>();
  const flags = { spec: !options.noBrowser, architecture: !options.noBrowser, tooling: !options.noBrowser,
    typecheck: true, unit: true, build: !options.noBrowser, feasibility: !options.noBrowser, e2e: !options.noBrowser };
  let elapsed = 0;
  const fetcher = async (address: string, init: RequestInit) => {
    const url = new URL(address);
    const route = url.pathname.replace(`/repos/${repo}`, "");
    requests.push(route);
    counts.set(route, (counts.get(route) ?? 0) + 1);
    if (fault === "time-bound" && route.includes("/logs")) elapsed += 120_001;
    if (url.hostname === "productionresultssa1.blob.core.windows.net") {
      expect(init.headers).toEqual({});
      return new Response(Uint8Array.from(transfers.get(route)!));
    }
    expect(url.origin).toBe("https://api.github.com");
    expect(init.redirect).toBe("manual");
    const log = /^\/actions\/jobs\/(\d+)\/logs$/.exec(route);
    const archive = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(route);
    if (log || archive) {
      const id = Number((log ?? archive)![1]);
      if (fault === "redirect" && archive) return new Response(null, { status: 302, headers: { location: "https://ignored.invalid/" } });
      let bytes = log ? await source.jobLog(id) : await source.download(id);
      if (log && id === planJob && fault !== "no-selection" && fault !== "aggregate-fallback") {
        const output = JSON.stringify({ profile: "code-focused", files: ["test/SECRET_FIXTURE.test.ts"],
          gates: flags, reasons: ["unretained reason"] }, null, 2);
        bytes = Buffer.concat([bytes, Buffer.from(['##[group]Run node tools/ci/verification-plan.mjs --base "$BASE_SHA"',
          "##[endgroup]", ...output.split("\n")].map((line) => `2026-01-01T00:00:04.0000000Z ${line}\n`).join(""))]);
      }
      if (log && id === aggregateJob && (fault === "aggregate-fallback" || fault === "selection-conflict")) {
        const env = Object.entries(flags).map(([name, selected]) => {
          const key = name === "architecture" ? "ARCH" : name.toUpperCase();
          return `    ${key}_ENABLED: ${fault === "selection-conflict" && name === "unit" ? false : selected}`;
        });
        const lines = bytes.toString().split("\n");
        lines.splice(1, 0, ...["  env:", "    PLAN: success", ...env, "##[endgroup]"]
          .map((line) => `2026-01-01T00:00:01.0001000Z ${line}`));
        bytes = Buffer.from(lines.join("\n"));
      }
      if (archive && id === firstArchive && badArchive) bytes = badArchive;
      const key = `/blob${route}`;
      transfers.set(key, bytes);
      return new Response(null, { status: 302, headers: { location: `https://productionresultssa1.blob.core.windows.net${key}` } });
    }
    if (route === "/actions/workflows/test.yml") return Response.json({ ...ordinary, name: "test-and-deploy" });
    const page = Number(url.searchParams.get("page")), size = Number(url.searchParams.get("per_page"));
    const reply = (field: string, entries: unknown[]) => Response.json({ total_count: entries.length,
      [field]: entries.slice((page - 1) * size, page * size) });
    if (route.endsWith("/runs")) {
      const run = await source.json("/actions/runs/24") as Record<string, unknown>;
      if (route.includes("/20/")) {
        const after = counts.get(route)! > 2;
        return reply("workflow_runs", [{ ...run,
          ...(after && fault === "run-drift" ? { id: 25, run_number: 12 } : {}),
          ...(after && fault === "attempt-drift" ? { run_attempt: 2 } : {}) }]);
      }
      if (fault === "no-plan") return reply("workflow_runs", []);
      const file = route.split("/").at(-2)!;
      const id = file === "goal-framework-plan.yml" ? 60 : 70;
      return reply("workflow_runs", [{ ...run, path: `.github/workflows/${file}`, workflow_id: id,
        id: id + 100, run_attempt: 1, ...(fault === "pending-plan" && id === 60 ?
          { status: "in_progress", conclusion: null } : { conclusion: "success" }) }]);
    }
    if (route.endsWith("/jobs")) {
      const jobs = await source.list(route, "jobs") as { id: number; name: string; conclusion: string; steps: unknown[] }[];
      const adjusted = jobs.map((job) => {
        if (job.name === "verification-plan") return { ...job, steps: [...job.steps, {
          number: 4, status: "completed", conclusion: "success", name: "Select verification gates from changed surface",
          started_at: "2026-01-01T00:00:04Z", completed_at: "2026-01-01T00:00:05Z",
        }] };
        if (job.name === "test") return { ...job, steps: job.steps.map((step) => {
          const entry = step as { name: string };
          return entry.name === "Require every selected gate" ? { ...entry,
            started_at: "2026-01-01T00:00:01Z", completed_at: "2026-01-01T00:00:01Z" } : step;
        }) };
        if (options.noBrowser && ["spec", "architecture", "codex-tooling", "build", "forecast-feasibility"].includes(job.name) ||
          fault === "skipped-unit" && job.name === "unit (shard 1/6)") return { ...job, conclusion: "skipped", steps: [] };
        if (fault === "two-failures" && route.endsWith("/attempts/1/jobs") &&
          job.name === "unit (shard 3/6)") return { ...job, conclusion: "failure" };
        return job;
      });
      if (fault === "ambiguous-plan") adjusted.push({ ...adjusted.find(({ name }) => name === "verification-plan")!, id: 999 });
      return reply("jobs", adjusted);
    }
    if (route.endsWith("/artifacts")) {
      const rows = await source.list(route, "artifacts") as { id: number; size_in_bytes: number; digest: string }[];
      if (badArchive) Object.assign(rows.find(({ id }) => id === firstArchive)!,
        { digest: "sha256:" + hash(badArchive), size_in_bytes: badArchive.length });
      if (fault === "large-zip") rows[0]!.size_in_bytes = 16 * 1024 ** 2 + 1;
      return reply("artifacts", rows);
    }
    if (route.startsWith("/commits/") && fault === "wrong-parents") return Response.json({ sha: merge, parents: [{ sha: head }, { sha: base }] });
    if (route.startsWith("/contents/") && fault === "api-bound") return new Response("{}", { headers: { "content-length": "3000000" } });
    const record = await source.json(route + url.search) as Record<string, unknown>;
    if (route === "/pulls/51" && counts.get(route)! === 3) {
      if (fault === "head-drift") return Response.json({ ...record, head: { ...(record.head as object), sha: merge } });
      if (fault === "base-drift") return Response.json({ ...record, base: { ...(record.base as object), sha: merge } });
    }
    return Response.json(record);
  };
  const planJob = 400 + ordinaryJobs.indexOf("verification-plan") + 30 * ((options.ordinaryAttempts ?? 1) - 1);
  const aggregateJob = 400 + ordinaryJobs.indexOf("test") + 30 * ((options.ordinaryAttempts ?? 1) - 1);
  const firstArchive = 500;
  const badArchive = fault === "unsafe-zip" ? zip([{ name: "../report.json", data: "{}" }]) :
    fault === "bad-zip" ? Buffer.from("invalid ZIP") : null;
  return { fetcher, requests, clock: () => elapsed, now: () => now, token: "fixture", revision: base };
}

const manual = { mode: "pr", pr: 51 };
const evidenceRef = (id: string) => ({ id, digest: digest(id) });

function reviewInput(result: Awaited<ReturnType<typeof prepareReviewEvidence>>, attempt = 1) {
  const current = { repository: repo, pr: 51, head, base, branch, run: 24, attempt, at: now, preparation: base };
  const references = { companion: { id: "retrieved-companion", digest: hash(Buffer.from(result.companionBytes)) },
    observation: evidenceRef("retrieved-observation"), pull: evidenceRef("independent-pull-read") };
  const binding = digest({ current, references, observationDigest: digest(result.observation) });
  const verify = (name: string, value: unknown) => name === "review_evidence_retrieval" && digest(value) === binding;
  return { request: { ...result, current, references }, verify };
}

it.each([true, false])("prepares real ordinary receipt archives, no browser %s", async (noBrowser) => {
  const api = hosted({ noBrowser });
  const result = await prepareReviewEvidence({ mode: "run", run: 24, attempt: 1 }, api);
  const companion = result.companion;
  expect(result.observation.classification).toBe("CI_REVIEW_CANDIDATE");
  expect(companion).toMatchObject({ status: "PREPARED", rechecked: true,
    integration: { sha: merge, parents: [base, head] }, selection: { flags: { unit: true, e2e: !noBrowser } },
    assignments: { unit: { checked: 6, expected: 6, complete: true },
      e2e: { checked: noBrowser ? 0 : 8, expected: 8, complete: !noBrowser } },
    authority: { independent_check_runs: "UNAVAILABLE", live_issues: "UNAVAILABLE", independent_review: "UNAVAILABLE" } });
  expect(companion.gates.unit.every((row: { receipt: { report_valid: boolean } }) => row.receipt.report_valid)).toBe(true);
  expect(api.requests.filter((route) => route === "/actions/runs/24/artifacts")).toHaveLength(1);
  expect(api.requests.some((route) => /^\/(check-runs|issues)\//.test(route))).toBe(false);
  expect(api.requests.length).toBeLessThanOrEqual(120);
  expect(Buffer.byteLength(result.companionBytes)).toBeLessThanOrEqual(64 * 1024);
  expect(result.companionBytes).not.toContain("SECRET_FIXTURE");
  const publisher = publisherFixture(result, hosted({ noBrowser }).fetcher, { manual: !noBrowser });
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "PREPARED", review: "NOT_REVIEWED", delivery: "UNAVAILABLE",
    snapshot: { pr: { number: 51, attempt: 1 }, observations: [{ observation: result.observation }] } });
  expect(publisher.paths.filter((route) => route.endsWith("/zip"))).toEqual(["/actions/artifacts/600/zip"]);
  expect(publisher.paths).not.toContain("/actions/runs/24/artifacts");
  expect(JSON.stringify(intake)).not.toContain("SECRET_FIXTURE");
  const reread = await prepareReviewEvidence(manual, hosted({ noBrowser }));
  expect(reread.observation).toEqual(result.observation);
  const first = reviewInput(result), second = reviewInput(reread);
  expect(projectReviewEvidence(first.request, first).summary).toBe(projectReviewEvidence(second.request, second).summary);
});

it("projects the prepared observation into the real snapshot builder with independent review still open", async () => {
  const collected = await prepareReviewEvidence(manual, hosted({ noBrowser: true }));
  const prepared = await reviewIntake(approval, publisherFixture(collected, hosted({ noBrowser: true }).fetcher));
  const goal = { issue: 362, revision: 1, control: digest("goal") };
  const input = { now, main: { sha: base, evidence: evidenceRef("main") }, issues: [{ at: now, revision: 1, goal,
    issue: { number: 366, repository: repo, kind: "issue", state: "open", body: issueBody, evidence: evidenceRef("issue") },
    branchRef: { branch, base, candidate: head, evidence: evidenceRef("branch") }, pr: prepared.snapshot.pr, routes: [], checkpoint: null,
    plan: { risk: "cross-cutting", required: true, coherent: true, independent: true, priority: 1, queuedAt: now,
      approved: { goal: goal.issue, revision: 1, control: goal.control, decision: evidenceRef("decision"), plan: evidenceRef("goal-plan"), decisions: [] },
      steps: [evidenceRef("step")], gates: [], scopeEvidence: evidenceRef("scope"), resources: ["tools"],
      requiredPaths: ["tools/ci/goal-framework-evidence.mjs"], dependencies: [], acceptance: null, repair: null, evidence: evidenceRef("plan") } }],
    capacity: null, observations: prepared.snapshot.observations, reviews: [], retained: [], previous: null, usage: null };
  const parseSaved = mergedV3Parser({ source: raw(".codex/hooks/pfm-policy.py").toString(), revision: base, python: "/usr/bin/python3" });
  const verified = new Set(["snapshot_current_main", "snapshot_current_refs", "advisory_live_subject", "snapshot_task_plan",
    "snapshot_current_pull_attempt", "snapshot_observer_artifact"]);
  const ports = { parseSaved, verify: (name: string) => verified.has(name) };
  const snapshot = buildSnapshot(input, ports);
  expect(snapshot).toMatchObject({ action: "review", snapshot: { capacity: null },
    reconciliation: { queue: [{ review: "NOT_REVIEWED", classification: "CI_REVIEW_CANDIDATE" }] } });
  expect(prepared).not.toHaveProperty("restart");
  expect(buildSnapshot({ ...input, previous: snapshot.summary }, ports)).toMatchObject({ action: "quiet" });
  const supplied = { ...input, reviews: [{ pr: 51, status: "ACCEPTED", evidence: evidenceRef("unverified-gates") }] };
  expect(buildSnapshot(supplied, ports)).toMatchObject({ reconciliation: { queue: [{ review: "NOT_REVIEWED" }] } });
  verified.delete("snapshot_observer_artifact");
  expect(buildSnapshot(input, ports)).toMatchObject({ reconciliation: { queue: [{ classification: "HELD" }] } });
  verified.add("snapshot_observer_artifact");
  verified.delete("snapshot_current_pull_attempt");
  expect(buildSnapshot(input, ports)).toMatchObject({ action: "hold", reconciliation: { queue: [] } });
});

it("publishes a standalone observation and held companion through the existing workflow entrypoint", () => {
  const directory = mkdtempSync(join(tmpdir(), "gf-review-publication-"));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("../tools/codex/goal-framework/events.mjs", import.meta.url))], {
      cwd: directory, env: { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_SHA: base, SOURCE_PR: "51" },
    });
    const observation = JSON.parse(readFileSync(join(directory, "observation.json"), "utf8"));
    const companion = JSON.parse(readFileSync(join(directory, "review-evidence.json"), "utf8"));
    expect(observation).toMatchObject({ classification: "HELD", reason: "TOKEN_UNAVAILABLE" });
    expect(companion).toMatchObject({ status: "HELD", observation: { id: observation.id, digest: digest(observation) } });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  ["no-selection", "GATE_SELECTION_UNAVAILABLE"], ["ambiguous-plan", "GATE_SELECTION_UNAVAILABLE"],
  ["wrong-parents", "INTEGRATION_PARENTS"], ["skipped-unit", "SELECTED_JOB_SKIPPED"],
  ["redirect", "ARTIFACT_ORIGIN"], ["unsafe-zip", "ZIP_PATH"], ["bad-zip", "ZIP"],
  ["large-zip", "ARTIFACT_PROVENANCE"], ["api-bound", "DOWNLOAD_LIMIT"],
] as const)("keeps the observation when enrichment encounters %s", async (fault, reason) => {
  const original: unknown[] = [];
  const result = await prepareReviewEvidence(manual, { ...hosted({ noBrowser: true }, fault),
    publishObservation: (observation: unknown) => original.push(observation) });
  expect(original).toEqual([result.observation]);
  expect(result.observation.classification).toBe("CI_REVIEW_CANDIDATE");
  expect(result.companion.status).toBe("PARTIAL");
  expect(result.companionBytes).toContain(reason);
});

it.each(["head-drift", "base-drift", "run-drift", "attempt-drift", "time-bound"] as const)
("keeps enrichment held after %s and retains the standalone observation", async (fault) => {
  const result = await prepareReviewEvidence(manual, hosted({ noBrowser: true }, fault));
  expect(result.observation.classification).toBe("CI_REVIEW_CANDIDATE");
  expect(result.companion).toMatchObject({ status: "HELD", rechecked: false });
  const entry = reviewInput(result);
  expect(projectReviewEvidence(entry.request, entry).pr).toBeNull();
});

function siblingFailureSource(attempt: 1 | 2) {
  return hosted({ noBrowser: true, unitFailure: "assertion", ordinaryAttempts: attempt }, "two-failures");
}

async function receiveSiblingFailureAttempt(attempt: 1 | 2) {
  const producer = siblingFailureSource(attempt);
  const publication = await prepareReviewEvidence(manual, producer);
  const publisher = publisherFixture(publication, siblingFailureSource(attempt).fetcher);
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ review: "NOT_REVIEWED", status: "PARTIAL",
    failures: [{ run: 24, attempt: 1, jobs: [410, 411], conclusion: "failure" }],
    snapshot: { pr: { run: 24, attempt }, observations: [{ observation: publication.observation }] } });
  expect(publisher.paths.filter((route) => route.endsWith("/zip"))).toEqual(["/actions/artifacts/600/zip"]);
  expect(publisher.paths).not.toContain("/actions/runs/24/artifacts");
  return { intake, publication, producer };
}

it("intakes both sibling failures from the red attempt", async () => {
  const { publication } = await receiveSiblingFailureAttempt(1);
  expect(publication.observation).toMatchObject({ attempt: 1, classification: "REVIEW_FAILURE", evidence: {
    non_success: expect.arrayContaining([
      expect.objectContaining({ id: 410, name: "unit (shard 2/6)", conclusion: "failure" }),
      expect.objectContaining({ id: 411, name: "unit (shard 3/6)", conclusion: "failure" }),
    ]),
  } });
  expect(publication.companion.gates.unit[1].receipt.failures[0]).toMatchObject({ outcome: "FAIL" });
});

it("intakes the later green attempt with both prior failures and holds all six overwritten receipts", async () => {
  const { publication, producer, intake } = await receiveSiblingFailureAttempt(2);
  expect(publication.observation).toMatchObject({ attempt: 2, classification: "CI_REVIEW_CANDIDATE" });
  expect(publication.companion.prior).toEqual([{ number: 1, conclusion: "failure",
    adverse: [{ id: 410, conclusion: "failure" }, { id: 411, conclusion: "failure" }] }]);
  expect(publication.companion.gates.unit.map((row: { receipt_issue?: string }) => row.receipt_issue))
    .toEqual(Array(6).fill("ARTIFACT_ATTEMPT_UNKNOWN"));
  expect(intake.proof.unresolvedGates).toContain("unit");
  expect(producer.requests).not.toContain("/actions/runs/24/artifacts");
  expect(producer.requests.filter((route) => route.endsWith("/zip"))).toEqual([]);
});

it("gives a later green review request a distinct key while preserving the red request's failure links", async () => {
  const { intake: red } = await receiveSiblingFailureAttempt(1);
  const { intake: green } = await receiveSiblingFailureAttempt(2);
  expect(green.failures).toEqual(red.failures);
  expect(green.key).not.toBe(red.key);
});

it("stops at the remaining request and API byte budgets without another download", async () => {
  const responses = [Response.json({ ok: true }), new Response("{}", { headers: { "content-length": "33" } })];
  let calls = 0;
  const bounded = githubEvidenceProvider("fixture", async () => responses[calls++]!,
    { requests: 2, deadlineMs: 90_000, apiBytes: 32 });
  await expect(bounded.json("/pulls/51")).resolves.toEqual({ ok: true });
  await expect(bounded.json("/pulls/51")).rejects.toThrow("DOWNLOAD_LIMIT");
  await expect(bounded.download(24)).rejects.toThrow("REQUEST_LIMIT");
  expect(calls).toBe(2);
});

it.each([
  [{ duplicateShardArtifact: true }, "ARTIFACT_MISSING_OR_DUPLICATE"], [{ expired: true }, "ARTIFACT_PROVENANCE"],
  [{ tamper: true }, "ARTIFACT_DIGEST"], [{ wrongShard: true }, "SHARD_IDENTITY"],
  [{ shardFault: "run" }, "SHARD_IDENTITY"], [{ shardFault: "attempt" }, "SHARD_IDENTITY"],
  [{ shardFault: "index" }, "SHARD_IDENTITY"], [{ shardFault: "drift" }, "SHARD_ASSIGNMENT_DRIFT_UNIT"],
  [{ shardFault: "report" }, "SHARD_REPORT_OR_EXECUTION_UNSUCCESSFUL"], [{ matrixFault: "duplicate" }, "MISSING_OR_AMBIGUOUS_JOB"],
] as const)("isolates a refused shard witness %j", async (options, reason) => {
  const result = await prepareReviewEvidence(manual, hosted({ noBrowser: true, ...options }));
  expect(result.companion.status).toBe("PARTIAL");
  expect(result.companionBytes).toContain(reason);
});

it("requires independently pinned companion, pull and observation references", async () => {
  const result = await prepareReviewEvidence(manual, hosted({ noBrowser: true }, "no-plan"));
  const entry = reviewInput(result);
  expect(result.companion.related["goal-framework-plan.yml"]).toEqual({ status: "MISSING", applicability: "UNKNOWN" });
  expect(() => projectReviewEvidence(entry.request, { verify: () => false })).toThrow("REVIEW_EVIDENCE_RETRIEVAL");
  for (const ref of ["observation", "pull", "companion"] as const) {
    expect(() => projectReviewEvidence({ ...entry.request, references: { ...entry.request.references,
      [ref]: evidenceRef("substituted") } }, entry)).toThrow(/REVIEW_EVIDENCE_(DIGEST|RETRIEVAL)/);
  }
  expect(() => projectReviewEvidence({ ...entry.request, companionBytes: canonicalJson({ ...result.companion, status: "PREPARED" }) }, entry))
    .toThrow("REVIEW_EVIDENCE_DIGEST");
  for (const change of [{ head: merge }, { base: merge }, { run: 72 }, { attempt: 2 }, { branch: "codex/different" }]) {
    expect(() => projectReviewEvidence({ ...entry.request, current: { ...entry.request.current, ...change } }, entry)).toThrow("REVIEW_EVIDENCE_SUBJECT");
  }
});

it("distinguishes reported gate flags, a contradictory selection and a pending related workflow", async () => {
  const fallback = await prepareReviewEvidence(manual, hosted({ noBrowser: true }, "aggregate-fallback"));
  expect(fallback.companion).toMatchObject({ status: "PARTIAL", selection: {
    source: "PROVIDER_REPORTED_AGGREGATE_ENV", flags: { unit: true, e2e: false },
  } });
  const conflict = await prepareReviewEvidence(manual, hosted({ noBrowser: true }, "selection-conflict"));
  expect(conflict.companion).toMatchObject({ status: "PARTIAL", selection: null, issues: expect.arrayContaining(["GATE_SELECTION_CONFLICT"]) });
  const missing = await prepareReviewEvidence(manual, hosted({ omitBrowserAssignment: true }, "pending-plan"));
  expect(missing.companion).toMatchObject({ status: "PARTIAL", related: { "goal-framework-plan.yml": {
    status: "PENDING", applicability: "UNKNOWN" },
  } });
  expect(missing.companion.gates.e2e[7].receipt_issue).toBe("ARTIFACT_MISSING_OR_DUPLICATE");
});

it("binds a grown ordinary browser inventory while household gaps and absent reviews keep UAT pending", async () => {
  const input = ordinarySelection(true, true);
  const result = await collectGoalEvidence(input, provider({ ordinary: true }), now, verifyPlan(input));
  expect(result.complete).toBe(true);
  expect(verificationDraft(result)).toMatchObject({ schema: "VERIFICATION_EVIDENCE_V1", disposition: "pending" });
  expect(result.checks.slice(0, 3).map((check: { outcome: string }) => check.outcome))
    .toEqual(["PASS", "NOT_APPLICABLE", "NOT_APPLICABLE"]);
  const ordinaryJobs = result.runs.find((run: { id: number }) => run.id === 24).attempts[0].jobs;
  expect(result.plan).toHaveLength(26);
  expect(result.inputs).toEqual(expect.arrayContaining(shardInputPaths.map(path => ({ path, digest: hash(raw(path)) }))));
  expect(ordinaryJobs.filter((job: { artifact?: unknown }) => job.artifact)).toHaveLength(14);
  expect(ordinaryJobs.slice(-8)).toMatchObject(Array.from({ length: 8 }, () => ({
    outcome: "PASS", artifact: { ordinary_inventory: { count: 175 } },
  })));
  expect(result.resources.requests).toBeLessThan(120);
  expect(result.resources.job_log_bytes).toBeLessThan(64 * 1024);
  expect(result.resources.archive_bytes).toBeLessThan(1024 ** 2);
  expect(result.resources.unpacked_bytes).toBeLessThan(1024 ** 2);
  const readiness = householdReadiness({ collection: result, registryBytes: raw(registry), now });
  expect(readiness.disposition).toBe("NOT_READY");
  expect(readiness.browser_artifact.id).toBe("github-artifact:300");
  expect(readiness.captures.map((file: { name: string }) => file.name)).toContain("guided-trace.zip");
  expect(readiness.blockers).toContain("APPLICABLE_TEST_EVIDENCE_MISSING");
  expect(readiness.applicable.find((item: { id: string }) => item.id === "zero-income").missing_evidence).toEqual([]);
  expect(readiness.applicable.find((item: { id: string }) => item.id === "flagship").missing_evidence[0])
    .toMatchObject({ path: "e2e/u1b-low-input-forecast.spec.ts", title: expect.stringContaining("retirement-planning") });
  expect(readiness.review).toEqual({ semantic: "pending", visual: "pending" });
});

it.each(shardInputPaths)("requires an independently approved candidate digest for %s", async (path) => {
  const input = ordinarySelection(true, true);
  const missing = { ...input, inputs: input.inputs.filter(pin => pin.path !== path) };
  await expect(collectGoalEvidence(missing, provider({ ordinary: true }), now, verifyPlan(input)))
    .rejects.toThrow("INPUT_PINS");

  const wrong = { ...input, inputs: input.inputs.map(pin => pin.path === path ? { path, digest: "0".repeat(64) } : pin) };
  const result = await collectGoalEvidence(wrong, provider({ ordinary: true }), now, verifyPlan(input));
  expect(result.complete).toBe(false);
  expect(result.issues).toEqual(expect.arrayContaining([
    { code: "UNVERIFIED_LIVE_EVIDENCE_PLAN" }, { code: "PIN_MISMATCH" },
  ]));
});

it("authenticates the ordinary source head and separate checkout, including a skipped matrix gate", async () => {
  const input = ordinarySelection(false);
  const result = await collectGoalEvidence(input, provider({ ordinary: true, noBrowser: true }), now, verifyPlan(input));
  expect(result.complete).toBe(true);
  expect(result.runs[0].attempts[0].jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ matrix: "e2e", outcome: "SKIP", check_run_id: expect.any(Number) }),
    expect.objectContaining({ outcome: "PASS", checkout: { sha: merge, step: 3, log_digest: expect.any(String) } }),
  ]));
  expect(result.checks.slice(-8).map((check: { outcome: string }) => check.outcome))
    .toEqual(Array.from({ length: 8 }, () => "NOT_APPLICABLE"));
});

it.each([
  { wrongBrowserInventory: true }, { manualOrdinaryCount: browserIds.length + 1 },
])("refuses a valid-sized manual inventory that differs from the ordinary inventory (%j)", async (override) => {
  const input = ordinarySelection(true, true);
  const result = await collectGoalEvidence(input, provider({ ordinary: true, ...override }), now, verifyPlan(input));
  expect(result.complete).toBe(false);
  expect(result.issues).toContainEqual({ code: "BROWSER_DISCOVERY_ASSIGNMENT_MISMATCH" });
});

it.each([0, 10_001, 175.5, Number.MAX_SAFE_INTEGER + 1])("refuses an invalid manual ordinary count of %s", async (count) => {
  const input = ordinarySelection(true, true);
  const result = await collectGoalEvidence(input, provider({ ordinary: true, manualOrdinaryCount: count }), now, verifyPlan(input));
  expect(result.ordinary_complete).toBe(true);
  expect(result.complete).toBe(false);
  expect(result.runs.find((run: { id: number }) => run.id === 23).attempts[0].jobs[0]).toMatchObject({
    outcome: "INCOMPLETE", artifact_issue: "MANUAL_INVENTORY",
  });
});

it.each([true, false])("requires all eight ordinary browser assignments for household readiness (ordinary E2E selected: %s)", async (selected) => {
  const input = ordinarySelection(selected, true);
  const result = await collectGoalEvidence(input, provider({ ordinary: true, noBrowser: !selected,
    omitBrowserAssignment: selected }), now, verifyPlan(input));
  expect(result.ordinary_complete).toBe(!selected);
  expect(result.checks[0].outcome).toBe("PASS");
  expect(result.complete).toBe(false);
  expect(result.issues).toContainEqual({ workflow: workflow.id, code: "ORDINARY_BROWSER_ASSIGNMENT_MISSING" });
  if (selected) expect(result.checks.at(-1).outcome).toBe("INCOMPLETE");
  expect(householdReadiness({ collection: result, registryBytes: raw(registry), now })).toMatchObject({
    disposition: "NOT_READY", blockers: expect.arrayContaining(["EXACT_CANDIDATE_EVIDENCE_MISSING"]),
  });
});

it.each(["wrongAssociation", "wrongCheckout", "forgedCheckHead", "wrongAttempt", "wrongShard", "wrongBranch",
  "changedGoal", "omitAggregateProof", "duplicateCheckout", "workerCheckout", "omitBrowserSetup"] as const)
  ("refuses ordinary evidence with %s", async (key) => {
    const input = ordinarySelection();
    const result = await collectGoalEvidence(input, provider({ ordinary: true, [key]: true }), now, verifyPlan(input));
    expect(result.complete).toBe(false);
    expect(verificationDraft(result)).toBeNull();
  });

it.each(["index", "denominator", "run", "attempt", "drift", "report", "cancelled"] as const)
  ("rejects a successful provider check with a conflicting shard receipt (%s)", async (shardFault) => {
    const input = ordinarySelection();
    const result = await collectGoalEvidence(input, provider({ ordinary: true, shardFault }), now, verifyPlan(input));
    expect(result.complete).toBe(false);
    if (shardFault === "drift") {
      expect(result.runs[0].issues).toContainEqual({ code: "SHARD_ASSIGNMENT_DRIFT", kind: "unit" });
    } else {
      expect(result.checks.find(({ id }: { id: string }) => id === "ordinary-9").outcome).toBe("INCOMPLETE");
    }
  });

it.each(["missing", "duplicate", "selected-placeholder", "old-placeholder", "executed-placeholder"] as const)
  ("rejects malformed provider matrices (%s)", async (matrixFault) => {
    const noBrowser = matrixFault === "old-placeholder" || matrixFault === "executed-placeholder";
    const input = ordinarySelection(!noBrowser);
    const result = await collectGoalEvidence(input, provider({ ordinary: true, noBrowser, matrixFault }), now, verifyPlan(input));
    expect(result.complete).toBe(false);
    expect(result.runs[0].issues).toEqual(expect.arrayContaining([expect.objectContaining({
      code: matrixFault === "missing" ? "MISSING_JOB" : matrixFault === "duplicate" ? "DUPLICATE_JOB" : "UNPLANNED_JOB",
    })]));
  });

it("rejects two artifacts claiming the same selected shard", async () => {
  const input = ordinarySelection();
  const result = await collectGoalEvidence(input, provider({ ordinary: true, duplicateShardArtifact: true }), now, verifyPlan(input));
  expect(result.complete).toBe(false);
  expect(result.runs[0].attempts[0].jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ check: "ordinary-9", outcome: "INCOMPLETE", artifact_issue: "ARTIFACT_MISSING_OR_DUPLICATE" }),
  ]));
});

it("recognizes all current and historical advisory observer names and preserves failure links", () => {
  const names = [...ordinaryJobs.slice(9), "unit (shard 3/3)", "e2e (shard 4/4)", providerShape.skipped_matrix_name];
  for (const name of names) {
    const source = { id: 24, attempt: 1, status: "completed", conclusion: "failure" };
    const result = classifyObservation(source, [{
      id: 123, name, run_id: 24, run_attempt: 1, status: "completed", conclusion: "failure",
    }]);
    expect(result).toMatchObject({
      classification: "REVIEW_FAILURE", evidence: { non_success: [{
        name, conclusion: "failure", url: "https://github.com/" + repo + "/actions/runs/24/job/123",
      }] },
    });
  }
});

it("requires an independently approved plan and current control identity and rejects manual-only completion", async () => {
  const manual = await collectGoalEvidence(selection, provider(), now, verifyPlan(selection));
  expect(manual.checks[0].outcome).toBe("PASS");
  expect(manual.ordinary_complete).toBe(false);
  expect(manual.complete).toBe(false);
  const input = ordinarySelection();
  const excluded = ordinarySelection(false);
  const result = await collectGoalEvidence(excluded, provider({ ordinary: true, noBrowser: true }), now, verifyPlan(input));
  expect(result.issues).toContainEqual({ code: "UNVERIFIED_LIVE_EVIDENCE_PLAN" });
  const stale = { ...input, task: { ...input.task, task_revision: 2, goal_control_digest: "b".repeat(64) } };
  expect((await collectGoalEvidence(stale, provider({ ordinary: true }), now, verifyPlan(input))).complete).toBe(false);
  let live = true;
  const revoke = (boundary: string, binding: Record<string, unknown>) => {
    const authorized = live && verifyPlan(input)(boundary, binding);
    live = false;
    return authorized;
  };
  expect((await collectGoalEvidence(input, provider({ ordinary: true }), now, revoke)).complete).toBe(false);
});

it.each([
  ["timeout", "TIMEOUT", "TIMEOUT"], ["assertion", "FAIL", "FAIL"], ["ambiguous", "FAIL", "INCOMPLETE"],
] as const)("keeps ordinary %s failures and compact diagnostics", async (unitFailure, disposition, diagnostic) => {
  const input = ordinarySelection();
  const result = await collectGoalEvidence(input, provider({ ordinary: true, unitFailure }), now, verifyPlan(input));
  const job = result.runs[0].attempts[0].jobs.find((item: { check: string }) => item.check === "ordinary-10");
  expect(job.outcome).toBe(disposition);
  expect(job.artifact.failures).toEqual([{ attempt: 0, outcome: diagnostic, test_digest: expect.any(String) }]);
  expect(JSON.stringify(result)).not.toContain("60000ms");
  expect(result.complete).toBe(false);
});

it.each([
  ["long", undefined, "PASS"], ["boundary", undefined, "PASS"], ["long", "assertion", "FAIL"],
  ["long", "timeout", "TIMEOUT"], ["ambiguous-header", "timeout", "INCOMPLETE"],
  ["unknown-header", "timeout", "INCOMPLETE"],
] as const)("correlates complete Vitest titles through both consumers (%s, %s)", async (unitTitle, unitFailure, outcome) => {
  const options = { ordinary: true, noBrowser: true, unitTitle, ...(unitFailure ? { unitFailure } : {}) };
  const input = ordinarySelection(false);
  const [strict, compact] = await Promise.all([
    collectGoalEvidence(input, provider(options), now, verifyPlan(input)),
    prepareReviewEvidence(manual, hosted(options)),
  ]);
  const job = strict.runs[0].attempts[0].jobs.find((item: { check: string }) => item.check === "ordinary-10");
  const receipt = compact.companion.gates.unit[1].receipt;
  const key = digest(["test/fixture-1-0.test.ts", "parameterized > data › " + longTitles[0]]);
  const failures = unitFailure ? [{ attempt: 0, outcome, test_digest: hash(Buffer.from(key)) }] : [];
  expect(job.artifact).toMatchObject({ outcome, failures });
  expect(receipt).toMatchObject({ outcome, failures, cases: providerShape.unit_files[1]! * 22 });
  expect(JSON.stringify(strict)).not.toContain(longPrefix);
  expect(compact.companionBytes).not.toContain(longPrefix);
  expect(compact.companionBytes).not.toContain(providerShape.timeout);
});

it.each(["deep", "component-limit", "joined-limit", "wrong-shape", "wrong-type", "invalid-unicode"] as const)
  ("holds malformed or over-limit Vitest title identity (%s) in both consumers", async (unitTitle) => {
    const options = { ordinary: true, noBrowser: true, unitTitle };
    const input = ordinarySelection(false);
    const [strict, compact] = await Promise.all([
      collectGoalEvidence(input, provider(options), now, verifyPlan(input)),
      prepareReviewEvidence(manual, hosted(options)),
    ]);
    const job = strict.runs[0].attempts[0].jobs.find((item: { check: string }) => item.check === "ordinary-10");
    expect(job).toMatchObject({ outcome: "INCOMPLETE", artifact_issue: "UNIT_CASE_IDENTITY" });
    expect(compact.companion.gates.unit[1]).toMatchObject({ receipt_issue: "UNIT_CASE_IDENTITY" });
    expect(strict.complete).toBe(false);
    expect(compact.companion.status).toBe("PARTIAL");
  });

it("preserves exact witness identity for legacy and equal-prefix long titles", async () => {
  const api = provider({ ordinary: true, noBrowser: true, unitTitle: "long" });
  const run = await api.json("/actions/runs/24");
  const artifacts = await api.list("/actions/runs/24/artifacts", "artifacts");
  const test = ordinarySelection(false).plan.find(({ job, selection }) => job === "unit (shard 2/6)" && selection === "selected");
  if (!test || !("artifact" in test) || typeof test.artifact !== "string" || test.artifact.length === 0) {
    throw new Error("Expected a selected unit shard with an artifact name");
  }
  const witnesses = [
    ["test/fixture-1-1.test.ts", "synthetic test case"],
    ...longTitles.map((title) => ["test/fixture-1-0.test.ts", "parameterized > data › " + title]),
  ].map(([path, title]) => ({ key: digest([path, title]), test_digest: hash(Buffer.from(path + " › " + title)) }));
  const receipt = await artifactEvidence(api, artifacts, test.artifact, run, 99, now, { remaining: 1024 ** 2 }, test,
    { merge_candidate_sha: merge }, new Set(witnesses.map(({ key }) => key)), null);
  expect(receipt.outcome).toBe("PASS");
  expect(receipt.witness_cases).toHaveLength(3);
  expect(receipt.witness_cases).toEqual(expect.arrayContaining(witnesses));
  expect(JSON.stringify(receipt)).not.toContain(longPrefix);
});

it("refuses to assign legacy shard artifacts to historical attempts and retains provider failures", async () => {
  const input = ordinarySelection();
  const result = await collectGoalEvidence(input,
    provider({ ordinary: true, unitFailure: "assertion", ordinaryAttempts: 2 }), now, verifyPlan(input));
  expect(result.complete).toBe(false);
  expect(result.runs[0].attempts.map((item: { outcome: string }) => item.outcome)).toEqual(["FAIL", "PASS"]);
  expect(result.runs[0].attempts[0].jobs).toContainEqual(expect.objectContaining({
    outcome: "FAIL", artifact_issue: "ARTIFACT_ATTEMPT_UNKNOWN",
  }));
});

it.each([["skipped", "SKIP"], ["cancelled", "INCOMPLETE"]])("blocks a selected ordinary %s job", async (ordinaryOutcome, outcome) => {
  const input = ordinarySelection();
  const result = await collectGoalEvidence(input, provider({ ordinary: true, ordinaryOutcome }), now, verifyPlan(input));
  expect(result.complete).toBe(false);
  expect(result.checks[4].outcome).toBe(outcome);
});

it("requires fresh independent semantic and visual attestations of the complete evidence and case inventory", async () => {
  const input = ordinarySelection(true, true);
  const collection = await collectGoalEvidence(input, provider({ ordinary: true }), now, verifyPlan(input));
  const registryBytes = raw(registry);
  const draft = householdReadiness({ collection, registryBytes, now });
  const signed = { actor: "reviewer", session: "review-session", created_at: new Date(now).toISOString(),
    expires_at: "2026-01-03T00:00:00Z", households: registryData.applicable.map(({ id }) => id),
    disposition: "approved", collection_digest: draft.collection_digest, case_inventory_digest: draft.case_inventory_digest };
  const verify = (boundary: string, binding: { review: typeof signed }) =>
    boundary.startsWith("independent_") && binding.review === signed;
  const reviews = { semantic: signed, visual: signed };
  expect(householdReadiness({ collection, registryBytes, now, reviews, verify })).toMatchObject({
    disposition: "NOT_READY", review: { semantic: "approved", visual: "approved" },
  });
  expect(householdReadiness({ collection, registryBytes, now, reviews }).review.semantic).toBe("pending");
  expect(householdReadiness({ collection, registryBytes, now: Date.parse(signed.expires_at), reviews, verify })
    .review.visual).toBe("pending");
  const altered = structuredClone(collection);
  altered.runs[0].attempts[0].jobs[0].checkout.log_digest = "b".repeat(64);
  expect(householdReadiness({ collection: altered, registryBytes, now, reviews, verify }).review.visual).toBe("pending");
  const changedInputs = { ...collection, inputs: pins.map(pin => pin.path === shardInputPaths[0]
    ? { ...pin, digest: "0".repeat(64) } : pin) };
  expect(householdReadiness({ collection: changedInputs, registryBytes, now, reviews, verify }).review)
    .toEqual({ semantic: "pending", visual: "pending" });
  const self = { ...signed, actor: selection.implementer.actor };
  expect(householdReadiness({ collection, registryBytes, now, reviews: { visual: self }, verify: () => true })
    .review.visual).toBe("pending");
  const beforeCollection = { ...signed, created_at: "2026-01-01T00:00:00Z" };
  expect(householdReadiness({ collection, registryBytes, now, reviews: { visual: beforeCollection }, verify: () => true })
    .review.visual).toBe("pending");
  expect(householdReadiness({ collection, registryBytes, now: Date.parse("2026-01-07T00:00:00Z"), reviews, verify })
    .blockers).toContain("COLLECTION_STALE_OR_EXPIRED");
});

it.each(refusals.provider_outcomes)("preserves a selected $conclusion outcome", async ({ conclusion, outcome }) => {
  const result = await collectGoalEvidence(selection, provider({ conclusions: [conclusion] }), now);
  expect(result.complete).toBe(false);
  expect(result.checks[0].outcome).toBe(outcome);
});

it("retains every failed run attempt and an internal browser retry after a later green", async () => {
  const rerun = await collectGoalEvidence(selection, provider({ conclusions: ["failure", "timed_out", "success"] }), now);
  expect(rerun.complete).toBe(false);
  expect(rerun.runs[0].attempts.map((item: { outcome: string }) => item.outcome)).toEqual(["FAIL", "TIMEOUT", "PASS"]);
  const flaky = await collectGoalEvidence(selection, provider({ variant: "flaky" }), now);
  expect(flaky.complete).toBe(false);
  expect(flaky.runs[0].attempts[0].jobs[0].artifact.failures).toMatchObject([{ attempt: 0, outcome: "FAIL" }]);
});

it.each([
  ["startup-exit", "server-startup-exit", "FAIL", ["unrun", "unrun", "unrun", "unrun"]],
  ["early-exit", "server-exit", "FAIL", ["progress-passed", "case-interrupted", "unrun", "unrun"]],
  ["disk", "disk-budget", "INCOMPLETE", ["unrun", "unrun", "unrun", "unrun"]],
  ["deadline", "deadline", "TIMEOUT", ["unrun", "unrun", "unrun", "unrun"]],
  ["truncated", "browser-exit", "INCOMPLETE", Array.from({ length: 4 }, () => "progress-passed")],
  ["assertion", "browser-exit", "FAIL", ["assertion", "completed", "completed", "completed"]],
  ["missing", "missing", "INCOMPLETE", Array.from({ length: 4 }, () => "completed")],
  ["cleanup-pending", "browser-exit", "INCOMPLETE", Array.from({ length: 4 }, () => "completed")],
  ["cleanup-unreaped", "browser-exit", "INCOMPLETE", Array.from({ length: 4 }, () => "completed")],
] as const)("retains compact manual %s evidence and refuses readiness", async (manualDiagnostic, reason, outcome, cases) => {
  const input = ordinarySelection(true, true);
  const result = await collectGoalEvidence(input, provider({ ordinary: true, manualDiagnostic }), now, verifyPlan(input));
  const job = result.runs.find((run: { id: number }) => run.id === 23).attempts[0].jobs[0];
  expect(job).toMatchObject({ outcome, artifact: { execution: { reason, outcome }, witness_cases: [] } });
  expect(job.artifact.case_dispositions.map((item: { reason: string }) => item.reason)).toEqual(cases);
  if (manualDiagnostic === "truncated") expect(job.artifact.execution.captures["report.json"]).toBe("truncated");
  expect(JSON.stringify(result)).not.toContain("SECRET_FIXTURE");
  expect(result.complete).toBe(false);
  expect(householdReadiness({ collection: result, registryBytes: raw(registry), now }).disposition).toBe("NOT_READY");
});

it("accepts four matching start/end transitions and a fully observed teardown", async () => {
  const result = await collectGoalEvidence(selection, provider(), now, verifyPlan(selection));
  const job = result.runs[0].attempts[0].jobs[0];
  expect(job).toMatchObject({ outcome: "PASS", artifact: { execution: { cleanup: "stopped", processes: {
    server: { pid: 100, group: "gone", terminal: { signal: "SIGTERM" } },
    browser: { pid: 101, group: "gone", observed: { exit: 0 }, terminal: { exit: 0 } },
  } } } });
  expect(job.artifact.case_dispositions).toHaveLength(4);
  expect(job.artifact.case_dispositions.every((item: { reason: string }) => item.reason === "completed")).toBe(true);
  expect(job.artifact.witness_cases).toHaveLength(4);
});

const invalidProgress: [string, string, ManualProgress][] = [
  ["missing progress", "MISSING", () => null],
  ["missing inventory", "INVENTORY", (events) => progressJson(events.slice(1))],
  ["wrong inventory", "INVENTORY", (events) => progressJson([{ phase: "inventory", ids: [] }, ...events.slice(1)])],
  ["repeated inventory", "INVENTORY", (events) => progressJson([...events, events[0]!])],
  ["repeated start", "EVENT", (events) => progressJson([events[0]!, events[1]!, ...events.slice(1)])],
  ["end without start", "EVENT", (events) => progressJson([events[0]!, ...events.slice(2)])],
  ["repeated end", "EVENT", (events) => progressJson([...events, events[2]!])],
  ["wrong attempt", "EVENT", (events) => progressJson([events[0]!, { ...events[1]!, attempt: 1 }, ...events.slice(2)])],
  ["wrong identity", "EVENT", (events) => progressJson([events[0]!, { ...events[1]!, id: "other" }, ...events.slice(2)])],
  ["runner error", "RUNNER_ERROR", (events) => progressJson([...events, { phase: "error", status: "runner-error" }])],
  ["trailing fragment", "TRUNCATED", (events) => progressJson(events) + '{"phase":'],
];
it.each(invalidProgress)("refuses a green manual report with %s", async (_name, issue, manualProgress) => {
  const result = await collectGoalEvidence(selection, provider({ manualProgress }), now, verifyPlan(selection));
  expect(result.runs[0].attempts[0].jobs[0]).toMatchObject({ outcome: "INCOMPLETE", artifact: {
    progress_issue: "MANUAL_PROGRESS_" + issue, witness_cases: [],
  } });
  expect(result.complete).toBe(false);
});

it("retains an observed case failure when the final report claims it passed", async () => {
  const manualProgress: ManualProgress = (events) => {
    events[2]!.status = "failed";
    return progressJson(events);
  };
  const result = await collectGoalEvidence(selection, provider({ manualProgress }), now, verifyPlan(selection));
  const job = result.runs[0].attempts[0].jobs[0];
  expect(job).toMatchObject({ outcome: "FAIL", artifact: { witness_cases: [], failures: [
    { outcome: "FAIL", reason: "progress-failed", attempt: 0 },
  ] } });
  expect(job.artifact.case_dispositions[0]).toMatchObject({ outcome: "FAIL", reason: "progress-failed" });
  expect(result.complete).toBe(false);
});

it("rejects a manual diagnostic receipt with a stale attempt or unauthenticated checkout", async () => {
  for (const [options, code] of [
    [{ manualDiagnostic: "wrong-receipt" as const }, "MANUAL_EXECUTION_IDENTITY"],
    [{ manualDiagnostic: "cleanup-false-stopped" as const }, "MANUAL_EXECUTION_RECORD"],
    [{ manualDiagnostic: "cleanup-mismatched-result" as const }, "MANUAL_EXECUTION_PROCESSES"],
    [{ wrongCheckout: true }, "MANUAL_CHECKOUT_UNVERIFIED"],
  ] as const) {
    const result = await collectGoalEvidence(selection, provider(options), now, verifyPlan(selection));
    expect(result.runs[0].attempts[0].jobs[0]).toMatchObject({ outcome: "INCOMPLETE", artifact_issue: code });
    expect(result.complete).toBe(false);
  }
});

it.each([
  ["term", "gone", true, 50], ["kill", "gone", true, 3050], ["survives", "present", false, 4000],
  ["unreaped", "gone", false, 4000], ["probe-error", "unknown", false, 4000],
] as const)("bounds process-group teardown when the browser group is %s", async (mode, group, stopped, elapsed) => {
  let tick = 0;
  const server = { pid: 10, result: null as { exit: null; signal: string; spawn_error: null } | null };
  const exited = { exit: 0, signal: null, spawn_error: null };
  const browser = { pid: 11, result: mode === "unreaped" ? null : exited };
  const signals: [number, string | number][] = [];
  const { processes, stopped: observed } = await stopHouseholdChildren({ server, browser }, {
    now: () => tick,
    wait: async (ms: number) => {
      tick += ms;
      server.result = { exit: null, signal: "SIGTERM", spawn_error: null };
      if (tick > 4000) throw new Error("Cleanup exceeded its budget");
    },
    signal: (pid: number, signal: string | number) => {
      if (signal !== 0) signals.push([pid, signal]);
      if (pid === -11 && mode === "probe-error") throw Object.assign(new Error(), { code: "EPERM" });
      if (signal === 0 && ((pid === -10 && tick >= 50) || (pid === -11 &&
          (((mode === "term" || mode === "unreaped") && tick >= 50) || (mode === "kill" && tick >= 3050))))) {
        throw Object.assign(new Error(), { code: "ESRCH" });
      }
    },
  });
  expect(tick).toBe(elapsed);
  expect(observed).toBe(stopped);
  expect(processes).toMatchObject({
    server: { pid: 10, group: "gone", observed: null, terminal: server.result },
    browser: { pid: 11, group, observed: browser.result, terminal: browser.result, signal_error: mode === "probe-error" },
  });
  expect(signals).toEqual([[-10, "SIGTERM"], [-11, "SIGTERM"],
    ...(["kill", "survives", "probe-error"].includes(mode) ? [[-11, "SIGKILL"]] : [])]);
});

it.each([
  ["normal", "browser-exit", 1], ["startup-exit", "server-startup-exit", 0],
  ["early-exit", "server-exit", 1], ["disk-before-launch", "disk-budget", 0],
  ["disk-after-launch", "disk-budget", 1], ["readiness-timeout", "readiness-timeout", 0],
  ["deadline", "deadline", 1],
] as const)("supervises %s with deterministic readiness and budget observations", async (mode, reason, launches) => {
  let ticks = 0;
  let browserLaunches = 0;
  const server = { result: null as number | null };
  const browser = { result: null as number | null };
  const outcome = await watchHousehold({
    launchServer: () => server,
    launchBrowser: () => { browserLaunches++; return browser; },
    probe: async () => mode !== "readiness-timeout" && ticks === 1,
    hasDisk: () => mode !== "disk-before-launch" && !(mode === "disk-after-launch" && ticks === 2),
    elapsed: () => ticks === 2 && mode === "readiness-timeout" ? 120_000 : ticks === 2 && mode === "deadline" ? 300_000 : ticks,
    interrupted: () => false,
    wait: async () => {
      if (++ticks === 1 && mode === "startup-exit") server.result = 1;
      if (ticks === 2 && mode === "early-exit") server.result = 1;
      if (ticks === 2 && mode === "normal") browser.result = 1;
      if (ticks > 3) throw new Error("Supervisor did not stop");
    },
  });
  expect(outcome).toBe(reason);
  expect(browserLaunches).toBe(launches);
});

it.each(["forgedApp", "missing", "expired", "stale", "tamper"] as const)("refuses %s evidence", async (key) => {
  const result = await collectGoalEvidence(selection, provider({ [key]: true }), now);
  expect(result.complete).toBe(false);
  expect(result.checks[0].outcome).toBe("INCOMPLETE");
});

it("refuses zero discovered tests and a mismatched verification plan", async () => {
  const empty = await collectGoalEvidence(selection, provider({ variant: "empty" }), now);
  expect(empty.complete).toBe(false);
  await expect(collectGoalEvidence({ ...selection, plan: plan.slice(1) }, provider(), now)).rejects.toThrow("PLAN_INVENTORY");
});

it("rejects short, historical and mixed ordinary plans", async () => {
  const old = [
    ...ordinaryPlan.slice(0, 9),
    ...ordinaryPlan.slice(9, 12).map(check => ({ ...check, job: check.job.replace("/6", "/3") })),
    ...ordinaryPlan.slice(15, 19).map(check => ({ ...check, job: check.job.replace("/8", "/4") })),
  ];
  const mixed = ordinaryPlan.map(check => check.job === "unit (shard 1/6)" ? { ...check, job: "unit (shard 1/3)" } : check);
  for (const incomplete of [ordinaryPlan.slice(0, -1), old, mixed]) {
    await expect(collectGoalEvidence({ ...selection, workflows: [ordinary], plan: incomplete,
      candidate: { ...selection.candidate, verification_plan_digest: digest(incomplete) } }, provider(), now))
      .rejects.toThrow("WORKFLOW_JOB_INVENTORY");
  }
});

it("rejects unsafe, duplicate, link, oversized and ambiguous archive data offline", () => {
  for (const name of refusals.unsafe_zip_paths) expect(() => inspectEvidenceZip(zip([{ name }]))).toThrow("ZIP_PATH");
  expect(() => inspectEvidenceZip(zip([{ name: "a.json" }, { name: "A.json" }]))).toThrow("ZIP_PATH");
  expect(() => inspectEvidenceZip(zip([{ name: "link", type: 0xa000 }]))).toThrow("ZIP_FILE_TYPE");
  expect(() => inspectEvidenceZip(zip([{ name: "too-big" }]), 1)).toThrow("ZIP_UNPACKED_LIMIT");
  expect(() => parseEvidenceJson(Buffer.from('{"outcome":1,"outc\\u006fme":2}'))).toThrow("DUPLICATE_JSON_KEY");
  expect(() => inspectEvidenceZip(zip([{ name: "a.json", data: '{"a":1,"a":2}' }]))).toThrow("DUPLICATE_JSON_KEY");
});

it("keeps the token on the API request and rejects untrusted origins and excess bytes", async () => {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetcher = async (url: string | URL, options: RequestInit) => {
    calls.push({ url: String(url), authorization: new Headers(options.headers).get("authorization") });
    return calls.length === 1
      ? new Response(null, { status: 302, headers: { location: "https://productionresultssa7.blob.core.windows.net/fixture" } })
      : new Response("{}", { headers: { "content-length": String(17 * 1024 ** 2) } });
  };
  await expect(githubEvidenceProvider("fixture-token", fetcher).download(5)).rejects.toThrow("DOWNLOAD_LIMIT");
  expect(calls.map(({ authorization }) => authorization)).toEqual(["Bearer fixture-token", null]);
  const redirect = () => Promise.resolve(new Response(null, { status: 302, headers: { location: "https://example.com/fixture" } }));
  await expect(githubEvidenceProvider("fixture-token", redirect).download(5)).rejects.toThrow("ARTIFACT_ORIGIN");
});

it("checks both manual exclusions without changing ordinary Playwright identities", () => {
  const ordinary = [{ id: "e2e/app.spec.ts:1:1 › ordinary" }];
  const manual = Array.from({ length: 4 }, (_, i) => ({ id: spec + `:${i + 1}:1 › manual ${i + 1}` }));
  const ux = [...ordinary, { id: "e2e/ux-evidence.spec.ts:1:1 › ux" }];
  expect(browserInventory(ordinary, manual, ux)).toMatchObject({ ordinary_count: 1, ux_count: 2, manual: manual.map(({ id }) => id) });
  expect(() => browserInventory([...ordinary, ...manual], manual, ux)).toThrow("BROWSER_INVENTORY_ROUTING");
  expect(() => browserInventory(ordinary, [], ux)).toThrow("EMPTY_BROWSER_INVENTORY");
  expect(() => browserInventory(ordinary, manual.slice(1), ux)).toThrow("MANUAL_DISCOVERY_COUNT");
  expect(() => browserInventory(ordinary, manual, ux.slice(1))).toThrow("BROWSER_INVENTORY_ROUTING");
});
