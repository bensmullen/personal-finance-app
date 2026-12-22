import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign, verify as verifySignature, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { diagnosticReviewerOutputSchema, executeSupervisedCodex, harness, pin as pinExecFile, pinKickoffProxy }
  from "./fixtures/goalFramework/exec/harness.js";
import { dispatchProvider } from "./fixtures/goalFramework/evidence/dispatchProvider.js";
import { api, publisherFixture, reply } from "./fixtures/goalFramework/evidence/observerPublisher.js";

const tools = new URL("../tools/codex/goal-framework/", import.meta.url);
const { createScopeDiscovery, discoveryLimits, queryScope } = await import(new URL("scope-discovery.mjs", tools).href);
const { decisionInvariants, decisionRecordId, routeDecision } = await import(new URL("decision-routing.mjs", tools).href);
const { materializeAmendment, planScope, proposeAmendment } = await import(new URL("scope-coordinator.mjs", tools).href);
const { canonicalJson, digest, goalControlDigest } = await import(new URL("contracts.mjs", tools).href);
const { mergedV3Parser, sha256 } = await import(new URL("authorization.mjs", tools).href);
const { censusBoundaries } = await import(new URL("schemas/v1.mjs", tools).href);
const { buildSnapshot, projectReviewEvidence } = await import(new URL("snapshot-builder.mjs", tools).href);
const { schedule } = await import(new URL("scheduler.mjs", tools).href);
const { observeCI, validateObservation } = await import(new URL("events.mjs", tools).href);
const { prepareReviewEvidence } = await import(new URL("review-evidence.mjs", tools).href);
const { runSupervisedPilot } = await import(new URL("supervised-pilot.mjs", tools).href);
const { independentReviewerOutputSchema } = await import(new URL("adapters/codex-exec.mjs", tools).href);
const { openOfflineFixtureBilling, projectLocalRepairClosure, verifyLocalResourceClock, readLocalForegroundManifest,
  openLocalForegroundHost, localForegroundInput, isLocalRoleSession } = await import(new URL("adapters/local-pilot-host.mjs", tools).href);
const { reviewGates } = await import(new URL("scheduler.mjs", tools).href);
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
const late = "src/model/private/release.ts";
const reader = "src/model/observer.ts";

