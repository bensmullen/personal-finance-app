import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { dispatchProvider } from "./fixtures/goalFramework/evidence/dispatchProvider.js";
import { alternate, approval, base, branch, head, now, publisherFixture, repository, savedBody }
  from "./fixtures/goalFramework/evidence/observerPublisher.js";
import { executeSupervisedCodex, harness, pin } from "./fixtures/goalFramework/exec/harness.js";

const tools = new URL("../tools/codex/goal-framework/", import.meta.url);
const { prepareReviewEvidence } = await import(new URL("review-evidence.mjs", tools).href);
const { prepareReviewDispatch } = await import(new URL("review-dispatch.mjs", tools).href);
const { canonicalJson, digest } = await import(new URL("contracts.mjs", tools).href);
const { validateObservation } = await import(new URL("events.mjs", tools).href);
const { mergedV3Parser } = await import(new URL("authorization.mjs", tools).href);
const parseSaved = mergedV3Parser({ source: readFileSync(new URL("../.codex/hooks/pfm-policy.py", import.meta.url), "utf8"),
  revision: base, python: "/usr/bin/python3" });

const ref = (id: string) => ({ id, digest: digest(id) });
const goal = { issue: 362, revision: 3, control: digest("goal-control") };
const issue = { number: approval.issue, repository, kind: "issue", state: "open", body: savedBody, evidence: ref("issue") };
const branchRef = { branch, base, candidate: head, evidence: ref("branch") };
const plan = { risk: "standard", required: true, coherent: true, independent: true, priority: 1, queuedAt: now,
  approved: { goal: goal.issue, revision: goal.revision, control: goal.control, decision: ref("decision"), plan: ref("goal-plan"), decisions: [] },
  steps: [ref("step")], gates: [ref("open-uat")], scopeEvidence: ref("scope"), resources: ["verification"],
  requiredPaths: ["tools/ci/goal-framework-evidence.mjs"], dependencies: [], acceptance: null, repair: null, evidence: ref("plan") };
const roles = { reviewer: { id: "alice", evidence: ref("reviewer-role") },
  implementer: { id: "bob", evidence: ref("implementer-role") }, active: false, evidence: ref("role-check") };
const capacity = { at: now, readers: 0, writers: [] as unknown[], outcomes: [] as unknown[], evidence: ref("capacity") };
const revision = 2;
const row = { at: now, revision, goal, issue, branchRef, pr: null, routes: [], checkpoint: null, plan };
const readMain = { sha: base, evidence: ref("main") };
type Intent = { key: string; evidence: ReturnType<typeof ref> };
type Retained = { id: string; digest: string; pr: number; run: number; attempt: number; classification: string };

async function produced(options?: Parameters<typeof dispatchProvider>[0]) {
  return prepareReviewEvidence({ mode: "pr", pr: 51 }, dispatchProvider(options));
}

const green = await produced();
const red = await produced({ red: true });
const explainedRed = await produced({ red: true, explainedRed: true });
const partial = await produced({ partial: true });
const explainedPartial = await produced({ red: true, explainedRed: true, partial: true });
const retried = await produced({ attempt: 2 });
const conflicting = await produced({ conflict: true });

function pinned(publication = green, { intents = [] as Intent[], retained = [] as Retained[],
  currentCapacity = capacity as typeof capacity | null, identities = roles, reviews = [] as unknown[] } = {}) {
  const observation = { id: publication.observation.id, digest: validateObservation(publication.observation) };
  const subject = { repository, repositoryId: 99, workflowId: 20, publisherWorkflowId: 80,
    issue: approval.issue, pr: approval.pr, revision, goal, branch, head, base, run: 24,
    attempt: publication.observation.attempt, observation };
  return { intake: approval, association: { subject, evidence: ref("approved-association") },
    snapshot: { now, main: readMain, issues: [row], capacity: currentCapacity, observations: [] as unknown[],
      reviews, retained, previous: null, usage: null }, roles: identities, window: { intents, evidence: ref("window") } };
}

