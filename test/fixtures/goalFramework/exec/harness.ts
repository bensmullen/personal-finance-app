import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tools = new URL("../../../../tools/codex/goal-framework/", import.meta.url);
export const { executeSupervisedCodex, reviewerOutputSchema, diagnosticReviewerOutputSchema,
  independentReviewerOutputSchema, independentDispositionVersion } =
  await import(new URL("adapters/codex-exec.mjs", tools).href);
export const { openResourceLedger } = await import(new URL("resources.mjs", tools).href);
export const { digest } = await import(new URL("contracts.mjs", tools).href);
export const { sha256 } = await import(new URL("authorization.mjs", tools).href);
export const { reviewGates, repository } = await import(new URL("scheduler.mjs", tools).href);
export const ref = (id: string) => ({ id, digest: digest(id) });
export const pin = (path: string) => ({ path, digest: sha256(readFileSync(path)) });

export function pinKickoffProxy(root: string, gitRoot: string, fixedPython?: string) {
  const fixture = fileURLToPath(new URL("../scheduler/manual-kickoff.py", import.meta.url));
  const python = fixedPython ?? realpathSync(execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim());
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const shim = join(root, "python");
  // Only the test host's provider/origin reads are redirected. Kickoff's
  // actual read-only preflight still checks live Git, files and receipt bytes.
  writeFileSync(shim, "#!/bin/sh\nshift 3\nexec " +
    [python, "-B", fixture, "exec-read", gitRoot].map(quote).join(" ") + ' "$@"\n', { mode: 0o700 });
  return pin(shim);
}

const actual = { model: "gpt-6.2-sol", reasoning: "medium", surface: "local", runtime: "codex-exec-0.172.0" };
const profile = { ...actual, id: "fixture-profile", status: "verified", operations: ["review", "implementation"],
  financial_review: true, max_risk: "cross-cutting", evidence: ref("fixture-profile") };
const pool = { pool_id: "pilot-pool", account_scope: "fixture-account", unit: "fixture-unit" };
const hostLimits = { cpu_millicores: 10, memory_mib: 16, processes: 4, disk_mib: 10, ci_minutes: 0, test_slots: 0 };
const subject = { repository, repositoryId: 25, workflowId: 19, publisherWorkflowId: 20, issue: 369, pr: 501,
  goal: { issue: 29, revision: 1, control: digest("fixture-goal-control") }, revision: 1, branch: "codex/manual-fixture",
  head: "b".repeat(40), base: "a".repeat(40), run: 32, attempt: 1,
  observation: { id: digest("fixture-observation-id"), digest: digest("fixture-observation") } };

function advisory() {
  const issue = ref("github-issue:369");
  const parser = ref("parser-" + subject.base);
  const { publisherWorkflowId: _publisher, ...stable } = subject;
  const key = digest({ ...stable, body: issue.digest, parser: parser.digest });
  return { status: "READY", item: { schema: "GF_REVIEW_WORK_ITEM_V1", key,
    subject: { ...subject, body: issue.digest, parser }, expiresAt: Date.now() + 120_000,
    reviewer: { id: "fixture-reviewer", evidence: ref("reviewer") },
    ci: { evidenceStatus: "PREPARED", disposition: "CI_REVIEW_CANDIDATE" },
    unresolved: { companionPartial: false, acceptanceGates: reviewGates, ordinaryGates: [] as string[],
      related: { plan: "COMPLETED", traceability: "COMPLETED" } },
    evidence: { issue, association: ref("association"), roles: ref("roles"), capacity: ref("capacity"),
      goalApproval: ref("goal"), plan: ref("plan"), pull: ref("pull"), run: ref("run"), artifact: ref("artifact"),
      files: { "observation.json": ref("observation"), "review-evidence.json": ref("companion") },
      publisher: { run: 7, attempt: 1, preparation: subject.base } } } };
}

