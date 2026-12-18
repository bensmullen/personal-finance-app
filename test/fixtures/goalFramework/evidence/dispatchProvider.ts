import { readFileSync } from "node:fs";
import { api, base, branch, head, now, repo, reply } from "./observerPublisher.js";

const shape: { checkout_step: string[] } = JSON.parse(readFileSync(new URL("./ordinary-pr.json", import.meta.url), "utf8"));
const workflow = ".github/workflows/test.yml";
const planner = "tools/ci/verification-plan.mjs";
const integration = "4".repeat(40);
const read = (file: string) => readFileSync(new URL("../../../../" + file, import.meta.url));
const flags = { spec: false, architecture: false, tooling: false, typecheck: true,
  unit: false, build: false, feasibility: false, e2e: false };
const stamp = (message: string) => "2026-01-01T00:00:04.0000000Z " + message;
const start = "2026-01-01T00:00:04Z", end = "2026-01-01T00:00:05Z";
const checkout = { name: "Run actions/checkout@v4", number: 2, status: "completed", conclusion: "success",
  started_at: "2026-01-01T00:00:02Z", completed_at: "2026-01-01T00:00:03Z" };
const step = (name: string) => ({ name, number: 4, status: "completed", conclusion: "success", started_at: start, completed_at: end });
const aggregateSteps = [
  { ...step("Require every selected gate"), number: 1, started_at: "2026-01-01T00:00:01Z", completed_at: "2026-01-01T00:00:01Z" },
  { ...checkout, name: "Checkout shard evidence verifier" },
  { ...step("Require exact-head successful receipts from every selected child"), number: 3 },
];

export function dispatchProvider({ red = false, explainedRed = false, partial = false, attempt = 1, conflict = false,
  drift = "", candidate = { head, base, branch, runId: 24, runNumber: 11 }, draft = false }:
  { red?: boolean; explainedRed?: boolean; partial?: boolean; attempt?: number; conflict?: boolean; drift?: string; draft?: boolean;
    candidate?: { head: string; base: string; branch: string; runId: number; runNumber: number } } = {}) {
  const { head, base, branch, runId, runNumber } = candidate;
  let pulls = 0;
  const association = { number: 51, head: { repo, sha: head, ref: branch }, base: { repo, sha: base, ref: "main" } };
  const run = (number: number) => ({
    id: runId, run_number: runNumber, run_attempt: number, event: "pull_request", path: workflow, workflow_id: 20,
    repository: repo, head_repository: repo, head_sha: head, head_branch: branch, pull_requests: [association],
    status: "completed", conclusion: red || number < attempt ? "failure" : "success", check_suite_id: 18,
  });
  const jobs = (number: number) => [
    { id: 400, name: "verification-plan", conclusion: "success", steps: [checkout, step("Select verification gates from changed surface")] },
    { id: 401, name: "typecheck", conclusion: run(number).conclusion, steps: [checkout] },
    { id: 402, name: "test", conclusion: run(number).conclusion, steps: red && explainedRed ? aggregateSteps.map((entry) =>
      ({ ...entry, conclusion: entry.number === 1 ? "failure" : "skipped" })) : aggregateSteps },
  ].map((job) => ({ ...job, run_id: runId, run_attempt: number, head_sha: head, status: "completed" }));
  const logs = (job: number) => {
    const lines = shape.checkout_step.map((line) => line.replace("{checkout}", integration));
    if (job === 400) lines.push(...[
      '##[group]Run node tools/ci/verification-plan.mjs --base "$BASE_SHA"', "##[endgroup]",
      ...JSON.stringify({ gates: flags }, null, 2).split("\n"),
    ].map(stamp));
    if (job === 402 && (conflict || red && explainedRed)) lines.unshift(...[
      '##[group]Run test "$PLAN" = success', "    PLAN: success",
      ...Object.entries(flags).map(([name, enabled]) => `    ${name === "architecture" ? "ARCH" : name.toUpperCase()}_ENABLED: ${!conflict && enabled}`),
      "##[endgroup]",
      ...(red && explainedRed ? ["    TYPECHECK: failure", "Selected gate typecheck did not succeed (failure). Browser shards require selected typecheck/build/feasibility success."] : []),
    ].map((line) => "2026-01-01T00:00:01.0001000Z " + line));
    return lines.join("\n") + "\n";
  };
  const fetcher = async (address: string) => {
    const url = new URL(address);
    const path = url.pathname.replace(new URL(api).pathname, "");
    if (url.hostname === "productionresultssa1.blob.core.windows.net" && path.startsWith("/job-")) {
      return new Response(logs(Number(path.slice(5))));
    }
    if (path === "/pulls/51") {
      ++pulls;
      return Response.json({ ...association, state: "open", draft,
        head: pulls > 1 && drift === "head" ? { ...association.head, sha: integration } : association.head,
        base: pulls > 1 && drift === "base" ? { ...association.base, sha: integration } : association.base });
    }
    const selected = run(pulls > 1 && drift === "attempt" ? attempt + 1 : attempt);
    if (path === "/actions/workflows/test.yml") return Response.json({ id: 20, path: workflow, name: "test-and-deploy" });
    if (path === "/actions/workflows/20/runs") return reply("workflow_runs", [selected]);
    if (path === "/actions/runs/" + runId) return Response.json(selected);
    const attemptPath = new RegExp("^/actions/runs/" + runId + "/attempts/([0-9]+)(/jobs)?$").exec(path);
    if (attemptPath) {
      const number = Number(attemptPath[1]);
      return attemptPath[2] ? reply("jobs", jobs(number)) : Response.json(run(number));
    }
    const jobPath = /^\/actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (jobPath) return new Response(null, { status: 302,
      headers: { location: "https://productionresultssa1.blob.core.windows.net/job-" + jobPath[1] } });
    if (path === "/commits/" + integration) return Response.json({ sha: integration, parents: [{ sha: base }, { sha: head }] });
    if (url.searchParams.get("ref") === integration && ["/contents/" + workflow, "/contents/" + planner].includes(path)) {
      const file = path.slice(10);
      const bytes = read(file);
      return Response.json({ type: "file", path: file, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    }
    if (path.endsWith("/runs")) {
      const file = path.split("/").at(-2);
      const id = file === "goal-framework-plan.yml" ? 60 : 70;
      return reply("workflow_runs", partial ? [] : [{ ...selected, id: id + 100, path: ".github/workflows/" + file,
        workflow_id: id, run_attempt: 1, conclusion: "success" }]);
    }
    return new Response(null, { status: 404 });
  };
  return { fetcher, token: "fixture-token", revision: base, now: () => now };
}
