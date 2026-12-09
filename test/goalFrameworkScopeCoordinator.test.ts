import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const tools = new URL("../tools/codex/goal-framework/", import.meta.url);
const { createScopeDiscovery, discoveryLimits, queryScope } = await import(new URL("scope-discovery.mjs", tools).href);
const { decisionInvariants, decisionRecordId, routeDecision } = await import(new URL("decision-routing.mjs", tools).href);
const { materializeAmendment, planScope, proposeAmendment } = await import(new URL("scope-coordinator.mjs", tools).href);
const { digest, goalControlDigest } = await import(new URL("contracts.mjs", tools).href);
const { mergedV3Parser, sha256 } = await import(new URL("authorization.mjs", tools).href);
const { censusBoundaries } = await import(new URL("schemas/v1.mjs", tools).href);
const checkout = fileURLToPath(new URL("../", import.meta.url));
const policyPath = join(checkout, ".codex/hooks/pfm-policy.py");
const repository = "bensmullen/personal-finance-app";
const branch = "codex/fixture-coordinator";
const created = "2026-12-09T21:00:00Z";
const now = "2026-12-09T22:00:00Z";
const base = "a".repeat(40);
const head = "b".repeat(40);
const ref = (id: string) => ({ id, digest: digest(id) as string });
const reference = (record: { id: string }) => ({ id: record.id, digest: digest(record) as string });
const owner = ref("designated-publisher");
const writer = "src/model/producer.ts";
const cold = "src/model/archive.ts";
const late = "src/model/release.ts";
const reader = "src/model/observer.ts";

function git(directory: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", ["-C", directory, ...args], { encoding: "utf8", env: {
    PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  } }).trim();
}

function pin(directory: string) {
  return { directory, commit: git(directory, "rev-parse", "HEAD"), tree: git(directory, "rev-parse", "HEAD^{tree}") };
}

async function synthetic(callback: (directory: string, write: (path: string, data: string) => void) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "gf07-scope-"));
  try {
    git(directory, "init", "-q");
    const write = (path: string, data: string) => {
      const destination = join(directory, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, data);
    };
    await callback(directory, write);
  } finally { rmSync(directory, { force: true, recursive: true }); }
}

type Edge = { from: string; to?: string; kind: string; gap?: string; symbols: string[]; line: number; blob: string };
const indexAuthority = { verify(boundary: string) { return boundary === "reviewed_discovery_tree"; } };

