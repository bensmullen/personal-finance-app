import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { alternate, api, approval, base, branch, head, now, publisherFixture, reply, repo, savedBody }
  from "./fixtures/goalFramework/evidence/observerPublisher.js";

const { prepareReviewEvidence } = await import(new URL("../tools/codex/goal-framework/review-evidence.mjs", import.meta.url).href);
const { reviewIntake } = await import(new URL("../tools/codex/goal-framework/review-intake.mjs", import.meta.url).href);
const { canonicalJson } = await import(new URL("../tools/codex/goal-framework/contracts.mjs", import.meta.url).href);
const { mergedV3Parser, parserFailureCategory, sha256 } = await import(
  new URL("../tools/codex/goal-framework/authorization.mjs", import.meta.url).href
);

const policy = readFileSync(new URL("../.codex/hooks/pfm-policy.py", import.meta.url), "utf8");
const reviewedPython = realpathSync("/usr/bin/python3");
const pythonPin = { path: reviewedPython, digest: sha256(readFileSync(reviewedPython)) };

it("composes the exact archived #432 V3 with its historical hook and a pinned interpreter offline", () => {
  const packed = readFileSync(new URL("./fixtures/goalFramework/exec/pr-432-v3.gz.b64", import.meta.url), "ascii");
  const body = gunzipSync(Buffer.from(packed.trim(), "base64"));
  expect(body.byteLength).toBe(5747);
  expect(sha256(body)).toBe("6276324f0a6c32285459f039cf4df70f497ef7175aa507b94e958e89d4887b19");
  const historical = readFileSync(new URL("./fixtures/goalFramework/exec/pr-432-pfm-policy.py", import.meta.url));
  const revision = "418be30e4f211724b896743cab816bb120e20ab3";
  const parserDigest = "eb605a6cfe69b5b9609e4f525510fcb655068da1c54c93e0e97e2f6cd82bf2e1";
  expect(sha256(historical)).toBe(parserDigest);
  expect(createHash("sha1").update(`blob ${historical.length}\0`).update(historical).digest("hex"))
    .toBe("12a4c4e95fc8e708670eedb05e7f13205d819d7d");
  const parse = mergedV3Parser({ source: historical.toString("utf8"), revision, pythonPin });
  expect(parse({ body: body.toString("utf8") })).toMatchObject({
    issueBodyDigest: sha256(body), parser_revision: revision, parser_digest: parserDigest, taskKind: "framework",
  });
});

it("reports the current parser's own digest on a separate saved V3 contract", () => {
  const revision = createHash("sha1").update(`blob ${Buffer.byteLength(policy)}\0`).update(policy).digest("hex");
  expect(mergedV3Parser({ source: policy, revision, pythonPin })({ body: savedBody })).toMatchObject({
    issueBodyDigest: sha256(savedBody), parser_revision: revision, parser_digest: sha256(policy),
  });
});

it("classifies a real hook disagreement and an unavailable interpreter without exposing parser input", () => {
  const disagreement = savedBody.replace(/^TASK_KIND: .*$/m, "TASK_KIND: product")
    .replace(/^- .*$/m, "- tools/roadmap/reviewer-private.ts");
  const runtimePath = savedBody.replace(/^- .*$/m, "- .codex/logs/fixture.json");
  for (const [options, body, code, category] of [
    [{ pythonPin }, disagreement, "PINNED_PARSER_DISAGREEMENT", "PARSER_DISAGREEMENT"],
    [{ python: "/does-not-exist/pfm-python" }, savedBody, "PINNED_PARSER_UNAVAILABLE", "PARSER_SPAWN"],
    [{ pythonPin }, "\n" + savedBody, "V3_MARKER", "V3_INSPECTION"],
    [{ pythonPin }, runtimePath, "PROTECTED_RUNTIME_PATH", "V3_INSPECTION"],
  ] as const) {
    const parse = mergedV3Parser({ source: policy, revision: base, ...options });
    try {
      parse({ body });
      throw new Error("expected refusal");
    } catch (error) {
      expect(error).toHaveProperty("message", code);
      expect(parserFailureCategory(error)).toBe(category);
    }
  }
});

