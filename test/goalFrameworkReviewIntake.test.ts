import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { alternate, api, approval, base, branch, head, now, publisherFixture, reply, repo, savedBody }
  from "./fixtures/goalFramework/evidence/observerPublisher.js";

const { prepareReviewEvidence } = await import(new URL("../tools/codex/goal-framework/review-evidence.mjs", import.meta.url).href);
const { reviewIntake } = await import(new URL("../tools/codex/goal-framework/review-intake.mjs", import.meta.url).href);
const { canonicalJson } = await import(new URL("../tools/codex/goal-framework/contracts.mjs", import.meta.url).href);

const ordinaryPath = ".github/workflows/test.yml";
type SourceFault = "newer" | "attempt" | "pending" | "initial-pending" | "head" | "base" | "page-limit";
function source(fault?: SourceFault) {
  let pulls = 0;
  return async (address: string) => {
    const path = new URL(address).pathname;
    if (path === new URL(api + "/pulls/51").pathname) {
      ++pulls;
      return Response.json({ number: 51, state: "open", head: { repo, sha: pulls > 1 && fault === "head" ? alternate : head, ref: branch },
        base: { repo, sha: pulls > 1 && fault === "base" ? alternate : base, ref: "main" } });
    }
    const after = pulls > 1;
    const pending = fault === "initial-pending" || after && fault === "pending";
    const run = { id: after && fault === "newer" ? 25 : 24, run_number: after && fault === "newer" ? 12 : 11,
      run_attempt: after && fault === "attempt" ? 2 : 1, event: "pull_request",
      path: ordinaryPath, workflow_id: 20, repository: repo, head_repository: repo, head_sha: head, head_branch: branch,
      pull_requests: [{ number: 51, head: { sha: head, ref: branch, repo }, base: { sha: base, ref: "main", repo } }],
      status: pending ? "queued" : "completed", conclusion: pending ? null : "success", check_suite_id: 18 };
    if (path.endsWith("/actions/workflows/test.yml")) return Response.json({
      id: 20, path: ordinaryPath, name: "test-and-deploy",
    });
    if (path.endsWith("/workflows/20/runs")) return fault === "page-limit" ?
      Response.json({ total_count: 201, workflow_runs: [] }) : reply("workflow_runs", [run]);
    if (path.endsWith("/actions/runs/" + run.id)) return Response.json(run);
    if (path.endsWith("/attempts/1/jobs")) return reply("jobs", [{
      name: "test", id: 404, run_id: run.id, run_attempt: 1, head_sha: head, status: "completed", conclusion: "success", steps: [],
    }]);
    if (path.endsWith("/runs")) return reply("workflow_runs", []);
    return new Response(null, { status: 404 });
  };
}

// The same observer that publishes production evidence produces the compact
// documents, with related gates and checkout evidence deliberately unavailable.
const prepared = await prepareReviewEvidence({ mode: "pr", pr: 51 }, {
  token: "fixture-token", fetcher: source(), revision: base, now: () => now,
});