it("indexes only pinned regular blobs and resolves NodeNext, barrels, types, worker URLs and cycles", async () => {
  await synthetic(async (directory, write) => {
    write("tsconfig.json", '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}');
    write(".gitignore", "src/model/ignored.ts\n");
    write(writer, 'export type Spec = string; export const producer = 1; import "./observer.js";');
    write(reader, 'import { producer, type Spec } from "./producer.js"; export {producer};\n' +
      'export type T = import("./producer.js").Spec;\nconst dynamic = import("./archive.js");\n' +
      'new URL("./release.ts", import.meta.url); require("./archive.js");\nexport * from "./barrel.js";\n' +
      'import(name); import("./untracked.js"); import("./ignored.js"); import "./link.js"; import "external";');
    write("src/model/barrel.ts", 'export type { Spec as Report } from "./producer.js"; export * from "./producer.js";');
    write(cold, "export const archive = 0;");
    write(late, 'import { producer } from "./producer.js";');
    write("src/model/broken.ts", "const broken = ;");
    symlinkSync("producer.ts", join(directory, "src/model/link.js"));
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "tracked sources");
    const first = pin(directory);
    git(directory, "update-index", "--add", "--cacheinfo", `160000,${first.commit},src/module`);
    git(directory, "commit", "-qm", "tracked gitlink");
    const pinned = pin(directory);
    write("src/model/untracked.ts", "export const untracked = 0;");
    write("src/model/ignored.ts", "export const ignored = 0;");
    write(writer, "export const poisonMutableCheckout = 1;");
    const discover = createScopeDiscovery();
    const result = await discover(pinned, indexAuthority);
    expect(result).toMatchObject({ status: "PARTIAL", graph: { gaps: expect.arrayContaining([
      "nonliteral", "unresolved_internal", "nonregular_reference", "nonregular_entry", "external_or_alias", "parse",
    ]) } });
    expect(result.graph.path("src/model/ignored.ts")).toBeNull();
    expect(result.graph.path("src/model/untracked.ts")).toBeNull();
    expect(result.graph.path("src/module")).toMatchObject({ regular: false });
    expect(result.graph.path("src/model/link.js")).toMatchObject({ regular: false });
    const edges = result.graph.edgesAt(reader, "forward") as Edge[];
    for (const [kind, to, symbols] of [["import", writer, ["producer"]], ["type_import", writer, ["Spec"]],
      ["import_type_expression", writer, ["Spec"]], ["dynamic_import", cold, []], ["require", cold, []], ["url", late, []]]) {
      expect(edges).toContainEqual(expect.objectContaining({ from: reader, kind, to, symbols, line: expect.any(Number), blob: result.graph.path(reader).blob }));
    }
    const report = queryScope(result, { ...pinned, roots: [{ path: writer, kind: "registry" }], direction: "reverse" });
    expect(report.paths).toEqual(expect.arrayContaining([reader, writer, late, "src/model/barrel.ts"]));
    expect(report.paths).toHaveLength(new Set(report.paths).size);
    expect(report.edges).toContainEqual(expect.objectContaining({ kind: "type_export", to: writer, symbols: ["Spec"] }));
    expect(queryScope(result, { ...pinned, roots: [{ path: writer, kind: "entry" }], direction: "reverse", maxEdges: 1 }))
      .toMatchObject({ status: "PARTIAL", gaps: expect.arrayContaining(["query_limit"]) });
    expect((await discover(pinned, indexAuthority)).graph).toBe(result.graph);
    const limited = await discover(pinned, { ...indexAuthority, limits: { ...discoveryLimits, edges: 1 } });
    expect(limited).toEqual({ status: "HELD", reason: "DISCOVERY_EDGE_LIMIT" });
    git(directory, "add", writer);
    git(directory, "commit", "-qm", "new publication");
    const moved = pin(directory);
    expect(() => queryScope(result, { ...moved, roots: [], direction: "reverse" })).toThrow("DISCOVERY_STALE_GRAPH");
    const updated = await discover(moved, indexAuthority);
    expect(updated.graph.path(writer).blob).not.toBe(result.graph.path(writer).blob);
    expect(updated.graph.path(reader).blob).toBe(result.graph.path(reader).blob);
    expect(await discover({ ...moved, tree: pinned.tree }, indexAuthority)).toMatchObject({ reason: "DISCOVERY_TREE_MISMATCH" });
    write("unsafe name.ts", "export const sentinel = 1;");
    git(directory, "add", "unsafe name.ts");
    git(directory, "commit", "-qm", "unsafe path");
    expect(await discover(pin(directory), indexAuthority)).toMatchObject({ status: "HELD", reason: "DISCOVERY_UNSAFE_TREE_PATH" });
  });
});