it.each([
  ["green", 1, 1, 0, "PM_MERGE_HANDOFF"],
  ["green-awaits-review", 1, 1, 0, "CI_GREEN_REVIEW_PENDING"],
  ["two-repairs", 3, 3, 2, "PM_MERGE_HANDOFF"],
  ["mediated-red-green", 2, 2, 1, "PM_MERGE_HANDOFF"],
  ["foreground-red-green", 2, 2, 1, "PM_MERGE_HANDOFF"],
  ["foreground-shared-red-green", 2, 2, 1, "PM_MERGE_HANDOFF"],
  ["foreground-lost-ack", 1, 1, 1, "HELD"],
  ["foreground-budget-denial", 0, 0, 0, "HELD"],
  ["foreground-scope-denial", 1, 1, 0, "HELD"],
  ["mediated-scope-denial", 1, 1, 0, "HELD"],
  ["mediated-lost-ack", 1, 1, 1, "HELD"],
  ["mediated-budget-denial", 0, 0, 0, "HELD"],
  ["mediated-signer-denial", 0, 0, 0, "HELD"],
  ["exhausted", 3, 3, 2, "HELD"],
  ["lost-ack", 1, 1, 1, "HELD"],
  ["pending-ci", 1, 0, 0, "HELD"],
  ["pending-callback", 1, 0, 0, "HELD"],
  ["ambiguous-callback", 1, 0, 0, "HELD"],
  ["cancelled", 1, 0, 0, "HELD"],
  ["closed-pr", 1, 0, 0, "HELD"],
  ["substituted-closure", 1, 1, 0, "HELD"],
  ["read-budget", 1, 0, 0, "HELD"],
  ["rejected-publication", 1, 0, 0, "HELD"],
  ["rerun", 1, 0, 0, "HELD"],
  ["wrong-role", 1, 0, 0, "HELD"],
  ["missing-enforcement", 0, 0, 0, "HELD"],
  ["denied-enforcement", 0, 0, 0, "HELD"],
  ["stale-enforcement", 0, 0, 0, "HELD"],
] as const)("runs the actual foreground pilot against disposable Git and provider evidence (%s)", async (
  scenario, workers, reviewers, writes, status,
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gf-pilot-composed-")));
  const foreground = scenario.startsWith("foreground-");
  const sharedProvider = foreground && scenario !== "foreground-red-green";
  const exerciseWait = scenario === "foreground-shared-red-green";
  const mediated = scenario.startsWith("mediated-") || foreground;
  const stopBeforePublicationRead = scenario === "read-budget" || scenario === "rejected-publication";
  const publicationFailure = new Error("Fixture publisher rejected during teardown");
  const publications: Promise<PromiseSettledResult<void>>[] = [];
  const mediatedStarts: string[] = [];
  let releasePublication = () => {};
  const publicationBarrier = new Promise<void>((resolve) => { releasePublication = resolve; });
  const teardown = async () => {
    releasePublication();
    const settled = await Promise.all(publications);
    for (const session of mediatedStarts) {
      const cleanup = JSON.parse(readFileSync(join(root, "pfm-mediator-composed", "host", "drained-" + session + ".json"), "utf8"));
      expect(cleanup.cleanup).toBe("verified");
    }
    rmSync(root, { recursive: true, force: true });
    const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Fixture publication failed");
  };
  try {
    const f = harness(root, "implementation", "supervised-pilot");
    const dir = join(root, mediated ? "pfm-mediator-composed" : "repo");
    mkdirSync(dir, { mode: 0o700 });
    const pins = restartFixture("pilot-setup", dir, {});
    const { source, target, base, remote } = pins;
    if (mediated) {
      git(source, "config", "user.name", "Fixture");
      git(source, "config", "user.email", "fixture@example.invalid");
    }
    const original = materials(base, base, false);
    const goal = original.current.goal;
    let body = original.issue.body;
    const issue = original.issue.number;
    const lineage = original.correction.history.lineage;
    const schema = join(root, "diagnostic.json");
    const reviewHome = join(root, "review");
    mkdirSync(join(reviewHome, "codex"), { recursive: true });
    writeFileSync(join(reviewHome, "codex/config.toml"), "fixture_config = true\n");
    writeFileSync(schema, mediated ? independentReviewerOutputSchema : diagnosticReviewerOutputSchema);
    const worker = { ...f.request.runtime, ...(foreground && { provider: "openai" }), source, cwd: target, python: pinKickoffProxy(root, dir, foreground ? realpathSync("/usr/bin/python3") : undefined),
      gh: f.request.runtime.cli, kickoff: pinExecFile(join(source, "tools/codex/goal-framework/manual-kickoff.py")) };
    const reviewer = { ...f.request.runtime, ...(foreground && { provider: "openai" }), source, cwd: source, home: reviewHome, codexHome: join(reviewHome, "codex"),
      config: pinExecFile(join(reviewHome, "codex/config.toml")), schema: pinExecFile(schema), principal: f.request.runtime.reviewer };
    const { fault: _fault, ...ledger } = f.request.ledger;
    const task = { issue, revision: 1, goal, branch, head: base, base, lineage, mode: "new", receipt: "absent",
      body: { id: "github-issue:" + issue, digest: sha256(body) }, parser: { id: "parser-" + base, digest: pins.parserDigest },
      configDigest: pins.configDigest, model: "gpt-6.2-sol", reasoning: "medium" };
    let fixtureAdmission: ReturnType<typeof pinExecFile> | undefined;
    let fixtureSignature: ReturnType<typeof pinExecFile> | undefined;
    let fixturePublicKey: ReturnType<typeof pinExecFile> | undefined;
    let fixtureSigningKey: KeyObject | undefined;
    let foregroundRepair: ReturnType<typeof pinExecFile> | null = null;
    if (mediated) {
      const home = join(dir, "host");
      mkdirSync(home, { mode: 0o700 });
      const admission = join(home, "signed-admission.json"), signature = join(home, "signed-admission.sig"), key = join(home, "fixture-reviewer.pem");
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      fixtureSigningKey = privateKey;
      const bytes = canonicalJson({ schema: "GF_OFFLINE_COMPOSED_ADMISSION_V1", repository, issue, body: task.body.digest,
        branch, base, root: target, paths: [writer], taskKind: "product", dependencyPolicy: "locked", maxRepairs: 1 });
      writeFileSync(admission, bytes, { mode: 0o600 });
      writeFileSync(signature, sign("sha256", Buffer.from(bytes), privateKey), { mode: 0o600 });
      const selectedKey = scenario === "mediated-signer-denial" ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey : publicKey;
      writeFileSync(key, selectedKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
      fixtureAdmission = pinExecFile(admission); fixtureSignature = pinExecFile(signature); fixturePublicKey = pinExecFile(key);
    }
    const input = { task, ledger, runtimes: { implementation: worker, review: reviewer }, workflows: { ordinary: 20, publisher: 80 },
      approval: ref("pilot-activation"), pythonPin: pinExecFile(realpathSync("/usr/bin/python3")),
      limits: { wallMs: mediated ? 80_000 : 45_000, workerMs: mediated ? 25_000 : 2500, reviewMs: 1500, prepareMs: 9000, cleanupMs: mediated ? 8000 : 750,
        requestMs: 2000, intervalMs: 5, ciPolls: scenario === "pending-ci" ? 2 : 5, callbackPolls: 5,
        requests: stopBeforePublicationRead ? 3 : 450, bytes: 8 * 1024 ** 2 } };
    const receipts: { head: string; digest: string; owner: string }[] = [];
    const downloads: string[] = [];
    const ordinaryWaits = new Set<number>();
    const publisherWaits = new Set<number>();
    const allocations: string[] = [];
    const amendments: string[] = [];
    const retainedEvidence = new Map<string, { companion: ReturnType<typeof ref>; observation: ReturnType<typeof ref> }>();
    const retainedReviewSubjects = new Map<string, { digest: string; status: string }>();
    let sourceEvidence: ReturnType<typeof publisherFixture> | undefined;
    let routes: Record<string, unknown> = {};
    let published = 0;
    let publishedCandidate: any;
    const starts = new Map<string, any>();
    const terminals = new Map<string, any>();
    let reviewedDisposition: any;
    const equal = (a: unknown, b: unknown) => a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b);
    let currentAmendment: ReturnType<typeof materials>["correction"] | null = null;
    const operatorStop = new AbortController();
    const syncKickoff = () => writeFileSync(join(dir, "pilot-provider.json"), JSON.stringify({ branch, issue, body, routes }));
    syncKickoff();
    const at = () => Date.now();
    const snapshot = (revision: number, head: string, repair: unknown = null) => {
      const now = at();
      return { now, main: { sha: base, evidence: ref("main") }, observations: [], reviews: [], retained: [], previous: null,
        usage: null, capacity: { at: now, readers: 0, writers: [], outcomes: [], evidence: ref("no-open-slot") },
        issues: [{ at: now, issue: { ...original.issue, body }, revision, goal, pr: null, routes: [],
          branchRef: { branch, base, candidate: head, evidence: ref("remote-head") },
          checkpoint: repair ? currentAmendment?.checkpoint : null,
          plan: { risk: "cross-cutting", required: true, coherent: true, independent: true, priority: 0, queuedAt: now - 1000,
            approved: { goal: goal.issue, revision: goal.revision, control: goal.control,
              decision: ref("decision"), plan: ref("approved-plan"), decisions: [{ id: goalDecision.id, digest: goalDecision.digest }] },
            steps: [ref("step")], gates: [], scopeEvidence: ref("scope"), resources: ["source-ledger"],
            requiredPaths: [writer], dependencies: [], acceptance: null, repair, evidence: ref("task-plan") } }] };
    };
    const route = (path: string) => new URL(api + path);
    const approvedAllocation = (role: string, revision: number, repairs: number) => {
      const allocation = structuredClone(f.request.allocation);
      const id = "pilot-" + role + "-" + repairs;
      Object.assign(allocation, { operation: role, attempt: role === "implementation" && repairs > 0 ? "repair" : "initial" });
      Object.assign(allocation.reservation, { id, task_issue: issue, task_revision: revision, goal_issue: goal.issue,
        goal_revision: goal.revision, goal_control_digest: goal.control, lineage_id: lineage, max_admitted_model_calls: 1 });
      if (foreground) allocation.reservation.risk = "cross-cutting";
      if (mediated) allocation.reservation.estimated_ceiling = scenario.endsWith("budget-denial") ? 12 : 6;
      return allocation;
    };
    const plannedAllocations = () => [0, 1].flatMap((ordinal) => ["implementation", "review"].map((role) => approvedAllocation(role, task.revision + ordinal, ordinal)));
    const issueResponse = () => Response.json({ number: issue, state: "open", repository_url: api, body });
    const fetcher = async (address: string, init: RequestInit) => {
      const url = new URL(address);
      const path = url.pathname.replace(new URL(api).pathname, "");
      if (init.method === "PATCH") {
        expect(path).toBe("/issues/" + issue);
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-issue-control");
        if (exerciseWait) {
          expect(allocations).toEqual(["pilot-implementation-0", "pilot-review-0"]);
          expect(downloads).toHaveLength(1);
          expect(receipts).toHaveLength(1);
          expect(f.ledger.lookup("pilot-review-0")).toMatchObject({ status: "terminal", billed: null });
        }
        body = JSON.parse(String(init.body)).body;
        amendments.push(body);
        syncKickoff();
        if (scenario.endsWith("lost-ack")) throw new Error("Fixture dropped write acknowledgement");
        return issueResponse();
      }
      // The only control-plane write is the original issue correction above.
      expect(init.method ?? "GET").toBe("GET");
      if (path === "/issues/" + issue) return issueResponse();
      if (foreground && path === "/issues/" + goal.issue) return Response.json({ number: goal.issue, state: "open", repository_url: api, body: "Fixture goal" });
      if (path.startsWith("/git/ref/heads/")) {
        const branch = path.slice("/git/ref/heads/".length);
        return Response.json({ ref: "refs/heads/" + branch, object: {
          type: "commit", sha: git(remote, "rev-parse", "refs/heads/" + branch),
        } });
      }
      if (path === "/contents/.codex/hooks/pfm-policy.py") {
        const bytes = readFileSync(join(source, ".codex/hooks/pfm-policy.py"));
        return Response.json({ type: "file", path: path.slice(10), encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
      }
      if (path === "/observer-zip") downloads.push(address);
      if (path === "/pulls/51" && scenario === "closed-pr") {
        return Response.json({ number: 51, state: "closed" });
      }
      if (path === "/actions/workflows/20/runs" && scenario === "pending-ci") return reply("workflow_runs", []);
      if (path === "/actions/workflows/80/runs" && scenario === "pending-callback") return reply("workflow_runs", []);
      if (exerciseWait && path === "/actions/workflows/20/runs" && !ordinaryWaits.has(published)) {
        ordinaryWaits.add(published);
        expect(allocations).toHaveLength(published * 2 - 1);
        return reply("workflow_runs", []);
      }
      if (exerciseWait && path === "/actions/workflows/80/runs" && !publisherWaits.has(published)) {
        publisherWaits.add(published);
        expect(allocations).toHaveLength(published * 2 - 1);
        return reply("workflow_runs", []);
      }
      if (path === "/actions/workflows/80/runs" && scenario === "ambiguous-callback") {
        const { workflow_runs: [first] } = await (await sourceEvidence!.fetcher(address, init)).json();
        return reply("workflow_runs", [first, { ...first, id: first.id + 100 }]);
      }
      if (path === "/pulls/51" && scenario === "cancelled") {
        operatorStop.abort();
        throw new Error("Fixture transport aborted");
      }
      return sourceEvidence?.fetcher(address, init) ?? new Response(null, { status: 404 });
    };
    const host = {
      ...f.host,
      ...(mediated && { offlineBilling: openOfflineFixtureBilling({ root, cli: worker.cli, ledgerDirectory: ledger.directory }) }),
      lineageAllocations: plannedAllocations,
      writerAdmission(binding: unknown) {
        if (scenario === "missing-enforcement") return undefined;
        const witness = f.host.writerAdmission(binding);
        return scenario === "stale-enforcement" ? { ...witness, expiresAt: 1 } : witness;
      },
      preparationState: ({ stage }: { stage: string }) => ref("fixture-kickoff-" + stage),
      verify(boundary: string, binding: any) {
        if (boundary === "supervised_exec_writer_admission") {
          return scenario !== "denied-enforcement" && binding.witness.evidence.id === "fixture-writer-enforcement";
        }
        if (boundary === "supervised_pilot_publication") {
          return binding.fixed.issue === 201 && binding.candidate.pr === 51 &&
            receipts.some(({ head, digest }) => head === binding.pull.head.sha && digest === binding.candidate.receipt);
        }
        if (boundary === "supervised_pilot_independent_review_closure") {
          return retainedEvidence.has(binding.subject.observation.id) &&
            (mediated ? binding.recommendation.outcome.closure?.status === binding.closure.disposition.status :
              binding.recommendation.outcome.recommendation === "HUMAN_REVIEW") &&
            binding.closure.disposition.observation === binding.subject.observation.digest;
        }
        if (boundary === "snapshot_ci_restart_host_receipt") {
          return receipts.some(({ head, digest }) => head === binding.identity.head && digest === binding.receiptBytesDigest);
        }
        if (mediated) {
          const selected = binding.task ?? binding.identity ?? binding.current;
          const closed = currentAmendment?.checkpoint;
          const current = currentAmendment?.plan.current;
          const reservation = binding.reservation ?? binding.allocation?.reservation ?? binding.run?.reservation;
          const knownReceipt = (head: string, pin: string) => receipts.some((row) => row.head === head && row.digest === pin);
          switch (boundary) {
            case "supervised_pilot_activation": {
              const admission = readFileSync(fixtureAdmission!.path);
              const signature = readFileSync(fixtureSignature!.path);
              const publicKey = readFileSync(fixturePublicKey!.path);
              return equal(binding.task, task) && equal(binding.runtimes, input.runtimes) && equal(binding.ledger, ledger) &&
                sha256(admission) === fixtureAdmission!.digest && sha256(signature) === fixtureSignature!.digest &&
                sha256(publicKey) === fixturePublicKey!.digest && equal(JSON.parse(admission.toString("utf8")), {
                  schema: "GF_OFFLINE_COMPOSED_ADMISSION_V1", repository, issue, body: binding.task.body.digest,
                  branch, base, root: target, paths: [writer], taskKind: "product", dependencyPolicy: "locked", maxRepairs: 1,
                }) && verifySignature("sha256", admission, publicKey, signature);
            }
            case "supervised_pilot_live_adapters": return binding.fixed.issue === issue && binding.fixed.branch === branch && binding.fixed.base === base && equal(binding.workflows, input.workflows);
            case "supervised_pilot_initial_task": return equal(binding.task, task) && binding.saved.body === body && binding.v3.issueBodyDigest === sha256(body);
            case "supervised_exec_foreground": return binding.foreground.id === "fixture-foreground" && [worker.principal, reviewer.principal].includes(binding.principal);
            case "supervised_exec_runtime": return equal(binding.runtime, binding.role === "implementation" ? worker : reviewer);
            case "supervised_exec_prepare_only":
            case "supervised_exec_preparation":
            case "supervised_exec_final_prepared": return selected.issue === issue && selected.branch === branch && selected.body.digest === sha256(body) && equal(binding.runtime, worker);
            case "supervised_exec_preparation_process": return equal(binding.evidence, ref("fixture-kickoff-" + binding.stage)) && binding.subject.task.issue === issue;
            case "supervised_exec_publication_enforcement": return equal(binding.publicationEvidence, ref("fixture-publication-enforcement"));
            case "supervised_exec_restart": return knownReceipt(selected.head, selected.receipt) && selected.body.digest === sha256(body);
            case "merged_v3_parser": return binding.revision === base && binding.digest === pins.parserDigest;
            case "private_resource_ledger": return binding.directory === ledger.directory && binding.ledgerId === ledger.ledgerId && equal(binding.policy, { headroom_percent: 20, ...ledger.policy }) && equal(binding.registry, ledger.registry);
            case "resource_clock": return verifyLocalResourceClock(binding, Date.now());
            case "verified_resource_profile": return plannedAllocations().some(({ reservation, operation }) => reservation.id === binding.reservation && operation === binding.operation) && equal(binding.profile, worker.profile);
            case "resource_reservation_authority":
            case "resource_mode": return allocations.includes(reservation.id) && reservation.task_issue === issue && reservation.lineage_id === lineage && binding.pilot === true;
            case "resource_pilot_lineage_plan": return binding.ledgerId === ledger.ledgerId && equal(binding.allocations, plannedAllocations());
            case "foreground_capacity": return equal(binding.host, f.request.allocation.host);
            case "supervised_exec_pilot_approval": return allocations.includes(reservation.id) && reservation.task_issue === issue && equal(binding.approval, ref("allocation-" + reservation.id));
            case "supervised_exec_start": return equal(starts.get(binding.binding.reservationId), binding.proof);
            case "resource_start_ack": return equal(starts.get(binding.data.reservation_id)?.evidence, binding.data.evidence) &&
              starts.get(binding.data.reservation_id)?.nativeRunId === binding.data.native_run_id && equal(starts.get(binding.data.reservation_id)?.actual, binding.data.actual);
            case "supervised_exec_terminal": return equal(terminals.get(binding.binding.reservationId), binding.proof);
            case "resource_terminal_ack": return equal(terminals.get(binding.data.reservation_id)?.evidence, binding.data.evidence) &&
              terminals.get(binding.data.reservation_id)?.nativeRunId === binding.data.native_run_id && terminals.get(binding.data.reservation_id)?.outcome === binding.data.outcome;
            case "readonly_git_environment": return binding.directory === target && binding.git === worker.git.path && binding.repository === repository;
            case "supervised_exec_worker_checkpoint": return knownReceipt(binding.closure.head, binding.closure.receipt) && binding.observation.receipt.digest === binding.closure.receipt;
            case "review_dispatch_association": return binding.association.subject.head === publishedCandidate.head && binding.association.subject.pr === 51 && equal(binding.association.evidence, ref("bound-source-attempt"));
            case "review_dispatch_roles": return binding.roles.reviewer.id === reviewer.principal && binding.roles.implementer.id === worker.principal && binding.roles.active === false;
            case "review_dispatch_retained_window": return binding.reviews.length === 0 && binding.window.intents.length === 0 && equal(binding.window.evidence, ref("window"));
            case "supervised_exec_current_review_item": {
              const { body: reviewedBody, parser, ...subject } = binding.item.subject;
              const retained = retainedReviewSubjects.get(subject.observation.id);
              const refs = retainedEvidence.get(subject.observation.id);
              return subject.head === publishedCandidate.head && retained !== undefined && retained.digest === digest(subject) &&
                retained.status === binding.item.ci.evidenceStatus && reviewedBody === sha256(body) && equal(parser, task.parser) &&
                equal(refs?.companion, binding.item.evidence.files["review-evidence.json"]) &&
                equal(refs?.observation, binding.item.evidence.files["observation.json"]) &&
                binding.item.reviewer.id === reviewer.reviewer && equal(binding.runtime, reviewer);
            }
            case "snapshot_current_main": return binding.main.sha === base && equal(binding.main.evidence, ref("main"));
            case "snapshot_current_refs": return binding.identity.issue === issue && binding.branchRef.base === base && binding.branchRef.candidate === publishedCandidate.head;
            case "advisory_live_subject": return binding.current.issue === issue && binding.parser_revision === base && binding.parser_digest === pins.parserDigest &&
              [sha256(body), task.body.digest].includes(binding.current.body);
            case "snapshot_task_plan": return binding.identity.issue === issue && equal(binding.scope.paths, [writer]) && binding.plan.independent === true && binding.dependencies.length === 0;
            case "snapshot_manual_capacity": return binding.capacity.writers.length === 0 && binding.capacity.readers === 0 && binding.capacity.outcomes.length === 0;
            case "snapshot_current_pull_attempt": return binding.pr.head === publishedCandidate.head && binding.pr.number === 51;
            case "snapshot_observer_artifact": return equal(retainedEvidence.get(binding.id)?.observation, binding.evidence);
            case "snapshot_ci_reviewer_disposition": return equal(reviewedDisposition, binding);
            case "snapshot_retained_observations": return binding.every(({ id }: { id: string }) => retainedEvidence.has(id));
            case "human_approval": return equal(binding, currentAmendment?.plan.alignment.approval);
            case "live_goal_control": return binding.goal_issue === goal.issue && binding.goal_revision === goal.revision && binding.goal_control_digest === goal.control;
            case "independent_scope_review": return equal(binding.census, currentAmendment?.plan.census) && equal(binding.v3.allowedPaths, [writer]);
            case "advisory_scope_materials": return equal(binding.current, current) && equal(binding.paths, [writer]) && binding.census.digest === digest(currentAmendment?.plan.census);
            case "advisory_same_root_history": return equal(binding.history, currentAmendment?.history);
            case "live_checkpoint_authority":
            case "stopped_checkpoint_writer": return equal(binding.checkpoint, closed?.context.checkpoint) && equal(binding.workspace, closed?.context.receipt);
            case "checkpoint_gate_inventory": return equal(binding.checkpoint, closed?.context.checkpoint) && binding.gates.length === 0;
            case "checkpoint_compaction_accounting": return equal(binding.checkpoint, closed?.context.checkpoint) && binding.compaction.kind === "deterministic";
            case "advisory_stopped_published_checkpoint": return equal(binding.receipt, closed?.receipt) && equal(binding.published, closed?.published);
            case "closed_turn_ci_repair_review": return equal(binding.current, current) && equal(binding.paths, [writer]) && binding.expected === task.body.digest;
            case "supervised_pilot_review_slot_released": return binding.closure.disposition.status === "REPAIR_REVIEWED" && equal(binding.closure.disposition, reviewedDisposition);
            case "supervised_pilot_serialized_issue_writer": return binding.fixed.issue === issue && binding.proposal.expected === sha256(body) && knownReceipt(binding.subject.head, binding.receipt);
            case "snapshot_saved_level_one_correction": return binding.identity.body === sha256(body) && equal(binding.receipt, closed?.receipt);
            case "review_evidence_retrieval": return binding.current.head === publishedCandidate.head && [...retainedEvidence.values()].some((refs) => equal(refs.companion, binding.references.companion));
            case "snapshot_ci_restart_failure_closure": return equal(binding.ci.closure, reviewedDisposition.evidence) && binding.identity.head === publishedCandidate.head;
            default: return false;
          }
        }
        return f.host.verify(boundary);
      },
      readCredential: () => "fixture-read",
      allocation({ role, subject, repairs }: { role: string; subject: typeof task; repairs: number }) {
        const allocation = approvedAllocation(role, subject.revision, repairs);
        const id = allocation.reservation.id;
        allocations.push(id);
        if (role === "implementation") {
          const savedBody = join(root, "composed-saved-issue.md");
          writeFileSync(savedBody, body);
          let fixtureRepair: ReturnType<typeof pinExecFile> | null = null;
          if (foreground && repairs === 1) {
            expect(foregroundRepair).not.toBeNull();
            fixtureRepair = foregroundRepair;
          } else if (mediated && repairs === 1) {
            const pointer = JSON.parse(readFileSync(join(target, ".codex/runtime/latest-task.json"), "utf8"));
            const prior = receipts.at(-1)!;
            expect(pointer.sha256).toBe(prior.digest);
            const repairPath = join(dir, "host", "one-use-repair.json");
            writeFileSync(repairPath, canonicalJson({ schema: "GF_OFFLINE_COMPOSED_REPAIR_V1", original: fixtureAdmission!.digest,
              ordinal: 1, prior: prior.digest, receiptPath: pointer.path, head: prior.head, body: sha256(body),
              review: currentAmendment!.amendmentReview.digest }), { flag: "wx", mode: 0o600 });
            fixtureRepair = pinExecFile(repairPath);
          }
          writeFileSync(join(root, "composed-worker.json"), JSON.stringify({ path: writer, remote, body: savedBody,
            repair: repairs, session: `fixture-thread-${repairs}`, policy: join(target, ".codex/hooks/pfm-policy.py"),
            entry: join(target, ".codex/hooks/pfm-hook-entry.py"), ...(mediated && { offline: {
              fixture: fileURLToPath(new URL("./fixtures/goalFramework/exec/mediated.mjs", import.meta.url)),
              adapter: fileURLToPath(new URL("adapters/local-pilot-host.mjs", tools)),
              entry: fileURLToPath(new URL("mutation-mediator.py", tools)), python: realpathSync("/usr/bin/python3"),
              fixtureAdmission, fixtureSignature, fixturePublicKey, fixtureRepair,
            } }) }));
        } else if (mediated) {
          writeFileSync(join(root, "composed-review.json"), JSON.stringify({ repair: repairs, path: scenario.endsWith("scope-denial") ? "src/outside.ts" : writer }));
        }
        return { allocation, approval: ref("allocation-" + id) };
      },
      start({ binding, pid, thread }: Parameters<typeof f.host.start>[0]) {
        const number = /^pilot-implementation-(\d+)$/.exec(binding.reservationId)?.[1];
        if (thread !== (number === undefined ? "fixture-thread" : `fixture-thread-${number}`)) return null;
        const proof = f.host.start({ binding, pid, thread: "fixture-thread" });
        if (mediated && proof) proof.evidence = { id: "fixture-start-" + binding.reservationId, digest: digest({ pid, thread, binding }) };
        starts.set(binding.reservationId, proof);
        if (mediated && number !== undefined) mediatedStarts.push(thread);
        return proof;
      },
      checkpoint({ observation }: { observation: { head: string; receipt: { digest: string; owner: string } } }) {
        const runtime = join(target, ".codex/runtime");
        const pointer = JSON.parse(readFileSync(join(runtime, "latest-task.json"), "utf8"));
        const bytes = readFileSync(join(runtime, pointer.path));
        expect(sha256(bytes)).toBe(observation.receipt.digest);
        expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ ACTIVE: false, PREPARED: false,
          ADMISSION_TOOL_USE_ID: mediated ? "fixture-call-0" : "fixture-native-first-edit", SESSION_ID: observation.receipt.owner });
        if (mediated) {
          const closed = JSON.parse(bytes.toString("utf8"));
          expect(closed.MEDIATOR).toMatchObject({ phase: "finish", pending: null });
          expect(closed.MEDIATOR.calls.map(({ tool }: { tool: string }) => tool)).toEqual(["patch", "stage", "commit", "push", "create_draft_pr", "finish"]);
          expect(JSON.parse(readFileSync(join(dir, "host/draft.json"), "utf8"))).toMatchObject({ number: 51, head: branch, draft: true });
        }
        expect(git(target, "log", "-1", "--format=%B")).toBe("Fixture implementation");
        receipts.push({ head: observation.head, digest: observation.receipt.digest, owner: observation.receipt.owner });
        return { disposition: "published", head: observation.head, remoteHead: git(remote, "rev-parse", "refs/heads/" + branch),
          receipt: observation.receipt.digest, firstWrite: mediated ? "fixture-call-0" : "fixture-native-first-edit", evidence: ref("publication-" + observation.head) };
      },
      reconcile({ binding, facts }: { binding: { reservationId: string }; facts: { terminal: string; reaped: boolean; code: number | null; pid: number | null; thread: string } }) {
        if (!facts.reaped || facts.terminal !== "turn.completed") return null;
        if (mediated && (facts.code !== 0 || !facts.pid || !starts.has(binding.reservationId))) return null;
        const terminal = { nativeRunId: "native-" + binding.reservationId, turn: "fixture-turn", outcome: "completed",
          evidence: mediated ? { id: "terminal-" + binding.reservationId, digest: digest({ binding, facts, start: starts.get(binding.reservationId) }) } : ref("terminal-" + binding.reservationId) };
        terminals.set(binding.reservationId, terminal);
        return { terminal, settlement: mediated ? null : { billed: 4, evidence: ref("billing-" + binding.reservationId) } };
      },
      publication({ checkpoint }: { checkpoint: { head: string; receipt: string } }) {
        // The HTTP fixture models the new head after the real pushed
        // receipt. Its companion is produced by the real hosted observer.
        ++published;
        const run = 24 + published;
        const publisher = 88 + published;
        const red = mediated ? published === 1 : !scenario.startsWith("green") && (scenario !== "two-repairs" || published < 3);
        const attempt = scenario === "rerun" ? 2 : 1;
        const ordinary = dispatchProvider({ red, explainedRed: mediated, draft: true, attempt,
          candidate: { head: checkpoint.head, base, branch, runId: run, runNumber: published } });
        sourceEvidence = undefined;
        const publishing = (async () => {
          // The read budget can keep the supervisor from reaching the fetcher.
          // In those cases the test holds publication open until teardown.
          if (stopBeforePublicationRead) await publicationBarrier;
          // Match SOURCE_RUN/SOURCE_ATTEMPT from the production workflow_run publisher.
          const publication = await prepareReviewEvidence({ mode: "run", run, attempt }, { ...ordinary, revision: base, now: at });
          expect(publication.observation).toMatchObject({ pr: 51, head: checkpoint.head, base, run_id: run, attempt,
            classification: red ? "REVIEW_FAILURE" : "CI_REVIEW_CANDIDATE" });
          if (mediated) {
            expect(publication.companion, JSON.stringify(publication.companion.issues)).toMatchObject({ status: "PREPARED" });
            if (red) expect(publication.companion.aggregate_failure).toMatchObject({ job: 402, gate: "typecheck", failed_job: 401 });
          }
          const pull = await (await ordinary.fetcher(String(route("/pulls/51")))).json();
          const runRecord = await (await ordinary.fetcher(String(route("/actions/runs/" + run)))).json();
          routes = { "/pulls/51": pull, "/actions/workflows/test.yml": { id: 20, path: ".github/workflows/test.yml", name: "test-and-deploy" },
            ["/actions/runs/" + run]: runRecord,
            ["/actions/workflows/20/runs?event=pull_request&head_sha=" + checkpoint.head + "&per_page=100"]:
              { total_count: 1, workflow_runs: [runRecord] } };
          syncKickoff();
          if (scenario === "rejected-publication") throw publicationFailure;
          sourceEvidence = publisherFixture(publication, ordinary.fetcher, { at: at(), artifactId: 600 + published,
            subject: { issue, base, publisher, title: "Ordinary CI source " + run + "/" + attempt } });
        })();
        publications.push(publishing.then<PromiseSettledResult<void>, PromiseSettledResult<void>>(
          () => ({ status: "fulfilled", value: undefined }),
          (reason: unknown) => ({ status: "rejected", reason }),
        ));
        const evidence = mediated ? { id: "actual-published-pr", digest: digest({ draft: sha256(readFileSync(join(dir, "host/draft.json"))),
          head: checkpoint.head, receipt: checkpoint.receipt }) } : ref("actual-published-pr");
        publishedCandidate = { ...checkpoint, pr: 51, publication: evidence };
        return { pr: 51, evidence };
      },
      reviewContext({ task, candidate }: { task: { revision: number }; candidate: { head: string } }) {
        return { snapshot: snapshot(task.revision, candidate.head), association: ref("bound-source-attempt"),
          roles: { reviewer: { id: scenario === "wrong-role" ? worker.worker : reviewer.reviewer, evidence: ref("reviewer") },
            implementer: { id: worker.worker, evidence: ref("implementer") }, active: false, evidence: ref("stopped-worker") },
          window: { intents: [], evidence: ref("window") }, partialReviewAuthority: ref("bounded-diagnostic") };
      },
      retainReview({ stage, subject, references, companionBytes }: { stage: string; subject: { observation: { id: string } }; companionBytes?: string; references?: {
        observation: ReturnType<typeof ref>; companion: ReturnType<typeof ref> } }) {
        if (references) {
          retainedEvidence.set(subject.observation.id, references);
          expect(sha256(companionBytes!)).toBe(references.companion.digest);
          retainedReviewSubjects.set(subject.observation.id, { digest: digest(subject), status: JSON.parse(companionBytes!).status });
        }
        return ref(stage + "-" + subject.observation.id);
      },
      disposition({ item, repairs, recommendation, retained }: { item: any; repairs: number; recommendation: any; retained: any }) {
        if (scenario === "green-awaits-review") return null;
        const { subject, ci } = item;
        const green = ci.disposition === "CI_REVIEW_CANDIDATE";
        const evidence = ref("independent-closure-" + subject.run);
        const explicit = mediated ? recommendation.outcome.closure : null;
        const disposition = { issue, pr: 51, head: subject.head, base, run: subject.run, attempt: subject.attempt,
          observation: scenario === "substituted-closure" ? digest("different-attempt") : subject.observation.digest,
          status: explicit?.status ?? (green ? "ACCEPTED" : "REPAIR_REVIEWED"), evidence,
          gates: green ? explicit?.gates ?? Object.fromEntries((reviewGates as string[]).map((name) =>
            [name, { status: "ACCEPTED", evidence: ref("independent-" + name) }])) : null };
        reviewedDisposition = disposition;
        const recorded = materials(base, subject.head, false);
        recorded.issue.body = body;
        recorded.current.body = sha256(body);
        recorded.current.revision = subject.revision;
        const align = recorded.plan.alignment;
        align.approval.created_at = new Date(at() - 120_000).toISOString();
        align.approval.expires_at = new Date(at() + 120_000).toISOString();
        align.goal.approval = reference(align.approval);
        recorded.plan.census.required_write_paths = [writer];
        recorded.plan.census.read_only_exclusions = [cold, late, reader];
        for (const row of [...recorded.plan.locations, ...recorded.plan.census.rows]) {
          if (row.path !== writer) row.ownership = "read_only";
        }
        if (mediated && !green) {
          // The separate fixture reviewer really ran and its structured
          // disposition was parsed and settled by the existing executor.
          const billed = f.ledger.lookup("pilot-review-" + repairs);
          expect(billed.status).toBe("terminal");
          const independent = { id: "fixture-independent-review", digest: digest({ recommendation, subject, billed,
            start: starts.get("pilot-review-" + repairs), terminal: terminals.get("pilot-review-" + repairs) }) };
          const retain = (kind: string, value: unknown) => {
            const bytes = canonicalJson(value);
            const reference = { id: kind, digest: sha256(bytes) };
            writeFileSync(join(dir, "host", kind + ".json"), bytes, { flag: "wx", mode: 0o600 });
            return reference;
          };
          const pointer = JSON.parse(readFileSync(join(target, ".codex/runtime/latest-task.json"), "utf8"));
          const raw = readFileSync(join(target, ".codex/runtime", pointer.path));
          expect(sha256(raw)).toBe(publishedCandidate.receipt);
          recorded.plan.baseline.tree = git(source, "rev-parse", base + "^{tree}");
          const closure = projectLocalRepairClosure({ scope: { plan: recorded.plan, unresolvedCriteria: ["retain-negative-and-replay"], writerFence: 1 },
            principal: "fixture-controller", task, currentOutcome: { candidate: publishedCandidate, refs: publishedCandidate.publication },
            saved: { ...recorded.issue, evidence: { id: "github-issue:" + issue, digest: sha256(body) } }, subject,
            retained: { ...retained, independent }, review: explicit, recommendation, disposition, retain, runtime: worker,
            receipt: JSON.parse(raw.toString("utf8")), tree: git(target, "rev-parse", subject.head + "^{tree}") });
          currentAmendment = closure.amendmentInput;
          return closure;
        }
        recorded.correction.history.count = repairs;
        const { checkpoint } = recorded.correction;
        const owner = receipts.at(-1)!.owner;
        recorded.plan.implementer = owner;
        checkpoint.receipt.owner = owner;
        checkpoint.context.receipt.receipt_owner = owner;
        checkpoint.context.receipt.directory = target;
        checkpoint.context.checkpoint.task_revision = subject.revision;
        checkpoint.context.receipt.issue_body_digest = sha256(body);
        checkpoint.context.checkpoint.workspace_receipt_ref = reference(checkpoint.context.receipt);
        Object.assign(checkpoint.context.current, checkpoint.context.checkpoint, { issue_body_digest: sha256(body) });
        currentAmendment = recorded.correction;
        return { disposition, reviewedAt: at(), hostReview: ref("host-reviewed-receipt"), savedReview: ref("reviewed-re-fetch"),
          contractAndSiblings: explicit ? { id: "reviewed-siblings", digest: digest(explicit.contractAndSiblings) } : ref("independent-sibling-closure"),
          gateFacts: explicit ? { id: "reviewed-gates", digest: digest(explicit.gates) } : ref("independently-closed-gates"),
          slotRelease: ref("reviewed-slot-release"), partialResolution: ref("resolved-independent-gaps"),
          amendmentInput: { ...recorded.correction, ciRepair: { criteria: ["Cover fixture sibling " + subject.run + " and replay."],
            additions: [], ci: { pr: 51, base, run: subject.run, attempt: subject.attempt, repositoryId: subject.repositoryId,
              workflowId: 20, failure: subject.observation, closure: evidence, companion: item.evidence.files["review-evidence.json"] } } } };
      },
      issueWriter: () => ({ principal: "fixture-controller", token: "fixture-issue-control", evidence: ref("serialized-issue-writer") }),
      snapshot({ stage, task, candidate, disposition, correction }: any) {
        return snapshot(task.revision + Number(stage === "repair"), candidate.head, correction ? {
          root: correction.proposal.root, sameRootRepairs: correction.proposal.count, failure: correction.proposal.ci.failure,
          closure: disposition.evidence,
        } : null);
      },
    };
    // Record only named authority boundaries, never their payloads, to keep
    // any upstream refusal visible in the bounded composed-test diagnostics.
    let firstRefusal: string | null = null;
    const verifiedBoundaries = new Set<string>();
    let actualHost: any = host;
    if (foreground) {
      const controlRoot = join(dir, "host");
      chmodSync(ledger.directory, 0o700);
      const writePin = (name: string, bytes: string | Buffer) => {
        const path = join(controlRoot, name);
        writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
        return pinExecFile(path);
      };
      const expiresAt = Date.now() + input.limits.wallMs + input.limits.cleanupMs + 30_000;
      const credentials = { observer: writePin("observer", "fixture-read"), publication: writePin("publisher", "fixture-credential"),
        issueWriter: writePin("issue-writer", "fixture-issue-control"), principal: "fixture-controller" };
      const credentialAuthorities = {
        observer: { principal: "fixture-observer", repositoryId: 99, credential: credentials.observer.digest, evidence: ref("observer-credential"),
          permissions: { metadata: "read", contents: "read", issues: "read", pull_requests: "read", actions: "read", checks: "read" } },
        publication: { principal: "fixture-publisher", repositoryId: 99, credential: credentials.publication.digest, evidence: ref("publication-credential"),
          permissions: { metadata: "read", contents: "write", pull_requests: "write" } },
        issueWriter: { principal: credentials.principal, repositoryId: 99, credential: credentials.issueWriter.digest, evidence: ref("issue-credential"),
          permissions: { metadata: "read", issues: "write" } },
      };
      const plan = structuredClone(original.plan);
      plan.issue.evidence = { id: "github-issue:" + issue, digest: task.body.digest };
      plan.implementer = worker.worker;
      plan.alignment.approval.created_at = new Date(Date.now() - 120_000).toISOString();
      plan.alignment.approval.expires_at = new Date(expiresAt).toISOString();
      plan.alignment.goal.approval = reference(plan.alignment.approval);
      plan.baseline.tree = git(source, "rev-parse", base + "^{tree}");
      plan.census.required_write_paths = [writer];
      plan.census.read_only_exclusions = [cold, late, reader];
      for (const row of [...plan.locations, ...plan.census.rows]) if (row.path !== writer) row.ownership = "read_only";
      const inputFile = writePin("pilot-input.json", canonicalJson(input, 1024 ** 2));
      const providerRole = (runtime: typeof worker | typeof reviewer, role: string, uid: number) => ({
        account: "fixture-" + role, uid, runtime, expiresAt,
        providerSession: { principal: sharedProvider ? "fixture-account" : "fixture-provider-" + role,
          provider: runtime.provider, authDigest: sha256("fixture-auth-" + role), evidence: ref("fixture-login-" + role),
          ...(sharedProvider && { role: runtime.principal, uid, sessionId: "fixture-session-" + role,
            configDigest: runtime.config.digest, loginMode: "chatgpt-file" }) },
      });
      const manifest = { schema: "GF_OFFLINE_FOREGROUND_FIXTURE_V1", expiresAt, node: pinExecFile(realpathSync(process.execPath)),
        roles: { controlRoot, implementation: providerRole(worker, "implementation", 501), review: providerRole(reviewer, "review", 502),
          ...(sharedProvider && { sharedProvider: { schema: "GF_SHARED_PROVIDER_USER_ASSERTION_V1", accountScope: "fixture-account",
            purpose: "nonfinancial-foreground-qualification", declaration: ref("fixture-pm-one-account-assertion") } }),
          activation: { reviewerKey: fixturePublicKey }, pilot: { inputDigest: inputFile.digest, observerDigest: credentials.observer.digest,
            publicationDigest: credentials.publication.digest, issueWriterDigest: credentials.issueWriter.digest } },
        input, inputFile, mediator: { admission: fixtureAdmission, admissionSignature: fixtureSignature, repositoryId: 99,
          remote, draftReceipt: join(controlRoot, "draft.json") }, credentials, credentialAuthorities,
        allocations: [0, 1].flatMap((ordinal) => ["implementation", "review"].map((role) => {
          const allocation = approvedAllocation(role, task.revision + ordinal, ordinal);
          return { role, ordinal, allocation, approval: ref("allocation-" + allocation.reservation.id) };
        })), taskPlan: snapshot(1, base).issues[0]!.plan,
        scope: { plan, unresolvedCriteria: ["retain-negative-and-replay"], writerFence: 1 },
        attestations: { human_approval: [sha256(canonicalJson(plan.alignment.approval))] }, goalBodyDigest: sha256("Fixture goal") };
      const manifestBytes = canonicalJson(manifest, 1024 ** 2);
      const record = writePin("foreground.json", manifestBytes);
      const signature = writePin("foreground.sig", sign("sha256", Buffer.from(manifestBytes), fixtureSigningKey!));
      const deniedSession = () => openOfflineFixtureBilling({ root, cli: worker.cli, ledgerDirectory: ledger.directory });
      const foreignSignature = writePin("foreign-foreground.sig", sign("sha256", Buffer.from(manifestBytes),
        generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey));
      expect(() => readLocalForegroundManifest({ record, signature: foreignSignature, reviewerKey: fixturePublicKey }, deniedSession()))
        .toThrow("LOCAL_ACTIVATION_SIGNATURE");
      if (sharedProvider) {
        const { roles } = manifest;
        const changedReview = (providerSession: object) => ({ ...manifest, roles: { ...roles,
          review: { ...roles.review, providerSession: { ...roles.review.providerSession, ...providerSession } } } });
        const changedRuntime = (name: string, change: object) => {
          const runtime = { ...reviewer, ...change };
          const alteredInput = { ...input, runtimes: { ...input.runtimes, review: runtime } };
          const pin = writePin(name + "-input.json", canonicalJson(alteredInput, 1024 ** 2));
          return { ...manifest, input: alteredInput, inputFile: pin, roles: { ...roles,
            pilot: { ...roles.pilot, inputDigest: pin.digest }, review: { ...roles.review, runtime } } };
        };
        for (const [name, altered, reason] of [
          ["unasserted-sharing", { ...manifest, roles: Object.fromEntries(Object.entries(roles).filter(([key]) => key !== "sharedProvider")) }, "LOCAL_PROVIDER_SESSION_UNVERIFIED"],
          ["other-provider-account", changedReview({ principal: "different-account" }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["same-auth-pin", changedReview({ authDigest: roles.implementation.providerSession.authDigest }), "LOCAL_PROVIDER_SESSION_UNVERIFIED"],
          ["same-login-session", changedReview({ sessionId: roles.implementation.providerSession.sessionId }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["same-login-witness", changedReview({ evidence: roles.implementation.providerSession.evidence }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["same-home", changedRuntime("same-home", { home: worker.home }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["same-codex-home", changedRuntime("same-codex-home", { codexHome: worker.codexHome }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["self-review", changedRuntime("self-review", { principal: worker.principal }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["swapped-login-role", changedReview({ role: worker.principal, uid: roles.implementation.uid }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["wrong-login-config", changedReview({ configDigest: "0".repeat(64) }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
          ["wrong-login-mode", changedReview({ loginMode: "api-key" }), "LOCAL_SHARED_PROVIDER_UNVERIFIED"],
        ] as const) {
          const bytes = canonicalJson(altered, 1024 ** 2);
          const modified = writePin(name + ".json", bytes);
          const signed = writePin(name + ".sig", sign("sha256", Buffer.from(bytes), fixtureSigningKey!));
          expect(() => readLocalForegroundManifest({ record: modified, signature: signed, reviewerKey: fixturePublicKey }, deniedSession())).toThrow(reason);
        }
        const mismatchedPool = structuredClone(manifest);
        mismatchedPool.allocations[1]!.allocation.reservation.limits.account_scope = "other-account";
        const bytes = canonicalJson(mismatchedPool, 1024 ** 2);
        const modified = writePin("split-pool.json", bytes);
        const signed = writePin("split-pool.sig", sign("sha256", Buffer.from(bytes), fixtureSigningKey!));
        const splitPool = readLocalForegroundManifest({ record: modified, signature: signed, reviewerKey: fixturePublicKey }, deniedSession());
        await expect(openLocalForegroundHost(splitPool, operatorStop.signal, { prepareTurn() {}, publication() {} }))
          .rejects.toThrow("LOCAL_SHARED_PROVIDER_POOL_UNVERIFIED");
      }
      for (const [name, altered, reason] of [
        ["same-role", { ...manifest, roles: { ...manifest.roles, review: { ...manifest.roles.review, uid: manifest.roles.implementation.uid } } }, "LOCAL_ACTIVATION_UNVERIFIED"],
        ["expired", { ...manifest, expiresAt: Date.now() - 1 }, "LOCAL_ACTIVATION_UNVERIFIED"],
        ["substituted-node", { ...manifest, node: worker.cli }, "LOCAL_HOST_RUNTIME_UNVERIFIED"],
        ["stale-node-digest", { ...manifest, node: { ...manifest.node, digest: "0".repeat(64) } }, "HOST_FILE_PIN"],
        ["wrong-plan-risk", { ...manifest, taskPlan: { ...manifest.taskPlan, risk: "simple" } }, "LOCAL_SCOPE_AUTHORITY_UNVERIFIED"],
        ["wrong-credential", { ...manifest, credentialAuthorities: { ...credentialAuthorities,
          observer: { ...credentialAuthorities.observer, principal: worker.worker } } }, "LOCAL_CREDENTIAL_AUTHORITY_UNVERIFIED"],
      ] as const) {
        const bytes = canonicalJson(altered, 1024 ** 2);
        const modified = writePin(name + ".json", bytes);
        const signed = writePin(name + ".sig", sign("sha256", Buffer.from(bytes), fixtureSigningKey!));
        expect(() => readLocalForegroundManifest({ record: modified, signature: signed, reviewerKey: fixturePublicKey }, deniedSession())).toThrow(reason);
      }
      const wrongAllocation = structuredClone(manifest);
      wrongAllocation.allocations[0]!.allocation.reservation.risk = "standard";
      const wrongAllocationBytes = canonicalJson(wrongAllocation, 1024 ** 2);
      const wrongAllocationRecord = writePin("wrong-allocation-risk.json", wrongAllocationBytes);
      const wrongAllocationSignature = writePin("wrong-allocation-risk.sig", sign("sha256", Buffer.from(wrongAllocationBytes), fixtureSigningKey!));
      const wrongAllocationAuthority = readLocalForegroundManifest({ record: wrongAllocationRecord,
        signature: wrongAllocationSignature, reviewerKey: fixturePublicKey }, deniedSession());
      await expect(openLocalForegroundHost(wrongAllocationAuthority, operatorStop.signal, {
        prepareTurn() { throw new Error("Unexpected fixture turn"); }, publication() { throw new Error("Unexpected fixture publication"); },
      })).rejects.toThrow("LOCAL_ALLOCATION_UNVERIFIED");
      expect(existsSync(join(target, ".codex/runtime/latest-task.json"))).toBe(false);
      expect(existsSync(join(root, "effects"))).toBe(false);
      const authority = readLocalForegroundManifest({ record, signature, reviewerKey: fixturePublicKey }, host.offlineBilling);
      expect(localForegroundInput(authority)).toEqual(input);
      const foregroundHost = await openLocalForegroundHost(authority, operatorStop.signal, {
        prepareTurn({ role, subject, repairs, repair }: any) {
          foregroundRepair = repair;
          host.allocation({ role, subject, repairs });
        },
        publication({ checkpoint }: any) {
          const pointer = JSON.parse(readFileSync(join(target, ".codex/runtime/latest-task.json"), "utf8"));
          const closed = JSON.parse(readFileSync(join(target, ".codex/runtime", pointer.path), "utf8"));
          mediatedStarts.push(closed.SESSION_ID);
          host.checkpoint({ observation: { head: checkpoint.head, receipt: { digest: checkpoint.receipt, owner: closed.SESSION_ID } } });
          host.publication({ checkpoint });
        },
      });
      const launch = readdirSync(controlRoot).find((name) => name.startsWith("foreground-launch-"));
      expect(launch).toBeDefined();
      const launchRecord = JSON.parse(readFileSync(join(controlRoot, launch!), "utf8"));
      expect(launchRecord).toMatchObject({ schema: "GF_OFFLINE_FOREGROUND_EVIDENCE_V1", kind: "launch",
        value: { fixture: true, node: { ...manifest.node, uid: expect.any(Number), gid: expect.any(Number),
          mode: expect.any(Number), nlink: expect.any(Number), size: expect.any(Number), dev: expect.any(Number),
          ino: expect.any(Number), nativeIdentity: expect.any(Boolean) } } });
      if (sharedProvider) expect(launchRecord.value.sharedProvider).toEqual(manifest.roles.sharedProvider);
      if (scenario === "foreground-red-green" && !launchRecord.value.node.nativeIdentity) {
        // The earlier CI report had only HOST_FILE_IDENTITY. Record the actual
        // descriptor metadata on the runner, without logging any secret bytes.
        console.info("Offline foreground Node identity", { ...launchRecord.value.node, processUid: process.getuid?.() });
      }
      expect(isLocalRoleSession(foregroundHost.localRoles)).toBe(false);
      expect(() => foregroundHost.nativeMediator({})).toThrow();
      await expect(openLocalForegroundHost(authority, operatorStop.signal, { prepareTurn() {}, publication() {} }))
        .rejects.toThrow("LOCAL_OFFLINE_FIXTURE_UNVERIFIED");
      actualHost = { ...foregroundHost };
    }
    const verifyBoundary = actualHost.verify.bind(actualHost);
    if (mediated) actualHost.verify = (boundary: string, binding: unknown) => {
      try {
        const verified = verifyBoundary(boundary, binding);
        if (verified) verifiedBoundaries.add(boundary);
        else firstRefusal ??= boundary;
        return verified;
      } catch (error) {
        firstRefusal ??= boundary;
        throw error;
      }
    };
    const outcome = await runSupervisedPilot(input, actualHost, operatorStop.signal, {
      async fetcher(address: string, init: RequestInit) {
        const publication = publications.at(-1);
        if (publication && stopBeforePublicationRead) throw new Error("Fixture received a read after exhausting its budget");
        const result = await publication;
        if (result?.status === "rejected") throw result.reason;
        return fetcher(address, init);
      },
    });
    if (foreground) {
      await actualHost.close(AbortSignal.timeout(input.limits.cleanupMs));
      const result = actualHost.recordResult(outcome, "verified");
      const bytes = readFileSync(join(dir, "host", result.id + ".json"));
      expect(sha256(bytes)).toBe(result.digest);
      expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ schema: "GF_OFFLINE_FOREGROUND_EVIDENCE_V1",
        kind: "result", value: { workerStarts: workers, reviewerStarts: reviewers, verifiedTerminals: workers + reviewers, cleanup: "verified" } });
      const reviewed = readdirSync(join(dir, "host")).filter((name) => name.startsWith("local-independent-review-"));
      expect(reviewed).toHaveLength(reviewers);
      for (const file of reviewed) {
        const record = readFileSync(join(dir, "host", file));
        expect(file.endsWith(sha256(record) + ".json")).toBe(true);
        expect(JSON.parse(record.toString("utf8"))).toMatchObject({ schema: "GF_OFFLINE_REVIEW_DISPOSITION_V1",
          principal: reviewer.principal, processes: { roleRunner: { fixture: true, role: "review" }, roleChild: { fixture: true, role: "review" } },
          terminal: { outcome: "completed" } });
      }
      if (exerciseWait) {
        const records = (kind: string) => readdirSync(join(dir, "host"))
          .filter((name) => name.startsWith(`foreground-${kind}-`))
          .map((name) => JSON.parse(readFileSync(join(dir, "host", name), "utf8")).value);
        const observations = records("ci").sort((a, b) => a.observation.run_id - b.observation.run_id);
        expect(observations).toMatchObject(receipts.map(({ head }, ordinal) => ({
          observation: { pr: 51, head, base, run_id: 25 + ordinal, attempt: 1,
            classification: ordinal === 0 ? "REVIEW_FAILURE" : "CI_REVIEW_CANDIDATE" }, publisher: 89 + ordinal,
        })));
        const retained = records("review-evidence").sort((a, b) => a.subject.run - b.subject.run);
        expect(retained).toHaveLength(2);
        for (const [ordinal, evidence] of retained.entries()) {
          expect(evidence.subject).toMatchObject({ issue, pr: 51, branch, base, head: receipts[ordinal]!.head,
            run: 25 + ordinal, attempt: 1, observation: { digest: validateObservation(observations[ordinal].observation) } });
          expect(evidence.publisher).toMatchObject({ id: 89 + ordinal, event: "workflow_run" });
          expect(sha256(evidence.companionBytes)).toBe(evidence.references.companion.digest);
        }
        expect(ordinaryWaits).toEqual(new Set([1, 2]));
        expect(publisherWaits).toEqual(new Set([1, 2]));
        expect(outcome).toMatchObject({ status: "PM_MERGE_HANDOFF", repairs: 1, costs: { ciPolls: 4, callbackPolls: 4 },
          candidate: { pr: 51, head: receipts[1]!.head, receipt: receipts[1]!.digest },
          ordinary: { run: 26, attempt: 1, classification: "CI_REVIEW_CANDIDATE" }, billing: "PENDING" });
        expect(outcome.costs.requests).toBeLessThanOrEqual(input.limits.requests);
        expect(outcome.costs.bytes).toBeLessThanOrEqual(input.limits.bytes);
        expect(allocations).toEqual(["pilot-implementation-0", "pilot-review-0", "pilot-implementation-1", "pilot-review-1"]);
        expect(new Set(receipts.map(({ owner }) => owner)).size).toBe(2);
      }
    }
    const protocolResults = mediatedStarts.map((session) => {
      const path = join(dir, "host", "drained-" + session + ".json");
      if (!existsSync(path)) return { session, cleanup: "unverified" };
      const { status, reason, terminal, cleanup } = JSON.parse(readFileSync(path, "utf8"));
      return { session, status, reason, terminal, cleanup };
    });
    const diagnostic = JSON.stringify({ phase: outcome.phase, reason: outcome.reason, lastTurn: outcome.lastTurn,
      firstRefusal, lastBoundary: [...verifiedBoundaries].at(-1), protocolResults });
    expect(outcome.status, diagnostic).toBe(status);
    if (scenario === "exhausted") expect(outcome.reason).toBe("CUMULATIVE_REPAIRS_EXHAUSTED");
    if (scenario.endsWith("lost-ack")) {
      expect(amendments, diagnostic).toHaveLength(1);
      expect(outcome).toMatchObject({ reason: "ISSUE_WRITE_ACK_UNKNOWN",
        issueSave: { status: "EXACT_SAVED_BODY_OBSERVED", issue, proposedBody: sha256(amendments[0]!),
          body: { id: "github-issue:" + issue, digest: sha256(amendments[0]!) } } });
    }
    if (scenario === "cancelled") expect(outcome.reason).toBe("OPERATOR_STOP");
    if (scenario === "mediated-scope-denial") expect(outcome.reason, diagnostic).toBe("REPAIR_PATH_REVIEW_REQUIRED");
    if (scenario === "foreground-scope-denial") expect(outcome.reason, diagnostic).toBe("INDEPENDENT_REPAIR_REVIEW_REQUIRED");
    if (scenario.endsWith("budget-denial")) {
      expect(outcome.reason, diagnostic).toBe("PILOT_LINEAGE_CAPACITY_REQUIRED");
      expect(firstRefusal).toBeNull();
      expect(verifiedBoundaries.has("resource_pilot_lineage_plan")).toBe(true);
      expect(verifiedBoundaries.has("verified_resource_profile")).toBe(true);
      expect(allocations).toHaveLength(0);
      expect(existsSync(join(root, "effects"))).toBe(false);
      expect(f.ledger.summary().pools[0]).toMatchObject({ active: 0, unsettled_terminal: 0 });
      return;
    }
    if (scenario === "mediated-signer-denial") {
      expect(outcome).toMatchObject({ status: "HELD", reason: "PILOT_ACTIVATION_REQUIRED", phase: "ADMISSION" });
      expect(firstRefusal).toBe("supervised_pilot_activation");
      expect(existsSync(join(target, writer))).toBe(false);
      expect(existsSync(join(target, ".codex/runtime/latest-task.json"))).toBe(false);
      expect(receipts).toHaveLength(0);
      expect(amendments).toHaveLength(0);
      expect(allocations).toHaveLength(0);
      expect(existsSync(join(root, "effects"))).toBe(false);
      expect(f.ledger.lookup.bind(f.ledger, "pilot-implementation-0")).toThrow("UNKNOWN_RESERVATION");
      expect(f.ledger.summary().pools[0]).toMatchObject({ active: 0, unsettled_terminal: 0, lifetime_liability: 0 });
      return;
    }
    if (stopBeforePublicationRead) {
      expect(outcome).toMatchObject({ phase: "ORDINARY_CI", costs: { requests: 3 } });
      expect(publications).toHaveLength(1);
      expect(sourceEvidence).toBeUndefined();
    }
    expect(receipts).toHaveLength(workers);
    expect(downloads).toHaveLength(scenario === "wrong-role" ? 0 : reviewers);
    expect(amendments).toHaveLength(writes);
    if (scenario.endsWith("-enforcement")) {
      expect(outcome).toMatchObject({ reason: "WRITER_ADMISSION_ENFORCEMENT_UNAVAILABLE" });
      expect(existsSync(join(root, "effects"))).toBe(false);
      expect(f.ledger.summary().pools.every((pool: { active: number }) => pool.active === 0)).toBe(true);
      return;
    }
    expect(readFileSync(join(root, "effects"), "utf8").trim().split("\n")).toHaveLength(workers + reviewers);
    for (const id of allocations) expect(f.ledger.lookup(id)).toMatchObject({ billed: mediated ? null : 4, status: "terminal" });
    if (mediated) {
      if (status === "PM_MERGE_HANDOFF") {
        expect(outcome.billing).toBe("PENDING");
        expect(firstRefusal, diagnostic).toBeNull();
        for (const boundary of ["supervised_exec_prepare_only", "supervised_exec_worker_checkpoint",
          "supervised_pilot_publication", "review_dispatch_association", "supervised_exec_current_review_item",
          "supervised_pilot_independent_review_closure", "closed_turn_ci_repair_review", "supervised_pilot_serialized_issue_writer",
          "snapshot_ci_restart_failure_closure", "supervised_exec_restart", "resource_terminal_ack"]) {
          expect(verifiedBoundaries.has(boundary), boundary).toBe(true);
        }
        expect(protocolResults).toMatchObject([0, 1].map((ordinal) => ({ session: `fixture-thread-${ordinal}`,
          status: "OFFLINE_CHECKPOINT", terminal: "completed", cleanup: "verified" })));
      }
      expect(f.ledger.summary().pools[0]).toMatchObject({ active: 0, unsettled_terminal: workers + reviewers });
    }
    expect(new Set(receipts.map(({ head }) => head)).size).toBe(workers);
    expect(JSON.stringify(outcome)).not.toMatch(/companionBytes|fixture-issue-control/);
  } finally {
    if (scenario === "rejected-publication") {
      await expect(teardown()).rejects.toMatchObject({ errors: [publicationFailure] });
      expect(existsSync(root)).toBe(false);
    } else {
      await teardown();
    }
  }
}, 85_000);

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
      'new URL("./private/release.ts", import.meta.url); require("./archive.js");\nexport * from "./barrel.js";\n' +
      'import(name); import("./untracked.js"); import("./ignored.js"); import "./link.js"; import "external";');
    write("src/model/barrel.ts", 'export type { Spec as Report } from "./producer.js"; export * from "./producer.js";');
    write(cold, "export const archive = 0;");
    write(late, 'import { producer } from "../producer.js";');
    write("Project Notes/Project Plan.md", "Not a module.");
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
    expect(result.graph.descendants("Project Notes")).toEqual(["Project Notes/Project Plan.md"]);
    expect(result.graph.path("Project Notes/Project Plan.md")).toMatchObject({ regular: true, addressable: false });
    expect(result.graph.edgesAt("Project Notes/Project Plan.md", "forward")).toEqual([]);
    expect(() => queryScope(result, { ...pinned, roots: [{ path: "Project Notes/Project Plan.md", kind: "entry" }],
      direction: "forward" })).toThrow("DISCOVERY_QUERY_INPUT");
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

it.each([
  ["Src/model/a.md", "src/model/b.md"],
  ["src/Pinned.md", "src/pinned.md/note.md"],
  ["src/model/a.md", "src/model/b\tunsafe.md"],
  ["src/model/a.md", "Config Folder/tsconfig.next.json"],
])("refuses unsafe or aliased raw Git inventory names (%s, %s)", async (first, second) => {
  await synthetic(async (directory, write) => {
    write(first, "ordinary");
    git(directory, "add", ".");
    git(directory, "update-index", "--add", "--cacheinfo", `100644,${git(directory, "rev-parse", `:${first}`)},${second}`);
    git(directory, "commit", "-qm", "unsafe inventory");
    expect(await createScopeDiscovery()(pin(directory), indexAuthority))
      .toMatchObject({ status: "HELD", reason: "DISCOVERY_UNSAFE_TREE_PATH" });
  });
});

it("allocates bounded direct evidence across roots in both directions before cycles and repeated symbols", async () => {
  await synthetic(async (directory, write) => {
    const [high, lowB, lowC, zero] = ["a-root.ts", "b-root.ts", "c-root.ts", "d-zero.ts"];
    const [first, second, neighborB, neighborC] = ["a-first.ts", "a-later.ts", "b-neighbor.ts", "c-neighbor.ts"];
    const roots = [high, lowB, lowC, zero].map((path) => ({ path, kind: "entry" }));
    const imports = (path: string, count = 1) => Array.from({ length: count }, (_, i) =>
      `import { item as item${i} } from "./${path.replace(/\.ts$/, ".js")}";\n`).join("");
    const exported = "export const item = 0;";
    const highSource = imports(first, 9) + 'import "./a-later.js";\n' + exported;
    const firstSource = imports(high, 9) + exported;
    write(high, highSource);
    write(first, firstSource);
    write(second, imports(high) + exported);
    write(lowB, imports(neighborB) + exported);
    write(neighborB, imports(lowB) + exported);
    write(lowC, imports(neighborC) + exported);
    write(neighborC, imports(lowC) + exported);
    write(zero, exported);
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "bounded dependency witness");
    const discover = createScopeDiscovery();
    const pinned = pin(directory);
    const indexed = await discover(pinned, indexAuthority);
    expect(indexed.status).toBe("INDEXED");
    const direct = [[high, first], [lowB, neighborB], [lowC, neighborC], [high, second]];
    const omission = (pathIndex: number, edgeLimit: number, pathLimit = 0, oversized = 0) =>
      ({ pathIndex, edgeLimit, pathLimit, oversized });
    for (const direction of ["forward", "reverse"]) {
      const pairs = direct.map(([from, to]) => direction === "forward" ? [from, to] : [to, from]);
      const query = { ...pinned, direction, roots, maxEdges: 4, maxPaths: 8 };
      const report = queryScope(indexed, query);
      expect(report).toMatchObject({ status: "PARTIAL", gaps: ["query_limit"],
        paths: [high, lowB, lowC, zero, first, neighborB, neighborC, second],
        omitted: [omission(0, 8), omission(4, 9), omission(5, 1), omission(6, 1), omission(7, 1)] });
      expect(report.edges.map(({ from, to }: Edge) => [from, to])).toEqual(pairs);
      for (const edge of report.edges as Edge[]) {
        expect(indexed.graph.edgesAt(direction === "forward" ? edge.from : edge.to, direction)).toContainEqual(edge);
      }
      for (const reordered of [[roots[3], roots[2], roots[0], roots[1]], [...roots].reverse()]) {
        expect(queryScope(indexed, { ...query, roots: reordered })).toEqual(report);
      }
      const duplicate = { path: high, kind: "dispatch" };
      expect(queryScope(indexed, { ...query, roots: [duplicate, ...roots] })).toEqual({
        ...report, roots: [duplicate, ...roots],
      });
      expect(queryScope(indexed, { ...query, maxEdges: 2 })).toMatchObject({ status: "PARTIAL", gaps: ["query_limit"],
        paths: [high, lowB, lowC, zero, first, neighborB], edges: report.edges.slice(0, 2),
        omitted: [omission(0, 9), omission(2, 1), omission(4, 9), omission(5, 1)] });
      const pathLimited = queryScope(indexed, { ...query, maxPaths: 5, maxEdges: 256 });
      expect(pathLimited).toMatchObject({ status: "PARTIAL", gaps: ["query_limit"], paths: [high, lowB, lowC, zero, first],
        omitted: [omission(0, 0, 1), omission(1, 0, 1), omission(2, 0, 1)] });
      expect(pathLimited.edges).toHaveLength(18);
      const focus = queryScope(indexed, { ...query, roots: [roots[0]], maxEdges: 256 });
      expect(focus).toMatchObject({ status: "INDEXED", paths: [high, first, second], gaps: [], omitted: [] });
      expect(focus.edges).toHaveLength(20);
      expect(focus.edges).toEqual(expect.arrayContaining([high, first, second].flatMap((path) => indexed.graph.edgesAt(path, direction))));
      expect(queryScope(indexed, { ...query, roots: [roots[1]], maxPaths: 2, maxEdges: 2 }))
        .toMatchObject({ status: "INDEXED", paths: [lowB, neighborB], gaps: [], omitted: [] });
      expect(queryScope(indexed, { ...query, roots: [roots[3]], maxPaths: 1, maxEdges: 1 }))
        .toMatchObject({ status: "INDEXED", paths: [zero], edges: [], gaps: [], omitted: [] });
    }

    const long = "x".repeat(241);
    const oversized = "a-oversized.ts";
    write(high, `import "${long}";\nimport { ${long} } from "./a-first.js";\n` +
      `import { ${long} as other } from "./a-oversized.js";\n` + highSource);
    write(first, `import { ${long} } from "./a-root.js";\n` + firstSource);
    write(oversized, `import { ${long} } from "./a-root.js";\n${exported}`);
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "oversized edge evidence");
    const next = pin(directory);
    const widened = await discover(next, indexAuthority);
    for (const direction of ["forward", "reverse"]) {
      const oversizedCount = direction === "forward" ? 3 : 2;
      const report = queryScope(widened, { ...next, direction, roots, maxEdges: 4, maxPaths: 8 });
      expect(report).toMatchObject({ status: "PARTIAL", gaps: ["external_or_alias", "query_limit"],
        paths: [high, lowB, lowC, zero, first, neighborB, neighborC, second] });
      expect(report.edges.map(({ from, to }: Edge) => [from, to]))
        .toEqual(direct.map(([from, to]) => direction === "forward" ? [from, to] : [to, from]));
      expect(report.omitted[0]).toEqual(omission(0, 8, 0, oversizedCount));
      expect(widened.graph.edgesAt(high, direction)).toContainEqual(expect.objectContaining({ symbols: [long],
        ...(direction === "forward" ? { to: oversized } : { from: oversized }) }));
      const focused = queryScope(widened, { ...next, direction, roots: [{ path: oversized, kind: "entry" }] });
      expect(focused).toMatchObject({ status: "PARTIAL", gaps: ["external_or_alias", "query_limit"],
        paths: [oversized], edges: [], omitted: [omission(0, 0, 0, 1)] });
    }
    expect(widened.graph.edgesAt(high, "forward")).toContainEqual(expect.objectContaining({ specifier: long }));
  });
});

it("finds the actual monthly, replay, independent reference and worker/test routes from tracked syntax", async () => {
  const pinned = pin(checkout);
  const result = await createScopeDiscovery()(pinned, indexAuthority);
  expect(["INDEXED", "PARTIAL"], `Repository discovery returned ${result.status}: ${result.reason ?? "no reason"}`).toContain(result.status);
  const { graph } = result;
  expect(graph, `Missing graph for ${pinned.tree}: ${result.reason ?? result.status}`).toBeDefined();
  expect(graph.descendants("JG Sandbox")).toContain("JG Sandbox/README.md");
  expect(graph.path("JG Sandbox/README.md")).toMatchObject({ regular: true, addressable: false });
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
  const reverse = queryScope(result, { ...pinned, direction: "reverse", maxEdges: 256, maxPaths: 256,
    roots: [execution, month, worker, "src/simulation/r3/referenceVerticalSlice2.ts"].map((path) => ({ path, kind: "entry" })) });
  expect(reverse.paths).toEqual(expect.arrayContaining([projection, mortgage, replay, "ui/forecast/execute.ts",
    "ui/forecast/useInteractiveForecast.ts", "test/u1MonthlyMoney.test.ts", "src/simulation/r3/referenceHouseholdExecution.ts"]));
  expect(reverse.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ from: "ui/forecast/useInteractiveForecast.ts", to: worker, kind: "url" }),
    expect.objectContaining({ from: "src/simulation/r3/referenceHouseholdExecution.ts", to: "src/simulation/r3/referenceVerticalSlice2.ts" }),
  ]));
  expect(reverse.edges.length).toBeLessThanOrEqual(256);
}, 60_000);

const technical = Object.fromEntries(["source_owner", "observable_contract", "resource_order", "verification", "replay", "negative_guarantees"]
  .map((item) => [item, "preserved"]));
const controlled = Object.fromEntries((decisionInvariants as string[]).map((item) => [item, "preserved"]));
const stages = ["producer", "configured_set_run_clocks", "freshness_cost", "evaluator_writer", "journal_claim_rollback", "archive_replay",
  "compiler_reference_application_worker_release"];
const goalDecision = { id: "source-policy", domain: "financial", digest: digest("settled-designated-publisher") };
const envelope = (schema: string) => ({ schema, repository, id: schema.toLowerCase(), revision: 1, created_at: created,
  producer: { actor: "qa", role: "reviewer", session: "independent-review" }, references: [] });

function materials(sha = base, analyzed = head, openGate = true) {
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
    current: { ...context, issue_body_digest: current.body, open_gates: openGate ? [gate] : [], required_artifacts: context.artifacts },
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
    amendmentReview: ref("level-one-review"), gateDispositions: openGate ? [{ gate, status: "retain", evidence: ref("gate-review") }] : [] };
  return { plan, issue, current, decision, worker, reviewer, correction };
}

function authority(denied = new Set<string>(), revision = base) {
  const verify = (boundary: string) => !denied.has(boundary);
  const parseSaved = mergedV3Parser({ source: readFileSync(policyPath, "utf8"), revision, python: "/usr/bin/python3" });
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
    const limited = { ...input.queries[0], maxEdges: 1 };
    const report = queryScope(indexed, { ...pinned, ...limited });
    expect(report).toMatchObject({ paths: [writer, reader], omitted: [{ pathIndex: 0, edgeLimit: 1 }] });
    const partialPlan = { ...input, queries: [limited] };
    expect(planScope(partialPlan, ports, indexed)).toMatchObject({ status: "REVIEWED_ADVISORY", authority: "NOT_AUTHORIZATION",
      discovery: { status: "PARTIAL", gaps: ["query_limit"], manual: proposed.manual, report: digest([report]) } });
    expect(planScope(partialPlan, authority(new Set(["advisory_scope_materials"])), indexed)).toMatchObject({ status: "HELD" });
    expect(planScope({ ...input, subtrees: [{ pattern: "src/model/private/**", owner, resource: "source-ledger", members: [writer], evidence: ref("wrong-module") }] },
      ports, indexed)).toMatchObject({ status: "HELD", reason: "SCOPE_SUBTREE_NOT_SINGLE_OWNER" });
    const grant = { ...input, queries: [{ roots: [{ path: late, kind: "entry" }], direction: "forward" }],
      subtrees: [{ pattern: "src/model/private/**", owner, resource: "source-ledger",
      members: [late], evidence: ref("single-owner-module") }] };
    expect(planScope(grant, ports, indexed)).toMatchObject({ status: "REVIEWED_ADVISORY", paths: expect.arrayContaining(["src/model/private/**"]) });
    write("src/model/private/Reviewer Notes.md", "Inventory-only descendant");
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "add inventory-only descendant");
    const next = pin(directory);
    const discovered = await createScopeDiscovery()(next, indexAuthority);
    expect(discovered.graph.descendants("src/model/private")).toEqual(["src/model/private/Reviewer Notes.md", late]);
    expect(planScope({ ...grant, current: { ...grant.current, head: next.commit },
      candidate: { commit: next.commit, tree: next.tree, evidence: ref("next-pin") } },
      ports, discovered)).toMatchObject({ status: "HELD", reason: "SCOPE_SUBTREE_NOT_SINGLE_OWNER" });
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
  expect(proposeAmendment(f.correction, { ...ports, parseSaved: refusingParser })).toMatchObject({
    status: "HELD", reason: "PINNED_PARSER_DISAGREEMENT", parserDiagnostic: "PARSER_DISAGREEMENT",
  });
  expect(proposeAmendment(f.correction, authority(new Set(["closed_turn_level_one_review"])))).toMatchObject({ status: "HELD" });
  const contradiction = { ...f.reviewer, detail: { ...f.reviewer.detail, finding: "contradiction", paths: [writer] } };
  const inGrant = { ...f.plan, census: f.correction.previous.census, locations: f.plan.locations.slice(0, 1),
    routes: f.plan.routes.slice(0, 1), requiredCases: ["primary"] };
  expect(proposeAmendment({ ...f.correction, plan: inGrant, decision: { ...f.decision, records: [f.worker, contradiction] } }, ports))
    .toMatchObject({ status: "REVIEWER_RESOLVE", reason: "REVIEW_BINDING_CONTRACT", finding: "CONTRADICTION" });
});

function reviewedCorrection(openGate = false, repair: unknown = null, options?: {
  f: ReturnType<typeof materials>;
  ciRepair: { ci: unknown; criteria: string[]; additions: string[] };
  at: number;
}) {
  const f = options?.f ?? materials(base, head, openGate);
  const basePin = f.plan.baseline.commit;
  const actual = authority(new Set(), basePin);
  const parsedBodies = new Map<string, ReturnType<typeof actual.parseSaved>>();
  const ports = { ...actual, parseSaved(issue: { body: string }) {
    if (!parsedBodies.has(issue.body)) parsedBodies.set(issue.body, actual.parseSaved(issue));
    return structuredClone(parsedBodies.get(issue.body)!);
  } };
  const { checkpoint } = f.correction;
  if (!options) {
    expect(planScope(f.plan, ports)).toMatchObject({ status: "REVIEWED_ADVISORY" });
    expect(routeDecision({ ...f.decision, issue: f.issue, current: f.current }, ports))
      .toMatchObject({ status: "REVIEWER_RESOLVE", reason: "MISSING_PATH" });
  }
  const proposal = proposeAmendment({ ...f.correction, ...(options ? { ciRepair: options.ciRepair } : {}) }, ports);
  const saved = JSON.parse(JSON.stringify({ ...f.issue, body: materializeAmendment(f.issue.body, proposal), evidence: ref("saved-refetch") }));
  const { issueBodyDigest, allowedPaths } = ports.parseSaved(saved);
  expect(issueBodyDigest).toBe(proposal.desired);
  const revision = f.current.revision + 1;
  const identity = { ...f.current, revision, body: issueBodyDigest };
  const savedReview = ref("saved-level-one-review");
  const at = options?.at ?? Date.parse(now);
  const subject = { issue: saved, revision, goal: f.current.goal, at, routes: [], pr: null as unknown,
    branchRef: { branch, base: basePin, candidate: f.current.head, evidence: ref("refs") }, checkpoint,
    correction: { originalIssue: f.issue, proposal, savedReview },
    plan: { risk: "cross-cutting", required: true, coherent: true, independent: true, priority: 0, queuedAt: Date.parse(created),
      approved: { goal: f.current.goal.issue, revision: f.current.goal.revision, control: f.current.goal.control,
        decision: ref("decision"), plan: ref("plan"), decisions: [{ id: goalDecision.id, digest: goalDecision.digest }] },
      steps: [ref("step")], gates: checkpoint.context.current.open_gates, scopeEvidence: ref("scope"), resources: ["source-ledger"],
      requiredPaths: allowedPaths, dependencies: [], acceptance: null, repair, evidence: ref("task-plan") } };
  const { id, authority: _authority, status: _status, next: _next, ...binding } = proposal;
  const amendment = { id, digest: digest(binding) };
  const savedBinding = { identity, savedIssue: saved.evidence, amendment, checkpoint: reference(checkpoint.context.checkpoint),
    lineage: checkpoint.context.checkpoint.lineage_id, workspace: checkpoint.context.checkpoint.workspace_receipt_ref,
    receipt: checkpoint.receipt, published: checkpoint.published, repair, savedReview };
  const checks = new Map([[options ? "closed_turn_ci_repair_review" : "closed_turn_level_one_review", digest(binding)],
    ["snapshot_saved_level_one_correction", digest(savedBinding)]]);
  const verified = { ...ports, verify(boundary: string, observed: unknown) {
    return checks.has(boundary) ? checks.get(boundary) === digest(observed) : ports.verify(boundary);
  } };
  const input = { now: at, main: { sha: basePin, evidence: ref("main") }, issues: [subject], observations: [] as unknown[],
    reviews: [] as unknown[], retained: [], previous: null, usage: null,
    capacity: { at, readers: 0, writers: [], outcomes: [] as unknown[], evidence: ref("independently-released-slot") } };
  const link = { amendment, original: { revision: f.current.revision, body: f.current.body }, workspace: savedBinding.workspace,
    receipt: checkpoint.receipt.evidence, evidence: savedReview };
  return { input, subject, verified, checkpoint, identity, link, checks };
}

it("reconciles an exact saved scope correction with the original stopped no-PR WIP", () => {
  const { input, subject, verified, checkpoint, identity, link } = reviewedCorrection();
  const before = structuredClone(checkpoint);
  const result = buildSnapshot(input, verified);
  expect(result).toMatchObject({ action: "prepare", next: { issue: identity.issue, current: { revision: identity.revision, body: identity.body },
    checkpoint: reference(checkpoint.context.checkpoint), lineage: { id: "original-task" }, receipt: "closed", correction: link,
    unresolved: [{ id: "retain-negative-and-replay" }] }, reconciliation: { queue: [], retained: [] } });
  expect(checkpoint).toEqual(before);
  expect(JSON.stringify(result)).not.toContain(subject.correction.originalIssue.body);
  expect(buildSnapshot({ ...input, previous: result.summary }, verified)).toMatchObject({ action: "quiet" });
  expect(schedule(result.snapshot).held).toContainEqual({ issue: identity.issue, reason: "SAVED_CORRECTION_UNVERIFIED" });
  expect(buildSnapshot({ ...input, capacity: { ...input.capacity, outcomes: [{ issue: identity.issue, status: "review", evidence: ref("occupied") }] } },
    verified)).toMatchObject({ action: "review" });
});

it("holds a saved no-PR correction with an unresolved gate", () => {
  const { input, verified, identity } = reviewedCorrection(true);
  expect(buildSnapshot(input, verified)).toMatchObject({ action: "decision", reconciliation: {
    held: [{ issue: identity.issue, reason: "UNRESOLVED_GATES" }],
  } });
});

it("rejects stale and substituted saved no-PR correction identities", () => {
  const { input, subject, verified, checkpoint } = reviewedCorrection();
  const correction = subject.correction;
  const proposal = correction.proposal;
  for (const change of [
    { correction: null }, { checkpoint: null }, { revision: subject.revision + 1 },
    { issue: { ...subject.issue, body: subject.issue.body + "Stale saved bytes.\n" } },
    { goal: { ...subject.goal, control: digest("different-goal") } },
    { branchRef: { ...subject.branchRef, candidate: base } },
    { branchRef: { ...subject.branchRef, branch: "codex/different" } },
    { plan: { ...subject.plan, gates: [ref("unreviewed-gate")] } },
    { plan: { ...subject.plan, approved: { ...subject.plan.approved, decisions: [] } } },
    { correction: { ...correction, originalIssue: { ...correction.originalIssue, body: subject.issue.body } } },
    { correction: { ...correction, savedReview: null } },
    { correction: { ...correction, savedReview: ref("unrelated-review") } },
    ...[{ paths: [writer, late] }, { expected: "f".repeat(64) }, { desired: "e".repeat(64) }, { acceptance: [] },
      { count: 2 }, { checkpoint: ref("unrelated-checkpoint") }].map((alteration) => {
      const { id: _id, authority, status, next, ...binding } = { ...proposal, ...alteration };
      return { correction: { ...correction, proposal: { ...binding, authority, status, next, id: "gf07-" + digest(binding) } } };
    }),
    ...[{ status: "active" }, { status: "prepared" }, { clean: false }, { owner: "foreign" }].map((alteration) =>
      ({ checkpoint: { ...checkpoint, receipt: { ...checkpoint.receipt, ...alteration } } })),
  ]) {
    expect(buildSnapshot({ ...input, issues: [{ ...subject, ...change }] }, verified)).toMatchObject({ action: "hold" });
  }
});

it("requires each independent saved no-PR correction authority", () => {
  const { input, verified } = reviewedCorrection();
  for (const boundary of ["closed_turn_level_one_review", "snapshot_saved_level_one_correction", "advisory_stopped_published_checkpoint"]) {
    expect(buildSnapshot(input, { ...verified, verify: (name: string, observed: unknown) => name !== boundary && verified.verify(name, observed) }))
      .toMatchObject({ action: "hold" });
  }
});

it("retains the observer failure, closure and independent slot release when a PR has a saved correction", async () => {
  const repo = { id: 1, full_name: repository };
  const pull = { number: 202, state: "open", head: { sha: head, ref: branch, repo }, base: { sha: base, ref: "main", repo } };
  const association = { number: pull.number, head: { ...pull.head, repo: { id: repo.id } },
    base: { ...pull.base, repo: { id: repo.id } } };
  const workflow = { id: 203, path: ".github/workflows/test.yml", name: "test-and-deploy" };
  const run = { id: 204, run_number: 1, run_attempt: 1, workflow_id: workflow.id, path: workflow.path, event: "pull_request",
    repository: repo, head_repository: repo, head_sha: head, head_branch: branch, status: "completed", conclusion: "failure",
    pull_requests: [association] };
  const responses: Record<string, unknown> = {
    [`/pulls/${pull.number}`]: pull,
    "/actions/workflows/test.yml": workflow,
    [`/actions/workflows/${workflow.id}/runs`]: { total_count: 1, workflow_runs: [run] },
    [`/actions/runs/${run.id}`]: run,
    [`/actions/runs/${run.id}/attempts/1/jobs`]: { total_count: 1, jobs: [
      { id: 205, run_id: run.id, run_attempt: 1, name: "test", status: "completed", conclusion: "failure" },
    ] },
  };
  const observation = await observeCI({ mode: "pr", pr: pull.number }, { token: "fixture", now: () => 0,
    fetcher: async (address: string) => Response.json(responses[new URL(address).pathname.replace(`/repos/${repository}`, "")]) });
  expect(observation).toMatchObject({ classification: "REVIEW_FAILURE", head, base, run_id: run.id, attempt: 1 });
  const evidence = ref("observer-retrieval");
  const failure = { id: observation.id, digest: validateObservation(observation) };
  const closure = ref("independent-failure-closure");
  const { input, subject, verified, identity, link } = reviewedCorrection(false, { root: "c2", sameRootRepairs: 1, failure, closure });
  subject.pr = { number: pull.number, state: pull.state, head, base, branch, run: run.id, attempt: 1, at: input.now, evidence: ref("pr-attempt") };
  input.observations.push({ observation, evidence });
  input.reviews.push({ issue: identity.issue, pr: pull.number, head, base, run: run.id, attempt: 1, observation: failure.digest,
    status: "REPAIR_REVIEWED", evidence: closure, gates: null });
  expect(buildSnapshot(input, verified)).toMatchObject({ action: "repair", next: { failure, closure, correction: link },
    reconciliation: { capacity: { outcomes: 0 }, queue: [{ observation: { ...failure, evidence }, reviewer: closure }] } });
  expect(buildSnapshot({ ...input, capacity: { ...input.capacity, outcomes: [{ issue: identity.issue, status: "failure", evidence: ref("still-occupied") }] } },
    verified)).toMatchObject({ action: "hold", reconciliation: { held: [{ issue: identity.issue, reason: "REVIEWED_FAILURE_SLOT_STILL_OUTSTANDING" }] } });
  expect(buildSnapshot({ ...input, observations: [] }, verified)).toMatchObject({ action: "hold" });
  expect(buildSnapshot({ ...input, reviews: [] }, verified)).toMatchObject({ action: "review" });
  expect(buildSnapshot({ ...input, reviews: [{ ...(input.reviews[0] as object), evidence: ref("other-closure") }] }, verified))
    .toMatchObject({ action: "hold", reconciliation: { held: [{ issue: identity.issue, reason: "REPAIR_FAILURE_OR_CLOSURE_MISMATCH" }] } });
});

async function reviewedCIRestart(additions: string[], pins = { base, head, receiptBytesDigest: digest("actual-closed-bytes") },
  sourceConclusion: "failure" | "success" = "failure", attempt = 1) {
  const repo = { id: 1, full_name: repository };
  const pull = { number: 202, state: "open", head: { sha: pins.head, ref: branch, repo }, base: { sha: pins.base, ref: "main", repo } };
  const association = { number: pull.number, head: { ...pull.head, repo: { id: repo.id } },
    base: { ...pull.base, repo: { id: repo.id } } };
  const workflow = { id: 203, path: ".github/workflows/test.yml", name: "test-and-deploy" };
  const run = { id: 204, run_number: 1, run_attempt: attempt, workflow_id: workflow.id, path: workflow.path, event: "pull_request",
    repository: repo, head_repository: repo, head_sha: pins.head, head_branch: branch, status: "completed", conclusion: sourceConclusion,
    pull_requests: [association], check_suite_id: 17 };
  const responses: Record<string, unknown> = {
    [`/pulls/${pull.number}`]: pull, "/actions/workflows/test.yml": workflow,
    [`/actions/workflows/${workflow.id}/runs`]: { total_count: 1, workflow_runs: [run] },
    [`/actions/runs/${run.id}`]: run,
    [`/actions/runs/${run.id}/attempts/${attempt}/jobs`]: { total_count: 2, jobs: [
      { id: 205, run_id: run.id, run_attempt: attempt, name: "test", status: "completed", conclusion: sourceConclusion },
      { id: 206, run_id: run.id, run_attempt: attempt, name: "unit", status: "completed", conclusion: "failure" },
    ] },
  };
  const prepared = await prepareReviewEvidence({ mode: "pr", pr: pull.number }, {
    token: "fixture", revision: pins.base, clock: () => 0,
    fetcher: async (address: string) => {
      const path = new URL(address).pathname.replace(`/repos/${repository}`, "");
      return Response.json(responses[path] ?? { total_count: 0, workflow_runs: [] });
    },
  });
  expect(prepared.companion).toMatchObject({ status: "PARTIAL", rechecked: true });
  const at = Date.now();
  const references = { companion: { id: "retrieved-companion", digest: sha256(prepared.companionBytes) },
    observation: ref("observer-retrieval"), pull: ref("pr-attempt") };
  const { observation, companionBytes } = prepared;
  expect(observation).toMatchObject({ classification: "REVIEW_FAILURE", source: { conclusion: sourceConclusion } });
  expect(observation.evidence.non_success).toContainEqual(expect.objectContaining({ id: 206, conclusion: "failure" }));
  const failure = { id: observation.id, digest: validateObservation(observation) };
  const closure = ref(sourceConclusion === "success" ? "reviewed-sibling-failure-and-reachable-contract" :
    "reviewed-both-failures-and-reachable-contract");
  const ci = { pr: pull.number, base: pins.base, run: run.id, attempt, repositoryId: repo.id,
    workflowId: workflow.id, failure, closure, companion: references.companion };
  const repair = { root: "c2", sameRootRepairs: 0, failure, closure };
  const f = materials(pins.base, pins.head, false);
  if (!additions.length) {
    const readOnly = [cold, late, reader];
    f.plan.census.required_write_paths = [writer];
    f.plan.census.read_only_exclusions = readOnly;
    for (const row of [...f.plan.locations, ...f.plan.census.rows]) {
      if (readOnly.includes(row.path)) row.ownership = "read_only";
    }
  }
  const { input, subject, verified, identity, link, checks, checkpoint } = reviewedCorrection(false, repair, {
    f, ciRepair: { ci, criteria: [sourceConclusion === "success" ? "Cover the failed sibling and replay the correction." :
      "Cover both failed routes and replay the correction.",
    ...(attempt > 1 ? [`Cover the changed evidence from ordinary CI attempt ${attempt}.`] : [])], additions }, at,
  });
  const current = { repository, pr: pull.number, head: pins.head, base: pins.base, branch, run: run.id,
    attempt, at, preparation: pins.base };
  const request = { companionBytes, observation, current, references };
  const projected = projectReviewEvidence(request, verified);
  checks.set("review_evidence_retrieval", digest({ current, references, observationDigest: failure.digest }));
  subject.pr = projected.pr;
  input.observations.push(projected.attachment);
  input.reviews.push({ issue: identity.issue, pr: pull.number, head: pins.head, base: pins.base, run: run.id,
    attempt, observation: failure.digest, status: "REPAIR_REVIEWED", evidence: closure, gates: null });
  const restart = { companionBytes, references, preparation: pins.base, receiptBytesDigest: pins.receiptBytesDigest,
    hostReview: ref("verified-host-receipt-bytes"), reviewedAt: at };
  const stopped = reference(checkpoint.context.checkpoint);
  const context = checkpoint.context;
  // Bind the exact projected companion and stopped receipt at the independent review seam.
  checks.set("snapshot_ci_restart_failure_closure", digest({ identity, ci, checkpoint: stopped, amendment: link.amendment,
    companionStatus: projected.status, companionSummary: projected.summary, reviewedAt: at }));
  const unrestrictedHost = verified.verify;
  const capture = buildSnapshot({ ...input, issues: [{ ...subject, restart }] }, { ...verified, verify(name: string, value: unknown) {
    if (name === "snapshot_ci_restart_host_receipt") {
      expect(value).toMatchObject({ identity, original: link.original, checkpoint: stopped, lineage: { id: context.checkpoint.lineage_id },
        receipt: link.receipt, workspace: link.workspace, published: checkpoint.published, ci,
        receiptBytesDigest: pins.receiptBytesDigest, evidence: restart.hostReview });
      checks.set(name, digest(value));
    }
    return unrestrictedHost(name, value);
  } });
  expect(capture).toMatchObject({ action: "repair", restart: { schema: "GF_MANUAL_CI_RESTART_V1", failure, closure, sourceConclusion,
    checkpoint: stopped, receiptBytesDigest: pins.receiptBytesDigest, saved: { body: identity.body, revision: identity.revision } } });
  return { input: { ...input, issues: [{ ...subject, restart }] }, subject, restart, verified, correction: subject.correction,
    original: f.issue.body, approved: capture.restart };
}

it.each([[], [cold, late]].map((paths) => ({ paths })))("appends reviewed CI criteria with explicit path additions $paths", async ({ paths }) => {
  const { input, subject, original, approved, verified } = await reviewedCIRestart(paths);
  expect(subject.issue.body).toContain("Preserve each originally agreed check.\n\n- Reviewed CI repair:");
  expect(subject.issue.body.slice(subject.issue.body.indexOf("<!--"))).toBe(original.slice(original.indexOf("<!--")));
  expect(verified.parseSaved(subject.issue).allowedPaths).toEqual([writer, ...paths]);
  const first = buildSnapshot(input, verified);
  expect(Buffer.byteLength(canonicalJson(approved))).toBeLessThan(16 * 1024);
  expect(JSON.stringify(first)).not.toContain(original);
  const repeated = buildSnapshot({ ...input, now: input.now + 1, previous: first.summary }, verified);
  expect(repeated.action).toBe("quiet");
  expect(repeated.restart).toBeUndefined();
  expect(buildSnapshot({ ...input, restartKeys: [approved.key] }, verified)).toMatchObject({ action: "quiet" });
});

it("withholds the CI restart when closure, host receipt or live admission evidence is missing or changed", async () => {
  const { input, restart, verified } = await reviewedCIRestart([]);
  const [row] = input.issues;
  if (!row) throw new Error("Expected the reviewed issue and its restart evidence");
  for (const boundary of ["review_evidence_retrieval", "snapshot_ci_restart_failure_closure", "snapshot_ci_restart_host_receipt",
    "closed_turn_ci_repair_review", "snapshot_saved_level_one_correction", "snapshot_ci_reviewer_disposition"]) {
    const result = buildSnapshot(input, { ...verified, verify: (name: string, value: unknown) => name !== boundary && verified.verify(name, value) });
    expect(result.restart).toBeUndefined();
  }
  for (const altered of [
    { ...row, restart: { ...restart, receiptBytesDigest: digest("different-bytes") } },
    { ...row, restart: { ...restart, reviewedAt: input.now - 3_600_000 } },
    { ...row, pr: { ...(row.pr as object), attempt: 2 } },
    { ...row, issue: { ...row.issue, body: row.issue.body.replace("Preserve each originally agreed check.\n", "") } },
  ]) expect(buildSnapshot({ ...input, issues: [altered] }, verified).restart).toBeUndefined();
  const capacity = input.capacity;
  expect(buildSnapshot({ ...input, capacity: { ...capacity, outcomes: [{ issue: 201, status: "failure", evidence: ref("slot") }] } },
    verified).restart).toBeUndefined();
  expect(buildSnapshot({ ...input, capacity: { ...capacity, writers: [{ issue: 201, branch, scope: {
    paths: [writer], resources: ["source-ledger"], evidence: ref("active-writer"),
  } }] } }, verified).restart).toBeUndefined();
});

function restartFixture(mode: string, root: string, value: object) {
  const file = fileURLToPath(new URL("./fixtures/goalFramework/scheduler/manual-kickoff.py", import.meta.url));
  return JSON.parse(execFileSync("python3", ["-B", file, mode, root], {
    input: JSON.stringify(value), encoding: "utf8", maxBuffer: 32 * 1024,
  }));
}

it.each([
  ["launch", 0, 1, "", 4],
  ["sibling-failure-launch", 0, 1, "", 4],
  ["sibling-green-at-final", 1, 0, "RESTART_RUN_NOT_FAILED", 3],
  ["prepare", 0, 0, "", 2],
  ["verify-prepared", 0, 0, "", 2],
  ["no-foreground", 0, 0, "", 2],
  ["newer-at-final", 1, 0, "RESTART_LATEST_ATTEMPT_CHANGED", 3],
  ["pending-at-final", 1, 0, "RESTART_LATEST_ATTEMPT_CHANGED", 3],
  ["rerun-at-final", 1, 0, "RESTART_RUN_CHANGED", 3],
  ["tamper", 1, 0, "RESTART_FILE_PIN", 0],
  ["malformed", 1, 0, "LOCAL_INPUT_OR_PROCESS_UNAVAILABLE", 0],
  ["oversized", 1, 0, "FILE_BOUND", 0],
  ["changed-receipt", 1, 0, "RECEIPT_PIN_MISMATCH", 0],
  ["control", 1, 0, "RESTART_CONTROL_OR_SCOPE_CHANGED", 0],
  ["original-body", 1, 0, "RESTART_RECEIPT_BODY_CHANGED", 0],
  ["stale", 1, 0, "RESTART_STALE", 0],
] as const)("consumes the actual restart descriptor in the disposable kickoff fixture (%s)", async (scenario, code, launches, reason, reads) => {
  const root = mkdtempSync(join(tmpdir(), "gf07-restart-"));
  try {
    // macOS may expose the temporary directory through a symlink.
    const directory = realpathSync(root);
    const seed = { branch, issue: 201, original: materials().issue.body, path: writer };
    const pins = restartFixture("restart-setup", directory, seed);
    const sourceConclusion = scenario.startsWith("sibling-") ? "success" : "failure";
    const { subject, approved } = await reviewedCIRestart([], pins, sourceConclusion);
    const descriptorBytes = canonicalJson(approved);
    const result = restartFixture("restart-consume", directory, { ...seed, ...pins, saved: subject.issue.body,
      descriptorBytes, descriptorSha256: sha256(descriptorBytes), scenario });
    expect(result).toMatchObject({ code, launches, reads });
    expect(result.error).toContain(reason);
    if (scenario === "prepare" || scenario === "no-foreground") expect(result.report).toMatchObject({ launch: "PREPARE_ONLY" });
    if (scenario === "verify-prepared") {
      expect(result).toMatchObject({ helpers: [], report: { status: "VERIFIED_PREPARED", restart_key: approved.key,
        receipt_sha256: pins.receiptBytesDigest, restart_subject: { run: approved.run, attempt: approved.attempt } } });
    }
  } finally { rmSync(root, { force: true, recursive: true }); }
});

async function prepareExecRepair(root: string, f: ReturnType<typeof harness>, attempt: number) {
  const gitRoot = join(root, "repair-" + attempt);
  mkdirSync(gitRoot);
  const seed = { branch, issue: 201, original: materials().issue.body, path: writer };
  const pins = restartFixture("restart-setup", gitRoot, seed);
  const { subject, approved } = await reviewedCIRestart([], pins, "failure", attempt);
  const descriptorBytes = canonicalJson(approved);
  const source = join(gitRoot, "source");
  const target = join(gitRoot, "target");
  const remote = join(gitRoot, "remote.git");
  const path = join(gitRoot, "restart.json");
  writeFileSync(path, descriptorBytes);
  writeFileSync(join(gitRoot, "restart-provider.json"), JSON.stringify({
    branch, issue: seed.issue, ...pins, attempt, saved: subject.issue.body, scenario: "verify-prepared",
  }));
  Object.assign(f.request.runtime, {
    source, cwd: target, python: pinKickoffProxy(root, gitRoot), gh: f.request.runtime.cli,
    kickoff: pinExecFile(join(source, "tools/codex/goal-framework/manual-kickoff.py")),
  });
  const task = {
    issue: approved.issue, revision: approved.saved.revision, goal: approved.goal, branch,
    head: pins.head, base: pins.base, lineage: approved.lineage.id, mode: "resume", receipt: pins.receiptBytesDigest,
    body: { id: "github-issue:" + approved.issue, digest: approved.saved.body },
    parser: { id: "parser-" + pins.base, digest: approved.parser.digest },
    preparation: ref("verified-repair-preparation"),
    configDigest: pinExecFile(join(source, ".codex/config.toml")).digest, model: "gpt-6.2-sol", reasoning: "medium",
    restart: { path, key: approved.key, digest: sha256(descriptorBytes), run: approved.run,
      attempt: approved.attempt, amendment: approved.amendment },
  };
  Object.assign(f.request, { workerTask: task, wallMs: 8000 });
  Object.assign(f.request.allocation, { attempt: "repair" });
  Object.assign(f.request.allocation.reservation, {
    id: "repair-reservation-" + attempt, task_issue: task.issue, task_revision: task.revision,
    goal_issue: task.goal.issue, goal_revision: task.goal.revision, goal_control_digest: task.goal.control,
    lineage_id: task.lineage, max_admitted_model_calls: 1,
  });
  const savedBody = join(gitRoot, "saved-repair.md");
  writeFileSync(savedBody, subject.issue.body);
  writeFileSync(join(root, "repair-publication.json"), JSON.stringify({ path: writer, remote, body: savedBody,
    repair: attempt, previousLine: "published work", policy: join(target, ".codex/hooks/pfm-policy.py"),
    entry: join(target, ".codex/hooks/pfm-hook-entry.py") }));
  return { task, target, remote };
}

it("composes actual restart preflight and published receipts under the cumulative repair cap", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gf07-exec-repair-")));
  try {
    const f = harness(root, "implementation", "publish-repair");
    const slots = new Set<string>();
    const savedBodies = new Set<string>();
    for (const attempt of [1, 2, 3]) {
      const { task, target, remote } = await prepareExecRepair(root, f, attempt);
      slots.add(task.restart.key);
      savedBodies.add(task.body.digest);
      const acceptedTask = digest(task);
      const host = {
        ...f.host,
        verify(boundary: string, binding: { task?: unknown }) {
          if (["supervised_exec_preparation", "supervised_exec_restart", "supervised_exec_final_prepared"].includes(boundary)) {
            return digest(binding.task) === acceptedTask;
          }
          return f.host.verify(boundary);
        },
        checkpoint({ observation }: { observation: { head: string; receipt: { digest: string } } }) {
          const remoteHead = git(target, "ls-remote", remote, "refs/heads/" + branch).split("\t")[0]?.trim();
          return { disposition: "published", receipt: observation.receipt.digest, head: observation.head,
            remoteHead, firstWrite: "fixture-native-first-edit", evidence: ref("published-repair") };
        },
      };
      const launch = () => executeSupervisedCodex(f.request, host, AbortSignal.timeout(20_000));
      const result = await launch();
      if (attempt <= 2) {
        const published = git(target, "rev-parse", "HEAD").trim();
        expect(published).not.toBe(task.head);
        expect(result).toMatchObject({ status: "CHECKPOINT", outcome: { disposition: "published", head: published } });
        expect(result.outcome.receipt).not.toBe(task.receipt);
        expect(f.ledger.lookup("repair-reservation-" + attempt)).toMatchObject({ status: "terminal", billed: 4 });
        f.request.allocation.reservation.id = "duplicate-" + attempt;
        expect(await launch()).toMatchObject({ status: "HELD", phase: "RESERVATION" });
      } else {
        expect(result).toMatchObject({ status: "HELD", phase: "RESERVATION", reservationId: null });
        expect(git(target, "rev-parse", "HEAD").trim()).toBe(task.head);
      }
    }
    expect(slots.size).toBe(3);
    expect(savedBodies.size).toBe(3);
    expect(readFileSync(join(root, "effects"), "utf8")).toBe("child\nchild\n");
  } finally { rmSync(root, { force: true, recursive: true }); }
}, 45_000);

it.each(["stale-receipt", "substituted-receipt", "saved-body", "lineage", "run", "attempt", "amendment"])(
  "refuses a repair with changed %s before child effect", async (fault) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gf07-exec-repair-")));
    try {
      const f = harness(root, "implementation", "publish-repair");
      const { task, target } = await prepareExecRepair(root, f, 1);
      const runtime = join(target, ".codex/runtime");
      if (fault === "stale-receipt") {
        const file = join(runtime, "state.json");
        writeFileSync(file, readFileSync(file, "utf8") + "\n");
      }
      if (fault === "substituted-receipt") {
        const data = JSON.parse(readFileSync(join(runtime, "state.json"), "utf8"));
        const bytes = JSON.stringify({ ...data, AUTHORIZATION_ID: "unrelated-grant" });
        writeFileSync(join(runtime, "substituted.json"), bytes);
        writeFileSync(join(runtime, "latest-task.json"), JSON.stringify({ path: "substituted.json", sha256: sha256(bytes) }));
      }
      if (fault === "saved-body") task.body.digest = digest("unreviewed-issue-body");
      if (fault === "lineage") task.lineage = f.request.allocation.reservation.lineage_id = "substituted-lineage";
      if (fault === "run") task.restart.run += 1;
      if (fault === "attempt") task.restart.attempt += 1;
      if (fault === "amendment") task.restart.amendment = ref("different-amendment");
      const mismatchInReport = ["lineage", "run", "attempt", "amendment"].includes(fault);
      const result = await executeSupervisedCodex(f.request, f.host, AbortSignal.timeout(20_000));
      expect(result).toMatchObject({ status: "HELD", phase: "FINAL_PREFLIGHT",
        reason: mismatchInReport ? "FINAL_RESTART_IDENTITY" : "FINAL_PREPARATION_CANNOT_VERIFY" });
      expect(existsSync(join(root, "effects"))).toBe(false);
      expect(f.ledger.lookup("repair-reservation-1")).toMatchObject({ status: "ambiguous", billed: null, liability: 12 });
    } finally { rmSync(root, { force: true, recursive: true }); }
  }, 25_000,
);

it.each([false, true])("runs the reviewer CLI with separately pinned evidence (explicit Python %s)", async (selected) => {
  await synthetic(async (directory, write) => {
    const f = materials();
    const request = { ...f.decision, issue: f.issue, current: f.current };
    const source = readFileSync(policyPath, "utf8");
    const python = selected ? realpathSync("/usr/bin/python3") : "/usr/bin/python3";
    const pythonDigest = selected ? sha256(readFileSync(python)) : undefined;
    const attestations: Record<string, string[]> = {
      merged_v3_parser: [digest({ revision: base, digest: sha256(source), python,
        ...(selected ? { python_digest: pythonDigest } : {}) })],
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
    if (pythonDigest) argv.push("--python-pin", python, pythonDigest);
    const cli = (input: unknown) => JSON.parse(execFileSync(process.execPath, argv, { encoding: "utf8", input: JSON.stringify(input) }));
    expect(cli(request)).toMatchObject({ status: "REVIEWER_RESOLVE" });
    const forged = { ...f.reviewer, detail: { ...f.reviewer.detail, owners: [ref("worker-self-appointed-source")] } };
    expect(cli({ ...request, records: [f.worker, forged] })).toMatchObject({ status: "HELD" });
  });
});