function authority(input: ReturnType<typeof pinned>, omit?: string) {
  const { intake, association, snapshot, window, roles: identities } = input;
  const { subject } = association;
  const identity = { repository, issue: issue.number, revision, body: intake.issueDigest, branch, head, goal };
  const scope = { paths: plan.requiredPaths, resources: plan.resources, evidence: plan.scopeEvidence };
  const checks = new Map<string, string>(Object.entries({
    review_dispatch_association: digest({ intake, association }),
    review_dispatch_roles: digest({ subject, at: snapshot.now, capacity: snapshot.capacity?.evidence ?? null, roles: identities }),
    review_dispatch_retained_window: digest({ repository, issue: issue.number, pr: approval.pr, at: snapshot.now,
      reviews: snapshot.reviews, retained: snapshot.retained, previous: snapshot.previous, window }),
    snapshot_current_main: digest({ main: snapshot.main, now: snapshot.now }),
    snapshot_current_refs: digest({ identity, at: row.at, branchRef }),
    advisory_live_subject: digest({ current: identity, state: issue.state, issue: issue.evidence,
      parser_digest: approval.parserDigest, parser_revision: base }),
    snapshot_task_plan: digest({ identity, scope, dependencies: [], plan, routeRoots: [] }),
    snapshot_manual_capacity: digest({ main: snapshot.main, now: snapshot.now, capacity: snapshot.capacity && {
      ...snapshot.capacity, outcomes: snapshot.capacity.outcomes.map((outcome) => ({
        ...(outcome as object), current: { revision, body: intake.issueDigest, base, candidate: head },
      })),
    } }),
    snapshot_retained_observations: digest(snapshot.retained),
  }));
  return { parseSaved, checks, verify: (boundary: string, binding: unknown) => boundary !== omit && checks.get(boundary) === digest(binding) };
}

function publisher(publication = green, source: Parameters<typeof dispatchProvider>[0] = {},
  options: Parameters<typeof publisherFixture>[2] = {}) {
  const reader = publisherFixture(publication, dispatchProvider(source).fetcher, options);
  const methods: string[] = [];
  return { ...reader, methods, fetcher(address: string | URL, init: RequestInit) {
    methods.push(init.method ?? "GET");
    return reader.fetcher(String(address), init);
  } };
}