it("finds the actual monthly, replay, independent reference and worker/test routes from tracked syntax", async () => {
  const pinned = pin(checkout);
  const { graph } = await createScopeDiscovery()(pinned, indexAuthority);
  const edge = (from: string, to: string, symbol: string) => {
    expect(graph.edgesAt(from, "forward")).toContainEqual(expect.objectContaining({ from, to, symbols: [symbol],
      line: expect.any(Number), blob: graph.path(from).blob }));
  };
  const execution = "src/simulation/householdExecution.ts";
  const state = "src/state/index.ts";
  const projection = "src/application/householdProjection.ts";
  const month = "src/application/monthlyMoney.ts";
  const mortgage = "src/application/mortgageChartData.ts";
  const replay = "src/simulation/r3/replayArtifact.ts";
  const worker = "ui/forecast/household.worker.ts";
  for (const caller of [projection, month, mortgage, replay]) edge(caller, execution, "observeHouseholdForecastSources");
  edge(month, mortgage, "householdEvidenceMonth");
  edge(execution, state, "observeAuthoritativeSourceHistory");
  edge(replay, state, "observeAuthoritativeSourceHistory");
  edge("ui/forecast/execute.ts", month, "inspectMonthlyMoney");
  edge(worker, "ui/forecast/execute.ts", "executeForecastWorkerRequest");
  edge("test/u1MonthlyMoney.test.ts", month, "inspectMonthlyMoney");
  expect(graph.edgesAt(worker, "reverse")).toContainEqual(expect.objectContaining({ from: "ui/forecast/useInteractiveForecast.ts", kind: "url" }));
  for (const slice of [2, 3, 4]) {
    const reference = `src/simulation/r3/referenceVerticalSlice${slice}.ts`;
    expect(graph.edgesAt(state, "reverse")).toContainEqual(expect.objectContaining({ from: reference }));
    expect(graph.edgesAt(reference, "reverse")).toContainEqual(expect.objectContaining({ from: "src/simulation/r3/referenceHouseholdExecution.ts" }));
    expect(graph.edgesAt(execution, "forward")).toContainEqual(expect.objectContaining({ to: `src/simulation/verticalSlice${slice}.ts` }));
  }
}, 60_000);

const technical = Object.fromEntries(["source_owner", "observable_contract", "resource_order", "verification", "replay", "negative_guarantees"]
  .map((item) => [item, "preserved"]));
const controlled = Object.fromEntries((decisionInvariants as string[]).map((item) => [item, "preserved"]));
const stages = ["producer", "configured_set_run_clocks", "freshness_cost", "evaluator_writer", "journal_claim_rollback", "archive_replay",
  "compiler_reference_application_worker_release"];
const goalDecision = { id: "source-policy", domain: "financial", digest: digest("settled-designated-publisher") };
const envelope = (schema: string) => ({ schema, repository, id: schema.toLowerCase(), revision: 1, created_at: created,
  producer: { actor: "qa", role: "reviewer", session: "independent-review" }, references: [] });