it("projects a valid partial archive and compares evidence quietly across publisher transports", async () => {
  const first = publisherFixture(prepared, source());
  const second = publisherFixture({ ...prepared, companionBytes: canonicalJson({ ...prepared.companion,
    resources: { ...prepared.companion.resources, elapsed_ms: 3000, api_bytes: 2000 } }) }, source(),
    { manual: true, artifactId: 601, at: now + 1000 });
  second.advance(500);
  const a = await reviewIntake(approval, first);
  const b = await reviewIntake(approval, second);
  expect(a).toMatchObject({ status: "PARTIAL", review: "NOT_REVIEWED", delivery: "UNAVAILABLE",
    evidence: { saved: { body: { id: "github-issue:366", digest: approval.issueDigest },
      parser: { digest: approval.parserDigest }, branch, revision: base },
    artifact: { id: "github-artifact:600" }, publisher: { id: 88, workflowId: 80, preparation: base } },
    snapshot: { pr: { number: 51, head, base, branch, run: 24, attempt: 1 },
      observations: [{ observation: prepared.observation }] } });
  expect(b.evidence.artifact.id).toBe("github-artifact:601");
  expect(b.key).toBe(a.key);
  expect(b.resources.api_bytes).toBeGreaterThan(0);
  expect(a.resources.requests).toBe(first.paths.length);
  expect(a.resources.requests).toBeLessThanOrEqual(40);
  expect(a.resources.api_bytes).toBeLessThanOrEqual(8 * 1024 ** 2);
  expect(a.resources.archive_bytes).toBeLessThanOrEqual(1024 ** 2);
  expect(a.resources.unpacked_bytes).toBeLessThanOrEqual(2 * 1024 ** 2);
  expect(Buffer.byteLength(canonicalJson(a)) + 1).toBeLessThanOrEqual(96 * 1024);
  expect(first.paths.filter((path) => path.startsWith("/issues/"))).toEqual(["/issues/366"]);
  expect(first.paths.filter((path) => path === "/pulls/51")).toHaveLength(2);
  expect(first.paths.filter((path) => path === "/actions/runs/24")).toHaveLength(2);
  expect(first.paths.filter((path) => path === "/observer-zip")).toHaveLength(1);
  expect(first.paths).not.toContain("/actions/runs/24/attempts/1/jobs");
  expect(a).not.toHaveProperty("restart");
});

it.each([
  ["missing", "OBSERVATION_ARCHIVE_MISSING_OR_DUPLICATE"], ["duplicate", "OBSERVATION_ARCHIVE_MISSING_OR_DUPLICATE"],
  ["expired", "OBSERVATION_ARCHIVE_EXPIRED_OR_DATES"], ["wrong-digest", "OBSERVATION_ARCHIVE_DIGEST"],
  ["wrong-size", "OBSERVATION_ARCHIVE_DIGEST"], ["wrong-archive-run", "OBSERVATION_ARCHIVE_PROVENANCE"],
  ["wrong-archive-head", "OBSERVATION_ARCHIVE_PROVENANCE"], ["bad-crc", "ZIP_INTEGRITY"],
  ["extra-file", "OBSERVATION_ARCHIVE_FILES"], ["too-big", "OBSERVATION_ARCHIVE_PROVENANCE"],
  ["zip-budget", "ZIP_UNPACKED_LIMIT"], ["stream-too-big", "DOWNLOAD_LIMIT"],
] as const)("holds an invalid observer archive (%s)", async (fault, reason) => {
  const publisher = publisherFixture(prepared, source(), { fault });
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "HELD", issues: [reason], snapshot: { pr: null, observations: [] } });
  expect(publisher.paths.filter((path) => path === "/observer-zip").length).toBeLessThanOrEqual(1);
  expect(JSON.stringify(intake)).not.toContain("CANDIDATE_STDOUT_FIXTURE");
});

it.each([
  ["wrong-workflow", "PUBLISHER_IDENTITY_OR_ATTEMPT"], ["wrong-checkout", "PUBLISHER_CHECKOUT"],
  ["wrong-publisher-repo", "PUBLISHER_IDENTITY_OR_ATTEMPT"], ["publisher-rerun", "PUBLISHER_IDENTITY_OR_ATTEMPT"],
  ["publisher-in-progress", "PUBLISHER_IDENTITY_OR_ATTEMPT"], ["publisher-changed", "PUBLISHER_IDENTITY_OR_ATTEMPT"],
  ["wrong-issue", "SAVED_ISSUE_IDENTITY_OR_DIGEST"], ["closed-issue", "SAVED_ISSUE_IDENTITY_OR_DIGEST"],
  ["wrong-parser", "PIN_MISMATCH"], ["wrong-parser-ref", "GITHUB_RESPONSE"], ["api-budget", "DOWNLOAD_LIMIT"],
] as const)("requires the publisher and saved issue's exact authority (%s)", async (fault, reason) => {
  const intake = await reviewIntake(approval, publisherFixture(prepared, source(), { fault }));
  expect(intake).toMatchObject({ status: "HELD", review: "NOT_REVIEWED", issues: [reason],
    snapshot: { pr: null, observations: [] } });
  expect(intake).not.toHaveProperty("restart");
});

