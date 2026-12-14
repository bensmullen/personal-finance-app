import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const framework = "tools/codex/goal-framework";
const intake = `${framework}/review-intake.mjs`;
const dispatch = `${framework}/review-dispatch.mjs`;
const coordinator = `${framework}/scope-coordinator.mjs`;
const orchestrator = `${framework}/orchestrator.mjs`;
const events = `${framework}/events.mjs`;
const collector = "tools/ci/goal-framework-evidence.mjs";
const repository = "bensmullen/personal-finance-app";
const revision = "a".repeat(40);
const offlineEvent = { GITHUB_EVENT_NAME: "workflow_dispatch", SOURCE_PR: "51", GITHUB_SHA: revision };

let temp: string;
beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "gf cli paths ")));
  symlinkSync(root, join(temp, "source tree alias"), "dir");
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function invoke(args: string[], cwd: string, input = "", env: NodeJS.ProcessEnv = {}) {
  const { status, stdout, stderr, signal, error } = spawnSync(process.execPath, args, {
    cwd, input, env, encoding: "utf8", timeout: 3000, maxBuffer: 128 * 1024, killSignal: "SIGKILL",
  });
  expect(error).toBeUndefined();
  expect(signal).toBeNull();
  return { status, stdout, stderr };
}

function directRuns(entry: string, args: string[] = [], input = "", env: NodeJS.ProcessEnv = {}) {
  const canonical = join(root, entry);
  const scriptAlias = join(temp, `script alias ${basename(entry)}`);
  symlinkSync(canonical, scriptAlias);
  const run = (path: string, index: number) => {
    const cwd = join(temp, `run ${index}`);
    mkdirSync(cwd);
    const script = index === 1 ? relative(cwd, path) : path;
    return { ...invoke([script, ...args], cwd, input, env), cwd, files: readdirSync(cwd).sort() };
  };
  return [run(canonical, 0), run(join(temp, "source tree alias", entry), 1), run(scriptAlias, 2)] as const;
}

it.each([
  { entry: intake, status: 1, stderr: "Review intake unavailable (APPROVED_INTAKE_INPUT).\n" },
  { entry: coordinator, status: 1, stderr: "GF_SCOPE_ADVISORY_HELD Inspect the reviewer evidence pins and bounded input.\n" },
  { entry: orchestrator, status: 1, stderr: "GF_RECONCILIATION_REFUSED Inspect the bounded input and retained references.\n" },
  { entry: collector, status: 2, stderr: "USAGE: collect TRUSTED_SELECTION.json HOUSEHOLDS.json\n" },
])("emits the controlled refusal through each path for $entry", ({ entry, status, stderr }) => {
  for (const result of directRuns(entry, [], "invalid stdin", offlineEvent)) {
    expect(result).toMatchObject({ status, stdout: "", stderr, files: [] });
  }
});

it("emits only the prepare-only refusal from dispatch even though it imports intake", () => {
  for (const result of directRuns(dispatch, ["launch"], "", offlineEvent)) {
    expect(result).toMatchObject({ status: 1, stderr: "", files: [] });
    expect(JSON.parse(result.stdout)).toEqual({
      status: "HELD", reason: "DISPATCH_PREPARE_ONLY", authority: "NOT_AUTHORIZATION", delivery: "UNAVAILABLE",
    });
  }
});

it("publishes the offline observation and bound companion through each events path", () => {
  const results = directRuns(events, [], "", offlineEvent);
  const observations = results.map(({ cwd, ...result }) => {
    expect(result).toEqual({
      status: 0, stdout: "", stderr: "", files: ["observation.json", "review-evidence.json"],
    });
    const bytes = readFileSync(join(cwd, "observation.json"), "utf8");
    const observation = JSON.parse(bytes);
    const companion = JSON.parse(readFileSync(join(cwd, "review-evidence.json"), "utf8"));
    expect(observation).toMatchObject({
      schema: "GF_CI_OBSERVATION_V1", repository, pr: 51, classification: "HELD", reason: "TOKEN_UNAVAILABLE",
    });
    expect(companion).toMatchObject({
      schema: "GF_CI_REVIEW_EVIDENCE_V1", status: "HELD", preparation: revision, subject: null,
      observation: { id: observation.id, digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      issues: ["CURRENT_ATTEMPT_OR_PREPARATION_UNAVAILABLE"],
    });
    return { bytes, binding: companion.observation };
  });
  expect(observations.slice(1)).toEqual([observations[0], observations[0]]);
});

it("emits the same offline reconciliation through each orchestrator path", () => {
  const input = JSON.stringify({
    schema: "GF_RECONCILE_V1", repository, current: [], observations: [], reviews: [], retained: [], previous: null,
    snapshot: { schema: "GF_SCHEDULER_V1", repository, now: 1, main: revision, tasks: [], capacity: null },
  });
  const results = directRuns(orchestrator, [], input);
  for (const result of results) {
    expect(result).toMatchObject({ status: 0, stderr: "", files: [], stdout: results[0].stdout });
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: "GF_RECONCILIATION_V1", action: "hold", queue: [], delivery: "UNAVAILABLE",
    });
  }
});

it("leaves imports inert with absent, unresolved, or eval-mode argv", () => {
  const imports = [intake, dispatch, coordinator, orchestrator, events, collector]
    .map(entry => `await import(${JSON.stringify(pathToFileURL(join(root, entry)).href)});`).join("\n");
  const source = `${imports}
if (process.stdin.readableFlowing !== null) throw new Error("CLI consumed stdin");
process.stdout.write("imports complete\\n");
`;
  const runner = join(temp, "import runner.mjs");
  writeFileSync(runner, `
if (process.argv[2] === "absent") process.argv.length = 1;
else process.argv[1] = "missing script.mjs";
${source}`);
  const cwd = join(temp, "import output");
  mkdirSync(cwd);
  for (const args of [[runner, "absent"], [runner, "missing"],
    ["--input-type=module", "-e", source, "--", join(root, intake)]]) {
    expect(invoke(args, cwd, "invalid stdin", offlineEvent)).toEqual({
      status: 0, stdout: "imports complete\n", stderr: "",
    });
    expect(readdirSync(cwd)).toEqual([]);
  }
});