function materials(sha = base, analyzed = head) {
  const body = `PFM_TASK_V3\nTASK_KIND: product\nTARGET_BRANCH: ${branch}\nDEPENDENCY_POLICY: locked\n\n` +
    `ALLOWED_PATHS:\n- ${writer}\n\nOBJECTIVE:\nAdmit the configured original source across all month and replay branches.\n\n` +
    "ACCEPTANCE:\nRetain exact outcome, positive/negative evidence and rollback.\nPreserve each originally agreed check.\n\n" +
    "<!-- PFM_TASK_META_V1\n{\"source\":\"preserve these exact bytes\"}\n-->\n";
  const issue = { repository, number: 201, kind: "issue", state: "open", body, evidence: ref("issue") };
  const goal = { ...envelope("PFM_GOAL_V1"), goal_issue: 200, control_revision: 1, observation_revision: 0,
    outcome: "One coherent D2 source outcome", requirement_refs: ["C2"], approved_decisions: [goalDecision], exclusions: ["Unrelated readers"],
    decision_authority: { financial: "pm", product: "pm", privacy: "pm", security: "pm", release: "pm", uat: "pm", activation: "pm", implementation: "task" },
    phase_gates: { alignment: "align", planning: "plan", implementation: "implement", verification: "review" },
    budget_policy: { pool_id: "pool", account_scope: "test", account_epoch: 1, unit: "calls", account_ceiling: 10, goal_ceiling: 8,
      task_ceiling: 6, max_model_calls: 2, max_continuations: 2, execution_deadline: "2026-12-10T00:00:00Z", cleanup_reserve: 1 },
    concurrency_policy: { implementation_writers: 1, read_only_workers: 1, review_backlog: 2 }, merge_policy: { tier: "manual" },
    uat_policy: "not_required", completion_evidence: ["exact-head"], approval: ref("placeholder") };
  const goalKeys = { goal_issue: 200, goal_revision: 1, goal_control_digest: goalControlDigest(goal) };
  const approval = { ...envelope("PFM_APPROVAL_V1"), ...goalKeys, producer: { actor: "pm", role: "pm", session: "approval-session" },
    decision_scope: ["product", "financial"], merge_tier: "manual", purpose: "goal", candidate_digest: null,
    task_issue: null, task_revision: null, criteria: [], channel: "operator", nonce: "approval-nonce", expires_at: "2026-12-10T00:00:00Z" };
  goal.approval = reference(approval);
  const current = { repository, issue: issue.number, revision: 1, body: sha256(body), branch, head: analyzed,
    goal: { issue: 200, revision: 1, control: goalKeys.goal_control_digest } };
  const align = { approved_goal_revision: 1, goal_control_digest: goalKeys.goal_control_digest, decisions: [goalDecision],
    unresolved: [], risk: "cross-cutting", independentOutcome: true, coherent: true, relatedBatch: true };
  const boundaries = Object.fromEntries((censusBoundaries as string[]).map((stage) => [stage, { disposition: "covered", detail: `Independent ${stage}` }]));
  const row = (path: string, alternative: string, ownership = "task_write") => ({ id: alternative, entry: "source", alternative,
    guard: `${alternative} observation`, path, symbol: "admitSource", boundaries, ownership,
    positive_evidence: [ref("producer-positive")], negative_evidence: [ref("stale-and-withdrawn")] });
  const old = { ...envelope("SCOPE_CENSUS_V1"), ...goalKeys, task_issue: 201, baseline_sha: sha, risk: "cross-cutting",
    review: ref("reviewed-census"), unresolved: [], required_write_paths: [writer], read_only_exclusions: [], rows: [row(writer, "primary")] };
  const previous = { census: old, routes: [{ entry: "source", alternative: "primary" }] };
  const requiredCases = ["primary", "zero", "empty", "no_election", "fallback", "cache", "incomplete", "cold", "warm", "sparse",
    "terminal", "callback", "source_withdrawal", "indistinguishable_worlds", "hot_path_growth"];
  const authority = Object.fromEntries(stages.map((stage) => [stage, { owner, resource: stage, evidence: ref(`proof-${stage}`) }]));
  const route = (alternative: string, cases: string[]) => ({ entry: "source", alternative, cases, authority: structuredClone(authority), evidence: [ref(alternative)] });
  const plan = { issue, current, baseline: { commit: sha, tree: "1".repeat(40), evidence: ref("merged-pin") },
    candidate: { commit: analyzed, tree: "2".repeat(40), evidence: ref("published-pin") },
    alignment: { goal, approval, task: align }, census: { ...old, rows: [row(writer, "primary"), row(cold, "empty"),
      row(late, "callback"), row(reader, "cached", "read_only")], required_write_paths: [writer, cold, late], read_only_exclusions: [reader] },
    queries: [], locations: [writer, cold, late, reader].map((path) => ({ path, owner, resource: "source-ledger",
      ownership: path === reader ? "read_only" : "task_write", presence: "existing", authorization: null, reason: `Reviewed ${path}`,
      tests: [ref("positive"), ref("negative")], shared: path === cold })),
    routes: [route("primary", ["primary", "hot_path_growth"]), route("empty", ["zero", "empty", "no_election", "fallback", "incomplete", "cold"]),
      route("callback", ["terminal", "callback", "source_withdrawal", "indistinguishable_worlds"]), route("cached", ["warm", "cache", "sparse"])],
    subtrees: [], requiredCases, reviewed: ref("scope-review"), manual: ref("manual-census"), implementer: "worker-session" };
  const receipt = { ...envelope("WORKSPACE_RECEIPT_V1"), task_issue: 201, issue_body_digest: current.body, directory: "/fixture/worktree",
    environment: "host", origin_repository: repository, branch, head_sha: analyzed, upstream_head_sha: analyzed,
    state: "ready", receipt_owner: "worker-session", writer_fence: 1, ready_proof: ref("ready") };
  const context = { ...envelope("CONTEXT_CHECKPOINT_V1"), ...goalKeys, task_issue: 201, task_revision: 1, lineage_id: "original-task",
    branch, head_sha: analyzed, workspace_receipt_ref: reference(receipt), artifacts: [ref("artifact")], settled_decisions: [goalDecision],
    unresolved_criteria: ["retain-negative-and-replay"], blockers: ["c2"], stopped_writer_ack: ref("stop"), next_action: "review" };
  const gate = ref("accepted-source-definition");
  const checkpoint = { context: { checkpoint: context, receipt,
    current: { ...context, issue_body_digest: current.body, open_gates: [gate], required_artifacts: context.artifacts },
    compaction: { kind: "deterministic" } },
    receipt: { status: "closed", clean: true, stopped: true, owner: "worker-session", head: analyzed, evidence: ref("local-closed") },
    published: ref("published"), evidence: ref("checkpoint-review") };
  const worker = { id: decisionRecordId(current, "c2", "worker"), kind: "worker", root: "c2", current, evidence: ref("worker-claim"),
    detail: { summary: "Omitted zero-only month misses archive and late release", claims: "technical", calls: [ref("direct-and-adapter")],
      alternatives: [ref("empty-and-late")], paths: [writer, cold, late], tests: [ref("negative")], residual: null, checkpoint: reference(context) } };
  const reviewer = { id: decisionRecordId(current, "c2", "reviewer"), kind: "reviewer", root: "c2", current, evidence: ref("reviewer-claim"),
    detail: { finding: "missing_path", controlled, technical, owners: [owner], authority: [ref("sibling-reviewed")],
      paths: [writer, cold, late], options: [] as string[] } };
  const decision = { root: "c2", records: [worker, reviewer], retained: [] };
  const correction = { plan, decision, previous, checkpoint, history: { root: "c2", lineage: "original-task", count: 0, evidence: ref("history") },
    amendmentReview: ref("level-one-review"), gateDispositions: [{ gate, status: "retain", evidence: ref("gate-review") }] };
  return { plan, issue, current, decision, worker, reviewer, correction };
}