const ordinaryPath = ".github/workflows/test.yml";
type SourceFault = "newer" | "attempt" | "pending" | "initial-pending" | "head" | "base" | "page-limit";
function source(fault?: SourceFault, olderRun?: Record<string, unknown>) {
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
    const association = { number: 51, head: { sha: head, ref: branch, repo: { id: repo.id } },
      base: { sha: base, ref: "main", repo: { id: repo.id } } };
    const run = { id: after && fault === "newer" ? 25 : 24, run_number: after && fault === "newer" ? 12 : 11,
      run_attempt: after && fault === "attempt" ? 2 : 1, event: "pull_request",
      path: ordinaryPath, workflow_id: 20, repository: repo, head_repository: repo, head_sha: head, head_branch: branch,
      pull_requests: [association],
      status: pending ? "queued" : "completed", conclusion: pending ? null : "success", check_suite_id: 18 };
    if (path.endsWith("/actions/workflows/test.yml")) return Response.json({
      id: 20, path: ordinaryPath, name: "test-and-deploy",
    });
    if (path.endsWith("/workflows/20/runs")) {
      if (fault === "page-limit") return Response.json({ total_count: 201, workflow_runs: [] });
      const previous = { ...run, id: 23, run_number: 10,
        pull_requests: [{ ...association, base: { ...association.base, sha: alternate } }], ...olderRun };
      return reply("workflow_runs", olderRun ? [previous, run] : [run]);
    }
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

it.each(["PARSER_RESPONSE", "PARSER_EXIT", "PYTHON_PIN"] as const)(
  "retains the parser hold with a private %s diagnostic", async (category) => {
    const directory = mkdtempSync(join(tmpdir(), "pfm-intake-parser-"));
    try {
      const path = join(realpathSync(directory), "parser");
      // Consume the complete parser request before exiting, so a large policy
      // cannot cause spawnSync to report a broken stdin pipe instead of the
      // fixture's intended response or exit category.
      const script = "#!/bin/sh\n/bin/cat >/dev/null || exit 78\necho PRIVATE_PARSER_STDERR >&2\necho PRIVATE_PARSER_STDOUT\n" +
        (category === "PARSER_EXIT" ? "exit 7\n" : "");
      writeFileSync(path, script, { mode: 0o700 });
      const result = await reviewIntake(approval, { ...publisherFixture(prepared, source()),
        pythonPin: { path, digest: category === "PYTHON_PIN" ? "0".repeat(64) : sha256(script) } });
      expect(result).toMatchObject({ status: "HELD", issues: ["SAVED_V3_PARSER"], parserDiagnostic: category });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_PARSER");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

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

it.each([
  ["callback", "wrong-publisher-ref", false], ["callback", "wrong-publisher-revision", false],
  ["manual", "wrong-publisher-ref", true], ["manual", "wrong-publisher-revision", true],
] as const)("rejects the %s publisher before checkout for %s", async (_event, fault, manual) => {
  const publisher = publisherFixture(prepared, source(), { manual, fault });
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "HELD", review: "NOT_REVIEWED", issues: ["PUBLISHER_IDENTITY_OR_ATTEMPT"],
    snapshot: { pr: null, observations: [] } });
  expect(publisher.paths.at(-1)).toBe("/actions/runs/88");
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

it("accepts a well-formed earlier run with a historical base without reading its detail", async () => {
  const publisher = publisherFixture(prepared, source(undefined, {}));
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "PARTIAL", review: "NOT_REVIEWED",
    snapshot: { pr: { base, run: 24, attempt: 1 } } });
  expect(publisher.paths.filter((path) => /^\/actions\/runs\/(23|24)$/.test(path)))
    .toEqual(["/actions/runs/24", "/actions/runs/24"]);
});

it.each([
  ["run ID", { id: 0 }, "RUN_LIST_IDENTITY"], ["run order", { run_number: 0 }, "RUN_LIST_IDENTITY"],
  ["duplicate ID", { id: 24 }, "RUN_ORDER_UNKNOWN"], ["duplicate order", { run_number: 11 }, "RUN_ORDER_UNKNOWN"],
  ["attempt", { run_attempt: 0 }, "RUN_LIST_IDENTITY"], ["event", { event: "push" }, "RUN_LIST_IDENTITY"],
  ["workflow ID", { workflow_id: 80 }, "RUN_LIST_IDENTITY"], ["workflow path", { path: "other.yml" }, "RUN_LIST_IDENTITY"],
  ["repository", { repository: { ...repo, id: 7 } }, "RUN_LIST_IDENTITY"],
  ["head repository", { head_repository: { ...repo, full_name: "other/repo" } }, "RUN_LIST_IDENTITY"],
  ["head SHA", { head_sha: alternate }, "RUN_LIST_UNBOUND"],
  ["status", { status: "unknown", conclusion: null }, "RUN_LIST_IDENTITY"],
  ["conclusion", { conclusion: "unknown" }, "RUN_LIST_IDENTITY"],
  ["premature conclusion", { status: "queued" }, "RUN_LIST_IDENTITY"],
] as const)("holds intake before selecting the latest run if an earlier row has invalid %s", async (_field, delta, reason) => {
  const publisher = publisherFixture(prepared, source(undefined, delta));
  const intake = await reviewIntake(approval, publisher);
  expect(intake).toMatchObject({ status: "HELD", review: "NOT_REVIEWED", issues: [reason],
    snapshot: { pr: null, observations: [] } });
  expect(publisher.paths).toEqual(["/actions/workflows/test.yml", "/pulls/51", "/actions/workflows/20/runs"]);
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
