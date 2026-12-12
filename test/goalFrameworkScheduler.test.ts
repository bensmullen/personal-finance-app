import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

const { observeCI, renderObservation } = await import(
  new URL("../tools/codex/goal-framework/events.mjs", import.meta.url).href
);
const { schedule, reviewGates } = await import(new URL("../tools/codex/goal-framework/scheduler.mjs", import.meta.url).href);
const { reconcile } = await import(new URL("../tools/codex/goal-framework/orchestrator.mjs", import.meta.url).href);
const { digest, inspectV3Body } = await import(new URL("../tools/codex/goal-framework/contracts.mjs", import.meta.url).href);
const { buildSnapshot } = await import(new URL("../tools/codex/goal-framework/snapshot-builder.mjs", import.meta.url).href);
const { mergedV3Parser, sha256 } = await import(new URL("../tools/codex/goal-framework/authorization.mjs", import.meta.url).href);
const { decisionRecordId } = await import(new URL("../tools/codex/goal-framework/decision-routing.mjs", import.meta.url).href);

const repository = "bensmullen/personal-finance-app";
const repo = { id: 99, full_name: repository };
const head = "a".repeat(40);
const base = "b".repeat(40);
const changed = "c".repeat(40);
const pr = {
  number: 413, state: "open",
  head: { sha: head, ref: "codex/fixture-61", repo },
  base: { sha: base, ref: "main", repo },
};
const workflow = { id: 20, name: "test-and-deploy", path: ".github/workflows/test.yml" };
const association = {
  number: pr.number,
  head: { ...pr.head, repo: { id: repo.id, name: "personal-finance-app" } },
  base: { ...pr.base, repo: { id: repo.id, name: "personal-finance-app" } },
};
const run = {
  id: 4001, run_number: 110, run_attempt: 1, event: "pull_request", status: "completed",
  conclusion: "success" as string | null, path: workflow.path, workflow_id: workflow.id,
  repository: repo, head_repository: repo, head_sha: head, head_branch: pr.head.ref,
  pull_requests: [association], html_url: "https://ignored.invalid/",
};
// Full REST run for #413 has the short association objects. The closed #414 run had none.
const closedRun = { ...run, id: 4002, run_number: 111, pull_requests: [] };
const callback = { mode: "run", run: run.id, attempt: 1 };
const manual = { mode: "pr", pr: pr.number };

const job = (id: number, name: string, conclusion: string) => ({
  id, name, conclusion, status: "completed", run_id: run.id, run_attempt: 1,
  html_url: "https://ignored.invalid/job",
});
const ordinaryJobs = [job(31, "test", "success"), job(32, "verification-plan", "success"),
  job(33, "e2e", "skipped"), job(34, "deploy", "skipped")];

type Request = { url: URL; options: RequestInit; call: number; routeCall: number };
function provider(options: {
  pulls?: (typeof pr)[]; details?: (typeof run)[]; runs?: (typeof run)[][];
  jobs?: ReturnType<typeof job>[]; reply?: (request: Request) => Response | undefined;
  elapsedPerCall?: number;
} = {}) {
  const calls: Request[] = [];
  const counts = new Map<string, number>();
  let elapsed = 0;
  const lookup = <T>(items: T[], count: number) => items[Math.min(count - 1, items.length - 1)];
  const fetcher = async (address: string, init: RequestInit) => {
    const url = new URL(address);
    const route = url.pathname.replace(`/repos/${repository}`, "");
    const routeCall = (counts.get(route) ?? 0) + 1;
    counts.set(route, routeCall);
    const request = { url, options: init, call: calls.length + 1, routeCall };
    calls.push(request);
    elapsed += options.elapsedPerCall ?? 0;
    const overridden = options.reply?.(request);
    if (overridden) return overridden;
    if (route === "/pulls/413" || route === "/pulls/414") {
      return Response.json(lookup(options.pulls ?? [pr], routeCall));
    }
    if (route === "/actions/workflows/test.yml") return Response.json(workflow);
    if (/^\/actions\/runs\/\d+$/.test(route)) return Response.json(lookup(options.details ?? [run], routeCall));
    const jobs = route.endsWith("/jobs");
    if (jobs || route === `/actions/workflows/${workflow.id}/runs`) {
      const field = jobs ? "jobs" : "workflow_runs";
      const size = Number(url.searchParams.get("per_page"));
      const page = Number(url.searchParams.get("page"));
      // The multi-page run fixture uses identical listings for both sweeps.
      const items = jobs ? options.jobs ?? ordinaryJobs : lookup(options.runs ?? [[run]], routeCall)!;
      return Response.json({ total_count: items.length, [field]: items.slice((page - 1) * size, page * size) });
    }
    throw new Error(`Unexpected fixture route ${route}`);
  };
  return { calls, fetcher, now: () => elapsed, token: "fixture-token" };
}

it("observes the matching full REST association and emits identical evidence on manual reconciliation", async () => {
  const api = provider();
  const result = await observeCI(callback, api);
  expect(result).toMatchObject({ schema: "GF_CI_OBSERVATION_V1", classification: "CI_REVIEW_CANDIDATE",
    repository, pr: 413, head, base, run_id: run.id, attempt: 1, delivery: "UNAVAILABLE",
    source: { status: "completed", conclusion: "success", event: "pull_request" },
    review: { integration_sha: "NOT_REVIEWED", selection_and_shard_receipts: "NOT_REVIEWED",
      plan: "NOT_REVIEWED", traceability: "NOT_REVIEWED", engineering_and_other_applicable_evidence: "NOT_REVIEWED" },
  });
  expect(result.evidence.non_success).toMatchObject([{ name: "e2e", conclusion: "skipped" },
    { name: "deploy", conclusion: "skipped" }]);
  expect(result.source.url).toBe(`https://github.com/${repository}/actions/runs/${run.id}/attempts/1`);
  expect(await observeCI(manual, provider({ jobs: [...ordinaryJobs].reverse() }))).toEqual(result);
  expect(await observeCI(callback, provider())).toEqual(result);
  expect(api.calls.filter(({ url }) => url.pathname.endsWith("/pulls/413"))).toHaveLength(2);
  expect(api.calls.filter(({ url }) => url.pathname.endsWith(`/actions/runs/${run.id}`))).toHaveLength(2);
  expect(api.calls.every(({ url, options }) => url.origin === "https://api.github.com" &&
    options.method === "GET" && options.redirect === "manual" && options.body === undefined)).toBe(true);
  expect(renderObservation(result)).toContain("Reviewer delivery unavailable");
});

it("holds a successful workflow with an absent, ambiguous or skipped aggregate and surfaces aggregate failure", async () => {
  for (const jobs of [ordinaryJobs.slice(1), [...ordinaryJobs, job(35, "test", "success")],
    [job(31, "test", "skipped")]]) {
    expect(await observeCI(manual, provider({ jobs }))).toMatchObject({
      classification: "HELD", reason: "AGGREGATE_NOT_SUCCESSFUL",
    });
  }
  expect(await observeCI(manual, provider({ jobs: [job(31, "test", "failure")] }))).toMatchObject({
    classification: "REVIEW_FAILURE", evidence: { aggregate: { conclusion: "failure" } },
  });
});