function authority(denied = new Set<string>()) {
  const verify = (boundary: string) => !denied.has(boundary);
  const parseSaved = mergedV3Parser({ source: readFileSync(policyPath, "utf8"), revision: base, python: "/usr/bin/python3" });
  return { parseSaved, verify, approvalAuthority: { verify, now, consumedNonces: new Set() } };
}

it("keeps C2 zero/month completeness and source-owner evidence distinct from a graph or interface", async () => {
  const f = materials();
  const ports = authority();
  expect(planScope(f.plan, ports)).toMatchObject({ status: "REVIEWED_ADVISORY", authority: "NOT_AUTHORIZATION",
    outsideGrant: [cold, late], readOnly: [reader], discovery: { status: "UNAVAILABLE" } });
  expect(planScope({ ...f.plan, reviewed: null }, ports)).toMatchObject({ status: "DRAFT" });
  const missing = f.plan.routes.map((row) => row.alternative === "empty" ? { ...row, cases: row.cases.filter((item) => item !== "zero"),
    authority: { ...row.authority, configured_set_run_clocks: null } } : row);
  expect(planScope({ ...f.plan, routes: missing }, ports)).toMatchObject({ status: "DRAFT",
    unresolved: expect.arrayContaining(["REQUIRED_ALTERNATIVE_MISSING", "REQUIRED_SOURCE_OR_OWNER_MISSING"]) });

  await synthetic(async (directory, write) => {
    for (const path of [writer, cold, late]) write(path, "export const present = 0;");
    write(reader, 'import { present } from "./producer.js";');
    write("src/model/sibling.ts", 'export { present } from "./producer.js";');
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "C2 sibling");
    const pinned = pin(directory);
    const indexed = await createScopeDiscovery()(pinned, indexAuthority);
    const proposed = materials(pinned.commit, pinned.commit).plan;
    const input = { ...proposed, candidate: { ...proposed.candidate, tree: pinned.tree },
      queries: [{ roots: [{ path: writer, kind: "entry" }], direction: "reverse" }] };
    expect(planScope(input, ports, indexed)).toMatchObject({ status: "DRAFT", unresolved: ["DISCOVERED_READER_UNDISPOSED"] });
    expect(planScope({ ...input, subtrees: [{ pattern: "src/model/private/**", owner, resource: "source-ledger", members: [writer], evidence: ref("wrong-module") }] },
      ports, indexed)).toMatchObject({ status: "HELD", reason: "SCOPE_SUBTREE_NOT_SINGLE_OWNER" });
  });
});