export function harness(root: string, role: "implementation" | "review", mode = "normal", fault?: (phase: string) => void) {
  const dirs = ["home", "home/codex", "tools", "source", "ledger"];
  for (const dir of dirs) mkdirSync(join(root, dir));
  const cli = join(root, "codex.mjs");
  const child = readFileSync(new URL("child.mjs", import.meta.url), "utf8");
  writeFileSync(cli, "#!" + (mode === "spawn-error" ? "/does-not-exist/node" : process.execPath) + "\n" + child,
    { mode: 0o700 });
  writeFileSync(join(root, "mode"), mode);
  writeFileSync(join(root, "home/codex/config.toml"), "fixture_config = true\n");
  writeFileSync(join(root, "schema.json"), reviewerOutputSchema);
  const source = join(root, "source");
  const expires = new Date(Date.now() + 90_000).toISOString();
  const producer = { role: "supervisor", actor: "fixture-operator", session: "fixture-supervisor" };
  const task = { repository, goal_issue: subject.goal.issue, goal_revision: subject.goal.revision,
    goal_control_digest: subject.goal.control, task_issue: subject.issue, task_revision: subject.revision,
    lineage_id: "fixture-lineage" };
  const reservation = { schema: "BUDGET_RESERVATION_V1", id: "fixture-reservation", producer, revision: 1,
    created_at: new Date(Date.now() - 1000).toISOString(), expires_at: expires, references: [], ...task,
    risk: "standard", runtime_profile_ref: { id: profile.id, digest: digest(profile) },
    limits: { ...pool, account_epoch: 1, account_ceiling: 100, goal_ceiling: 40, task_ceiling: 40,
      max_model_calls: 8, max_continuations: 0, execution_deadline: expires, cleanup_reserve: 2 },
    estimated_ceiling: 10, max_admitted_model_calls: 3, max_admitted_continuations: 0,
    carries: { account_liability: 0, goal_liability: 0, task_liability: 0, model_calls: 0, continuations: 0 },
    state: "reserved", native_run_id: null, terminal_ack: null };
  const policy = { pools: [{ ...pool, ceiling: 100, pilot_ceiling: mode === "supervised-pilot" ? 45 : 30, initial_epoch: 1 }], host: hostLimits,
    snapshot_max_age_ms: 120_000, pilot_max_ms: 120_000, goal_calls: { calls: 8, continuations: 0, repairs: 2 },
    task_calls: { calls: 8, continuations: 0, repairs: 2 } };
  const config = { directory: join(root, "ledger"), ledgerId: "fixture-ledger", policy,
    registry: { schema: "PFM_RESOURCE_PROFILES_V1", profiles: [profile] } };
  const runtime = { version: "0.172.0", source, cwd: source, home: join(root, "home"), codexHome: join(root, "home/codex"),
    tools: join(root, "tools"), principal: role === "review" ? "fixture-reviewer" : "fixture-worker",
    worker: "fixture-worker", reviewer: "fixture-reviewer", profile, cli: pin(cli),
    config: pin(join(root, "home/codex/config.toml")), schema: pin(join(root, "schema.json")),
    git: pin(realpathSync("/usr/bin/git")) };
  const request = { role, mode: "SUPERVISED_PILOT", approval: ref("pilot-approval"), lineage: task.lineage_id,
    runtime, ledger: { ...config, fault }, allocation: { operation: role, pilot: true, attempt: "initial", host: hostLimits,
      parent: null, fence: "gf-supervised-exec", goal_key: "fixture-goal", reservation },
    advisory: role === "review" ? advisory() : undefined,
    wallMs: mode === "timeout" ? 350 : mode === "admitted-writer" ? 8000 : 3000, cleanupMs: 800, preflightMs: 15_000 };
  const denied = new Set<string>();
  // Real processes and durable ledger. These named boundaries are fixture-only
  // observations of the private host, approved role, and synthetic provider.
  const verify = (boundary: string) => !denied.has(boundary);
  const ledger = openResourceLedger({ ...config, verify, initialize: true });
  const writerWitnessExpiry = Date.now() + 300_000;
  const host = {
    verify,
    writerAdmission: (binding: unknown) => ({ binding: digest(binding), effectiveHooks: digest("fixture-hooks"),
      evidence: ref("fixture-writer-enforcement"), expiresAt: writerWitnessExpiry, publication: "pre_effect_no_prompt",
      publicationEvidence: ref("fixture-publication-enforcement"),
      firstWrite: "tool_event_bound_to_active_receipt", missingHook: "blocked_before_effect",
      timeoutOrError: "blocked_before_effect", rejectedWrite: "blocked_before_effect" }),
    foreground: () => ref("fixture-foreground"),
    workerGitHubToken: () => "fixture-credential",
    start: ({ binding, pid, thread }: { binding: { reservationId: string }; pid: number; thread: string }) => {
      if (!pid || thread !== "fixture-thread") return null;
      return { nativeRunId: "native-" + binding.reservationId, actual, evidence: ref("start-evidence") };
    },
    reconcile: ({ facts }: { facts: { pid: number | null; code: number | null; reason: string | null;
      terminal: string | null; reaped: boolean } }) => {
      if (!facts.reaped) return null;
      if (facts.pid === null) return { terminal: { nativeRunId: null, outcome: "not_started", evidence: ref("no-start") },
        settlement: { billed: 0, evidence: ref("no-start-cost") } };
      if (facts.terminal !== "turn.completed" || facts.reason !== null && facts.reason !== "DEADLINE") return null;
      return { terminal: { nativeRunId: "native-" + reservation.id, turn: "fixture-turn", evidence: ref("terminal-evidence"),
        outcome: facts.reason === "DEADLINE" ? "stopped" : facts.code === 0 ? "completed" : "failed" },
      settlement: { billed: 4, evidence: ref("provider-cost") },
      observation: { usage: { repository: reservation.repository, goal_issue: reservation.goal_issue,
        goal_revision: reservation.goal_revision, goal_control_digest: reservation.goal_control_digest,
        task_issue: reservation.task_issue, task_revision: reservation.task_revision, lineage_id: reservation.lineage_id,
        schema: "USAGE_OBSERVATION_V1", producer, references: [], id: "usage-" + reservation.id,
        revision: 1, created_at: reservation.created_at, ...pool, account_epoch: 1,
        source: "fixture-meter", value: 4, quality: "observed", coverage: "complete",
        observed_at: new Date().toISOString(), reset_at: null, model: actual.model, reasoning: actual.reasoning,
        role: "supervisor", run_id: reservation.id }, canonical_billing: true } };
    },
    checkpoint: ({ observation }: { observation: { head: string; receipt: { digest: string } } }): {
      disposition: string; head: string; receipt: string; remoteHead: string | null; firstWrite: string | null; evidence: ReturnType<typeof ref>;
    } => ({
      disposition: "blocked", head: observation.head, receipt: observation.receipt.digest,
      remoteHead: null, firstWrite: null, evidence: ref("blocked-checkpoint"),
    }),
  };
  return { request, host, denied, ledger };
}