it.each(["different bytes", "wrong branch", "invalid V3"] as const)("does not derive task authority from %s", async (kind) => {
  const issueBody = kind === "wrong branch" ? savedBody.replace(branch, "codex/other-branch") :
    kind === "invalid V3" ? savedBody.replace("PFM_TASK_V3", "CANDIDATE_STDOUT_FIXTURE") : savedBody + "\n";
  const pinned = kind === "different bytes" ? approval : { ...approval,
    issueDigest: createHash("sha256").update(issueBody).digest("hex") };
  const result = await reviewIntake(pinned, publisherFixture(prepared, source(), { issueBody }));
  expect(result).toMatchObject({ status: "HELD", evidence: { saved: null }, snapshot: { pr: null } });
  expect(result.issues).toEqual([kind === "wrong branch" ? "SAVED_V3_BRANCH_OR_PIN" :
    kind === "invalid V3" ? "SAVED_V3_PARSER" : "SAVED_ISSUE_IDENTITY_OR_DIGEST"]);
  expect(JSON.stringify(result)).not.toContain("CANDIDATE_STDOUT_FIXTURE");
});

it.each([
  ["newer", "CURRENT_PR_OR_RUN_CHANGED"], ["attempt", "CURRENT_PR_OR_RUN_CHANGED"],
  ["head", "CURRENT_PR_OR_RUN_CHANGED"], ["base", "CURRENT_PR_OR_RUN_CHANGED"],
  ["pending", "CURRENT_PR_OR_RUN_CHANGED"], ["initial-pending", "ORDINARY_ATTEMPT_PENDING"], ["page-limit", "PAGE_LIMIT"],
] as const)("refuses to project an unbound or superseded current read (%s)", async (fault, reason) => {
  const intake = await reviewIntake(approval, publisherFixture(prepared, source(fault)));
  expect(intake).toMatchObject({ status: "HELD", issues: [reason], snapshot: { pr: null, observations: [] } });
});

it("preserves the observation reference when the trusted publisher only has the observation", async () => {
  const intake = await reviewIntake(approval, publisherFixture({ observation: prepared.observation }, source()));
  expect(intake).toMatchObject({ status: "HELD", issues: ["COMPANION_MISSING"], evidence: {
    observation: { id: prepared.observation.id }, files: { "observation.json": { digest: expect.any(String) } },
  }, snapshot: { pr: null, observations: [] } });
  expect(intake.evidence.files).not.toHaveProperty("review-evidence.json");
});

it.each([
  ["preparation", { preparation: alternate }, "COMPANION_INVALID"],
  ["observation digest", { observation: { id: prepared.observation.id, digest: "0".repeat(64) } }, "COMPANION_INVALID"],
  ["publisher subject", { subject: { ...prepared.companion.subject, workflow_id: 80 } }, "COMPANION_SUBJECT"],
  ["candidate subject", { subject: { ...prepared.companion.subject, head: alternate } }, "COMPANION_SUBJECT"],
  ["schema", { schema: "CANDIDATE_STDOUT_FIXTURE" }, "COMPANION_INVALID"],
] as const)("refuses a substituted companion %s even if the transport digest matches", async (_name, delta, reason) => {
  const publisher = publisherFixture({ ...prepared, companionBytes: canonicalJson({ ...prepared.companion, ...delta }) }, source());
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "HELD", issues: [reason], snapshot: { pr: null, observations: [] } });
  expect(JSON.stringify(intake)).not.toContain("CANDIDATE_STDOUT_FIXTURE");
});

it("enforces one shared read deadline", async () => {
  const initial = source();
  const publisher = publisherFixture(prepared, async (address) => {
    const response = await initial(address);
    publisher.advance(90_001);
    return response;
  });
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "HELD", issues: ["TIMEOUT"], resources: { requests: 1 } });
  expect(publisher.paths).toEqual(["/actions/workflows/test.yml"]);
});