it("routes equivalent source freshness in grant, while detecting indistinguishable revision-only worlds and controlled changes", () => {
  const f = materials();
  const ports = authority();
  const complete = { revision: 7, configured: ["jan", "feb"], history: ["paid", "zero"] };
  const withdrawn = { revision: 7, configured: ["jan"], history: ["paid"] };
  expect(complete.revision).toBe(withdrawn.revision);
  expect(digest(complete)).not.toBe(digest(withdrawn));
  const worker = { ...f.worker, detail: { ...f.worker.detail, paths: [writer], checkpoint: null } };
  const reviewer = { ...f.reviewer, detail: { ...f.reviewer.detail, finding: "compatible", paths: [writer],
    authority: [ref("same-publisher-full-inventory-fixed-size-admission-release")] } };
  const route = (records: unknown[], retained = [], overrides = {}) => routeDecision({ issue: f.issue, current: f.current,
    root: "c2", records, retained, ...overrides }, ports);
  const ordinary = route([worker, reviewer]);
  expect(ordinary).toMatchObject({ status: "WORKER_CONTINUE", reason: "IN_GRANT_EQUIVALENT_TECHNICAL_CHOICE" });
  expect(ordinary.reviewRequest).toBeUndefined();
  expect(route([worker, reviewer, reviewer], ordinary.records)).toEqual(ordinary);
  expect(route([worker, { ...reviewer, evidence: ref("conflicting") }], ordinary.records)).toMatchObject({ reason: "DECISION_REPLAY_CONFLICT" });
  expect(route([worker, { ...reviewer, detail: { ...reviewer.detail, technical: { ...technical, replay: "unknown" } } }]))
    .toMatchObject({ status: "HELD", reason: "CONTRADICTORY_TECHNICAL_EVIDENCE" });
  expect(route([f.worker])).toMatchObject({ status: "HELD", reviewRequest: { modelCalls: 0, scope: "affected-contract-and-siblings" } });
  expect(route([f.worker, f.reviewer])).toMatchObject({ status: "REVIEWER_RESOLVE", paths: [cold, writer, late].sort() });
  const meaning = { ...reviewer, detail: { ...reviewer.detail, finding: "contradiction", options: ["Retain the designated publisher", "Approve new trust"],
    controlled: { ...controlled, source_permission_trust: "changed", economic_tax_legal: "changed" } } };
  expect(route([worker, meaning])).toMatchObject({ status: "PM_DECISION_REQUIRED", decision: null,
    changed: ["economic_tax_legal", "source_permission_trust"] });
  const pm = { id: decisionRecordId(f.current, "c2", "pm"), kind: "pm", root: "c2", current: f.current,
    evidence: ref("pm"), detail: { review: reference(meaning), selected: "Retain the designated publisher", decision: ref("pm-decision") } };
  expect(route([worker, meaning, pm])).toMatchObject({ status: "PM_DECISION_REQUIRED", decision: ref("pm-decision") });
  expect(route([worker, reviewer, pm])).toMatchObject({ status: "HELD", reason: "PM_DECISION_UNBOUND" });
  expect(route([worker, reviewer], [], { current: { ...f.current, head: base } })).toMatchObject({ status: "HELD" });
  expect(routeDecision({ issue: f.issue, current: f.current, root: "c2", records: [worker, reviewer] },
    authority(new Set(["independent_technical_disposition"])))).toMatchObject({ status: "HELD" });
});