it.each([
  ["prepared", green, {}, "PREPARED", "CI_REVIEW_CANDIDATE", "COMPLETED"],
  ["red partial", red, { red: true }, "PARTIAL", "REVIEW_FAILURE", "COMPLETED"],
  ["explained red", explainedRed, { red: true, explainedRed: true }, "PREPARED", "REVIEW_FAILURE", "COMPLETED"],
  ["explained red with missing related gates", explainedPartial, { red: true, explainedRed: true, partial: true }, "PARTIAL", "REVIEW_FAILURE", "MISSING"],
  ["missing related gates", partial, { partial: true }, "PARTIAL", "CI_REVIEW_CANDIDATE", "MISSING"],
] as const)("composes %s evidence through pinned intake, dispatch and an inert supervised exec", async (
  _name, publication, providerOptions, evidenceStatus, disposition, related,
) => {
  const input = pinned(publication);
  const source = readFileSync(new URL("../.codex/hooks/pfm-policy.py", import.meta.url), "utf8");
  const pythonPin = pin(realpathSync("/usr/bin/python3"));
  const ports = authority(input);
  ports.checks.set("merged_v3_parser", digest({ revision: base, digest: approval.parserDigest,
    python: pythonPin.path, python_digest: pythonPin.digest }));
  const selected = { ...ports, parser: { source, revision: base }, parseSaved: () => {
    throw new Error("Legacy parser port used for selected interpreter");
  } };
  const read = publisher(publication, providerOptions);
  const result = await prepareReviewDispatch(input, selected, { ...read, pythonPin });
  const isPartial = evidenceStatus === "PARTIAL";
  expect(result).toMatchObject({ status: "READY", item: { subject: { parser: { digest: approval.parserDigest } },
    ci: { evidenceStatus, disposition }, unresolved: { companionPartial: isPartial,
      related: { plan: related, traceability: related } } } });
  if (!isPartial) {
    const refusal = await prepareReviewDispatch(input, selected,
      { ...read, pythonPin: { ...pythonPin, digest: "0".repeat(64) } });
    expect(refusal).toMatchObject({ status: "HELD", intakeIssues: ["SAVED_V3_PARSER"], parserDiagnostic: "PYTHON_PIN" });
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), "pfm-dispatch-exec-")));
  try {
    vi.setSystemTime(now);
    const bridge = harness(root, "review");
    const reservation = bridge.request.allocation.reservation;
    Object.assign(reservation, { goal_issue: goal.issue, goal_revision: goal.revision, goal_control_digest: goal.control,
      task_issue: issue.number, task_revision: revision });
    Object.assign(bridge.request.runtime, { reviewer: roles.reviewer.id, principal: roles.reviewer.id });
    const request = { ...bridge.request, advisory: result };
    const { item } = result;
    const workItem = { id: "gf-review-item-" + item.key, digest: digest(item) };
    const authorityRef = ref("independent-partial-review");
    const diagnostic = { authority: authorityRef, workItem, companion: item.evidence.files["review-evidence.json"] };
    const { repository, repositoryId, workflowId, pr, head, base, run: runId, attempt } = item.subject;
    const slot = digest({ role: "review", repository, repositoryId, workflowId, pr, head, base, run: runId, attempt });
    const approvedInvocation = { slot, role: "review", allocation: request.allocation,
      runtime: request.runtime, approval: request.approval, diagnostic, workItem };
    const host = { ...bridge.host, verify(boundary: string, binding: Record<string, unknown>) {
      if (boundary === "supervised_exec_current_review_item") return digest(binding.item) === workItem.digest;
      if (boundary === "supervised_exec_partial_review") {
        return Object.entries(approvedInvocation).every(([key, value]) => digest(binding[key]) === digest(value));
      }
      return bridge.host.verify(boundary);
    } };
    const run = (partialReviewAuthority?: ReturnType<typeof ref>) => executeSupervisedCodex(
      { ...request, partialReviewAuthority }, host, AbortSignal.timeout(10_000),
    );
    if (isPartial) {
      expect(await run()).toMatchObject({ status: "HELD", phase: "ADMISSION", reason: "PARTIAL_REVIEW_AUTHORITY_REQUIRED" });
      expect(await run(ref("substituted-authority"))).toMatchObject({ status: "HELD", phase: "RESERVATION" });
      expect(existsSync(join(root, "effects"))).toBe(false);
    }
    const outcome = await run(isPartial ? authorityRef : undefined);
    expect(outcome).toMatchObject({ status: "RECOMMENDATION" });
    expect(outcome.outcome).toEqual({ recommendation: "HUMAN_REVIEW", evidence: [item.evidence.run],
      ...(isPartial && { diagnostic: workItem }) });
    expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\n");
    expect(bridge.ledger.lookup(reservation.id)).toMatchObject({ status: "terminal", billed: 4 });
  } finally {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ["green", green, {}, "PREPARED", "CI_REVIEW_CANDIDATE"],
  ["red", red, { red: true }, "PARTIAL", "REVIEW_FAILURE"],
  ["explained red", explainedRed, { red: true, explainedRed: true }, "PREPARED", "REVIEW_FAILURE"],
  ["partial", partial, { partial: true }, "PARTIAL", "CI_REVIEW_CANDIDATE"],
] as const)("composes %s provider evidence into one bounded independent advisory", async (name, publication, source, disposition, ci) => {
  const input = pinned(publication);
  const read = publisher(publication, source);
  const result = await prepareReviewDispatch(input, authority(input), read);
  expect(result).toMatchObject({ status: "READY", delivery: "UNAVAILABLE", authority: "NOT_AUTHORIZATION",
    item: { subject: { issue: approval.issue, pr: 51, head, base, branch, revision, goal,
      run: 24, attempt: 1, body: approval.issueDigest, parser: { digest: approval.parserDigest } },
    reviewer: roles.reviewer, ci: { disposition: ci, evidenceStatus: disposition },
    unresolved: { companionPartial: disposition === "PARTIAL", taskGates: plan.gates,
      acceptanceGates: expect.arrayContaining(["integration_sha", "selection_and_shard_receipts", "financial", "uat"]) },
    evidence: { artifact: { id: "github-artifact:600" } } } });
  if (disposition === "PARTIAL") expect(result.item.unresolved.related).toEqual({
    plan: name === "partial" ? "MISSING" : "COMPLETED", traceability: name === "partial" ? "MISSING" : "COMPLETED",
  });
  expect(Buffer.byteLength(canonicalJson(result)) + 1).toBeLessThanOrEqual(16 * 1024);
  expect(result.resources.requests).toBe(read.paths.length);
  expect(read.paths.filter((path) => path === "/observer-zip")).toHaveLength(1);
  expect(read.paths.filter((path) => path.startsWith("/issues/"))).toEqual(["/issues/366"]);
  expect(read.paths.filter((path) => path === "/pulls/51")).toHaveLength(2);
  expect(read.paths).not.toContain("/actions/runs/24/attempts/1/jobs");
  expect(read.paths.filter((path) => /^\/actions\/artifacts\//.test(path))).toEqual(["/actions/artifacts/600/zip"]);
  expect(read.methods.every((method) => method === "GET")).toBe(true);
  expect(canonicalJson(result)).not.toMatch(/fixture-token|Exact evidence fixture|companionBytes|GF_MANUAL_CI_RESTART_V1/);
});

it("holds a failed aggregate relabelled complete without the producer's matched failure proof", async () => {
  const { aggregate_failure: _explanation, ...companion } = explainedRed.companion;
  const altered = { ...explainedRed, companionBytes: canonicalJson(companion) };
  const input = pinned(explainedRed);
  const result = await prepareReviewDispatch(input, authority(input), publisher(altered, { red: true, explainedRed: true }));
  expect(result).toMatchObject({ status: "HELD", intakeIssues: ["COMPANION_AGGREGATE_FAILURE"] });
});

it("uses one semantic intent across artifacts and carries prior failed attempts into a newer review", async () => {
  const initial = pinned(red);
  const first = await prepareReviewDispatch(initial, authority(initial), publisher(red, { red: true }));
  const equivalent = publisher(red, { red: true }, { artifactId: 610, manual: true, at: now + 1000 });
  const exchange: unknown[] = [];
  const observedRead = { ...equivalent, async fetcher(address: string | URL, init: RequestInit) {
    const response = await equivalent.fetcher(address, init);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => { headers[name] = value; });
    exchange.push({ address: String(address), method: init.method ?? "GET", redirect: init.redirect,
      authorization: new Headers(init.headers).get("authorization"), status: response.status, headers,
      body: response.body === null ? null : Buffer.from(await response.clone().arrayBuffer()).toString("base64") });
    return response;
  } };
  expect(await prepareReviewDispatch(initial, authority(initial), observedRead)).toMatchObject({
    status: "READY", item: { key: first.item.key, evidence: { artifact: { id: "github-artifact:610" } } },
  });
  const retained = [first.item.retain];
  const intents = [{ key: first.item.key, evidence: ref("prior-intent") }];
  const repeated = pinned(red, { retained, intents });
  const freshProcess = `
import { readFileSync } from 'node:fs';
const { tools, input, checks, exchange, at } = JSON.parse(readFileSync(0, 'utf8'));
const { prepareReviewDispatch } = await import(tools + 'review-dispatch.mjs');
const { mergedV3Parser } = await import(tools + 'authorization.mjs');
const { digest } = await import(tools + 'contracts.mjs');
const source = readFileSync(new URL('../../../.codex/hooks/pfm-policy.py', tools), 'utf8');
const parseSaved = mergedV3Parser({ source, revision: input.association.subject.base, python: '/usr/bin/python3' });
const result = await prepareReviewDispatch(input, { parseSaved, verify: (name, binding) => checks[name] === digest(binding) },
  { token: 'fixture-token', now: () => at, clock: () => 0, async fetcher(address, init) {
    const row = exchange.shift();
    if (row?.address !== String(address) || row.method !== (init.method ?? 'GET') ||
        row.redirect !== init.redirect || row.authorization !== new Headers(init.headers).get('authorization')) {
      throw new Error('Unexpected provider read');
    }
    return new Response(row.body === null ? null : Buffer.from(row.body, 'base64'), row);
  } });
if (exchange.length) throw new Error('Incomplete provider reads');
process.stdout.write(JSON.stringify(result));
`;
  const replay = execFileSync(process.execPath, ["--input-type=module", "-e", freshProcess], { encoding: "utf8",
    input: JSON.stringify({ tools: tools.href, input: repeated, checks: Object.fromEntries(authority(repeated).checks),
      exchange, at: now + 1000 }), maxBuffer: 32 * 1024, timeout: 5000 });
  expect(JSON.parse(replay)).toMatchObject({ status: "QUIET", reason: "DISPATCH_INTENT_EXISTS", delivery: "UNAVAILABLE" });
  const newer = pinned(retried, { retained, intents });
  const result = await prepareReviewDispatch(newer, authority(newer), publisher(retried, { attempt: 2 }));
  expect(result).toMatchObject({ status: "READY", item: { subject: { attempt: 2 }, historicalFailures: [{
    run: 24, attempt: 1, observation: { id: first.item.retain.id, digest: first.item.retain.digest },
    url: "https://github.com/" + repository + "/actions/runs/24/attempts/1", conclusion: "failure",
  }] } });
  expect(result.item.key).not.toBe(first.item.key);
  expect(newer.snapshot.retained).toEqual(retained);
});

it.each(["review_dispatch_association", "review_dispatch_roles", "review_dispatch_retained_window",
  "snapshot_current_refs", "snapshot_current_main", "snapshot_task_plan", "snapshot_manual_capacity",
  "advisory_live_subject"])("requires independent attestation at %s", async (boundary) => {
  const input = pinned();
  const result = await prepareReviewDispatch(input, authority(input, boundary), publisher());
  expect(result).toMatchObject({ status: "HELD", delivery: "UNAVAILABLE" });
  expect(result).not.toHaveProperty("item");
});

it.each(["wrong-publisher-repo", "wrong-checkout", "wrong-archive-run", "wrong-parser", "wrong-issue",
  "missing", "duplicate", "wrong-archive-head", "publisher-rerun"] as const)(
  "holds a foreign or substituted provider input (%s)", async (fault) => {
    const input = pinned();
    expect(await prepareReviewDispatch(input, authority(input), publisher(green, {}, { fault })))
      .toMatchObject({ status: "HELD", reason: "DISPATCH_INTAKE_HELD" });
  });

it("holds a native publisher archive from the prior head even when a fresh publisher claims the new run", async () => {
  const previous = await prepareReviewEvidence({ mode: "run", run: 23, attempt: 1 }, dispatchProvider({
    red: true, explainedRed: true, candidate: { head: alternate, base, branch, runId: 23, runNumber: 10 },
  }));
  expect(previous.observation).toMatchObject({ head: alternate, run_id: 23, classification: "REVIEW_FAILURE" });
  const input = pinned(green);
  const read = publisher(previous);
  const result = await prepareReviewDispatch(input, authority(input), read);
  expect(result).toMatchObject({ status: "HELD", reason: "DISPATCH_INTAKE_HELD" });
  expect(result).not.toHaveProperty("item");
  expect(read.paths.filter((path) => path === "/observer-zip")).toHaveLength(1);
  expect(read.methods.every((method) => method === "GET")).toBe(true);
});

it.each(["head", "base", "attempt"])("holds %s drift during intake", async (drift) => {
  const input = pinned();
  expect(await prepareReviewDispatch(input, authority(input), publisher(green, { drift })))
    .toMatchObject({ status: "HELD", intakeIssues: ["CURRENT_PR_OR_RUN_CHANGED"] });
});

it.each(["pr", "head", "branch", "base", "run", "attempt", "observation", "goal"] as const)(
  "refuses even a freshly attested association when %s differs from the real subject", async (field) => {
    const input = pinned();
    const changes = { pr: 52, head: alternate, branch: "codex/foreign", base: alternate, run: 23, attempt: 2,
      observation: { id: digest("different"), digest: digest("different") }, goal: { ...goal, revision: 4 } };
    const changed = { ...input, association: { ...input.association, subject: {
      ...input.association.subject, [field]: changes[field],
    } } };
    expect(await prepareReviewDispatch(changed, authority(changed), publisher())).toMatchObject({ status: "HELD" });
  });

it("holds stale main and mismatched saved bytes, parser, or publisher pins", async () => {
  const input = pinned();
  const old = { ...input, snapshot: { ...input.snapshot, now: now - 3_600_000 } };
  expect(await prepareReviewDispatch(old, authority(old), publisher())).toMatchObject({ status: "HELD" });
  for (const pins of [{ issueDigest: digest("body") }, { parserDigest: digest("parser") }, { publisher: 89 }]) {
    const changed = { ...input, intake: { ...input.intake, ...pins } };
    expect(await prepareReviewDispatch(changed, authority(changed), publisher())).toMatchObject({ status: "HELD" });
  }
  const wrongParser = { ...authority(input), parseSaved: (saved: typeof issue) =>
    ({ ...parseSaved(saved), parser_digest: digest("different parser") }) };
  expect(await prepareReviewDispatch(input, wrongParser, publisher())).toMatchObject({ status: "HELD" });
});

it("holds active, missing, or self-assigned reviewers and unknown or occupied capacity", async () => {
  for (const identities of [{ ...roles, active: true }, { ...roles, reviewer: roles.implementer },
    { ...roles, reviewer: { ...roles.reviewer, id: "" } }]) {
    const input = pinned(green, { identities });
    expect(await prepareReviewDispatch(input, authority(input), publisher())).toMatchObject({
      status: "HELD", reason: "DISPATCH_INDEPENDENT_REVIEW_UNAVAILABLE",
    });
  }
  for (const currentCapacity of [null, { ...capacity, readers: 2 }, { ...capacity, at: now - 3_600_001 },
    { ...capacity, outcomes: [{ issue: approval.issue, status: "review", evidence: ref("active-outcome") }] }]) {
    const input = pinned(green, { currentCapacity });
    expect(await prepareReviewDispatch(input, authority(input), publisher())).toMatchObject({
      status: "HELD", reason: "DISPATCH_CAPACITY_UNAVAILABLE",
    });
  }
});

it("refuses missing, saturated and conflicting retained evidence and a retained newer attempt", async () => {
  const input = pinned();
  expect(await prepareReviewDispatch({ ...input, window: null }, authority(input), publisher()))
    .toMatchObject({ status: "HELD", reason: "DISPATCH_RETAINED_WINDOW_UNVERIFIED" });
  const full = Array.from({ length: 100 }, (_, index) => ({ key: digest(index), evidence: ref("intent-" + index) }));
  const saturated = pinned(green, { intents: full });
  expect(await prepareReviewDispatch(saturated, authority(saturated), publisher())).toMatchObject({
    status: "HELD", reason: "DISPATCH_RETAINED_WINDOW_FULL",
  });
  const duplicate = pinned(green, { intents: [full[0]!, { ...full[0]!, evidence: ref("conflict") }] });
  expect(await prepareReviewDispatch(duplicate, authority(duplicate), publisher())).toMatchObject({
    status: "HELD", reason: "DISPATCH_RETAINED_WINDOW_UNVERIFIED",
  });
  const original = input.association.subject.observation;
  for (const changes of [{ attempt: 2 }, { digest: digest("conflict") }]) {
    const retained = [{ ...original, pr: 51, run: 24, attempt: 1, classification: "CI_REVIEW_CANDIDATE", ...changes }];
    const changed = pinned(green, { retained });
    expect(await prepareReviewDispatch(changed, authority(changed), publisher())).toMatchObject({
      status: "HELD", reason: "DISPATCH_OBSERVATION_OR_PULL_CONFLICT",
    });
  }
});

it("refuses substituted intake, queue and PR rows, conflicting gates, or a disposition without exact closure", async () => {
  const input = pinned();
  for (const additions of [{ result: { status: "PREPARED" } }, { next: { action: "review", pr: 51 } }, { launch: true }]) {
    expect(await prepareReviewDispatch({ ...input, ...additions }, authority(input), publisher()))
      .toMatchObject({ status: "HELD", reason: "DISPATCH_INPUT" });
  }
  const replaced = { ...input, snapshot: { ...input.snapshot,
    observations: [{ observation: green.observation, evidence: ref("substituted-archive") }] } };
  expect(await prepareReviewDispatch(replaced, authority(replaced), publisher())).toMatchObject({
    status: "HELD", reason: "DISPATCH_OBSERVATION_OR_PULL_CONFLICT",
  });
  const duplicate = { ...input, snapshot: { ...input.snapshot, issues: [row, { ...row, pr: { number: 51 } }] } };
  expect(await prepareReviewDispatch(duplicate, authority(input), publisher())).toMatchObject({
    status: "HELD", reason: "DISPATCH_PULL_OR_ISSUE_CONFLICT",
  });
  const wrongGate = pinned(conflicting);
  expect(await prepareReviewDispatch(wrongGate, authority(wrongGate), publisher(conflicting, { conflict: true })))
    .toMatchObject({ status: "HELD", reason: "DISPATCH_CONTRADICTORY_GATES" });
  const compared = pinned(red, { reviews: [{ pr: 51, status: "REPAIR_REVIEWED", evidence: ref("wrong-closure") }] });
  expect(await prepareReviewDispatch(compared, authority(compared), publisher(red, { red: true })))
    .toMatchObject({ status: "HELD", reason: "DISPATCH_DISPOSITION_EXISTS" });
});

it("holds when actual reconciliation chooses a different current pull", async () => {
  const input = pinned();
  const otherBranch = "codex/other-review";
  const otherIssue = { ...issue, number: 365, body: savedBody.replace(branch, otherBranch), evidence: ref("other-issue") };
  const otherRefs = { branch: otherBranch, candidate: alternate, base, evidence: ref("other-branch") };
  const otherPull = { number: 50, state: "open", branch: otherBranch, head: alternate, base, run: 24, attempt: 1,
    at: now, evidence: ref("other-pull") };
  const eventIdentity = { repository, pr: otherPull.number, head: alternate, base, run_id: 24, attempt: 1,
    classification: "CI_REVIEW_CANDIDATE" };
  const otherEvent = { ...green.observation, ...eventIdentity, pr_url: "https://github.com/" + repository + "/pull/50",
    id: createHash("sha256").update(JSON.stringify(eventIdentity)).digest("hex") };
  const other = { ...row, issue: otherIssue, branchRef: otherRefs, pr: otherPull };
  const observation = { observation: otherEvent, evidence: ref("other-artifact") };
  const current = { repository, issue: otherIssue.number, revision, body: createHash("sha256").update(otherIssue.body).digest("hex"),
    branch: otherBranch, head: alternate, goal };
  const basePorts = authority(input);
  const sibling = {
    snapshot_current_refs: { identity: current, at: now, branchRef: otherRefs },
    advisory_live_subject: { current, state: otherIssue.state, issue: otherIssue.evidence,
      parser_digest: approval.parserDigest, parser_revision: base },
    snapshot_current_pull_attempt: { identity: current, pr: otherPull },
    snapshot_task_plan: { identity: current, scope: { paths: plan.requiredPaths, resources: plan.resources, evidence: plan.scopeEvidence },
      dependencies: [], plan, routeRoots: [] },
    snapshot_observer_artifact: { id: otherEvent.id, digest: validateObservation(otherEvent), evidence: observation.evidence },
  };
  const attestations = new Map(Object.entries(sibling).map(([boundary, binding]) => [boundary, digest(binding)]));
  const combined = { ...input, snapshot: { ...input.snapshot, issues: [row, other], observations: [observation] } };
  expect(await prepareReviewDispatch(combined, { ...basePorts, verify: (boundary: string, binding: unknown) =>
    basePorts.verify(boundary, binding) || attestations.get(boundary) === digest(binding) }, publisher())).toMatchObject({
    status: "HELD", reason: "DISPATCH_NO_MATCHING_REVIEW", delivery: "UNAVAILABLE",
  });
});

it("keeps foreground effects in manual kickoff and rejects a work item as a restart descriptor", async () => {
  const input = pinned(red);
  const result = await prepareReviewDispatch(input, authority(input), publisher(red, { red: true }));
  expect(result.status).toBe("READY");
  const manual = fileURLToPath(new URL("./fixtures/goalFramework/scheduler/manual-kickoff.py", import.meta.url));
  const effect = JSON.parse(execFileSync("python3", ["-B", manual, "round-trip"], { encoding: "utf8", maxBuffer: 32 * 1024 }));
  expect(effect).toEqual([[expect.any(String), expect.arrayContaining(["PFM_TASK_ISSUE: 369"])]]);
  const kickoff = fileURLToPath(new URL("manual-kickoff.py", tools));
  const reject = `
import hashlib, runpy, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
helper = runpy.run_path(sys.argv[1])
record = sys.stdin.buffer.read()
with tempfile.TemporaryDirectory() as directory:
    subject = Path(directory) / "advisory.json"
    subject.write_bytes(record)
    request = SimpleNamespace(
        mode="resume", transport="pointer", restart_descriptor=subject,
        restart_sha256=hashlib.sha256(record).hexdigest(), receipt="0" * 64,
    )
    try:
        helper["read_restart"](request)
    except helper["Refused"] as error:
        print(str(error))
`;
  expect(execFileSync("python3", ["-B", "-c", reject, kickoff], {
    input: canonicalJson(result.item), encoding: "utf8", maxBuffer: 32 * 1024,
  }).trim()).toBe("RESTART_FORMAT");
  const cli = fileURLToPath(new URL("review-dispatch.mjs", tools));
  const launch = spawnSync(process.execPath, [cli, "launch"], { encoding: "utf8" });
  expect(launch.status).toBe(1);
  expect(JSON.parse(launch.stdout)).toMatchObject({ status: "HELD", reason: "DISPATCH_PREPARE_ONLY" });
});