it("retains current failed, skipped and cancelled shard links across a complete paged inventory", async () => {
  const failed = { ...run, conclusion: "failure" };
  const jobs = [...ordinaryJobs, ...Array.from({ length: 19 }, (_, i) => job(50 + i, "build", "success")),
    job(71, "unit (shard 1/3)", "failure"), job(72, "unit (shard 2/3)", "failure"),
    job(73, "e2e (shard 3/4)", "cancelled"), job(74, "e2e (shard 4/4)", "skipped")];
  const api = provider({ details: [failed], runs: [[failed]], jobs });
  const result = await observeCI(manual, api);
  expect(result).toMatchObject({ classification: "REVIEW_FAILURE", evidence: { job_count: 27 } });
  expect(result.evidence.non_success.map(({ id, conclusion, url }: { id: number; conclusion: string; url: string }) =>
    [id, conclusion, url])).toEqual([[33, "skipped"], [34, "skipped"], [71, "failure"], [72, "failure"],
    [73, "cancelled"], [74, "skipped"]].map(([id, conclusion]) =>
    [id, conclusion, `https://github.com/${repository}/actions/runs/${run.id}/job/${id}`]));
  expect(api.calls.filter(({ url }) => url.pathname.endsWith("/jobs")).map(({ url }) => url.searchParams.get("page")))
    .toEqual(["1", "2"]);
  expect(renderObservation(result)).toContain("gate selection, shard receipts");
});

it("holds foreign repos, forks, closed or retargeted PRs, wrong producers and unknown results", async () => {
  for (const mutation of [{ repository: { ...repo, full_name: "foreign/project" } },
    { head_repository: { ...repo, id: 100 } }, { workflow_id: 42 }, { path: ".github/workflows/other.yml" },
    { event: "push" }, { status: "unrecognized" }, { conclusion: "future_result" }]) {
    const wrong = { ...run, ...mutation };
    expect((await observeCI(manual, provider({ details: [wrong], runs: [[wrong]] }))).classification).toBe("HELD");
  }
  for (const pull of [{ ...pr, state: "closed" }, { ...pr, base: { ...pr.base, ref: "release" } },
    { ...pr, head: { ...pr.head, repo: { id: 50, full_name: "fork/project" } } }]) {
    expect((await observeCI(manual, provider({ pulls: [pull] }))).classification).toBe("HELD");
  }
  for (const badJob of [{ ...ordinaryJobs[0]!, conclusion: "mystery" }, { ...ordinaryJobs[0]!, run_attempt: 2 }]) {
    expect((await observeCI(manual, provider({ jobs: [badJob] }))).classification).toBe("HELD");
  }
  expect(await observeCI(manual, provider({ jobs: [] }))).toMatchObject({ reason: "JOBS_MISSING" });
  expect(await observeCI(manual, provider({ runs: [[]] }))).toMatchObject({ reason: "RUN_MISSING" });
});

it("requires one matching REST association even when the callback or manual input identifies a run or PR", async () => {
  expect(await observeCI({ mode: "run", run: closedRun.id, attempt: 1 }, provider({ details: [closedRun] })))
    .toMatchObject({ classification: "HELD", reason: "PR_ASSOCIATION_UNKNOWN" });
  for (const input of [callback, manual]) {
    for (const pull_requests of [[], [association, { ...association, number: 415 }],
      [{ ...association, number: 414 }], [{ ...association, head: { ...association.head, ref: "other" } }],
      [{ ...association, base: { ...association.base, sha: changed } }],
      [{ ...association, base: { ...association.base, repo: { ...association.base.repo, id: 100 } } }]]) {
      const unbound = { ...run, pull_requests };
      expect(await observeCI(input, provider({ details: [unbound], runs: [[unbound]] })))
        .toMatchObject({ classification: "HELD", reason: expect.stringMatching(/^PR_(ASSOCIATION_|NOT_OPEN$)/) });
    }
  }
});

it("rejects stale heads, changed PR refs, late callbacks and superseded attempts", async () => {
  expect((await observeCI(callback, provider({ pulls: [{ ...pr, head: { ...pr.head, sha: changed } }] }))).reason)
    .toBe("RUN_HEAD_MISMATCH");
  for (const pull of [{ ...pr, base: { ...pr.base, sha: changed } }, { ...pr, head: { ...pr.head, sha: changed } }]) {
    expect(await observeCI(callback, provider({ pulls: [pr, pull] }))).toMatchObject({
      classification: "HELD", reason: "PR_CHANGED",
    });
  }
  const queued = { ...run, id: 4003, run_number: 112, status: "queued", conclusion: null };
  const late = provider({ runs: [[queued, run]] });
  expect(await observeCI(callback, late)).toMatchObject({ classification: "HELD", reason: "CALLBACK_SUPERSEDED" });
  const waiting = await observeCI(manual, provider({ details: [queued], runs: [[run, queued]] }));
  expect(waiting).toMatchObject({ run_id: queued.id, classification: "HELD", reason: "CI_NOT_COMPLETE" });
  const rerun = { ...run, run_attempt: 2, status: "in_progress", conclusion: null };
  expect(await observeCI(callback, provider({ details: [rerun] }))).toMatchObject({ reason: "CALLBACK_SUPERSEDED" });
  expect(await observeCI(manual, provider({ runs: [[run], [rerun]] }))).toMatchObject({ reason: "CI_CHANGED" });
  expect(await observeCI(manual, provider({ details: [run, rerun] }))).toMatchObject({ reason: "CI_CHANGED" });
  expect(await observeCI(manual, provider({ runs: [[run], [run, queued]] }))).toMatchObject({ reason: "CI_CHANGED" });
});

it("checks the latest run across all bounded pages and ignores provider ordering", async () => {
  const historical = Array.from({ length: 24 }, (_, i) => ({ ...run, id: 5000 + i, run_number: 50 + i }));
  const first = await observeCI(manual, provider({ runs: [[...historical, run]] }));
  expect(first.classification).toBe("CI_REVIEW_CANDIDATE");
  expect(await observeCI(manual, provider({ runs: [[run, ...historical.reverse()]] }))).toEqual(first);
  expect(await observeCI(manual, provider({ runs: [[run, { ...run, id: 5000 }]] })))
    .toMatchObject({ reason: "RUN_ORDER_UNKNOWN" });
});