it("proposes one clean stopped-turn sibling amendment with exact original criteria and checks the actual parser", () => {
  const f = materials();
  const ports = authority();
  const proposed = proposeAmendment(f.correction, ports);
  expect(proposed).toMatchObject({ status: "AMENDMENT_PROPOSED", authority: "NOT_AUTHORIZATION", paths: [writer, cold, late],
    expected: f.current.body, acceptance: ["retain-negative-and-replay"] });
  const body = materializeAmendment(f.issue.body, proposed);
  expect(body.slice(body.indexOf("\nOBJECTIVE:"))).toBe(f.issue.body.slice(f.issue.body.indexOf("\nOBJECTIVE:")));
  expect(ports.parseSaved({ body }).allowedPaths).toEqual([writer, cold, late]);
  expect(proposeAmendment(f.correction, ports)).toEqual(proposed);
  expect(() => materializeAmendment(body, proposed)).toThrow("CORRECTION_STALE_BODY");
  expect(proposeAmendment({ ...f.correction, history: { ...f.correction.history, count: 2 } }, ports))
    .toMatchObject({ status: "REASSESS_SAME_ROOT" });
  for (const change of [{ status: "active" }, { status: "prepared" }, { clean: false }, { owner: "foreign" }, { head: base }]) {
    expect(proposeAmendment({ ...f.correction, checkpoint: { ...f.correction.checkpoint, receipt: { ...f.correction.checkpoint.receipt, ...change } } }, ports))
      .toMatchObject({ status: "HELD" });
  }
  expect(proposeAmendment({ ...f.correction, gateDispositions: f.correction.gateDispositions.map((item) => ({ ...item, status: "contradictory" })) }, ports))
    .toMatchObject({ status: "REVIEWER_RESOLVE", reason: "REVIEW_STALE_OR_CONTRADICTORY_GATES" });
  const refusingParser = mergedV3Parser({ source: readFileSync(policyPath, "utf8") + `\n_original_task = validate_task\n` +
    `def validate_task(prompt):\n    if '${cold}' in prompt:\n        return ['fixture refusal'], {}, []\n    return _original_task(prompt)\n`,
    revision: base, python: "/usr/bin/python3" });
  expect(proposeAmendment(f.correction, { ...ports, parseSaved: refusingParser })).toMatchObject({ status: "HELD", reason: "PINNED_PARSER_DISAGREEMENT" });
  expect(proposeAmendment(f.correction, authority(new Set(["closed_turn_level_one_review"])))).toMatchObject({ status: "HELD" });
});

it("runs the reviewer CLI against separately pinned evidence and holds when a worker substitutes owner evidence", async () => {
  await synthetic(async (directory, write) => {
    const f = materials();
    const request = { ...f.decision, issue: f.issue, current: f.current };
    const source = readFileSync(policyPath, "utf8");
    const attestations: Record<string, string[]> = {
      merged_v3_parser: [digest({ revision: base, digest: sha256(source), python: "/usr/bin/python3" })],
    };
    const ports = authority();
    routeDecision(request, { ...ports, verify(boundary: string, binding: unknown) {
      const entries = attestations[boundary] ??= [];
      entries.push(digest(binding));
      return true;
    } });
    const evidence = JSON.stringify({ attestations, now, consumedNonces: [] });
    const file = join(directory, "review-evidence.json");
    write("review-evidence.json", evidence);
    const argv = [fileURLToPath(new URL("scope-coordinator.mjs", tools)), "route", file, sha256(evidence), policyPath, sha256(source), base];
    const cli = (input: unknown) => JSON.parse(execFileSync(process.execPath, argv, { encoding: "utf8", input: JSON.stringify(input) }));
    expect(cli(request)).toMatchObject({ status: "REVIEWER_RESOLVE" });
    const forged = { ...f.reviewer, detail: { ...f.reviewer.detail, owners: [ref("worker-self-appointed-source")] } };
    expect(cli({ ...request, records: [f.worker, forged] })).toMatchObject({ status: "HELD" });
  });
});
