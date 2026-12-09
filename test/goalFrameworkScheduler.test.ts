import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const { observeCI, renderObservation } = await import(
  new URL("../tools/codex/goal-framework/events.mjs", import.meta.url).href
);

const repository = "bensmullen/personal-finance-app";
const repo = { id: 99, full_name: repository };
const head = "a".repeat(40);
const base = "b".repeat(40);
const changed = "c".repeat(40);
const pr = {
  number: 413, state: "open",
  head: { sha: head, ref: "codex/fixture", repo },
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
  expect(yaml).toContain("github.event.workflow_run.id || inputs.pr");
  expect(yaml.match(/^\s+run: .+$/gm)?.map((line) => line.trim())).toEqual([
    "run: node tools/codex/goal-framework/events.mjs",
  ]);
  expect(yaml).not.toMatch(/download-artifact|schedule:|secrets\.|:\s*write\b|pull_request_target/);
});