it("fails closed on partial, duplicate, contradictory or oversized pagination", async () => {
  for (const [total, jobs, reason] of [
    [21, ordinaryJobs, "PAGE_INCOMPLETE"], [61, ordinaryJobs, "PAGE_LIMIT"],
    [ordinaryJobs.length + 1, [...ordinaryJobs, ordinaryJobs[0]], "PAGE_INCOMPLETE"],
  ] as const) {
    expect(await observeCI(manual, provider({ reply: ({ url }) => url.pathname.endsWith("/jobs") ?
      Response.json({ total_count: total, jobs }) : undefined }))).toMatchObject({ classification: "HELD", reason });
  }
  const api = provider({ reply: ({ url }) => url.pathname.endsWith("/jobs") ?
    Response.json({ total_count: 1, jobs: [ordinaryJobs[0]] }, {
      headers: { link: '<https://evil.invalid/?page=2>; rel="next"' },
    }) : undefined });
  expect(await observeCI(manual, api)).toMatchObject({ reason: "PAGE_INCOMPLETE" });
  expect(api.calls.every(({ url }) => url.origin === "https://api.github.com")).toBe(true);
});

it("rejects invalid identities before HTTP and classifies HTTP failures without following or retrying", async () => {
  const api = provider();
  for (const input of [{ ...manual, pr: "413" }, { ...manual, pr: 1.5 }, { ...callback, run: 0 },
    { ...callback, attempt: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect(await observeCI(input, api)).toMatchObject({ reason: "INVALID_INPUT" });
  }
  expect(api.calls).toHaveLength(0);
  for (const [response, reason] of [
    [new Response("secret", { status: 401 }), "AUTH_OR_PERMISSION"],
    [new Response("secret", { status: 403, headers: { "retry-after": "1" } }), "RATE_LIMITED"],
    [new Response("secret", { status: 429 }), "RATE_LIMITED"],
    [new Response("secret", { status: 302, headers: { location: "https://evil.invalid/" } }), "REDIRECT_REFUSED"],
    [new Response("secret", { status: 503 }), "API_UNAVAILABLE"],
    [new Response("{secret"), "MALFORMED_RESPONSE"],
    [new Response("x".repeat(1024 ** 2 + 1)), "BYTE_LIMIT"],
  ] as const) {
    const rejecting = provider({ reply: () => response });
    const result = await observeCI(manual, rejecting);
    expect(result).toMatchObject({ classification: "HELD", reason });
    expect(JSON.stringify(result)).not.toMatch(/secret|evil\.invalid|fixture-token/);
    expect(rejecting.calls).toHaveLength(1);
  }
});

it("enforces per-request and overall time and byte bounds with fake HTTP/time", async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi.fn(() => new Promise<Response>(() => {}));
    const pending = observeCI(manual, { fetcher, token: "fixture-token", now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({ reason: "TIMEOUT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
  const timed = provider({ elapsedPerCall: 9_000 });
  expect(await observeCI(manual, timed)).toMatchObject({ reason: "TIMEOUT" });
  expect(timed.calls).toHaveLength(7);

  const padding = "x".repeat(990_000);
  const padded = provider({ reply: ({ url }) => {
    if (url.pathname.endsWith("/pulls/413")) return Response.json({ ...pr, padding });
    if (url.pathname.endsWith("/workflows/test.yml")) return Response.json({ ...workflow, padding });
    if (url.pathname.endsWith(`/actions/runs/${run.id}`)) return Response.json({ ...run, padding });
    if (url.pathname.endsWith("/runs")) return Response.json({ total_count: 1, workflow_runs: [run], padding });
    const ids = Number(url.searchParams.get("page")) === 1 ? 10 : 30;
    return Response.json({ total_count: 40, jobs: Array.from({ length: 20 }, (_, i) =>
      job(ids + i, "build", "success")), padding });
  } });
  expect(await observeCI(manual, padded)).toMatchObject({ reason: "BYTE_LIMIT" });
  expect(padded.calls).toHaveLength(9);
});

it("bounds output even at max inventory and never renders supplied URLs or hostile strings", async () => {
  const hostile = "\n::error::$(run) [fake](https://evil.invalid/)".repeat(40);
  const bigRun = { ...run, id: Number.MAX_SAFE_INTEGER, conclusion: "failure", html_url: hostile };
  const jobs = Array.from({ length: 60 }, (_, i) => ({ ...job(Number.MAX_SAFE_INTEGER - i, hostile, "startup_failure"),
    run_id: bigRun.id, html_url: hostile }));
  const api = provider({ details: [bigRun], runs: [[bigRun]], jobs });
  const result = await observeCI(manual, api);
  expect(result).toMatchObject({ classification: "REVIEW_FAILURE", evidence: { job_count: 60 } });
  expect(result.evidence.non_success).toHaveLength(60);
  expect(Buffer.byteLength(JSON.stringify(result) + "\n")).toBeLessThanOrEqual(16 * 1024);
  expect(renderObservation(result) + JSON.stringify(result)).not.toMatch(/::error::|evil\.invalid|\$\(run\)|fixture-token/);
  expect(api.calls.length).toBeLessThanOrEqual(20);
});

it("uses trusted main observer code on the completed PR event and grants only reads", () => {
  const yaml = readFileSync(new URL("../.github/workflows/goal-framework-events.yml", import.meta.url), "utf8");
  expect(yaml).toContain("workflows: [test-and-deploy]\n    types: [completed]");
  expect(yaml).toContain("workflow_dispatch:");
  expect(yaml).toContain("github.event.workflow_run.event == 'pull_request'");
  expect(yaml).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
  expect(yaml).toContain("github.ref == 'refs/heads/main'");
  expect(yaml).toContain("ref: ${{ github.sha }}\n          persist-credentials: false");
  expect(yaml).toMatch(/\npermissions:\n  contents: read\n  actions: read\n  pull-requests: read\n\n/);
  expect(yaml).toContain("timeout-minutes: 3");
  expect(yaml).toContain("name: ordinary-ci-observation\n          path: |\n            observation.json\n            review-evidence.json\n          retention-days: 7");
  expect(yaml).toContain("github.event.workflow_run.id || inputs.pr");
  expect(yaml.match(/^\s+run: .+$/gm)?.map((line) => line.trim())).toEqual([
    "run: node tools/codex/goal-framework/events.mjs",
  ]);
  expect(yaml).not.toMatch(/download-artifact|schedule:|secrets\.|:\s*write\b|pull_request_target/);
});

const now = Date.parse("2026-12-09T22:00:00Z");
const pointer = (id: string) => ({ id, digest: createHash("sha256").update(id).digest("hex") });
type FixtureRef = ReturnType<typeof pointer>;
type FixtureCurrent = { revision: number; body: string; base: string; candidate: string | null };
type FixtureGate = { status: string; evidence: FixtureRef; applicability?: {
  selected: boolean | null; independentlyRequired: boolean; selectionEvidence: FixtureRef;
} };
const gates = (): Record<string, FixtureGate> => Object.fromEntries((reviewGates as string[])
  .map<[string, FixtureGate]>((id) => [id, { status: "ACCEPTED", evidence: pointer(id) }]));

type FixtureCheckpoint = {
  checkpoint?: FixtureRef;
  lineage: FixtureRef;
  unresolved: FixtureRef[];
  current: FixtureCurrent;
  clean: boolean;
  stopped: boolean;
  receipt: string;
};
type FixtureRepair = FixtureCheckpoint & {
  root: string;
  sameRootRepairs: number;
  failure: FixtureRef;
  closure: FixtureRef | null;
};
type FixtureTask = {
  repository: string;
  issue: number;
  branch: string;
  current: FixtureCurrent;
  reviewed: FixtureCurrent;
  at: number;
  issueEvidence: FixtureRef;
  state: string;
  risk: string;
  required: boolean;
  coherent: boolean;
  independent: boolean;
  priority: number;
  queuedAt: number;
  goal: { issue: number; revision: number; control: string };
  approved: { goal: number; revision: number; control: string; decision: FixtureRef; plan: FixtureRef; decisions: FixtureRef[] };
  steps: FixtureRef[];
  gates: FixtureRef[];
  v3: { evidence: FixtureRef; body: string; branch: string };
  scope: { paths: string[]; resources: string[]; evidence: FixtureRef };
  requiredPaths: string[];
  dependencies: { issue: number; current: FixtureCurrent }[];
  acceptance?: { status: string; current: FixtureCurrent; gates: Record<string, FixtureGate>; evidence: FixtureRef };
  repair?: FixtureRepair;
  continuation?: FixtureCheckpoint;
};

function task(issue: number, candidate: string | null = null): FixtureTask {
  const current = { revision: 1, body: pointer(`body-${issue}`).digest, base, candidate };
  const branch = `codex/fixture-${issue}`;
  const paths = [`src/domain/task-${issue}.ts`];
  return { repository, issue, branch, current, reviewed: { ...current }, at: now, issueEvidence: pointer(`issue-${issue}`),
    state: "open", risk: "standard", required: false, coherent: true, independent: true, priority: 1, queuedAt: now - issue,
    goal: { issue: 362, revision: 1, control: pointer("goal").digest },
    approved: { goal: 362, revision: 1, control: pointer("goal").digest, decision: pointer("pm"),
      plan: pointer("register"), decisions: [pointer("settled")] },
    steps: [pointer(`criterion-${issue}`)], gates: [],
    v3: { evidence: pointer(`v3-${issue}`), body: current.body, branch },
    scope: { paths, resources: [`state-${issue}`], evidence: pointer(`scope-${issue}`) }, requiredPaths: paths,
    dependencies: [] };
}

function snapshot(tasks: FixtureTask[]) {
  return { schema: "GF_SCHEDULER_V1", repository, now, main: base, tasks,
    capacity: { at: now, evidence: pointer("capacity"), writers: [] as { issue: number; branch: string;
      scope: FixtureTask["scope"] }[], readers: 0,
    outcomes: [] as { issue: number; current: FixtureCurrent; status: string; evidence: FixtureRef }[] } };
}

it.each([65, 128, 129])("checks %d GF-01 write paths without widening logical resource limits", (count) => {
  const item = task(6);
  item.requiredPaths = item.scope.paths = Array.from({ length: count }, (_, index) => `src/model/owned${index}.ts`);
  expect(schedule(snapshot([item])).next.action).toBe(count <= 128 ? "prepare" : "hold");
  item.requiredPaths = item.scope.paths.slice(0, 1);
  item.scope.resources = Array.from({ length: 65 }, (_, index) => `resource-${index}`);
  expect(schedule(snapshot([item])).held).toEqual([{ issue: item.issue, reason: "V3_SCOPE_OR_OWNERSHIP_UNKNOWN" }]);
});

it("batches steps from one approved capability and ranks the required downstream chain", () => {
  const producer = task(1);
  producer.steps.push(pointer("criterion-cross-route"));
  const consumer = task(2);
  consumer.required = true;
  consumer.dependencies.push({ issue: 1, current: producer.current });
  const independent = task(3);
  independent.priority = 20;
  expect(schedule(snapshot([consumer, independent, producer]))).toMatchObject({
    next: { action: "prepare", issue: 1, sizing: "batch" }, held: [{ issue: 2, reason: "DEPENDENCY_NOT_ACCEPTED" }],
  });
  expect(schedule(snapshot([producer, consumer, independent]))).toEqual(schedule(snapshot([consumer, independent, producer])));
  const bad = { ...producer, current: { ...producer.current, body: pointer("edited").digest } };
  expect(schedule(snapshot([consumer, independent, bad]))).toMatchObject({ next: { issue: 3 },
    held: [{ issue: 1, reason: "TASK_AUTHORITY_UNKNOWN_OR_STALE" }, { issue: 2, reason: "PREDECESSOR_CHANGED" }] });
});

it("requires explicit exact acceptance to release a dependency and keeps independent work eligible", () => {
  const predecessor = task(11, head);
  predecessor.state = "closed";
  const successor = task(12);
  successor.required = true;
  successor.dependencies.push({ issue: 11, current: predecessor.current });
  const independent = task(13);
  expect(schedule(snapshot([predecessor, successor, independent])).next.issue).toBe(13);
  const accepted = { ...predecessor, acceptance: { status: "ACCEPTED", current: predecessor.current,
    gates: gates(), evidence: pointer("acceptance") } };
  expect(schedule(snapshot([accepted, successor, independent])).next.issue).toBe(12);
  expect(schedule(snapshot([{ ...accepted, acceptance: { ...accepted.acceptance, gates: {} } }, successor, independent]))
    .next.issue).toBe(13);
  const cycle = task(14);
  cycle.dependencies.push({ issue: 12, current: successor.current });
  successor.dependencies.push({ issue: 14, current: cycle.current });
  expect(schedule(snapshot([accepted, successor, cycle, independent])).held).toContainEqual({ issue: 12, reason: "CYCLIC_DEPENDENCY" });
  expect(schedule(snapshot([independent, successor, successor])).held).toContainEqual({ issue: 12, reason: "AMBIGUOUS_TASK" });
});

it("checks path and logical ownership independently and holds the single manual writer slot", () => {
  const a = task(31), b = task(32), c = task(33);
  const plan = snapshot([a, b, c]);
  plan.capacity.writers.push({ issue: 90, branch: "codex/active", scope: { ...a.scope,
    paths: ["src/domain/active/**"], resources: [b.scope.resources[0]!] } });
  a.scope.paths = ["src/domain/active/nested/**"];
  a.requiredPaths = ["src/domain/active/nested/read.ts"];
  expect(schedule(plan).held).toEqual([{ issue: 31, reason: "WRITER_CONFLICT" },
    { issue: 32, reason: "WRITER_CONFLICT" }, { issue: 33, reason: "MANUAL_WRITER_OCCUPIED" }]);
  plan.capacity.at = now - 3_600_001;
  expect(schedule(plan)).toMatchObject({ capacity: null, next: { action: "hold" } });
});

it("reviews exact waiting outcomes first and holds on saturation even when evidence is unknown", () => {
  const waiting = task(41, head), candidate = task(42), other = task(43, changed);
  const plan = snapshot([waiting, candidate, other]);
  plan.capacity.outcomes = [{ issue: waiting.issue, status: "review", evidence: pointer("current"), current: waiting.current }];
  expect(schedule(plan).next).toMatchObject({ action: "review", issue: 41 });
  plan.capacity.outcomes[0]!.current = { ...waiting.current, candidate: changed };
  plan.capacity.outcomes.push({ issue: other.issue, status: "held", evidence: pointer("partial"), current: other.current });
  expect(schedule(plan)).toMatchObject({ next: { action: "hold" }, held: [
    { issue: 41, reason: "OUTCOME_EVIDENCE_STALE_OR_UNKNOWN" }, { issue: 42, reason: "REVIEW_BACKLOG" },
  ] });
});

function repairRecord(current: FixtureCurrent, failure = pointer("failure"), closure = pointer("sibling-audit")) {
  return { root: "root-cause", sameRootRepairs: 0, current, clean: true, stopped: true,
    receipt: "closed", failure, closure, checkpoint: pointer("checkpoint"),
    lineage: pointer("lineage"), unresolved: [pointer("unmet")] };
}

it("requires affected-contract closure and a stopped checkpoint before one same-issue repair", () => {
  const item = task(50, head);
  const repair = repairRecord(item.current);
  const withRepair = { ...item, repair };
  const reconciled = { issues: new Set([item.issue]), failures: new Map([[item.issue, {
    digest: repair.failure.digest, closure: repair.closure,
  }]]) };
  expect(schedule(snapshot([withRepair])).held).toEqual([{ issue: 50, reason: "REPAIR_REVIEW_REQUIRED" }]);
  expect(schedule(snapshot([withRepair]), undefined, reconciled).next).toMatchObject({ action: "repair", issue: 50,
    current: item.current, unresolved: repair.unresolved, checkpoint: repair.checkpoint, actual_budget: null });
  expect(schedule(snapshot([{ ...withRepair, repair: { ...repair, stopped: false } }]), undefined, reconciled).held)
    .toEqual([{ issue: 50, reason: "STOPPED_CHECKPOINT_UNKNOWN" }]);
  expect(schedule(snapshot([{ ...withRepair, repair: { ...repair, closure: null } }])).held)
    .toEqual([{ issue: 50, reason: "REVIEW_CONTRACT_AND_SIBLING_FAILURES" }]);
  expect(schedule(snapshot([item])).held).toEqual([{ issue: 50, reason: "STOPPED_CHECKPOINT_UNKNOWN" }]);
  const continuation = { ...item, continuation: repair };
  expect(schedule(snapshot([continuation])).next).toMatchObject({ action: "prepare", checkpoint: repair.checkpoint,
    unresolved: repair.unresolved, lineage: repair.lineage });
  expect(schedule(snapshot([{ ...withRepair, repair: { ...repair, sameRootRepairs: 2 } }]), undefined, reconciled).held)
    .toEqual([{ issue: 50, reason: "REASSESS_SAME_ROOT" }]);
});

function envelope(observation: unknown, id = "action-artifact") {
  return { observation, digest: digest(observation), evidence: pointer(id) };
}

function reconciliation(attempt: number | null = 1) {
  return { schema: "GF_RECONCILE_V1", repository, snapshot: snapshot([task(61, head), task(62)]),
    current: [{ repository, issue: 61, pr: pr.number, state: "open", branch: pr.head.ref, head, base,
      run: attempt === null ? null : run.id, attempt, at: now, evidence: pointer("live-pr-and-attempt") }],
    observations: [] as ReturnType<typeof envelope>[],
    reviews: [] as Record<string, unknown>[], retained: [], previous: null };
}

function disposition(input: ReturnType<typeof reconciliation>, attachment: ReturnType<typeof envelope>, status: string,
  gateEvidence: Record<string, FixtureGate> | null, evidence: FixtureRef) {
  const { issue, pr, head, base, run, attempt } = input.current[0]!;
  return { issue, pr, head, base, run, attempt, observation: attachment.digest, status, gates: gateEvidence, evidence };
}

const snapshotPolicy = readFileSync(new URL("../.codex/hooks/pfm-policy.py", import.meta.url), "utf8");
const rawBody = (item: FixtureTask) => `PFM_TASK_V3\nTASK_KIND: product\nTARGET_BRANCH: ${item.branch}\n` +
  `DEPENDENCY_POLICY: locked\n\nALLOWED_PATHS:\n${item.scope.paths.map((path) => `- ${path}`).join("\n")}\n\n` +
  "OBJECTIVE:\nTest current approval evidence.\n\nACCEPTANCE:\nPreserve exact-head positive and negative criteria.\n";

function snapshotPorts(...denied: string[]) {
  const verify = (boundary: string) => !denied.includes(boundary);
  return { verify, parseSaved: mergedV3Parser({ source: snapshotPolicy, revision: base, python: "/usr/bin/python3" }) };
}

function snapshotSubject(item: FixtureTask, candidatePull = false) {
  const body = rawBody(item);
  return { issue: { repository, number: item.issue, kind: "issue", state: item.state, body, evidence: item.issueEvidence },
    revision: item.current.revision, at: item.at, goal: item.goal, branchRef: { branch: item.branch, base: item.current.base,
      candidate: item.current.candidate, evidence: pointer(`ref-${item.issue}`) },
    pr: candidatePull ? { number: pr.number, state: "open", head: item.current.candidate, base: item.current.base,
      branch: item.branch, run: run.id, attempt: 1, at: now, evidence: pointer("current-pull-attempt") } : null,
    plan: { risk: item.risk, required: item.required, coherent: item.coherent, independent: item.independent, priority: item.priority,
      queuedAt: item.queuedAt, approved: item.approved, steps: item.steps, gates: item.gates, scopeEvidence: item.scope.evidence,
      resources: item.scope.resources, requiredPaths: item.requiredPaths, dependencies: item.dependencies.map(({ issue }) => issue),
      acceptance: item.acceptance ? { status: item.acceptance.status, evidence: item.acceptance.evidence, gates: item.acceptance.gates } : null,
      repair: null, evidence: pointer(`plan-${item.issue}`) }, routes: [], checkpoint: null };
}

function gathered(issues: unknown[], observations: ReturnType<typeof envelope>[] = [], reviews: unknown[] = []) {
  return { now, main: { sha: base, evidence: pointer("main") }, issues, capacity: snapshot([]).capacity,
    observations: observations.map(({ observation, evidence }) => ({ observation, evidence })), reviews,
    retained: [], previous: null, usage: null };
}

function observedCheckpoint(item: ReturnType<typeof snapshotSubject>) {
  const common = { repository, revision: 1, created_at: "2026-12-09T21:20:00Z",
    producer: { actor: "qa", session: "review", role: "reviewer" }, references: [] };
  const receipt = { ...common, schema: "WORKSPACE_RECEIPT_V1", id: "closed-workspace", task_issue: item.issue.number,
    issue_body_digest: sha256(item.issue.body), directory: "/fixed/worktree", environment: "host", origin_repository: repository,
    branch: item.branchRef.branch, head_sha: item.branchRef.candidate, upstream_head_sha: item.branchRef.candidate,
    state: "ready", receipt_owner: "owner-1", writer_fence: 1, ready_proof: pointer("worktree-ready") };
  const checkpoint = { ...common, schema: "CONTEXT_CHECKPOINT_V1", id: "checkpoint", lineage_id: "original-lineage",
    task_issue: item.issue.number, task_revision: item.revision, goal_issue: item.goal.issue, goal_revision: item.goal.revision,
    goal_control_digest: item.goal.control, branch: receipt.branch, head_sha: receipt.head_sha,
    workspace_receipt_ref: { id: receipt.id, digest: digest(receipt) }, artifacts: [pointer("published-context")],
    settled_decisions: [], unresolved_criteria: ["retained-criterion"], blockers: ["stopped"], stopped_writer_ack: pointer("stopped"), next_action: "review" };
  return { context: { checkpoint, receipt, current: { ...checkpoint, issue_body_digest: receipt.issue_body_digest,
    open_gates: item.plan.gates, required_artifacts: checkpoint.artifacts }, compaction: { kind: "deterministic" } },
    receipt: { status: "closed", clean: true, stopped: true, owner: receipt.receipt_owner, head: receipt.head_sha, evidence: pointer("known-close") },
    published: pointer("wip-head"), evidence: pointer("reviewed-checkpoint") };
}

it("builds and reconciles real CI evidence while preserving review priority, applicability and a quiet repeat", async () => {
  const first = snapshotSubject(task(61, head), true);
  const later = snapshotSubject(task(62));
  const observation = envelope(await observeCI(manual, provider()));
  const input = gathered([later, first], [observation]);
  const ports = snapshotPorts();
  const result = buildSnapshot(input, ports);
  expect(result).toMatchObject({ status: "ADVISORY", action: "review", next: { pr: pr.number, issue: 61 },
    reconciliation: { queue: [{ observation: { digest: observation.digest }, review: "NOT_REVIEWED", classification: "CI_REVIEW_CANDIDATE" }] } });
  expect(result.snapshot.tasks[0].current.body).toBe(sha256(first.issue.body));
  expect(JSON.stringify(result)).not.toContain("Preserve exact-head positive");
  expect(buildSnapshot({ ...input, previous: result.summary, retained: result.reconciliation.retained }, ports)).toMatchObject({ action: "quiet" });
  const reviewed = disposition(reconciliation(), observation, "ACCEPTED", { ...gates(), plan: {
    status: "NOT_APPLICABLE", evidence: pointer("independent-applicability"), applicability: {
      selected: false, independentlyRequired: false, selectionEvidence: pointer("selector-proof"),
    },
  } }, pointer("verified-review"));
  expect(buildSnapshot({ ...input, reviews: [reviewed] }, ports)).toMatchObject({ action: "prepare", next: { issue: 62 },
    reconciliation: { queue: [{ review: "ACCEPTED" }] } });
  expect(buildSnapshot({ ...input, reviews: [reviewed] }, snapshotPorts("snapshot_ci_reviewer_disposition"))).toMatchObject({ action: "review" });
  expect(buildSnapshot(input, snapshotPorts("snapshot_observer_artifact"))).toMatchObject({ reconciliation: { queue: [
    { classification: "HELD", reason: "OBSERVATION_INVALID_OR_CONFLICTING" },
  ] } });
  const failure = await failedAttempt();
  expect(buildSnapshot(gathered([first], [failure]), ports)).toMatchObject({ action: "review", reconciliation: { queue: [
    { classification: "REVIEW_FAILURE" },
  ] } });
  expect(buildSnapshot(gathered([first], [observation, failure]), ports)).toMatchObject({ action: "hold", reconciliation: { queue: [
    { classification: "HELD", reason: "OBSERVATION_AMBIGUOUS" },
  ] } });
});

it("derives no-PR continuation only with a released closed checkpoint and accepted exact dependencies", () => {
  const dependency = task(70, head);
  dependency.state = "closed";
  dependency.acceptance = { status: "ACCEPTED", current: dependency.current, gates: gates(), evidence: pointer("reviewed-close") };
  const prior = snapshotSubject(dependency);
  const work = task(71, changed);
  work.dependencies.push({ issue: dependency.issue, current: dependency.current });
  const current = snapshotSubject(work);
  const subject = { ...current, checkpoint: observedCheckpoint(current) };
  const ports = snapshotPorts();
  const input = gathered([prior, subject]);
  expect(buildSnapshot(input, ports)).toMatchObject({ action: "prepare", next: { issue: 71, receipt: "closed", actual_budget: null, telemetry: null },
    reconciliation: { queue: [] }, usage: null });
  expect(buildSnapshot(input, snapshotPorts("snapshot_dependency_acceptance"))).toMatchObject({ action: "hold", reconciliation: { held:
    expect.arrayContaining([{ issue: 71, reason: "DEPENDENCY_NOT_ACCEPTED" }]) } });
  expect(buildSnapshot(input, snapshotPorts("advisory_stopped_published_checkpoint"))).toMatchObject({ action: "hold" });
  expect(buildSnapshot({ ...input, capacity: null }, ports)).toMatchObject({ action: "hold", snapshot: { capacity: null } });
  const capacity = { ...input.capacity, writers: [{ issue: 99, branch: "codex/foreign", scope: work.scope }] };
  expect(buildSnapshot({ ...input, capacity }, ports)).toMatchObject({ action: "hold", reconciliation: { held: [
    { issue: 71, reason: "WRITER_CONFLICT" },
  ] } });
  const identity = { repository, issue: subject.issue.number, revision: subject.revision, body: sha256(subject.issue.body),
    branch: subject.branchRef.branch, head: changed, goal: subject.goal };
  const worker = { id: decisionRecordId(identity, "technical", "worker"), kind: "worker", root: "technical", current: identity,
    evidence: pointer("worker"), detail: { summary: "Sibling needs independent review", claims: "technical", calls: [pointer("calls")],
      alternatives: [pointer("sibling")], paths: subject.plan.requiredPaths, tests: [pointer("negative")], residual: null,
      checkpoint: pointer("stopped") } };
  const held = { ...subject, routes: [{ root: "technical", records: [worker] }] };
  expect(buildSnapshot(gathered([prior, held]), ports)).toMatchObject({ action: "hold", advisories: [{ status: "HELD" }],
    reconciliation: { queue: [], held: [{ issue: 71, reason: "ADVISORY_EVIDENCE_HELD" }] } });
});

it("keeps 1, 10 and 100 task records reference-sized with a single reviewed graph identity", () => {
  const scopeEvidence = pointer("tree-index-and-reviewed-scope");
  const ports = snapshotPorts();
  // Reuse actual parser results by exact body for this bounded size witness.
  const parsed = ports.parseSaved({ body: rawBody(task(61)) });
  const parseSaved = ({ body }: { body: string }) => ({ ...parsed, ...inspectV3Body(body) });
  const bytes = [1, 10, 100].map((count) => {
    const subjects = Array.from({ length: count }, (_, offset) => {
      const item = task(1000 + offset);
      item.scope.evidence = scopeEvidence;
      item.scope.paths = item.requiredPaths = task(61).requiredPaths;
      return snapshotSubject(item);
    });
    const result = buildSnapshot(gathered(subjects), { ...ports, parseSaved });
    expect(result.snapshot.tasks).toHaveLength(count);
    expect(result.snapshot.tasks.every((entry: FixtureTask) => entry.scope.evidence.digest === scopeEvidence.digest)).toBe(true);
    expect(result.advisories).toEqual([]);
    return Buffer.byteLength(JSON.stringify(result));
  });
  expect(bytes[2]).toBeLessThan(bytes[1]! * 11);
  expect(bytes[2]).toBeLessThan(bytes[0]! * 100);
});

it("reconciles the real observer shape with independent exact-head evidence and a stable no-change summary", async () => {
  const event = await observeCI(manual, provider({ jobs: [...ordinaryJobs, job(39, "e2e (shard 4/4)", "skipped")] }));
  const attachment = envelope(event);
  const input = reconciliation();
  input.observations = [attachment, envelope(event, "mirror")];
  const result = reconcile(input);
  expect(result).toMatchObject({ action: "review", next: { issue: 61, pr: 413 }, delivery: "UNAVAILABLE",
    queue: [{ classification: "CI_REVIEW_CANDIDATE", review: "NOT_REVIEWED" }], selected_links: {
      jobs: expect.arrayContaining([{ name: "e2e (shard 4/4)", conclusion: "skipped",
        url: `https://github.com/${repository}/actions/runs/${run.id}/job/39` }]),
    } });
  expect(reconcile({ ...input, observations: input.observations.reverse(), previous: result.summary, retained: result.retained }))
    .toMatchObject({ action: "quiet", summary: result.summary, retained: result.retained });
  const reviewFields = disposition(input, attachment, "ACCEPTED", gates(), pointer("review"));
  expect(reconcile({ ...input, reviews: [reviewFields] })).toMatchObject({ action: "prepare", next: { issue: 62 },
    queue: [{ review: "ACCEPTED" }] });
  expect(reconcile({ ...input, reviews: [{ ...reviewFields, gates: {} }] })).toMatchObject({ action: "review",
    queue: [{ review: "NOT_REVIEWED", reason: "REVIEW_EVIDENCE_UNKNOWN_OR_STALE" }] });
});

it("requires independent selection and obligation evidence for unselected plan and traceability gates", async () => {
  const attachment = envelope(await observeCI(manual, provider()));
  const input = reconciliation();
  input.observations = [attachment];
  const unselected = { status: "NOT_APPLICABLE", evidence: pointer("reviewed-absence-of-obligation"),
    applicability: { selected: false, independentlyRequired: false, selectionEvidence: pointer("workflow-selection") } };
  const gateEvidence = { ...gates(), plan: unselected, traceability: unselected,
    engineering: { status: "NOT_APPLICABLE", evidence: pointer("no-engineering-obligation") } };
  const review = disposition(input, attachment, "ACCEPTED", gateEvidence, pointer("review"));
  expect(reconcile({ ...input, reviews: [review] })).toMatchObject({ action: "prepare", next: { issue: 62 },
    queue: [{ review: "ACCEPTED" }] });
  const predecessor = task(63, head);
  predecessor.state = "closed";
  predecessor.acceptance = { status: "ACCEPTED", current: predecessor.current, gates: gateEvidence, evidence: review.evidence };
  const dependent = task(64);
  dependent.dependencies.push({ issue: predecessor.issue, current: predecessor.current });
  expect(schedule(snapshot([predecessor, dependent])).next).toMatchObject({ action: "prepare", issue: 64 });

  const { selectionEvidence: _proof, ...withoutProof } = unselected.applicability;
  for (const refused of [
    { plan: { status: "NOT_APPLICABLE", evidence: unselected.evidence } },
    { plan: { ...unselected, applicability: withoutProof } },
    { plan: { ...unselected, applicability: { ...unselected.applicability, selected: true } } },
    { traceability: { ...unselected, applicability: { ...unselected.applicability, selected: null } } },
    { traceability: { ...unselected, applicability: { ...unselected.applicability, independentlyRequired: true } } },
    { integration_sha: unselected },
    { selection_and_shard_receipts: unselected },
  ]) {
    expect(reconcile({ ...input, reviews: [{ ...review, gates: { ...gateEvidence, ...refused } }] })).toMatchObject({
      action: "review", queue: [{ review: "NOT_REVIEWED", reason: "REVIEW_EVIDENCE_UNKNOWN_OR_STALE" }],
    });
  }
});

async function failedAttempt(attempt = 1) {
  const failedRun = { ...run, conclusion: "failure", run_attempt: attempt };
  const failedJobs = [job(31, "test", "failure"), job(35, "typecheck", "failure")]
    .map((item) => ({ ...item, run_attempt: attempt }));
  return envelope(await observeCI(manual, provider({ runs: [[failedRun]], details: [failedRun], jobs: failedJobs })));
}

async function reviewedRepair() {
  const input = reconciliation();
  const attachment = await failedAttempt();
  const closure = pointer("reviewed-same-issue-closure");
  const review = disposition(input, attachment, "REPAIR_REVIEWED", null, closure);
  const item = input.snapshot.tasks[0]!;
  const repair = repairRecord(item.current, { id: "failed-attempt", digest: attachment.digest }, closure);
  item.repair = repair;
  input.observations = [attachment];
  input.reviews = [review];
  return { input, attachment, review, item, repair };
}

it("requires an independently released review slot for a reviewed same-issue repair and retains the failure reference", async () => {
  const { input, attachment, item, repair } = await reviewedRepair();
  input.snapshot.capacity.outcomes.push({ issue: item.issue, current: item.current, status: "failure",
    evidence: pointer("review-slot-outstanding") });
  const outstanding = reconcile(input);
  expect(outstanding).toMatchObject({ action: "prepare", next: { issue: 62 }, capacity: { outcomes: 1 },
    held: [{ issue: 61, reason: "REVIEWED_FAILURE_SLOT_STILL_OUTSTANDING" }],
    queue: [{ classification: "REVIEW_FAILURE", review: "REPAIR_REVIEWED" }] });
  expect(reconcile({ ...input, snapshot: { ...input.snapshot, tasks: [item] } }).action).toBe("hold");
  expect(input.snapshot.capacity.outcomes).toHaveLength(1);

  const capacity = { ...input.snapshot.capacity, outcomes: [], evidence: pointer("review-slot-release-recorded") };
  const released = { ...input, snapshot: { ...input.snapshot, capacity }, retained: outstanding.retained };
  expect(reconcile({ ...released, snapshot: { ...released.snapshot, capacity: { ...capacity, at: now - 3_600_001 } } }))
    .toMatchObject({ action: "hold", capacity: null, held: expect.arrayContaining([{ issue: 61, reason: "CAPACITY_UNKNOWN" }]) });
  const ready = reconcile(released);
  expect(ready).toMatchObject({ action: "repair", next: { issue: 61, current: item.current, failure: repair.failure,
    closure: repair.closure, checkpoint: repair.checkpoint }, capacity: { outcomes: 0 }, queue: [{
    observation: { digest: attachment.digest, evidence: attachment.evidence }, reviewer: repair.closure,
  }], retained: outstanding.retained, selected_links: { jobs: expect.arrayContaining([
    expect.objectContaining({ name: "typecheck", conclusion: "failure" }),
  ]) } });
  expect(reconcile({ ...released, observations: [] })).toMatchObject({ action: "prepare", next: { issue: 62 },
    retained: outstanding.retained });
});

it("holds repairs with mismatched failure or closure, missing checkpoint, or two same-root repairs", async () => {
  const { input, item, repair } = await reviewedRepair();
  const { checkpoint: _checkpoint, ...withoutCheckpoint } = repair;
  for (const [record, reason] of [
    [{ ...repair, failure: pointer("unrelated-failure") }, "REPAIR_FAILURE_OR_CLOSURE_MISMATCH"],
    [{ ...repair, closure: { ...repair.closure, id: "unrelated-closure" } }, "REPAIR_FAILURE_OR_CLOSURE_MISMATCH"],
    [withoutCheckpoint, "STOPPED_CHECKPOINT_UNKNOWN"],
    [{ ...repair, sameRootRepairs: 2 }, "REASSESS_SAME_ROOT"],
  ] as const) {
    item.repair = record;
    expect(reconcile(input)).toMatchObject({ action: "prepare", next: { issue: 62 }, held: [{ issue: 61, reason }] });
  }
  expect(reconcile({ ...input, snapshot: { ...input.snapshot, tasks: [item] } })).toMatchObject({ action: "decision",
    held: [{ issue: 61, reason: "REASSESS_SAME_ROOT" }] });
});

it("refuses repair from a stale or ambiguous review or a changed head or attempt", async () => {
  const { input, item, attachment, review, repair } = await reviewedRepair();
  for (const [reviews, reason] of [
    [[{ ...review, head: changed }], "REVIEW_EVIDENCE_UNKNOWN_OR_STALE"],
    [[review, { ...review, evidence: pointer("conflicting-review") }], "REVIEW_AMBIGUOUS"],
  ] as const) {
    expect(reconcile({ ...input, reviews })).toMatchObject({ action: "review",
      held: [{ issue: 61, reason: "REPAIR_REVIEW_REQUIRED" }], queue: [{ reason }] });
  }

  const newer = await failedAttempt(2);
  input.current[0]!.attempt = 2;
  input.observations = [attachment, newer];
  expect(reconcile(input)).toMatchObject({ action: "review", superseded: 1,
    queue: [{ reason: "REVIEW_EVIDENCE_UNKNOWN_OR_STALE" }] });
  input.reviews = [disposition(input, newer, "REPAIR_REVIEWED", null, repair.closure)];
  expect(reconcile(input)).toMatchObject({ action: "prepare", next: { issue: 62 },
    held: [{ issue: 61, reason: "REPAIR_FAILURE_OR_CLOSURE_MISMATCH" }] });

  input.current[0]!.head = changed;
  item.current = { ...item.current, candidate: changed };
  item.reviewed = item.current;
  expect(reconcile(input)).toMatchObject({ action: "prepare", next: { issue: 62 },
    queue: [{ reason: "OBSERVATION_SUPERSEDED_OR_PARTIAL" }] });
});

it("refuses forged, conflicting and superseded callbacks without starving another issue", async () => {
  const event = await observeCI(manual, provider());
  const input = reconciliation();
  input.observations = [envelope(event)];
  const history = reconcile(input).retained;
  expect(reconcile({ ...input, observations: [envelope({ ...event, id: "0".repeat(64) })] }))
    .toMatchObject({ next: { issue: 62 }, queue: [{ reason: "OBSERVATION_INVALID_OR_CONFLICTING" }] });
  const different = await observeCI(manual, provider({ jobs: [...ordinaryJobs, job(39, "build", "success")] }));
  expect(different.id).toBe(event.id);
  for (const observations of [[envelope(different), envelope(event)], [envelope(event), envelope(different)]]) {
    expect(reconcile({ ...input, observations }).queue[0].reason).toBe("OBSERVATION_INVALID_OR_CONFLICTING");
  }
  expect(reconcile({ ...input, retained: history, observations: [envelope(different)] }).queue[0].reason)
    .toBe("OBSERVATION_INVALID_OR_CONFLICTING");
  expect(reconcile({ ...reconciliation(2), observations: [envelope(event)] }).queue[0].reason)
    .toBe("OBSERVATION_SUPERSEDED_OR_PARTIAL");
  expect(reconcile(reconciliation(null)).queue[0].reason).toBe("CALLBACK_OR_PULL_MISSING");
  const failed = { ...run, conclusion: "failure" };
  const failure = await observeCI(manual, provider({ runs: [[failed]], details: [failed] }));
  expect(reconcile({ ...input, observations: [envelope(failure)] })).toMatchObject({ action: "review",
    queue: [{ classification: "REVIEW_FAILURE", review: "NOT_REVIEWED" }] });
});

it("caps task, event and payload input and keeps reference-only output growth bounded", async () => {
  const event = await observeCI(manual, provider());
  for (const size of [1, 10, 100]) {
    const tasks = Array.from({ length: size }, (_, i) => task(i + 1));
    expect(JSON.stringify(schedule(snapshot(tasks))).length).toBeLessThan(3000);
    const retained = Array.from({ length: size }, (_, i) => ({ id: pointer(`old-${i}`).digest,
      digest: pointer(`payload-${i}`).digest, pr: i + 1, run: i + 4000, attempt: 1, classification: "HELD" }));
    const result = reconcile({ ...reconciliation(), retained });
    expect(JSON.stringify(result).length).toBeLessThan(3000 + size * 245);
    expect(JSON.stringify(result)).not.toContain("non_success");
  }
  expect(() => schedule(snapshot(Array.from({ length: 101 }, (_, i) => task(i + 1))))).toThrow("SNAPSHOT_INVALID");
  expect(() => reconcile({ ...reconciliation(), observations: Array.from({ length: 101 }, () => envelope(event)) }))
    .toThrow("RECONCILIATION_INVALID");
  expect(() => reconcile({ ...reconciliation(), padding: "x".repeat(512 * 1024) })).toThrow("JSON_BOUND");
});
