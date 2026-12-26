import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { candidateKey } from "./agent-candidate-key.mjs";
import { disposableGit, repository as supervisorRepository } from "../../test/fixtures/goalFramework/supervisor/disposable-git.mjs";
import { parseBootstrapOutput } from "./goal-framework/adapters/bootstrap-host.mjs";
import { inspectWorkspace } from "./goal-framework/workspace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const policy = path.join(root, ".codex", "hooks", "pfm-policy.py");
const hookEntry = path.join(root, ".codex", "hooks", "pfm-hook-entry.py");
const bootstrap = path.join(root, "tools", "codex", "bootstrap-pr.sh");
const prepareWorktree = path.join(root, "tools", "codex", "prepare-linked-worktree.sh");
const setupEnvironment = path.join(root, "tools", "codex", "setup-local-environment.sh");

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pfm-tooling-v3-")));
const fixtureHome = path.join(temp, "home");
fs.mkdirSync(fixtureHome);
const fixtureEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  LC_ALL: "C",
  HOME: fixtureHome,
  XDG_CONFIG_HOME: fixtureHome,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

const run = (command, args = [], options = {}) =>
  spawnSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeout,
    env: { ...fixtureEnv, ...(options.env ?? {}) },
  });

const mustRun = (command, args = [], options = {}) => {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new Error(
      command + " " + args.join(" ") + " failed\nstdout:\n" + result.stdout + "\nstderr:\n" + result.stderr,
    );
  }
  return result;
};

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

function authorizationRefusal(result) {
  const reason = String(result?.reason ?? result?.stopReason ?? "").slice(0, 1024);
  const category = [
    "unsafe Git environment", "unsafe Git configuration", "unsafe Git metadata",
    "effective Git configuration", "origin fetch refspec", "replacement Git ancestry",
    "prepared branch", "published head or unpublished bootstrap base", "index inventory",
    "Git index has hidden", "Git status is unreadable", "STATE_DIRTY", "TASK_BRANCH_MISMATCH",
    "TASK_ISSUE_INVALID", "TASK_ISSUE_INTEGRITY", "POLICY_LOCK_BUSY", "STATE_RECOVERY_REQUIRED",
  ].find((value) => reason.includes(value));
  return category ?? (reason ? "unclassified policy refusal" : "missing expected authorization context");
}

mustRun("python3", [
  "-c",
  "import ast,pathlib; ast.parse(pathlib.Path(" + JSON.stringify(policy) + ").read_text())",
]);
const hookSource = fs.readFileSync(policy, "utf8");
for (const unsupported of [".is_relative_to(", ".removesuffix(", ".removeprefix("]) {
  assert(!hookSource.includes(unsupported),
    "Python 3.8 compatibility regression in Codex hook: " + unsupported);
}
for (const script of [bootstrap, prepareWorktree, setupEnvironment]) {
  mustRun("bash", ["-n", script]);
}

const candidateA = {
  rule: " Diagnose pre-agent failures before blaming the envelope. ",
  applicability: {
    task_kinds: ["product", "framework"],
    ci_profiles: ["tooling", "*"],
    heavy_validation_profiles: ["none", "*"],
    task_continuities: ["new_pr"],
  },
  do_not_generalize_to: "If the hook returned an explicit envelope error, use that evidence.",
};
const candidateB = {
  rule: "Diagnose   pre-agent failures before blaming the envelope.",
  applicability: {
    task_kinds: ["framework", "product", "product"],
    ci_profiles: ["*", "tooling"],
    heavy_validation_profiles: ["*", "none"],
    task_continuities: ["NEW_PR"],
  },
  do_not_generalize_to: " If the hook returned an explicit envelope error, use that evidence. ",
};
assert(candidateKey(candidateA) === candidateKey(candidateB), "candidate identity normalization regressed");

const hookRepo = path.join(temp, "hook-repo");
fs.mkdirSync(path.join(hookRepo, ".codex", "runtime"), { recursive: true });
fs.mkdirSync(path.join(hookRepo, "src"), { recursive: true });
fs.writeFileSync(path.join(hookRepo, ".gitignore"), ".codex/runtime/\n.codex/logs/\n");
fs.writeFileSync(path.join(hookRepo, "src", "allowed.ts"), "export const value = 1;\n");
fs.writeFileSync(path.join(hookRepo, "src", "outside.ts"), "export const outside = 1;\n");
fs.writeFileSync(
  path.join(hookRepo, "package.json"),
  JSON.stringify({ name: "hook-test", dependencies: {}, devDependencies: {} }, null, 2) + "\n",
);

mustRun("git", ["init", "-b", "main"], { cwd: hookRepo });
mustRun("git", ["config", "user.name", "PFM Test"], { cwd: hookRepo });
mustRun("git", ["config", "user.email", "pfm@example.test"], { cwd: hookRepo });
const hookRemote = path.join(temp, "hook-remote.git");
mustRun("git", ["init", "--bare", hookRemote]);
mustRun("git", ["remote", "add", "origin", hookRemote], { cwd: hookRepo });
mustRun("git", ["add", "."], { cwd: hookRepo });
mustRun("git", ["commit", "-m", "base"], { cwd: hookRepo });
mustRun("git", ["switch", "-c", "codex/policy-self-test"], { cwd: hookRepo });
mustRun("git", ["push", "origin", "codex/policy-self-test"], { cwd: hookRepo });
const baseHead = mustRun("git", ["rev-parse", "HEAD"], { cwd: hookRepo }).stdout.trim();

let sessionId = "policy-self-test";
const turnId = "turn-1";
const hook = (event, extra = {}, env = {}) => {
  const payload = JSON.stringify({
    session_id: sessionId,
    turn_id: turnId,
    cwd: hookRepo,
    hook_event_name: event,
    permission_mode: "default",
    ...extra,
  });
  const result = run("python3", [policy], { cwd: hookRepo, input: payload,
    env: { PFM_POLICY_TEST_ORIGIN: "https://github.com/bensmullen/personal-finance-app.git", ...env } });
  assert(result.status === 0, event + " hook failed: " + result.stderr);
  return JSON.parse(result.stdout || "{}");
};

const session = hook("SessionStart");
assert(
  session?.continue === true
    && String(session?.hookSpecificOutput?.additionalContext ?? "").includes("branch=codex/policy-self-test"),
  "SessionStart should expose repository state without requiring local verification tools",
);

const readOnly = hook("UserPromptSubmit", { prompt: "Please inspect the code." });
assert(
  String(readOnly?.hookSpecificOutput?.additionalContext ?? "").includes("read-only"),
  "non-task prompts should remain read-only",
);

const prompt = [
  "PFM_TASK_V3",
  "TASK_KIND: product",
  "TARGET_BRANCH: codex/policy-self-test",
  "DEPENDENCY_POLICY: locked",
  "",
  "ALLOWED_PATHS:",
  "- src/allowed.ts",
  "- src/new/**",
  "- package.json",
  "",
  "OBJECTIVE:",
  "Change the authorized implementation only.",
  "",
  "ACCEPTANCE:",
  "Authorized changes are committed and pushed.",
  "",
].join("\n");

const issueFixture = path.join(temp, "task-issue-49.md");
const nativeGoalAdmission = JSON.parse(fs.readFileSync(
  path.join(root, "test/fixtures/nativeGoalCiLoop/admission.json"), "utf8",
));
// Exercise the real policy and bounded ZIP decoder on the oldest supported
// Python in CI as well as through the unit shard.
mustRun("python3", [
  "-I", path.join(root, "test/fixtures/nativeGoalCiLoop/protocol.py"), policy, hookEntry,
], { timeout: 15_000 });
const goalIssueFixture = path.join(temp, "native-goal-issue.md");
fs.writeFileSync(goalIssueFixture, prompt.replace("\nALLOWED_PATHS:",
  "\n" + nativeGoalAdmission.marker + "\nALLOWED_PATHS:"));
const goalIssueEnv = { PFM_POLICY_TEST_ISSUE_BODY_FILE: goalIssueFixture };
const goalIssueRefusal = hook("UserPromptSubmit", {
  prompt: "PFM_TASK_ISSUE: 49", turn_id: "unqualified-goal",
  ...nativeGoalAdmission.hostFieldsWithoutVerifiedProvenance,
}, goalIssueEnv);
assert(goalIssueRefusal.decision === "block" &&
  goalIssueRefusal.reason.startsWith("NATIVE_GOAL_CI_SCOPE_UNVERIFIED"),
  "a synthetic issue source cannot activate native Goal CI");
assert(!fs.existsSync(path.join(hookRepo, ".codex/runtime/latest-task.json")),
  "unqualified native Goal opt-in must not prepare a receipt");

fs.writeFileSync(
  issueFixture,
  prompt + "\n## Semantic detail\nIssue-based semantic contract was injected by the policy hook.\n",
);
const issueAccepted = hook(
  "UserPromptSubmit",
  { prompt: "Please execute PFM_TASK_ISSUE: 49. Do not rely on multiline prompt transport.", turn_id: "issue-preview" },
  { PFM_POLICY_TEST_ISSUE_BODY_FILE: issueFixture },
);
assert(
  String(issueAccepted?.hookSpecificOutput?.additionalContext ?? "").includes("repository GitHub issue #49")
    && String(issueAccepted?.hookSpecificOutput?.additionalContext ?? "").includes("Issue-based semantic contract was injected"),
  "one-line task issue pointer should validate and inject the repository-owned contract: " + authorizationRefusal(issueAccepted),
);

// Regression: a human-readable UAT heading is not a PFM_TASK_V3 section.
// Catch this reviewer authoring error before telling the PM to restart Codex.
const invalidAcceptanceFixture = path.join(temp, "task-issue-invalid-acceptance.md");
const invalidAcceptance = prompt.replace(
  "\nACCEPTANCE:\n",
  "\nACCEPTANCE — latest PM UAT corrections:\n",
);
assert(invalidAcceptance !== prompt, "invalid acceptance fixture must modify the actual required header");
fs.writeFileSync(invalidAcceptanceFixture, invalidAcceptance);
const invalidAcceptanceIssue = hook(
  "UserPromptSubmit",
  { prompt: "PFM_TASK_ISSUE: 49" },
  { PFM_POLICY_TEST_ISSUE_BODY_FILE: invalidAcceptanceFixture },
);
assert(
  invalidAcceptanceIssue.decision === "block"
    && String(invalidAcceptanceIssue.reason).includes("TASK_ISSUE_INVALID")
    && String(invalidAcceptanceIssue.reason).includes("missing/empty ACCEPTANCE"),
  "descriptive ACCEPTANCE heading must be rejected as a missing required machine section",
);

const issueAmbiguous = hook(
  "UserPromptSubmit",
  { prompt: "PFM_TASK_ISSUE: 49 and PFM_TASK_ISSUE: 50" },
  { PFM_POLICY_TEST_ISSUE_BODY_FILE: issueFixture },
);
assert(
  issueAmbiguous.decision === "block" && String(issueAmbiguous.reason).includes("TASK_ISSUE_AMBIGUOUS"),
  "multiple task issue pointers must fail closed",
);

// Protect goal-framework authority and its verification from product/repair tasks.
// These are admission negatives; the usual pre/post-tool checks use the same
// CONTROL_PATHS classifier and must still enforce the saved per-task paths.
for (const protectedPath of [
  "docs/development/goal-framework/interfaces.md",
  "docs/development/goal-framework/safety-and-rollout.md",
  "docs/development/milestone-issue-register.json",
  "docs/development/milestone-issue-policy.md",
  "tools/roadmap/verify-issue-stage-register.mjs",
  "tools/roadmap/goal-issue-metadata.mjs",
  "tools/codex/goal-framework/authorization.mjs",
  "tools/codex/goal-framework/lifecycle.mjs",
  "tools/codex/goal-framework/workspace.mjs",
  "docs/development/goal-framework/execution.md",
  "test/goalFrameworkContracts.test.ts",
  "test/goalFrameworkLifecycle.test.ts",
  "test/goalFrameworkPlan.test.ts",
  "test/fixtures/goalFramework/contracts/cases.json",
  "docs/development/native-goal-ci-loop.md",
  "test/nativeGoalCiLoop.test.ts",
  "test/fixtures/nativeGoalCiLoop/admission.json",
  "test/goalIssueMetadata.test.ts",
  "test/milestoneIssueRegister.test.ts",
  // On typical macOS volumes these spellings can address the same files.
  "docs/development/GOAL-FRAMEWORK/interfaces.md",
  "docs/development/MILESTONE-ISSUE-REGISTER.json",
  "TOOLS/ROADMAP/goal-issue-metadata.mjs",
  "test/goalframeworkcontracts.test.ts",
  "agents.md",
]) {
  for (const taskKind of ["product", "repair"]) {
    const deniedPrompt = prompt.replace("TASK_KIND: product", "TASK_KIND: " + taskKind)
      .replace("- src/allowed.ts", "- " + protectedPath);
    const attempt = hook("UserPromptSubmit", {
      prompt: deniedPrompt,
      turn_id: "framework-guard-" + taskKind + "-" + protectedPath,
    });
    assert(attempt?.decision === "block"
      && String(attempt.reason ?? "").includes("control paths"),
    taskKind + " must not authorize framework authority path: " + protectedPath);
  }
}

const accepted = hook("UserPromptSubmit", { prompt });
assert(
  String(accepted?.hookSpecificOutput?.additionalContext ?? "").includes("task authorization accepted"),
  "valid V3 task should be accepted: " + authorizationRefusal(accepted),
);

const wrongBranch = hook(
  "UserPromptSubmit",
  { prompt },
  { PFM_POLICY_TEST_BRANCH: "main" },
);
assert(
  wrongBranch.decision === "block" && String(wrongBranch.reason).includes("TASK_BRANCH_MISMATCH"),
  "task should fail clearly when Codex is bound to the wrong branch/root",
);

const pre = (command) =>
  hook("PreToolUse", {
    tool_name: "Bash",
    tool_use_id: "tool-bash",
    tool_input: { command },
  });

for (const command of ["npm test", "npm run typecheck", "npm ci", "git switch main", "touch src/allowed.ts"]) {
  const result = pre(command);
  assert(
    result?.hookSpecificOutput?.permissionDecision === "deny",
    command + " should be denied",
  );
}

const mkdirAllowed = pre("mkdir -p src/new");
assert(JSON.stringify(mkdirAllowed) === "{}", "mkdir should be allowed only for an authorized subtree");

const mkdirBlocked = pre("mkdir -p src/not-allowed");
assert(
  mkdirBlocked?.hookSpecificOutput?.permissionDecision === "deny",
  "mkdir outside ALLOWED_PATHS should be denied",
);

const allowedPatch = hook("PreToolUse", {
  tool_name: "apply_patch",
  tool_use_id: "patch-allowed",
  tool_input: {
    command: "*** Begin Patch\n*** Update File: src/allowed.ts\n@@\n-export const value = 1;\n+export const value = 2;\n*** End Patch",
  },
});
assert(JSON.stringify(allowedPatch) === "{}", "authorized apply_patch should pass");

const blockedPatch = hook("PreToolUse", {
  tool_name: "apply_patch",
  tool_use_id: "patch-outside",
  tool_input: {
    command: "*** Begin Patch\n*** Update File: src/outside.ts\n@@\n-export const outside = 1;\n+export const outside = 2;\n*** End Patch",
  },
});
assert(
  blockedPatch?.hookSpecificOutput?.permissionDecision === "deny"
    && String(blockedPatch?.hookSpecificOutput?.permissionDecisionReason ?? "").includes("Out-of-scope"),
  "out-of-scope apply_patch should be blocked before mutation",
);

fs.writeFileSync(path.join(hookRepo, "src", "allowed.ts"), "export const value = 2;\n");
const allowedPost = hook("PostToolUse", {
  tool_name: "apply_patch",
  tool_use_id: "post-allowed",
  tool_input: { command: "allowed test mutation" },
  tool_response: {},
});
assert(JSON.stringify(allowedPost) === "{}", "authorized changed path should pass post-tool scope check");

fs.writeFileSync(path.join(hookRepo, "untracked-outside.txt"), "unexpected\n");
const untrackedPost = hook("PostToolUse", {
  tool_name: "Bash",
  tool_use_id: "post-untracked",
  tool_input: { command: "python helper" },
  tool_response: {},
});
assert(
  untrackedPost?.continue === false && String(untrackedPost?.stopReason ?? "").includes("SCOPE_VIOLATION"),
  "untracked out-of-scope files must be detected",
);
fs.rmSync(path.join(hookRepo, "untracked-outside.txt"));

fs.writeFileSync(
  path.join(hookRepo, "package.json"),
  JSON.stringify({ name: "hook-test", dependencies: { x: "1.0.0" }, devDependencies: {} }, null, 2) + "\n",
);
const dependencyPost = hook("PostToolUse", {
  tool_name: "Bash",
  tool_use_id: "post-dependency",
  tool_input: { command: "python helper" },
  tool_response: {},
});
assert(
  dependencyPost?.continue === false
    && String(dependencyPost?.stopReason ?? "").includes("DEPENDENCY_POLICY_VIOLATION"),
  "locked dependency declaration changes must be detected",
);
mustRun("git", ["restore", "package.json"], { cwd: hookRepo });

const safePush = hook("PermissionRequest", {
  tool_name: "Bash",
  tool_input: { command: "git push -u origin codex/policy-self-test", workdir: hookRepo,
    sandbox_permissions: "require_escalated", justification: "Publish the authorized feature branch" },
});
assert(
  safePush?.hookSpecificOutput?.decision?.behavior === "allow",
  "approved feature-branch push should be allowed",
);
assert(hook("PermissionRequest", {
  tool_name: "Bash", tool_input: { command: "git push -u origin codex/policy-self-test", workdir: temp },
}).hookSpecificOutput?.decision?.behavior === "deny", "publication permission must retain the exact worktree binding");

const unsafePush = hook("PermissionRequest", {
  tool_name: "Bash",
  tool_input: { command: "git push --force origin main" },
});
assert(
  unsafePush?.hookSpecificOutput?.decision?.behavior === "deny",
  "force/main push should be denied",
);

mustRun("git", ["add", "src/allowed.ts"], { cwd: hookRepo });
mustRun("git", ["commit", "-m", "implementation"], { cwd: hookRepo });
const implementationHead = mustRun("git", ["rev-parse", "HEAD"], { cwd: hookRepo }).stdout.trim();

const incompleteStop = hook("Stop", {
  last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED",
  stop_hook_active: false,
});
assert(
  incompleteStop.decision === "block"
    && String(incompleteStop.reason).includes("origin tracking branch"),
  "COMPLETE must be rejected until implementation is pushed/shared",
);

// Publish to the actual local bare origin, not just a spoofed tracking ref.
// Closed-task reauthorization must compare both refs with live origin.
mustRun("git", ["push", "-u", "origin", "codex/policy-self-test"], { cwd: hookRepo });
assert(mustRun("git", ["rev-parse", "@{u}"], { cwd: hookRepo }).stdout.trim() === implementationHead,
  "self-test publication must leave real origin and tracking refs at the implementation head");

const goalContinuation = {
  turn_id: "unverified-native-continuation",
  ...nativeGoalAdmission.hostFieldsWithoutVerifiedProvenance,
};
const goalPointer = path.join(hookRepo, ".codex/runtime/latest-task.json");
function assertGoalDoesNotInheritWriter() {
  const pointerBefore = fs.readFileSync(goalPointer);
  for (const session_id of [sessionId, "foreign-goal-session"]) {
    const identity = { ...goalContinuation, session_id };
    const issue = hook("UserPromptSubmit", { ...identity, prompt: "PFM_TASK_ISSUE: 49" }, goalIssueEnv);
    assert(issue.decision === "block" && issue.reason.startsWith("NATIVE_GOAL_CI_SCOPE_UNVERIFIED"),
      "a marked issue must not upgrade an existing or historical receipt");
    const synthetic = hook("UserPromptSubmit", { ...identity, prompt: "Continue the active Goal." });
    assert(synthetic.hookSpecificOutput?.additionalContext.includes("read-only"),
      "an apparent automatic prompt does not establish V3 authority");
    const repair = hook("PreToolUse", {
      ...identity, tool_name: "Bash", tool_use_id: "unverified-repair-push",
      tool_input: { command: "git push origin codex/policy-self-test" },
    });
    assert(repair.hookSpecificOutput?.permissionDecision === "deny",
      "a different turn cannot publish under the previous turn's receipt");
    const stop = hook("Stop", {
      ...identity, last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED",
    });
    assert(stop.decision === "block", "an unverified Goal turn must not complete the writer's task");
  }
  assert(fs.readFileSync(goalPointer).equals(pointerBefore), "unverified Goal events must preserve the receipt pointer");
}

assertGoalDoesNotInheritWriter();
for (const command of [
  "gh run view 123 --repo bensmullen/personal-finance-app",
  "gh pr merge 10 --repo bensmullen/personal-finance-app",
  "gh api --method POST repos/bensmullen/personal-finance-app/pulls/10/reviews",
  "gh run view 123; git push origin codex/policy-self-test",
  "node tools/codex/native-ci-continuation.mjs",
]) {
  assert(pre(command).hookSpecificOutput?.permissionDecision === "deny",
    "ordinary AL-003 must continue to deny post-publication operation: " + command);
}

const completeStop = hook("Stop", {
  last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED",
  stop_hook_active: false,
});
assert(completeStop?.continue === true, "mechanically complete/pushed task should be allowed to stop");
assertGoalDoesNotInheritWriter();

const missingStatus = hook("Stop", {
  last_assistant_message: "Finished.",
  stop_hook_active: false,
});
assert(
  missingStatus.decision === "block" && String(missingStatus.reason).includes("TASK_STATUS: BLOCKED"),
  "Stop hook should require explicit completion or blocker status",
);

const blockedStop = hook("Stop", {
  last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: external semantic decision required",
  stop_hook_active: false,
});
assert(blockedStop?.continue === true, "explicit clean BLOCKED state should be allowed");

sessionId = "policy-self-test-checkpoint";
assert(hook("UserPromptSubmit", { prompt }).hookSpecificOutput, "checkpoint fixture needs a fresh session grant");
assert(JSON.stringify(pre("mkdir -p src/new")) === "{}", "checkpoint fixture admits a write first");
fs.writeFileSync(path.join(hookRepo, "src", "allowed.ts"), "export const value = 3;\n");
const dirtyBlocked = hook("Stop", {
  last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: external semantic decision required",
  stop_hook_active: false,
});
assert(
  dirtyBlocked.continue === true
    && mustRun("git", ["status", "--porcelain"], { cwd: hookRepo }).stdout === ""
    && mustRun("git", ["log", "-1", "--format=%B"], { cwd: hookRepo }).stdout.includes("PFM-Checkpoint: true")
    && mustRun("git", ["rev-parse", "HEAD"], { cwd: hookRepo }).stdout
      === mustRun("git", ["rev-parse", "@{u}"], { cwd: hookRepo }).stdout,
  "normal BLOCKED must checkpoint authorized work and push it",
);
const checkpointComplete = hook("Stop", {
  last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED",
});
assert(checkpointComplete.decision === "block" && checkpointComplete.reason.includes("no implementation commit"),
  "checkpoint alone must never satisfy COMPLETE");

// Each recovery scenario has an isolated local bare origin; no network publication.
const realGit = mustRun("sh", ["-c", "command -v git"]).stdout.trim();
let recoveryIndex = 0;
const edit = { tool_name: "apply_patch",
  tool_input: { command: "*** Begin Patch\n*** Update File: src/allowed.ts\n@@\n-export const value = 2;\n+export const value = 3;\n*** End Patch" } };
const recoveryFixture = ({ initial = "active", issueBody = prompt } = {}) => {
  const directory = path.join(temp, "recovery-" + ++recoveryIndex);
  const repository = path.join(directory, "repo");
  const remote = path.join(directory, "remote.git");
  fs.mkdirSync(directory);
  mustRun("git", ["clone", "--branch", "codex/policy-self-test", hookRepo, repository]);
  const git = (...args) => mustRun("git", args, { cwd: repository }).stdout.trim();
  git("config", "user.name", "PFM Test");
  git("config", "user.email", "pfm@example.test");
  mustRun("git", ["init", "--bare", remote]);
  git("remote", "set-url", "origin", remote);
  git("push", "-u", "origin", "codex/policy-self-test");
  const bin = path.join(directory, "bin");
  const log = path.join(directory, "git-calls.txt");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"),
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PFM_TEST_GIT_LOG"\nexec "' + realGit + '" "$@"\n', { mode: 0o755 });
  const issue = path.join(directory, "issue.md");
  fs.writeFileSync(issue, issueBody);
  const fixtureEnv = { PFM_POLICY_TEST_ORIGIN: "https://github.com/bensmullen/personal-finance-app.git",
    PFM_POLICY_TEST_ISSUE_BODY_FILE: issue, PFM_TEST_GIT_LOG: log,
    PATH: bin + path.delimiter + process.env.PATH };
  const invoke = (event, extra = {}, env = {}, script = policy) => {
    const result = mustRun("python3", [script], { cwd: repository,
      input: JSON.stringify({ cwd: repository, session_id: "recovery", turn_id: "first",
        hook_event_name: event, ...extra }),
      env: { ...fixtureEnv, ...env } });
    return JSON.parse(result.stdout);
  };
  const start = (extra = {}) => invoke("UserPromptSubmit", { prompt: "PFM_TASK_ISSUE: 85", ...extra });
  const claim = (extra = {}) => invoke("PreToolUse", { ...edit, ...extra });
  const entry = ({ extra = {}, env = {}, seconds = 7.5, child = policy, input } = {}) => {
    const launch = `import runpy, sys
from pathlib import Path
entry, child, root, seconds = sys.argv[1:]
sys.exit(runpy.run_path(entry)['main'](Path(child), Path(root).resolve(), float(seconds)))`;
    return run("python3", ["-I", "-c", launch, hookEntry, child, repository, String(seconds)], {
      cwd: repository, timeout: 10_000, env: { ...fixtureEnv, ...env },
      input: input ?? JSON.stringify({ cwd: repository, hook_event_name: "PreToolUse", session_id: "recovery",
        turn_id: "first", tool_use_id: "native-patch", ...edit, ...extra }),
    });
  };
  if (initial !== "none") {
    const accepted = start();
    assert(accepted.hookSpecificOutput?.additionalContext.includes("authorization accepted"),
      "clean starts unchanged: " + authorizationRefusal(accepted));
    if (initial === "active") assert(JSON.stringify(claim()) === "{}", "fixture admits first writer");
  }
  const dirty = () => fs.appendFileSync(path.join(repository, "src/allowed.ts"), "// interrupted work\n");
  const snapshot = () => ({ head: git("rev-parse", "HEAD"), status: git("status", "--porcelain=v1"),
    diff: git("diff"), staged: git("diff", "--cached") });
  const assertNoUnsafeCommands = () => {
    const calls = fs.readFileSync(log, "utf8").split("\n");
    assert(!calls.some((line) => /^(reset|clean|stash|checkout|switch|rebase|merge |cherry-pick|restore)\b/.test(line)
      || /--force|--amend|--delete/.test(line)), "recovery must not discard/rewrite/force work");
  };
  return { directory, repository, remote, git, invoke, start, claim, entry, dirty, snapshot, issue, log, assertNoUnsafeCommands };
};

// Native CI stays default-off, and the implementing issue cannot activate
// itself. The positive lifecycle uses a disposable merged baseline and
// synthetic native host results, never a live Codex or GitHub invocation.
const nativeCommand = 'node tools/codex/native-ci-continuation.mjs';
const nativeHost = path.join(root, 'test/fixtures/nativeCiContinuation/hook-host.py');
const nativePrompt = ['PFM_TASK_V3', 'TASK_KIND: framework', 'TARGET_BRANCH: codex/policy-self-test',
  'DEPENDENCY_POLICY: locked', 'NATIVE_CI_CONTINUATION: native-ci-repair-v1', 'ALLOWED_PATHS:',
  '- test/nativeCiPilot.test.ts', '- test/fixtures/nativeCiContinuation/pilot/**', 'OBJECTIVE:', 'Synthetic nonfinancial native CI trial', 'ACCEPTANCE:',
  'Complete selected CI on new head'].join('\n');
const nativePayload = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const nativeDenied = (result) => result?.hookSpecificOutput?.permissionDecision === 'deny';
{
  const f = recoveryFixture();
  assert(nativeDenied(f.invoke('PreToolUse', nativePayload(nativeCommand))), 'ordinary V3 cannot observe CI');
}
{
  const f = recoveryFixture({ initial: 'none' });
  fs.writeFileSync(f.issue, nativePrompt);
  assert(f.start().decision === 'block', 'unmerged opt-in cannot activate');
  assert(f.invoke('UserPromptSubmit', { prompt: nativePrompt }).decision === 'block', 'inline opt-in cannot activate');
}

function nativeFixture(preexisting = false) {
  const f = recoveryFixture({ initial: 'none' });
  for (const name of ['.codex/hooks/pfm-policy.py', '.codex/hooks/pfm-hook-entry.py', 'tools/codex/native-ci-continuation.mjs',
    '.codex/config.toml', '.github/workflows/test.yml', 'tools/ci/verification-plan.mjs', 'tools/ci/goal-framework-evidence.mjs',
    'tools/ci/test-shard-config.mjs', 'tools/ci/collect-test-durations.mjs', 'tools/ci/plan-test-shards.mjs',
    'tools/codex/goal-framework/events.mjs', 'tools/codex/goal-framework/contracts.mjs', 'tools/codex/goal-framework/schemas/v1.mjs',
    'tools/codex/goal-framework/cli-entrypoint.mjs']) {
    const dest = path.join(f.repository, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, name), dest);
  }
  f.git('add', '-A'); f.git('commit', '-m', 'synthetic independently merged native tooling');
  f.git('push', 'origin', 'HEAD:refs/heads/main');
  f.git('fetch', 'origin', 'main');
  f.git('push', '-u', 'origin', 'codex/policy-self-test');
  fs.writeFileSync(f.issue, nativePrompt);
  const start = (extra = {}, env = {}) => f.invoke('UserPromptSubmit', { prompt: 'PFM_TASK_ISSUE: 85', ...extra }, env, nativeHost);
  assert(f.start().reason === 'NATIVE_CI_TEST_SOURCE_FORBIDDEN', 'legacy fixture environment cannot authenticate opt-in');
  if (preexisting) {
    fs.appendFileSync(path.join(f.repository, 'src/allowed.ts'), '// unrelated branch history\n');
    f.git('add', 'src/allowed.ts'); f.git('commit', '-m', 'unrelated preexisting history');
    f.git('push', 'origin', 'codex/policy-self-test');
    assert(start().reason === 'NATIVE_CI_BASELINE_SCOPE_VIOLATION', 'pilot cannot inherit unrelated preexisting commits');
    return f;
  }
  const state = () => {
    const runtime = path.join(f.repository, '.codex/runtime');
    const pointer = JSON.parse(fs.readFileSync(path.join(runtime, 'latest-task.json'), 'utf8'));
    return JSON.parse(fs.readFileSync(path.join(runtime, pointer.path), 'utf8'));
  };
  let id = 0;
  const pre = (tool, env = {}) => {
    const payload = { ...tool, tool_use_id: 'native-ci-' + ++id };
    const response = f.entry({ extra: payload, child: nativeHost, env });
    assert(response.status === 0, 'native fixture policy entry failed: ' + response.stderr);
    return { payload, decision: JSON.parse(response.stdout) };
  };
  const post = (payload, response, env = {}) => f.invoke('PostToolUse', { ...payload, tool_response: response }, env, nativeHost);
  const admit = (tool) => {
    const { payload, decision } = pre(tool);
    assert(JSON.stringify(decision) === '{}', 'native fixture admission: ' + JSON.stringify(decision));
    return payload;
  };
  const objective = 'PFM issue #85 bounded native CI repair qualification';
  let tokens = 0;
  const goal = (tool_name, tool_input, status = 'active') => {
    const payload = admit({ tool_name, tool_input });
    post(payload, { goal: { objective, token_budget: 60000, tokens_used: ++tokens, status } });
  };
  const usage = () => goal('get_goal', {});
  const testFile = path.join(f.repository, 'test/nativeCiPilot.test.ts');
  const patch = { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: test/nativeCiPilot.test.ts\n+// synthetic\n*** End Patch' } };
  assert(start({ prompt: 'PFM_TASK_ISSUE: 466' }).decision === 'block', 'issue 466 cannot opt itself in');
  assert(start({}, { PFM_NATIVE_FIXTURE_NO_TOKEN: '1' }).decision === 'block', 'missing credential cannot admit the trial');
  assert(start().hookSpecificOutput?.additionalContext.includes('Named synthetic native CI opt-in'), 'merged named issue prepared');
  assert(start({ session_id: 'foreign' }).decision === 'block', 'prepared native receipt cannot be replaced');
  assert(nativeDenied(pre({ tool_name: 'apply_patch', tool_input: { command:
    '*** Begin Patch\n*** Add File: test/fixtures/nativeCiContinuation/pilot/AGENTS.md\n+synthetic\n*** End Patch' } }).decision),
  'synthetic subtree cannot authorize nested agent instructions');
  assert(nativeDenied(pre(nativePayload(nativeCommand)).decision), 'prepared receipt cannot probe');
  const first = admit(patch);
  fs.mkdirSync(path.dirname(testFile), { recursive: true }); fs.writeFileSync(testFile, '// synthetic\n');
  post(first, { exit_code: 0 });
  assert(state().ACTIVE, 'first edit owns native writer');
  assert(start({ session_id: 'foreign' }).decision === 'block', 'foreign writer is rejected');
  assert(start({ turn_id: 'second' }).decision === 'block', 'same session cannot reset CI budget by new turn');
  assert(start({ prompt: 'PFM_TASK_ISSUE: 86', turn_id: 'second' }).decision === 'block', 'another issue cannot take the writer');
  f.git('add', 'test/nativeCiPilot.test.ts'); f.git('commit', '-m', 'synthetic trial');
  const push = 'git push -u origin codex/policy-self-test';
  const initialPush = admit(nativePayload(push));
  f.git('push', '-u', 'origin', 'codex/policy-self-test'); post(initialPush, { exit_code: 0 });
  const pr = admit(nativePayload('gh pr create --repo bensmullen/personal-finance-app --base main --head codex/policy-self-test --draft --title fixture --body fixture'));
  post(pr, 'https://github.com/bensmullen/personal-finance-app/pull/27');
  assert(nativeDenied(pre(nativePayload(nativeCommand)).decision), 'native usage required before observation');
  goal('create_goal', { objective, token_budget: 60000 });
  const flags = { spec: false, architecture: false, tooling: false, typecheck: true, unit: true,
    build: false, feasibility: false, e2e: false };
  const probe = (outcome, run, signature = 'a'.repeat(64), changes = {}, env = {}) => {
    usage();
    const payload = admit(nativePayload(nativeCommand));
    const receipt = state(), ci = receipt.NATIVE_CI;
    const jobs = ['verification-plan', 'test', 'typecheck', ...Array.from({ length: 6 }, (_, i) => `unit (shard ${i + 1}/6)`)]
      .map((name, i) => ({ id: i + 1, name, conclusion: outcome === 'FAIL' && ['test', 'unit (shard 3/6)'].includes(name) ? 'failure' : 'success' }));
    const signatures = outcome === 'FAIL' ? [['unit (shard 3/6)', [[0, signature]]]] : [];
    const report = { authorization: receipt.AUTHORIZATION_ID, nonce: ci.pending.nonce, issue: ci.issue,
      pr: ci.pr, head: ci.head, base: ci.base, integration: createHash('sha1').update(ci.head + ci.base).digest('hex'), run, attempt: 1,
      workflow: 10, check_suite: run + 5000, status: outcome,
      ...(outcome === 'PENDING' ? {} : { flags, jobs, shards: jobs.filter((job) => job.name.startsWith('unit (')).map((job) =>
        ({ name: job.name, artifact: 'github-artifact:' + job.id, digest: 'd'.repeat(64), assignment: 'e'.repeat(64),
          outcome: job.conclusion === 'success' ? 'PASS' : 'FAIL' })), failure_signatures: signatures,
        fingerprint: outcome === 'FAIL' ? createHash('sha256').update(JSON.stringify(signatures)).digest('hex') : null }) };
    post(payload, 'PFM_NATIVE_CI_RESULT ' + JSON.stringify({ ...report, ...changes }),
      { PFM_NATIVE_FIXTURE_LIVE_REPORT: JSON.stringify(report), ...env });
    return state().NATIVE_CI;
  };
  const repair = () => {
    usage();
    const edit = admit({ tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: test/nativeCiPilot.test.ts\n@@\n+// repair\n*** End Patch' } });
    fs.appendFileSync(testFile, '// repair\n'); post(edit, { exit_code: 0 });
    usage(); const add = admit(nativePayload('git add test/nativeCiPilot.test.ts'));
    f.git('add', 'test/nativeCiPilot.test.ts'); post(add, { exit_code: 0 });
    usage(); const commit = admit(nativePayload('git commit -m repair'));
    f.git('commit', '-m', 'repair'); post(commit, { exit_code: 0 });
    usage(); const publish = admit(nativePayload(push));
    f.git('push', '-u', 'origin', 'codex/policy-self-test'); post(publish, { exit_code: 0 });
    assert(state().NATIVE_CI.phase === 'AWAIT_CI' && !state().NATIVE_CI.run, 'new head invalidates old run');
  };
  const stop = (complete = false) => f.invoke('Stop', { last_assistant_message: complete
    ? 'TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED' : 'TASK_STATUS: BLOCKED\nBLOCKER: synthetic stop' }, {}, nativeHost);
  return { ...f, start, state, pre, post, admit, usage, probe, repair, stop, goal, objective };
}

nativeFixture(true);
{
  const f = nativeFixture();
  assert(f.probe('FAIL', 100).phase === 'REPAIR', 'complete shard red grants one repair');
  f.repair();
  assert(f.probe('PASS', 101).reason === 'PASS', 'new exact-head complete green is terminal');
  f.goal('update_goal', { status: 'complete' }, 'complete');
  assert(f.stop(true).continue === true && !f.state().ACTIVE, 'actual Stop closes the green receipt');
  assert(nativeDenied(f.pre(nativePayload(nativeCommand)).decision), 'closed receipt cannot observe again');
  assert(f.start({ session_id: 'fresh' }).decision === 'block', 'closed opt-in cannot be restarted with fresh budget');
  f.assertNoUnsafeCommands();
}
for (const [reason, changes] of [['CI_IDENTITY_CHANGED', { attempt: 2 }], ['CI_IDENTITY_CHANGED', { head: 'd'.repeat(40) }],
  ['CI_IDENTITY_CHANGED', { pr: 28 }], ['CI_RESULT_UNVERIFIED', { nonce: 'f'.repeat(32) }],
  ['CI_OBSERVATION_UNCERTAIN', { status: 'BLOCKED', reason: 'PASS' }],
  ['CI_EVIDENCE_INVALID', { flags: { spec: false, architecture: false, tooling: false, typecheck: false, unit: false,
    build: false, feasibility: false, e2e: false } }], ['CI_SELECTED_JOB_MISSING', { jobs: [{ id: 1, name: 'verification-plan', conclusion: 'success' },
    { id: 2, name: 'test', conclusion: 'success' }] }]]) {
  const f = nativeFixture();
  assert(f.probe('PASS', 100, undefined, changes).reason === reason, 'uncertain observation closes repair authority');
  assert(f.stop().continue === true && !f.state().ACTIVE, 'uncertain CI preserves clean closed checkpoint');
  f.assertNoUnsafeCommands();
}
{
  const f = nativeFixture();
  assert(f.probe('PASS', 100, undefined, {}, { PFM_NATIVE_FIXTURE_JOB_CHANGED: '1' }).reason === 'CI_JOB_INVENTORY_CHANGED',
    'a matching tool nonce cannot substitute a different live job inventory');
  assert(f.stop().continue === true && !f.state().ACTIVE, 'forged disposition preserves closed checkpoint');
}
{
  const f = nativeFixture();
  assert(f.probe('FAIL', 100, undefined, { failure_signatures: [] }).reason === 'CI_FAILURE_EVIDENCE_INCOMPLETE',
    'red result must retain scoped diagnostics for every failed child');
  assert(f.stop().continue === true, 'incomplete diagnostics stop without cleanup');
}
{
  const f = nativeFixture();
  assert(f.probe('PASS', 100, undefined, {}, { PFM_NATIVE_FIXTURE_EXPIRE_PROBE: '1' }).reason === 'PROBE_TIME_EXHAUSTED',
    'late observer result cannot authorize acceptance');
  assert(f.stop().continue === true, 'probe deadline preserves checkpoint');
}
{
  const f = nativeFixture();
  for (let index = 0; index < 2; index++) { assert(f.probe('FAIL', 100 + index).phase === 'REPAIR', 'bounded repeat admitted'); f.repair(); }
  assert(f.probe('FAIL', 102).reason === 'UNCHANGED_FAILURE_REPEATED_TWICE', 'third identical fingerprint terminates');
  assert(f.stop().continue === true, 'repeat stop preserves work');
}
{
  const f = nativeFixture();
  for (let index = 0; index < 5; index++) { assert(f.probe('FAIL', 100 + index, String(index).repeat(64)).phase === 'REPAIR', 'bounded repair admitted'); f.repair(); }
  assert(f.probe('FAIL', 105, '9'.repeat(64)).reason === 'REPAIR_ATTEMPTS_EXHAUSTED', 'sixth red cannot grant sixth repair');
  assert(f.stop().continue === true, 'exhaustion stop preserves work');
}
{
  const f = nativeFixture();
  f.probe('FAIL', 100); f.usage();
  assert(nativeDenied(f.pre(edit).decision) && f.state().NATIVE_CI.reason === 'SCOPE_VIOLATION', 'out-of-scope repair terminates');
  assert(f.stop().continue === true, 'scope refusal preserves checkpoint');
}
{
  const f = nativeFixture();
  f.probe('FAIL', 100); f.usage();
  fs.appendFileSync(f.issue, '\nchanged source authority\n');
  const tool = { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: test/nativeCiPilot.test.ts\n@@\n+// repair\n*** End Patch' } };
  assert(nativeDenied(f.pre(tool).decision) && f.state().NATIVE_CI.reason === 'TASK_SOURCE_CHANGED', 'changed issue cannot grant repair');
}
{
  const f = nativeFixture();
  assert(f.probe('PENDING', 100).phase === 'AWAIT_CI', 'pending run grants no repair');
  assert(f.probe('PASS', 101).reason === 'CI_IDENTITY_CHANGED', 'a different run cannot replace an observed pending run');
  assert(f.stop().continue === true, 'changed run preserves the branch');
}
{
  const f = nativeFixture();
  f.usage();
  const payload = f.admit(nativePayload(nativeCommand));
  const permission = f.invoke('PermissionRequest', { ...payload, tool_use_id: 'foreign-tool' }, {}, nativeHost);
  assert(permission.hookSpecificOutput?.decision?.behavior === 'deny', 'a different tool cannot consume a probe reservation');
  assert(f.start({ session_id: 'after-exit' }).decision === 'block' && f.state().NATIVE_CI.pending.tool_use_id === payload.tool_use_id,
    'a disconnected process cannot be replaced while its observation is outstanding');
  assert(f.invoke('SessionStart', { session_id: 'restarted' }, {}, nativeHost).continue === false,
    'native SessionStart reentry stops while the original receipt is outstanding');
  assert(nativeDenied(f.pre({ tool_name: 'get_goal', tool_input: {} }).decision), 'unobserved tool result cannot retry');
  assert(f.state().NATIVE_CI.unresolved_tool.tool_use_id === payload.tool_use_id, 'unobserved reservation retained');
  assert(f.stop().continue === true, 'unobserved observation closes safely');
}
{
  const f = nativeFixture();
  f.usage();
  const payload = f.admit(nativePayload(nativeCommand));
  f.post({ ...payload, tool_use_id: 'wrong-result' }, { exit_code: 0 });
  assert(f.state().NATIVE_CI.reason === 'TOOL_RESULT_IDENTITY_CHANGED', 'a different tool result cannot release observation');
  assert(f.stop().continue === true, 'mismatched result stops without retry');
}
{
  const f = nativeFixture();
  f.usage();
  assert(nativeDenied(f.pre(nativePayload(nativeCommand), { PFM_NATIVE_FIXTURE_NO_TOKEN: '1' }).decision) &&
    f.state().NATIVE_CI.reason === 'CI_AUTH_UNAVAILABLE', 'missing credentials invalidate observation authority');
  assert(f.stop().continue === true, 'missing credentials preserve checkpoint');
}
{
  const f = nativeFixture();
  const payload = f.admit({ tool_name: 'get_goal', tool_input: {} });
  f.post(payload, { goal: { objective: f.objective, token_budget: 60000, tokens_used: 60000, status: 'active' } });
  assert(f.state().NATIVE_CI.reason === 'NATIVE_GOAL_BUDGET_EXHAUSTED_OR_INACTIVE', 'native token ceiling stops the task');
  assert(f.stop().continue === true, 'usage stop closes without cleanup');
}
{
  const f = nativeFixture();
  assert(nativeDenied(f.pre({ tool_name: 'get_goal', tool_input: {} }, { PFM_NATIVE_FIXTURE_EXPIRE_WALL: '1' }).decision),
    'wall-time ceiling stops new tool admission');
  assert(f.state().NATIVE_CI.reason === 'WALL_TIME_EXHAUSTED' && f.stop().continue === true, 'wall-time stop is durable');
}
{
  const f = nativeFixture();
  f.probe('FAIL', 100); f.usage();
  const tool = { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: test/nativeCiPilot.test.ts\n@@\n+// repair\n*** End Patch' } };
  assert(nativeDenied(f.pre(tool, { PFM_NATIVE_FIXTURE_PR_CHANGED: '1' }).decision) &&
    f.state().NATIVE_CI.reason === 'CI_SUBJECT_CHANGED_BEFORE_REPAIR', 'PR drift blocks repair even after observed red');
  assert(f.stop().continue === true, 'PR drift preserves the task');
}

// Exact same-boundary ref consolidation: exercise the real policy entry.
// All refs and transport replies are disposable.
const admissionBranch = "codex/policy-self-test";
const admissionRef = "refs/heads/" + admissionBranch;
const admissionMain = "refs/heads/main";
const remoteCalls = f => fs.readFileSync(f.log, "utf8").split("\n")
  .filter(line => line.startsWith("ls-remote "));
const resetRemoteTrace = f => fs.writeFileSync(f.log, "");
const assertOnePreparedRead = f => {
  const expected = "ls-remote --exit-code --refs origin " + admissionRef + " " + admissionMain;
  assert(JSON.stringify(remoteCalls(f)) === JSON.stringify([expected]),
    "prepared checkpoint uses one exact feature/main observation");
};
const unpublishedFixture = () => {
  const f = recoveryFixture({ initial: "none" });
  const head = f.git("rev-parse", "HEAD");
  mustRun("git", ["--git-dir", f.remote, "update-ref", admissionMain, head]);
  mustRun("git", ["--git-dir", f.remote, "update-ref", "-d", admissionRef]);
  f.git("update-ref", "refs/remotes/origin/main", head);
  f.git("update-ref", "-d", "refs/remotes/origin/" + admissionBranch);
  f.git("config", "--unset", "branch." + admissionBranch + ".remote");
  f.git("config", "--unset", "branch." + admissionBranch + ".merge");
  return f;
};
const stoppedMessage = "TASK_STATUS: BLOCKED\nBLOCKER: fixture stopped before writing";
for (const published of [true, false]) {
  const f = published ? recoveryFixture({ initial: "none" }) : unpublishedFixture();
  const before = f.snapshot();
  resetRemoteTrace(f);
  const first = f.start();
  assert(first.hookSpecificOutput, "combined observation admits correct checkpoint: " + authorizationRefusal(first));
  assertOnePreparedRead(f);
  resetRemoteTrace(f);
  assert(f.invoke("Stop", { last_assistant_message: stoppedMessage }).continue === true,
    "prepared Stop closes with the same exact ref rules");
  assertOnePreparedRead(f);
  const fresh = { session_id: "combined-ref-fresh" };
  const runtime = path.join(f.repository, ".codex/runtime");
  const oldPointer = JSON.parse(fs.readFileSync(path.join(runtime, "latest-task.json")));
  const oldReceiptPath = path.join(runtime, oldPointer.path);
  const oldBytes = fs.readFileSync(oldReceiptPath);
  resetRemoteTrace(f);
  assert(f.start(fresh).hookSpecificOutput, "fresh session prepares from the stopped checkpoint");
  assertOnePreparedRead(f);
  const newPointer = JSON.parse(fs.readFileSync(path.join(runtime, "latest-task.json")));
  const newBytes = fs.readFileSync(path.join(runtime, newPointer.path));
  const newState = JSON.parse(newBytes);
  assert(newState.PREPARED && !newState.ACTIVE && newState.BASE_HEAD === before.head &&
    /^[a-f0-9]{64}$/.test(newState.PREPARED_INDEX_SHA256) &&
    createHash("sha256").update(newBytes).digest("hex") === newPointer.sha256 &&
    fs.readFileSync(oldReceiptPath).equals(oldBytes) && JSON.stringify(f.snapshot()) === JSON.stringify(before),
    "fresh prompt pins clean checkpoint and preserves closed historical receipt");
  resetRemoteTrace(f);
  const admitted = f.entry({ extra: fresh });
  assert(admitted.status === 0 && JSON.stringify(JSON.parse(admitted.stdout)) === "{}",
    "actual entry admits a correct " + (published ? "published" : "unpublished") + " checkpoint");
  assertOnePreparedRead(f);
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const pointer = JSON.parse(fs.readFileSync(latest));
  const record = fs.readFileSync(path.join(path.dirname(latest), pointer.path));
  const state = JSON.parse(record);
  assert(state.ACTIVE && !state.PREPARED && state.ADMISSION_TOOL_USE_ID === "native-patch" &&
    createHash("sha256").update(record).digest("hex") === pointer.sha256 &&
    JSON.stringify(f.snapshot()) === JSON.stringify(before),
    "one live ref observation preserves checkpoint and durable ACTIVE acknowledgement");
}

// Closed published prompt must not accept the unpublished-main fallback,
// malformed or incomplete observations, or a changed local checkpoint.
{
  const f = recoveryFixture({ initial: "prepared" });
  assert(f.invoke("Stop", { last_assistant_message: stoppedMessage }).continue === true,
    "closed published negative fixture stops");
  const runtime = path.join(f.repository, ".codex/runtime");
  const latest = path.join(runtime, "latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const recordPath = path.join(runtime, JSON.parse(pointer).path);
  const receipt = fs.readFileSync(recordPath);
  const before = f.snapshot();
  const head = before.head;
  const previous = f.git("rev-parse", "HEAD^");
  const remoteBefore = f.git("ls-remote", "--refs", "origin", admissionRef, admissionMain);
  const featureRow = head + "\t" + admissionRef + "\n";
  const mainRow = head + "\t" + admissionMain + "\n";
  const shim = path.join(f.directory, "bin/git");
  fs.writeFileSync(shim, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PFM_TEST_GIT_LOG"\n' +
    'if [ "$1" = ls-remote ]; then\n' +
    '  if [ "$PFM_TEST_REMOTE_STALL" = 1 ]; then exec sleep 60; fi\n' +
    '  if [ -n "$PFM_TEST_REMOTE_DRIFT" ]; then printf "// drift\\n" >> "$PFM_TEST_REMOTE_DRIFT"; fi\n' +
    '  printf "%s" "$PFM_TEST_REMOTE_REPLY"; exit "$PFM_TEST_REMOTE_STATUS"\nfi\n' +
    'exec "' + realGit + '" "$@"\n', { mode: 0o755 });
  const fresh = { prompt: "PFM_TASK_ISSUE: 85", session_id: "closed-fresh", turn_id: "second" };
  const assertReceiptPreserved = () => assert(fs.readFileSync(latest, "utf8") === pointer &&
    fs.readFileSync(recordPath).equals(receipt) && !fs.existsSync(path.join(runtime, "closed-fresh-second.json")),
    "closed prompt refusal preserves pointer, closed receipt and absence of new grant");
  const assertPreserved = () => {
    assertReceiptPreserved();
    assert(JSON.stringify(f.snapshot()) === JSON.stringify(before), "closed prompt refusal preserves Git");
  };
  for (const [label, reply, status] of [
    ["transport failure", featureRow, 128],
    ["missing ref exit", featureRow, 2],
    ["empty success", "", 0],
    ["main cannot substitute for published feature", mainRow, 0],
    ["malformed SHA", "invalid\t" + admissionRef + "\n", 0],
    ["unterminated response", featureRow.trimEnd(), 0],
    ["duplicate feature", featureRow + featureRow, 0],
    ["duplicate main", featureRow + mainRow + mainRow, 0],
    ["unexpected ref", featureRow + head + "\trefs/heads/unexpected\n", 0],
    ["stale feature", previous + "\t" + admissionRef + "\n" + mainRow, 0],
  ]) {
    resetRemoteTrace(f);
    const result = f.invoke("UserPromptSubmit", fresh,
      { PFM_TEST_REMOTE_REPLY: reply, PFM_TEST_REMOTE_STATUS: String(status) });
    assert(result.decision === "block", "closed prompt rejects " + label);
    assertOnePreparedRead(f);
    assertPreserved();
  }
  resetRemoteTrace(f);
  const timeout = f.invoke("UserPromptSubmit", fresh, { PFM_TEST_REMOTE_STALL: "1" });
  assert(timeout.decision === "block" && timeout.reason.includes("HOOK_GIT_DEADLINE"),
    "closed prompt's live ref query remains bounded");
  assertOnePreparedRead(f);
  assertPreserved();

  const allowedPath = path.join(f.repository, "src/allowed.ts");
  const original = fs.readFileSync(allowedPath);
  resetRemoteTrace(f);
  const drift = f.invoke("UserPromptSubmit", fresh, { PFM_TEST_REMOTE_REPLY: featureRow,
    PFM_TEST_REMOTE_STATUS: "0", PFM_TEST_REMOTE_DRIFT: allowedPath });
  assert(drift.decision === "block" && drift.reason.includes("STATE_DIRTY"),
    "closed prompt rechecks the pinned local checkpoint before saving");
  assertOnePreparedRead(f);
  assertReceiptPreserved();
  assert(f.git("rev-parse", "HEAD") === before.head &&
    fs.readFileSync(allowedPath, "utf8").includes("// drift"), "drift is preserved, not reset");
  fs.writeFileSync(allowedPath, original);
  assertPreserved();
  assert(f.git("ls-remote", "--refs", "origin", admissionRef, admissionMain) === remoteBefore,
    "negative closed prompt never mutates origin");
  f.assertNoUnsafeCommands();
}

{
  const f = unpublishedFixture();
  assert(f.start().hookSpecificOutput, "negative ref fixture prepares against actual remote");
  const head = f.git("rev-parse", "HEAD");
  const previous = f.git("rev-parse", "HEAD^");
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const recordPath = path.join(path.dirname(latest), JSON.parse(pointer).path);
  const receipt = fs.readFileSync(recordPath);
  const before = f.snapshot();
  const mainRow = head + "\t" + admissionMain + "\n";
  const featureRow = head + "\t" + admissionRef + "\n";
  const assertPreserved = () => assert(fs.readFileSync(latest, "utf8") === pointer &&
    fs.readFileSync(recordPath).equals(receipt) && JSON.stringify(f.snapshot()) === JSON.stringify(before),
    "ref refusal preserves exact prepared receipt, HEAD, index and worktree");
  const remoteBefore = f.git("ls-remote", "--refs", "origin", admissionRef, admissionMain);
  const shim = path.join(f.directory, "bin/git");
  fs.writeFileSync(shim, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PFM_TEST_GIT_LOG"\n' +
    'if [ "$1" = ls-remote ]; then\n' +
    '  if [ "$PFM_TEST_REMOTE_STALL" = 1 ]; then exec sleep 60; fi\n' +
    '  if [ -n "$PFM_TEST_REMOTE_DRIFT" ]; then printf "// drift\\n" >> "$PFM_TEST_REMOTE_DRIFT"; fi\n' +
    '  printf "%s" "$PFM_TEST_REMOTE_REPLY"; exit "$PFM_TEST_REMOTE_STATUS"\nfi\n' +
    'exec "' + realGit + '" "$@"\n', { mode: 0o755 });
  for (const [label, reply, status] of [
    ["transport failure with plausible output", mainRow, 128],
    ["nonzero missing-ref report with plausible output", mainRow, 2],
    ["no refs", "", 2],
    ["success with no refs", "", 0],
    ["malformed SHA", "invalid\t" + admissionMain + "\n", 0],
    ["unterminated response", mainRow.trimEnd(), 0],
    ["duplicate main", mainRow + mainRow, 0],
    ["duplicate feature", mainRow + featureRow + featureRow, 0],
    ["unexpected ref", mainRow + head + "\trefs/heads/unexpected\n", 0],
    ["missing main and unknown feature", previous + "\t" + admissionRef + "\n", 0],
    ["wrong feature must not fall back to main", mainRow + previous + "\t" + admissionRef + "\n", 0],
    ["stale main", previous + "\t" + admissionMain + "\n", 0],
  ]) {
    resetRemoteTrace(f);
    const result = f.entry({ env: { PFM_TEST_REMOTE_REPLY: reply, PFM_TEST_REMOTE_STATUS: String(status) } });
    assert(result.status === 0 && JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision === "deny",
      "combined observation fails closed: " + label);
    assertOnePreparedRead(f);
    assertPreserved();
  }
  resetRemoteTrace(f);
  const timeout = f.entry({ seconds: 5, env: { PFM_TEST_REMOTE_STALL: "1" } });
  assert(timeout.status === 2 && timeout.stderr.includes("HOOK_DEADLINE"),
    "the shared admission deadline still refuses a stalled combined ref query");
  assertOnePreparedRead(f);
  assertPreserved();

  const allowedPath = path.join(f.repository, "src/allowed.ts");
  const original = fs.readFileSync(allowedPath);
  resetRemoteTrace(f);
  const drift = f.entry({ env: { PFM_TEST_REMOTE_REPLY: mainRow, PFM_TEST_REMOTE_STATUS: "0",
    PFM_TEST_REMOTE_DRIFT: allowedPath } });
  assert(drift.status === 0 &&
    JSON.parse(drift.stdout).hookSpecificOutput?.permissionDecisionReason.includes("STATE_DIRTY"),
    "local state is rechecked after the live observation and before the receipt claim");
  assertOnePreparedRead(f);
  assert(fs.readFileSync(latest, "utf8") === pointer && fs.readFileSync(recordPath).equals(receipt) &&
    f.git("rev-parse", "HEAD") === before.head, "post-observation drift never claims ownership");
  fs.writeFileSync(allowedPath, original);
  assertPreserved();
  assert(f.git("ls-remote", "--refs", "origin", admissionRef, admissionMain) === remoteBefore,
    "malformed or timed-out ref observations never change the actual remote");
}

{
  const f = recoveryFixture();
  f.dirty();
  f.git("add", "--", "src/allowed.ts");
  f.git("commit", "-m", "exact publication validation");
  f.git("push", "origin", admissionBranch);
  const command = "gh pr create --repo bensmullen/personal-finance-app --base main --head " +
    admissionBranch + " --draft --title fixture --body fixture";
  const shell = { tool_name: "Bash", tool_input: { command } };
  for (const event of ["PreToolUse", "PermissionRequest"]) {
    resetRemoteTrace(f);
    const result = event === "PreToolUse" ? JSON.parse(f.entry({ extra: shell }).stdout) : f.invoke(event, shell);
    assert(event === "PreToolUse" ? JSON.stringify(result) === "{}" :
      result.hookSpecificOutput?.decision?.behavior === "allow", "exact published PR validation admits " + event);
    assert(remoteCalls(f).length === 1, "one exact remote validation per " + event);
  }
  resetRemoteTrace(f);
  assert(f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: fixture stopped after publishing" })
    .continue === true, "blocked Stop accepts the clean, exactly published checkpoint");
  assert(remoteCalls(f).length === 1, "blocked Stop uses one exact remote validation for its closure phase");
}

// Native Goals control only persisted thread objective state. They must not
// claim V3 writer ownership, mutate a protected receipt, or admit other tools.
for (const initial of ["none", "prepared"]) {
  const f = recoveryFixture({ initial });
  const pointer = path.join(f.repository, ".codex/runtime/latest-task.json");
  const receiptBefore = fs.existsSync(pointer) ? fs.readFileSync(pointer, "utf8") : null;
  const before = f.snapshot();
  const create = { tool_name: "create_goal",
    tool_input: { objective: "Inspect checked-out PFM guidance with read-only evidence", token_budget: 8000 } };
  const million = { tool_name: "create_goal", tool_input: { objective: create.tool_input.objective, token_budget: 1000000 } };
  assert(JSON.stringify(f.invoke("PreToolUse", million)) === "{}",
    "native create_goal admits the PM-approved million-token cumulative budget without writer admission");
  const entry = f.entry({ extra: create });
  assert(entry.status === 0 && JSON.stringify(JSON.parse(entry.stdout)) === "{}",
    "native create_goal passes through actual bounded PreToolUse entry without writer admission");
  for (const tool of [
    { tool_name: "get_goal", tool_input: {} },
    { tool_name: "update_goal", tool_input: { status: "complete" } },
    { tool_name: "update_goal", tool_input: { status: "blocked" } },
    { tool_name: "update_goal", tool_input: { status: "paused" } },
  ]) {
    assert(JSON.stringify(f.invoke("PreToolUse", tool)) === "{}",
      "only exact native Goal lifecycle input is admitted: " + tool.tool_name);
  }
  const invalid = [
    { tool_name: "create_goal", tool_input: { objective: "" } },
    { tool_name: "create_goal", tool_input: { objective: "x", token_budget: 0 } },
    { tool_name: "create_goal", tool_input: { objective: "x", token_budget: true } },
    { tool_name: "create_goal", tool_input: { objective: "x", token_budget: 1000001 } },
    { tool_name: "create_goal", tool_input: { objective: "x", workspace_write: true } },
    { tool_name: "get_goal", tool_input: { mutate: true } },
    { tool_name: "update_goal", tool_input: { status: "active" } },
    { tool_name: "update_goal", tool_input: { status: "complete", path: "src/allowed.ts" } },
    { tool_name: "mcp__goals__create_goal", tool_input: create.tool_input },
  ];
  for (const tool of invalid) {
    const result = f.invoke("PreToolUse", tool);
    assert(result.hookSpecificOutput?.permissionDecision === "deny",
      "unknown/unsafe native Goal envelope remains denied: " + tool.tool_name);
  }
  assert(JSON.stringify(f.snapshot()) === JSON.stringify(before) &&
      (fs.existsSync(pointer) ? fs.readFileSync(pointer, "utf8") : null) === receiptBefore,
    "Goal tools must not change Git or prepare/activate/replace V3 receipts");
}

// Issue #309 reported BLOCKED at 5467100e1a6fdce932fc0a040f8877d34b9cce6e
// with no edits and no successful Stop. Replay the hook sequence on a
// synthetic clean checkpoint, then compare it to a sealed legacy ACTIVE grant.
for (const legacy of [false, true]) {
  const f = recoveryFixture({ initial: "prepared" });
  const runtime = path.join(f.repository, ".codex/runtime");
  const latest = path.join(runtime, "latest-task.json");
  const pointer = JSON.parse(fs.readFileSync(latest));
  const stateFile = path.join(runtime, pointer.path);
  const state = JSON.parse(fs.readFileSync(stateFile));
  assert(state.PREPARED && !state.ACTIVE, "prompt with no tools creates no exclusive writer");
  if (legacy) {
    delete state.PREPARED;
    delete state.TURN_ID;
    state.ACTIVE = true;
    const data = JSON.stringify(state);
    fs.writeFileSync(stateFile, data);
    fs.writeFileSync(latest, JSON.stringify({ ...pointer, sha256: createHash("sha256").update(data).digest("hex") }));
  }
  const before = f.snapshot();
  const bytes = fs.readFileSync(latest, "utf8");
  assert(JSON.stringify(f.invoke("PreToolUse", {
    tool_name: "github_issue_read", tool_input: { number: 85 },
  })) === "{}", "read-only issue lookup remains available");
  const preflight = f.invoke("PreToolUse", { tool_name: "Bash",
    tool_input: { command: "node tools/codex/limited-local-verification.mjs --illegal" } });
  assert(preflight.hookSpecificOutput?.permissionDecision === "deny", "denied preflight acquires no ownership");
  assert(fs.readFileSync(latest, "utf8") === bytes, "read or denied tool changed receipt");
  const foreign = f.start({ session_id: "fresh-after-missing-stop" });
  assert(legacy ? foreign.reason?.includes("Active foreign writer") : foreign.hookSpecificOutput,
    "missing Stop fences legacy ACTIVE but permits superseding PREPARED");
  assert(JSON.stringify(f.snapshot()) === JSON.stringify(before), "no-edit replay preserves Git");
}

for (const initial of ["none", "prepared"]) {
  const f = recoveryFixture({ initial });
  const grant = { session_id: "recovery", turn_id: "first" };
  const shell = (event, command) => f.invoke(event, {
    ...grant, tool_name: "Bash", tool_use_id: "prepared-shell", tool_input: { command },
  });
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const receipt = () => fs.existsSync(latest) ? fs.readFileSync(latest, "utf8") : null;
  const before = f.snapshot();
  const originalReceipt = receipt();
  for (const command of [
    "git status --porcelain=v1", "git show HEAD:src/allowed.ts", "cat src/allowed.ts",
    "sed -n '1,3p;5p' src/allowed.ts",
  ]) {
    assert(JSON.stringify(shell("PreToolUse", command)) === "{}", "read-only command admitted: " + command);
    assert(JSON.stringify(shell("PermissionRequest", command)) === "{}", "read-only command uses normal permission");
    mustRun("bash", ["-c", command], { cwd: f.repository });
    assert(JSON.stringify(shell("PostToolUse", command)) === "{}", "read-only tool leaves prepared state intact");
  }
  assert(JSON.stringify(shell("PreToolUse", "rg -n 'export|const' src")) === "{}",
    "quoted search syntax remains available without a writer");
  for (const command of [
    `python3 -c 'from pathlib import Path; Path("src/untracked-outside.ts").write_text("x")'`,
    `node -e 'require("fs").writeFileSync("src/outside.ts", "x")'`,
    `sh -c 'git add src/allowed.ts'`,
    `bash -c 'touch src/outside.ts'`,
    "git -C . add src/allowed.ts", "git -C . commit --allow-empty -m unauthorized",
    "git -C . checkout main", "git show --output=src/outside.ts",
    "cat $(touch src/outside.ts)", 'cat "`touch src/outside.ts`"',
    "alias cat='touch src/outside.ts'; cat", "cat src/allowed.ts > src/outside.ts",
    "rg --pre sh x src", "sed -n '1w src/outside.ts' src/allowed.ts",
    "mkdir -p src/not-allowed", 'mkdir -p src/new/"$(touch src/outside.ts)"',
  ]) {
    assert(shell("PreToolUse", command).hookSpecificOutput?.permissionDecision === "deny",
      "unsafe shell must be rejected before execution: " + command);
    assert(shell("PermissionRequest", command).hookSpecificOutput?.decision?.behavior === "deny",
      "direct permission request must not admit unknown shell: " + command);
    assert(receipt() === originalReceipt, "denied command without PostToolUse cannot claim writer");
    assert(JSON.stringify(shell("PostToolUse", command)) === "{}", "denied command left no checkpoint drift");
  }
  assert(receipt() === originalReceipt && JSON.stringify(f.snapshot()) === JSON.stringify(before),
    "inspection and denied tools preserve HEAD, index, worktree and latest receipt");
  if (initial === "prepared") {
    const owner = { session_id: "new-owner" };
    assert(f.start(owner).hookSpecificOutput && JSON.stringify(f.claim(owner)) === "{}",
      "a fresh authenticated session supersedes the unused grant and claims the writer");
    const active = receipt();
    assert(shell("PreToolUse", "bash -c 'touch src/outside.ts'").hookSpecificOutput?.permissionDecision === "deny",
      "stale prepared turn cannot use the current owner's shell access");
    assert(JSON.stringify(shell("PreToolUse", "git status")) === "{}", "stale turn can still inspect");
    assert(JSON.stringify(shell("PostToolUse", "git status")) === "{}" && receipt() === active,
      "stale PostToolUse leaves the new owner intact");
  }
}

for (const drift of ["tracked", "untracked", "staged", "index flag", "published HEAD"]) {
  const f = recoveryFixture({ initial: "prepared" });
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const receiptPath = path.join(path.dirname(latest), JSON.parse(pointer).path);
  const receipt = fs.readFileSync(receiptPath, "utf8");
  // Simulate a side effect that escaped PreToolUse. PostToolUse must diagnose
  // the checkpoint itself, even when the reported command is read-only.
  if (drift === "tracked") fs.appendFileSync(path.join(f.repository, "src/outside.ts"), "// unexpected\n");
  if (drift === "untracked") fs.writeFileSync(path.join(f.repository, "src/untracked-outside.ts"), "x");
  if (drift === "staged") {
    f.dirty();
    f.git("add", "src/allowed.ts");
  }
  if (drift === "index flag") f.git("update-index", "--assume-unchanged", "src/allowed.ts");
  if (drift === "published HEAD") {
    f.git("commit", "--allow-empty", "-m", "unexpected clean HEAD change");
    f.git("push", "origin", "codex/policy-self-test");
  }
  const before = f.snapshot();
  const observed = f.invoke("PostToolUse", { tool_name: "Bash", tool_input: { command: "git status" } });
  const expected = drift === "index flag" ? "Git index has hidden"
    : drift === "published HEAD" ? "prepared branch or HEAD changed" : "STATE_DIRTY";
  assert(observed.continue === false && observed.stopReason.includes("STATE_RECOVERY_REQUIRED")
    && observed.stopReason.includes(expected), "PostToolUse detects " + drift);
  assert(f.start({ session_id: "after-unexpected-drift" }).reason.includes(expected),
    "fresh prompt cannot supersede checkpoint after " + drift);
  assert(f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: unexpected checkpoint drift" })
    .reason.includes(expected), "prepared Stop cannot close a changed checkpoint");
  assert(JSON.stringify(f.snapshot()) === JSON.stringify(before) &&
    fs.readFileSync(latest, "utf8") === pointer && fs.readFileSync(receiptPath, "utf8") === receipt,
    "drift guard preserves work and both receipt files");
}

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  for (const phase of ["initial clean", "initial dirty", "closed", "first edit"]) {
    const f = recoveryFixture({ initial: phase === "initial clean" || phase === "initial dirty" ? "none" : "prepared" });
    const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
    const snapshotReceipt = () => {
      if (!fs.existsSync(latest)) return null;
      const pointer = fs.readFileSync(latest, "utf8");
      return [pointer, fs.readFileSync(path.join(path.dirname(latest), JSON.parse(pointer).path), "utf8")];
    };
    if (phase === "closed") {
      assert(f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: fixture owner stopped" })
        .continue === true, "fixture starts from an actual closed receipt");
    }
    f.git("update-index", "--" + flag, "src/allowed.ts");
    if (phase !== "initial clean") f.dirty();
    const status = f.git("--no-optional-locks", "status", "--porcelain=v1");
    assert(status === "", flag + " fixture disguises the index or worktree at " + phase);
    const index = path.join(f.repository, ".git/index");
    const file = path.join(f.repository, "src/allowed.ts");
    const before = [fs.readFileSync(index, "hex"), fs.readFileSync(file, "utf8"), snapshotReceipt()];
    const refusal = phase === "first edit" ? JSON.parse(f.entry().stdout).hookSpecificOutput?.permissionDecisionReason
      : f.start({ session_id: "fresh-observer" }).reason;
    assert(refusal?.includes("Git index has hidden"), flag + " must be denied at " + phase);
    assert(JSON.stringify([fs.readFileSync(index, "hex"), fs.readFileSync(file, "utf8"), snapshotReceipt()]) ===
      JSON.stringify(before), flag + " refusal preserves index, data and receipt bytes at " + phase);
  }
}

{
  const f = recoveryFixture({ initial: "none" });
  const index = path.join(f.repository, ".git/index");
  fs.writeFileSync(index, "unreadable synthetic index\n");
  assert(f.start().reason?.includes("unreadable Git index inventory") &&
    fs.readFileSync(index, "utf8") === "unreadable synthetic index\n" &&
    !fs.existsSync(path.join(f.repository, ".codex/runtime/latest-task.json")),
  "initial preparation preserves an unreadable index and creates no receipt");
}

{
  const f = recoveryFixture();
  const alternate = path.join(f.directory, "alternate-git-config");
  fs.writeFileSync(alternate, "[user]\n\tname = Alternate fixture\n");
  f.dirty();
  const file = path.join(f.repository, "src/allowed.ts");
  const index = path.join(f.repository, ".git/index");
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const record = path.join(path.dirname(latest), JSON.parse(fs.readFileSync(latest)).path);
  const before = [file, index, latest, record].map((path) => fs.readFileSync(path, "hex"));
  const shell = (command) => ({ tool_name: "Bash", tool_use_id: "config-guard", tool_input: { command } });
  const push = shell("git push -u origin codex/policy-self-test");
  const complete = { last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED" };
  const blocked = { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: fixture config became unsafe" };
  f.git("config", "filter.fixture.clean", "cat");
  for (const [env, reason] of [[{ GIT_CONFIG: alternate }, "unsafe Git environment"], [{}, "unsafe Git configuration"]]) {
    fs.writeFileSync(f.log, "");
    const admission = f.invoke("UserPromptSubmit", { prompt: "PFM_TASK_ISSUE: 85", turn_id: "retry" }, env);
    assert(admission.decision === "block" && admission.reason.includes(reason), "authorization guards Git config before status");
    for (const command of ["git status", "git diff --name-only", "git add -A", push.tool_input.command]) {
      const result = JSON.parse(f.entry({ extra: shell(command), env }).stdout).hookSpecificOutput;
      assert(result?.permissionDecision === "deny" && result.permissionDecisionReason.includes(reason),
        "actual entry guards Git config for " + command);
    }
    const permission = f.invoke("PermissionRequest", push, env).hookSpecificOutput?.decision;
    assert(permission?.behavior === "deny" && permission.message.includes(reason), "permission event guards publication");
    const post = f.invoke("PostToolUse", edit, env);
    assert(post.continue === false && post.stopReason.includes(reason), "scope observation guards config before diff");
    for (const report of [complete, blocked]) {
      const stop = f.invoke("Stop", report, env);
      assert(stop.decision === "block" && stop.reason.includes(reason), "Stop guards config before observing or checkpointing");
    }
    const calls = fs.readFileSync(f.log, "utf8");
    assert((env.GIT_CONFIG ? calls === "" : !/^(?:--no-optional-locks |--literal-pathspecs )?(?:status|diff|add|commit|push|ls-remote)\b/m.test(calls)) &&
      JSON.stringify([file, index, latest, record].map((path) => fs.readFileSync(path, "hex"))) === JSON.stringify(before),
    "unsafe config executes no effectful Git observation or publication and preserves bytes");
  }
  assert(JSON.stringify(f.invoke("PreToolUse", shell("cat src/allowed.ts"))) === "{}",
    "plain file inspection remains available under unsafe Git config");
  f.git("config", "--remove-section", "filter.fixture");
}

{
  const f = recoveryFixture({ initial: "prepared" });
  assert(f.start().reason.includes("Duplicate"), "duplicate turn cannot mint a second receipt");
  assert(f.claim({ tool_input: { command: "*** Begin Patch\n*** End Patch" } })
    .hookSpecificOutput?.permissionDecision === "deny", "empty patch cannot claim writer");
  const outsideMove = f.claim({ tool_input: { command:
    "*** Begin Patch\n*** Update File: src/allowed.ts\n*** Move to: src/outside.ts\n*** End Patch" } });
  assert(outsideMove.hookSpecificOutput?.permissionDecision === "deny", "patch move checks destination");
  fs.appendFileSync(f.issue, "\nNew handoff details after preparation.\n");
  assert(f.claim().hookSpecificOutput?.permissionDecisionReason.includes("TASK_ISSUE_INTEGRITY"),
    "stale issue digest cannot acquire writer");
  const before = f.snapshot();
  assert(f.invoke("Stop", { last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED" })
    .reason.includes("no implementation commit"), "prepared grant cannot report COMPLETE");
  const terminal = f.invoke("Stop", { stop_hook_active: true });
  assert(terminal.continue === false && terminal.stopReason.includes("TASK_INCOMPLETE"),
    "missing final status closes the clean no-edit turn without accepting completion");
  assert(JSON.stringify(f.snapshot()) === JSON.stringify(before), "prepared Stop never checkpoints");
  assert(f.start({ session_id: "fresh-after-closed" }).hookSpecificOutput, "fresh turn can prepare after clean closure");
}

{
  const f = recoveryFixture({ initial: "prepared" });
  const runtime = path.join(f.repository, ".codex/runtime");
  const latest = path.join(runtime, "latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const record = path.join(runtime, JSON.parse(pointer).path);
  const receipt = fs.readFileSync(record);
  const state = JSON.parse(receipt);
  const head = f.git("rev-parse", "HEAD");
  const published = () => f.git("ls-remote", "origin", "refs/heads/codex/policy-self-test");
  const index = () => f.git("ls-files", "--stage", "-v");
  const beforeIndex = index();
  const beforePublished = published();
  assert(state.PREPARED === true && state.ACTIVE === false && JSON.parse(pointer).sha256 ===
    createHash("sha256").update(receipt).digest("hex"), "incident shape begins with a hash-valid PREPARED receipt");
  f.dirty();
  const before = f.snapshot();
  assert(before.head === head && before.status === "M src/allowed.ts" && before.staged === "" &&
    index() === beforeIndex && published() === beforePublished, "incident shape has one unstaged edit and unchanged index/ref");
  assert(JSON.parse(f.entry().stdout).hookSpecificOutput?.permissionDecisionReason.includes("STATE_DIRTY"),
    "first edit cannot claim unexpected dirty state");
  assert(f.start({ session_id: "fresh-with-dirt" }).reason.includes("STATE_DIRTY"),
    "new session cannot supersede prepared receipt with unexpected dirty state");
  assert(JSON.stringify(f.snapshot()) === JSON.stringify(before) && index() === beforeIndex && published() === beforePublished &&
    fs.readFileSync(latest, "utf8") === pointer && fs.readFileSync(record).equals(receipt),
  "dirty prepared refusals preserve work and both receipt files byte for byte");
}

{
  const f = recoveryFixture({ initial: "prepared" });
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const deny = result => JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision === "deny";
  const shell = command => ({ tool_name: "Bash", tool_input: { command } });
  const forbidden = [
    { tool_name: "ApplyPatch" }, { tool_name: "functions.apply_patch" }, { tool_name: "shell_command" },
    { tool_input: edit.tool_input.command }, { tool_input: { ...edit.tool_input, workdir: "/" } },
    { tool_input: { command: "*** Begin Patch\n*** Environment: alternate\n*** Delete File: src/allowed.ts\n*** End Patch" } },
    ...["env git status", "bash -c 'git status'", "git -C . status", "git show --output=out", "git diff --ext-diff",
      "git update-index --chmod=+x --add src/allowed.ts", "git push --mirror origin", "git commit --amend -m changed",
      "apply_patch '*** Begin Patch'", "git status && git add -A"].map(shell),
  ];
  for (const extra of forbidden) assert(deny(f.entry({ extra })), "prepared entry denies ambiguous tool input");
  for (const [extra, reason] of [[{ session_id: null }, "TOOL_IDENTITY_INVALID"], [{ tool_use_id: "" }, "TOOL_IDENTITY_INVALID"],
    [{ hook_event_name: null }, "HOOK_EVENT_MISSING"]]) {
    const result = f.entry({ extra });
    assert(result.status === 2 && result.stderr.includes(reason), "entry emits explicit native denial for " + reason);
  }
  assert(f.entry({ input: "{" }).stderr.includes("HOOK_INPUT_INVALID"), "malformed event explicitly denies");
  assert(deny(f.entry({ extra: { cwd: path.join(f.repository, "src") } })), "nested mutation cwd explicitly denies");
  assert(deny(f.entry({ extra: { cwd: hookRepo } })), "different Git root explicitly denies");
  assert(deny(f.entry({ extra: { turn_id: "stale" } })), "stale turn explicitly denies");
  assert(fs.readFileSync(latest, "utf8") === pointer, "refusals never acquire the prepared grant");
  assert(JSON.stringify(JSON.parse(f.entry().stdout)) === "{}", "actual entry admits the exact native patch envelope");
  const admitted = JSON.parse(fs.readFileSync(latest));
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(latest), admitted.path)));
  assert(state.ACTIVE && !state.PREPARED && state.ADMISSION_TOOL_USE_ID === "native-patch", "writer binds the actual tool-use identity");
  for (const extra of forbidden) assert(deny(f.entry({ extra })), "active entry still denies ambiguous tool input");
  // Apply the admitted fixture patch and finish using the real scope and closure hooks.
  fs.writeFileSync(path.join(f.repository, "src/allowed.ts"), "export const value = 3;\n");
  assert(JSON.stringify(f.invoke("PostToolUse", edit)) === "{}", "post-tool accepts the authorized first edit");
  for (const command of ["git status --short", "git add -A", "git commit -m 'scoped edit'", "git push -u origin codex/policy-self-test"]) {
    assert(JSON.stringify(JSON.parse(f.entry({ extra: shell(command) }).stdout)) === "{}", "active entry admits " + command);
  }
  assert(f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: fixture finished" }).continue === true &&
    f.git("status", "--porcelain") === "" && f.git("rev-parse", "HEAD") === f.git("rev-parse", "@{u}"),
  "admitted writer can checkpoint and close at the published head");
}

for (const fault of ["issue", "git", "process", "residual-group", "early-exit-pipe", "oversized-policy", "oversized-git",
  "broken-output", "empty-output", "failed-child", "missing-ack", "pointer-write", "record-write"]) {
  const f = recoveryFixture({ initial: "prepared" });
  const runtime = path.join(f.repository, ".codex/runtime");
  const latest = path.join(runtime, "latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const record = path.join(runtime, JSON.parse(pointer).path);
  const receipt = fs.readFileSync(record, "utf8");
  const options = { seconds: 0.8, env: {} };
  const descendantSettled = path.join(f.directory, "descendant-settled");
  const scripts = {
    process: "import time; time.sleep(60)",
    "residual-group": `import os, time
from pathlib import Path
if os.fork() == 0:
    os.close(0); os.close(1); os.close(2)
    time.sleep(2)
    Path(${JSON.stringify(descendantSettled)}).touch()
    os._exit(0)
print('{"pfm_policy_result":"pass"}')`,
    "early-exit-pipe": `import os, time
if os.fork() == 0:
    time.sleep(2)
    os._exit(0)
print('{"pfm_policy_result":"pass"}')`,
    "oversized-policy": "print('x' * 16384)",
    "broken-output": "print('{')",
    "empty-output": "print('{}')",
    "failed-child": "import sys; sys.exit('PRIVATE_CHILD_ERROR')",
    "missing-ack": `print('{"pfm_policy_result":"writer","authorization":"not-written"}')`,
  };
  if (fault in scripts) {
    options.child = path.join(f.directory, "policy-child.py");
    fs.writeFileSync(options.child, scripts[fault]);
  } else if (fault === "git") {
    fs.writeFileSync(path.join(f.directory, "bin/git"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  } else if (fault === "oversized-git") {
    options.seconds = 3;
    fs.writeFileSync(path.join(f.directory, "bin/git"), `#!/bin/sh\nexec python3 -c 'import sys; sys.stderr.write("x" * (5 * 1024 * 1024))'\n`,
      { mode: 0o755 });
  } else if (fault === "issue") {
    const fifo = path.join(f.directory, "stalled-issue");
    mustRun("mkfifo", [fifo]);
    options.env.PFM_POLICY_TEST_ISSUE_BODY_FILE = fifo;
  } else {
    options.seconds = 7.5;
    fs.mkdirSync((fault === "pointer-write" ? latest : record).replace(/\.json$/, ".tmp"));
  }
  const started = performance.now();
  const result = f.entry(options);
  if (fault === "oversized-git") {
    assert(result.status === 0 && JSON.parse(result.stdout).hookSpecificOutput?.permissionDecisionReason.includes("HOOK_GIT_OUTPUT_LIMIT"),
      "actual entry bounds Git stderr and explicitly denies");
  } else if (["pointer-write", "record-write"].includes(fault)) {
    assert(JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision === "deny", "partial persistence explicitly denies " + fault);
  } else {
    const reason = ["git", "issue", "process", "early-exit-pipe"].includes(fault) ? "HOOK_DEADLINE" :
      fault === "residual-group" ? "HOOK_CLEANUP_UNVERIFIED" :
      fault === "failed-child" ? "HOOK_CHILD_FAILED" : fault === "missing-ack" ? "WRITER_ADMISSION_ACK_MISSING" : "HOOK_OUTPUT_INVALID";
    assert(result.status === 2 && result.stderr.includes(reason) && !result.stderr.includes("PRIVATE_CHILD_ERROR") &&
      performance.now() - started < 4000, "bounded native refusal for " + fault);
  }
  if (fault === "residual-group") {
    const deadline = started + 4500;
    while (!fs.existsSync(descendantSettled) && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(fs.existsSync(descendantSettled), "the residual fixture descendant settles on its own after leader exit");
  }
  assert(fs.readFileSync(latest, "utf8") === pointer && f.git("status", "--porcelain") === "", "failure preserves pointer and Git: " + fault);
  assert((fs.readFileSync(record, "utf8") !== receipt) === (fault === "pointer-write"),
    "partial publication preserves ambiguous receipt evidence precisely: " + fault);
}

for (const tamper of ["pointer", "state"]) {
  const f = recoveryFixture({ initial: "prepared" });
  const runtime = path.join(f.repository, ".codex/runtime");
  const latest = path.join(runtime, "latest-task.json");
  if (tamper === "pointer") fs.rmSync(latest);
  else fs.appendFileSync(path.join(runtime, "recovery-first.json"), " ");
  assert(f.claim().hookSpecificOutput?.permissionDecisionReason.includes("STATE_RECOVERY_REQUIRED"),
    "missing pointer or mismatched state hash must block writer admission");
  assert(f.invoke("Stop", { last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED" })
    .decision === "block", "ambiguous receipt must never accept COMPLETE");
}

{
  const f = recoveryFixture({ initial: "prepared" });
  const shell = command => ({ tool_name: "Bash", tool_input: { command } });
  const allowed = (command, id) => JSON.stringify(JSON.parse(f.entry({ extra: { ...shell(command), tool_use_id: id } }).stdout)) === "{}";
  const denied = (command, reason) => JSON.parse(f.entry({ extra: shell(command) }).stdout)
    .hookSpecificOutput?.permissionDecisionReason?.includes(reason);
  const branch = "codex/policy-self-test";
  const ref = "refs/heads/" + branch;
  const push = "git push -u origin " + branch;
  const add = "git add -- src/allowed.ts";
  const commit = "git commit -m 'ordinary publication'";
  assert(JSON.stringify(JSON.parse(f.entry().stdout)) === "{}", "publication fixture starts with actual admission");
  f.dirty();
  f.git("update-index", "--assume-unchanged", "src/allowed.ts");
  assert(denied(add, "hidden"), "stage refuses an index that hides worktree changes");
  f.git("update-index", "--no-assume-unchanged", "src/allowed.ts");
  f.git("config", "remote.origin.mirror", "true");
  assert(denied(add, "unsafe Git configuration") && denied(push, "unsafe Git configuration"), "unsafe config blocks stage and publication");
  f.git("config", "--unset", "remote.origin.mirror");
  f.git("config", "branch." + branch + ".merge", "refs/heads/main");
  assert(denied(add, "tracking branch differs"), "configured tracking drift blocks stage");
  f.git("config", "branch." + branch + ".merge", ref);
  const outOfScope = path.join(f.repository, "src/outside.ts");
  fs.appendFileSync(outOfScope, "// foreign staged work\n");
  f.git("add", "src/outside.ts");
  assert(denied(commit, "out-of-scope path"), "commit refuses foreign staged work");
  f.git("restore", "--staged", "--worktree", "src/outside.ts");
  assert(allowed(add, "stage"), "exact stage is admissible after restoring fixture state");
  f.git("add", "--", "src/allowed.ts");
  assert(allowed(commit, "commit"), "exact non-WIP commit is admissible");
  const base = f.git("rev-parse", "HEAD");
  f.git("commit", "-m", "ordinary publication");
  const head = f.git("rev-parse", "HEAD");
  assert(denied("git push -u origin :", "must explicitly target") &&
    denied("git push -u origin HEAD:refs/heads/other", "push may target only the current task branch"),
  "malformed and well-formed wrong-ref publication are distinguished");
  assert(allowed(push, "ordinary-push"), "real entry admits ordinary feature push");
  f.git("push", "-u", "origin", branch);
  const complete = () => f.invoke("Stop", { last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED" });
  const pointer = path.join(f.repository, ".codex/runtime/latest-task.json");
  const active = fs.readFileSync(pointer, "utf8");
  mustRun("git", ["--git-dir", f.remote, "update-ref", ref, base, head]);
  assert(complete().reason.includes("live origin tracking branch") && fs.readFileSync(pointer, "utf8") === active,
    "lost remote acknowledgement preserves work and keeps the active receipt despite matching local tracking");
  mustRun("git", ["--git-dir", f.remote, "update-ref", ref, head, base]);
  assert(complete().continue === true, "exact live ref and non-WIP commit allow Stop to seal closure");
  const record = JSON.parse(fs.readFileSync(path.join(path.dirname(pointer), JSON.parse(fs.readFileSync(pointer)).path)));
  assert(record.CLOSED_HEAD === head && record.STOP_DISPOSITION === "published" && !record.ACTIVE &&
    record.ADMISSION_TOOL_USE_ID === "native-patch", "closed receipt binds first-write identity and published commit");

  const repair = { session_id: "reviewed-repair", turn_id: "repair-turn" };
  const closedPath = path.join(path.dirname(pointer), JSON.parse(fs.readFileSync(pointer)).path);
  const closedBytes = fs.readFileSync(closedPath);
  const reviewedBody = prompt.replace("implementation only", "implementation after independent review");
  fs.writeFileSync(f.issue, reviewedBody);
  const prepared = f.start(repair);
  assert(prepared.hookSpecificOutput?.additionalContext.includes("Closed-task reauthorization"),
    "reviewed change on the same issue prepares a new admission: " + authorizationRefusal(prepared));
  const call = (fields) => JSON.parse(f.entry({ extra: { ...repair, ...fields } }).stdout);
  const change = { tool_name: "apply_patch", tool_use_id: "reviewed-repair-first-edit",
    tool_input: { command: "*** Begin Patch\n*** Update File: package.json\n@@\n-  \"name\": \"hook-test\",\n+  \"name\": \"hook-test-reviewed\",\n*** End Patch" } };
  assert(JSON.stringify(call(change)) === "{}", "actual entry admits reviewed repair with a fresh tool-use identity");
  const receipt = () => {
    const { path: name, sha256 } = JSON.parse(fs.readFileSync(pointer));
    const bytes = fs.readFileSync(path.join(path.dirname(pointer), name));
    assert(createHash("sha256").update(bytes).digest("hex") === sha256, "repair receipt has the exact pointer hash");
    return JSON.parse(bytes);
  };
  const owner = receipt();
  assert(owner.ACTIVE && owner.BASE_HEAD === head && owner.ADMISSION_TOOL_USE_ID === change.tool_use_id &&
    owner.TASK_ISSUE.sha256 === createHash("sha256").update(reviewedBody).digest("hex"),
  "fresh ACTIVE receipt binds the reviewed issue, checkpoint and event before writing");
  const manifest = path.join(f.repository, "package.json");
  fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace('"hook-test"', '"hook-test-reviewed"'));
  assert(JSON.stringify(f.invoke("PostToolUse", { ...repair, ...change })) === "{}", "repair preserves locked declarations");
  for (const [command, args] of [
    ["git add -- package.json", ["add", "--", "package.json"]],
    ["git commit -m 'reviewed repair'", ["commit", "-m", "reviewed repair"]],
    [push, ["push", "-u", "origin", branch]],
  ]) {
    assert(JSON.stringify(call({ ...shell(command), tool_use_id: "repair-" + args[0] })) === "{}", "repair admits " + command);
    f.git(...args);
  }
  assert(f.invoke("Stop", { ...repair, last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED" })
    .continue === true, "reviewed repair seals a second published receipt");
  const repaired = receipt();
  assert(repaired.STOP_DISPOSITION === "published" && !repaired.ACTIVE &&
    repaired.ADMISSION_TOOL_USE_ID === change.tool_use_id && repaired.CLOSED_HEAD !== head &&
    f.git("ls-remote", "origin", ref) === `${repaired.CLOSED_HEAD}\t${ref}` && fs.readFileSync(closedPath).equals(closedBytes),
  "repair proves its own exact live commit and preserves original closure");
}

{
  const f = recoveryFixture({ initial: "prepared" });
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const pointer = fs.readFileSync(latest, "utf8");
  const before = f.snapshot();
  const ref = "refs/heads/codex/policy-self-test";
  mustRun("git", ["--git-dir", f.remote, "update-ref", ref, f.git("rev-parse", "HEAD^")]);
  const result = JSON.parse(f.entry().stdout);
  assert(result.hookSpecificOutput?.permissionDecisionReason.includes("not at its published head"),
    "an independently moved remote ref refuses admission at an otherwise clean checkpoint");
  assert(fs.readFileSync(latest, "utf8") === pointer && JSON.stringify(f.snapshot()) === JSON.stringify(before),
    "remote disagreement preserves local work and the prepared receipt");
}

{
  const f = recoveryFixture();
  f.dirty();
  assert(f.invoke("Stop").decision === "block", "first invalid Stop requests a corrected final report");
  const fallback = f.invoke("Stop", { stop_hook_active: true });
  assert(fallback.continue === false && fallback.stopReason.includes("TASK_INCOMPLETE"),
    "terminal invalid Stop must refuse completion");
  const closed = JSON.parse(fs.readFileSync(path.join(f.repository, ".codex/runtime/recovery-first.json")));
  assert(!closed.ACTIVE && f.git("status", "--porcelain") === "" && f.git("rev-parse", "HEAD") === f.git("rev-parse", "@{u}"),
    "terminal invalid Stop can close after checkpointing and sharing in-scope work");
}

// A reviewer-owned Level-1 amendment gets a fresh receipt on the same issue
// after a clean published Stop.
{
  const f = recoveryFixture();
  const amended = prompt.replace("- src/allowed.ts", "- src/allowed.ts\n- src/outside.ts");
  const runtime = path.join(f.repository, ".codex/runtime");
  const receiptBytes = () => Object.fromEntries(fs.readdirSync(runtime).filter((name) => name.endsWith('.json'))
    .sort().map((name) => [name, fs.readFileSync(path.join(runtime, name), 'hex')]));
  const activeBytes = receiptBytes();
  const activeGit = f.snapshot();
  fs.writeFileSync(f.issue, amended);
  for (const [identity, reason] of [
    [{ turn_id: "active-reprompt" }, "ALLOWED_PATHS changed during an active task"],
    [{ session_id: "foreign", turn_id: "active-reprompt" }, "Active foreign writer"],
  ]) {
    const result = f.start(identity);
    assert(result.decision === "block" && result.reason.includes(reason), "an amendment cannot replace an active grant");
    assert(JSON.stringify(receiptBytes()) === JSON.stringify(activeBytes)
      && JSON.stringify(f.snapshot()) === JSON.stringify(activeGit),
    "active amendment refusal preserves both the receipt and Git state");
  }
  const outsidePatch = { tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: src/outside.ts\n*** End Patch" } };
  assert(nativeDenied(f.invoke("PreToolUse", outsidePatch)), "the owning turn still cannot write the added path");
  fs.writeFileSync(f.issue, prompt);
  const stop = f.invoke("Stop", {
    last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: need src/outside.ts for the existing objective",
  });
  assert(stop.continue === true, "clean BLOCKED must close the task without losing the checkpoint");
  const priorReceipt = JSON.parse(fs.readFileSync(path.join(f.repository, ".codex/runtime/recovery-first.json")));
  assert(priorReceipt.ACTIVE === false && !priorReceipt.ALLOWED_PATHS.includes("src/outside.ts"),
    "blocked receipt should remain closed with its original scope");

  const readOnly = f.invoke("UserPromptSubmit", {
    session_id: "new-chat", turn_id: "preauth", prompt: "The reviewer updated the scope, please continue.",
  });
  assert(String(readOnly?.hookSpecificOutput?.additionalContext ?? "").includes("fresh Codex chat"),
    "a plain scope reply after BLOCKED must require fresh authorization");
  const beforeGrant = f.invoke("PreToolUse", {
    session_id: "new-chat", turn_id: "preauth", tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: src/outside.ts\n*** End Patch" },
  });
  assert(beforeGrant?.hookSpecificOutput?.permissionDecision === "deny",
    "no mutations may occur on a new chat before reauthorization");

  fs.writeFileSync(f.issue, amended);
  const closedBytes = receiptBytes();
  const closedGit = f.snapshot();
  for (const turn_id of ["first", "same-chat-new-turn"]) {
    const refused = f.start({ turn_id });
    assert(refused.decision === "block"
      && refused.reason.includes("start a NEW Codex conversation in the verified worktree"),
    "closed same session must be refused even with updated valid scope");
    assert(JSON.stringify(receiptBytes()) === JSON.stringify(closedBytes)
      && JSON.stringify(f.snapshot()) === JSON.stringify(closedGit),
    "closed-session refusal must preserve pointer, hash, receipt bytes and Git without checkpointing");
  }
  const fresh = f.start({ session_id: "new-chat", turn_id: "authorized" });
  const grant = String(fresh?.hookSpecificOutput?.additionalContext ?? "");
  assert(grant.includes("Closed-task reauthorization") && grant.includes("src/outside.ts")
    && grant.includes("NEW, live GitHub issue grant"),
    "updated live issue paths must replace closed receipt with a visible new authorization");
  const newReceipt = JSON.parse(fs.readFileSync(path.join(f.repository, ".codex/runtime/new-chat-authorized.json")));
  assert(newReceipt.PREPARED === true && newReceipt.ACTIVE === false && newReceipt.ALLOWED_PATHS.includes("src/outside.ts")
    && newReceipt.BASE_HEAD === f.git("rev-parse", "HEAD") && newReceipt.TASK_IDENTITY === priorReceipt.TASK_IDENTITY
    && newReceipt.AUTHORIZATION_ID !== priorReceipt.AUTHORIZATION_ID
    && newReceipt.TASK_ISSUE.sha256 === createHash("sha256").update(amended).digest("hex"),
    "new chat must be prepared with widened paths and a checkpoint-based head");
  const inScope = f.invoke("PreToolUse", {
    session_id: "new-chat", turn_id: "authorized", tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: src/outside.ts\n*** End Patch" },
  });
  assert(JSON.stringify(inScope) === "{}", "newly approved path should be writable only on new grant");
  const oldSession = f.invoke("PreToolUse", {
    session_id: "recovery", turn_id: "first", tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: src/allowed.ts\n*** End Patch" },
  });
  assert(oldSession?.hookSpecificOutput?.permissionDecision === "deny",
    "closed original session must not revive after another writer's new grant");
  const outside = f.invoke("PreToolUse", {
    session_id: "new-chat", turn_id: "authorized", tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: unauthorized.ts\n*** End Patch" },
  });
  assert(outside?.hookSpecificOutput?.permissionDecision === "deny",
    "new grant must remain strictly limited to authorized paths");
  f.assertNoUnsafeCommands();
}

// A fresh closed checkpoint on a clean LINKED worktree self-heals after a
// remote fast-forward, without deleting receipts or asking the PM to bootstrap.
// A post-effect observation failure must instead preserve the ff and closed receipt.
for (const postEffectDrift of [false, true]) {
  const f = recoveryFixture();
  f.git('switch', '-c', 'codex/secondary-worktree-owner');
  const linked = path.join(path.dirname(f.repository), 'linked-clean-checkpoint');
  f.git('worktree', 'add', linked, 'codex/policy-self-test');
  const linkedGit = (...args) => mustRun('git', args, { cwd: linked }).stdout.trim();
  const invokeLinked = (event, extra = {}) => JSON.parse(mustRun('python3', [policy], {
    cwd: linked,
    input: JSON.stringify({ cwd: linked, session_id: 'linked-old', turn_id: 'first',
      hook_event_name: event, ...extra }),
    env: { PFM_POLICY_TEST_ORIGIN: 'https://github.com/bensmullen/personal-finance-app.git',
      PFM_POLICY_TEST_ISSUE_BODY_FILE: f.issue,
      PFM_TEST_GIT_LOG: f.log, PATH: path.join(f.directory, "bin") + path.delimiter + process.env.PATH },
  }).stdout);
  const start = invokeLinked('UserPromptSubmit', { prompt: 'PFM_TASK_ISSUE: 85' });
  assert(start.hookSpecificOutput?.additionalContext.includes('authorization accepted'),
    'linked clean worktree must begin with a valid task receipt');
  const closed = invokeLinked('Stop', {
    last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: previous writer finished',
  });
  assert(closed.continue === true, 'linked previous task closes');
  const oldReceipt = path.join(linked, '.codex/runtime/linked-old-first.json');
  const oldBytes = fs.readFileSync(oldReceipt, 'utf8');
  const head = linkedGit('rev-parse', 'HEAD');
  const advanced = mustRun('git', ['-C', linked, 'commit-tree', 'HEAD^{tree}',
    '-p', head, '-m', 'remote ChatGPT patch']).stdout.trim();
  mustRun('git', ['-C', linked, 'push', 'origin',
    advanced + ':refs/heads/codex/policy-self-test']);
  const pointerPath = path.join(linked, ".codex/runtime/latest-task.json");
  const oldPointer = fs.readFileSync(pointerPath, "utf8");
  if (postEffectDrift) {
    // First observation sees actual origin. Inject a stale feature response
    // only on the second observation, after the fetch/ff effect.
    fs.writeFileSync(path.join(f.directory, "bin/git"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PFM_TEST_GIT_LOG"\n' +
      'if [ "$1" = ls-remote ] && [ "$(grep -c \'^ls-remote \' "$PFM_TEST_GIT_LOG")" -eq 2 ]; then\n' +
      '  printf "%s\\t%s\\n" "' + head + '" "' + admissionRef + '"; exit 0\nfi\n' +
      'exec "' + realGit + '" "$@"\n', { mode: 0o755 });
  }
  resetRemoteTrace(f);
  const resumed = invokeLinked('UserPromptSubmit', {
    prompt: 'PFM_TASK_ISSUE: 85', session_id: 'linked-new', turn_id: 'second',
  });
  const calls = fs.readFileSync(f.log, "utf8").split("\n");
  const expected = "ls-remote --exit-code --refs origin " + admissionRef + " " + admissionMain;
  const firstRead = calls.indexOf(expected);
  const secondRead = calls.lastIndexOf(expected);
  const fetchIndex = calls.findIndex(line => line.startsWith("fetch --no-tags origin "));
  const ffIndex = calls.findIndex(line => line.startsWith("merge --ff-only "));
  assert(JSON.stringify(remoteCalls(f)) === JSON.stringify([expected, expected]) &&
    firstRead < fetchIndex && fetchIndex < ffIndex && ffIndex < secondRead,
    "drift reconciliation retains distinct exact pre- and post-effect observations, without a third read");
  if (postEffectDrift) {
    assert(resumed.decision === "block" && resumed.reason.includes("closed task checkpoint") &&
      fs.readFileSync(pointerPath, "utf8") === oldPointer &&
      !fs.existsSync(path.join(linked, ".codex/runtime/linked-new-second.json")),
      "post-effect ref mismatch holds with old closed receipt and no fresh authorization");
  } else {
    assert(resumed.hookSpecificOutput?.additionalContext.includes('authorization accepted'),
      'safe external ff must be automatically reconciled for closed linked checkpoint');
  }
  assert(linkedGit('rev-parse', 'HEAD') === advanced &&
    linkedGit('rev-parse', '@{u}') === advanced &&
    linkedGit('status', '--porcelain=v1') === '',
    'auto reconciliation must leave clean exact-head tracking and live origin');
  assert(fs.readFileSync(oldReceipt, 'utf8') === oldBytes,
    'safe reauthorization must not erase or rewrite closed historical receipts');
}
{
  const f = recoveryFixture();
  f.git('switch', '-c', 'codex/secondary-dirty-owner');
  const linked = path.join(path.dirname(f.repository), 'linked-dirty-checkpoint');
  f.git('worktree', 'add', linked, 'codex/policy-self-test');
  const invoke = (event, extra = {}) => JSON.parse(mustRun('python3', [policy], {
    cwd: linked,
    input: JSON.stringify({ cwd: linked, session_id: 'dirty-linked-old', turn_id: 'first',
      hook_event_name: event, ...extra }),
    env: { PFM_POLICY_TEST_ORIGIN: 'https://github.com/bensmullen/personal-finance-app.git',
      PFM_POLICY_TEST_ISSUE_BODY_FILE: f.issue },
  }).stdout);
  assert(invoke('UserPromptSubmit', { prompt: 'PFM_TASK_ISSUE: 85' }).hookSpecificOutput,
    'dirty fixture must start with valid receipt');
  assert(invoke('Stop', {
    last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: previous writer closed',
  }).continue === true, 'dirty fixture closes');
  fs.appendFileSync(path.join(linked, 'src/allowed.ts'), '// local uncommitted work\n');
  const before = mustRun('git', ['-C', linked, 'rev-parse', 'HEAD']).stdout.trim();
  const rejected = invoke('UserPromptSubmit', {
    prompt: 'PFM_TASK_ISSUE: 85', session_id: 'dirty-linked-new', turn_id: 'new',
  });
  assert(rejected.decision === 'block' && String(rejected.reason).includes('STATE_DIRTY'),
    'dirty closed linked worktree must never be auto-reconciled');
  assert(mustRun('git', ['-C', linked, 'rev-parse', 'HEAD']).stdout.trim() === before &&
    fs.readFileSync(path.join(linked, 'src/allowed.ts'), 'utf8').includes('local uncommitted work'),
    'dirty refusal preserves local work and branch head');
}

// A linked closed receipt with unpublished/divergent commits stays blocked.
{
  const f = recoveryFixture();
  f.git('switch', '-c', 'codex/secondary-diverged-owner');
  const linked = path.join(path.dirname(f.repository), 'linked-diverged-checkpoint');
  f.git('worktree', 'add', linked, 'codex/policy-self-test');
  const invoke = (event, extra = {}) => JSON.parse(mustRun('python3', [policy], {
    cwd: linked,
    input: JSON.stringify({ cwd: linked, session_id: 'diverged-old', turn_id: 'first',
      hook_event_name: event, ...extra }),
    env: { PFM_POLICY_TEST_ORIGIN: 'https://github.com/bensmullen/personal-finance-app.git',
      PFM_POLICY_TEST_ISSUE_BODY_FILE: f.issue },
  }).stdout);
  assert(invoke('UserPromptSubmit', { prompt: 'PFM_TASK_ISSUE: 85' }).hookSpecificOutput,
    'divergence fixture starts with a valid receipt');
  assert(invoke('Stop', {
    last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: previous owner finished',
  }).continue === true, 'divergence fixture closes first');
  const base = mustRun('git', ['-C', linked, 'rev-parse', 'HEAD']).stdout.trim();
  fs.appendFileSync(path.join(linked, 'src/allowed.ts'), '// unpublished local work\n');
  mustRun('git', ['-C', linked, 'add', 'src/allowed.ts']);
  mustRun('git', ['-C', linked, 'commit', '-m', 'unpublished local work']);
  const local = mustRun('git', ['-C', linked, 'rev-parse', 'HEAD']).stdout.trim();
  const remote = mustRun('git', ['-C', linked, 'commit-tree', base + '^{tree}',
    '-p', base, '-m', 'external independent change']).stdout.trim();
  mustRun('git', ['-C', linked, 'push', 'origin',
    remote + ':refs/heads/codex/policy-self-test']);
  const rejected = invoke('UserPromptSubmit', {
    prompt: 'PFM_TASK_ISSUE: 85', session_id: 'diverged-new', turn_id: 'new',
  });
  assert(rejected.decision === 'block' && String(rejected.reason).includes('closed task checkpoint'),
    'auto reconciliation must reject divergence even when the worktree is clean');
  assert(mustRun('git', ['-C', linked, 'rev-parse', 'HEAD']).stdout.trim() === local,
    'divergent refusal must preserve unpublished local commits');
}

// Closed checkpoints cannot be reauthorized from an outdated tracking ref.
{
  const f = recoveryFixture();
  const stopped = f.invoke("Stop", {
    last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: awaiting approved scope",
  });
  assert(stopped.continue === true, "BLOCKED stop must be successful before remote-race test");
  const head = f.git("rev-parse", "HEAD");
  const advanced = mustRun("git", ["-C", f.repository, "commit-tree", "HEAD^{tree}", "-p", head,
    "-m", "remote advanced outside this worktree"]).stdout.trim();
  // A commit-tree object belongs to this local repository; publish it to the test bare origin.
  mustRun("git", ["-C", f.repository, "push", "origin", advanced + ":refs/heads/codex/policy-self-test"]);
  const rejected = f.start({ session_id: "second-writer", turn_id: "new" });
  assert(rejected.decision === "block" && String(rejected.reason).includes("closed task checkpoint"),
    "remote changed after closed Stop must block stale issue reauthorization");
  f.assertNoUnsafeCommands();
}

{
  const f = recoveryFixture();
  f.dirty();
  const dirtySession = f.invoke("SessionStart");
  assert(dirtySession.hookSpecificOutput?.additionalContext.includes("dirty=yes"), "interrupted session exposes dirty state");
  f.git("add", "src/allowed.ts");
  f.dirty();
  fs.mkdirSync(path.join(f.repository, "src/new"), { recursive: true });
  fs.writeFileSync(path.join(f.repository, "src/new", "space and\nnewline.ts"), "// preserved\n");
  const resumed = f.start({ turn_id: "second" });
  assert(resumed.hookSpecificOutput?.additionalContext.includes("authorization accepted"),
    "matching issue provenance must recover without any Stop event");
  const state = JSON.parse(fs.readFileSync(path.join(f.repository, ".codex/runtime/recovery-second.json")));
  assert(state.BASE_HEAD === f.git("rev-parse", "HEAD") && f.git("status", "--porcelain") === "",
    "new BASE_HEAD must be checkpoint HEAD with a clean tree");
  assert(f.git("rev-parse", "HEAD") === f.git("rev-parse", "@{u}"), "checkpoint must be pushed");
  assert(f.git("log", "-1", "--format=%B").includes("WIP: checkpoint blocked PFM task #85"), "checkpoint label");
  const stop = f.invoke("Stop", { turn_id: "second",
    last_assistant_message: "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED" });
  assert(stop.decision === "block" && stop.reason.includes("no implementation commit"),
    "recovery checkpoint cannot become the next turn's implementation");
  f.assertNoUnsafeCommands();
}

const rejectedRecovery = (label, arrange, expected, extra = {}, env = {}, fixtureOptions = {}) => {
  const f = recoveryFixture(fixtureOptions);
  f.dirty();
  arrange(f);
  const before = f.snapshot();
  const response = f.invoke("UserPromptSubmit", { prompt: "PFM_TASK_ISSUE: 85", turn_id: "next", ...extra }, env);
  assert(response.decision === "block" && response.reason.includes(expected), label + ": " + JSON.stringify(response));
  assert(JSON.stringify(before) === JSON.stringify(f.snapshot()), label + " must not mutate Git/data");
  f.assertNoUnsafeCommands();
};
rejectedRecovery("outside dirty path", (f) => fs.writeFileSync(path.join(f.repository, "outside.txt"), "outside\n"), "outside.txt");
rejectedRecovery("protected product dirt", (f) => fs.writeFileSync(path.join(f.repository, ".codex/control.txt"), "control\n"), ".codex/control.txt");
rejectedRecovery("protected dirt despite broad product scope", (f) => {
  fs.writeFileSync(path.join(f.repository, ".codex/control.txt"), "control\n");
}, "protected control path", {}, {}, { issueBody: prompt.replace("- src/allowed.ts", "- .") });
rejectedRecovery("different task issue", () => {}, "provenance", { prompt: "PFM_TASK_ISSUE: 86" });
rejectedRecovery("different task branch", () => {}, "TASK_BRANCH_MISMATCH", {}, { PFM_POLICY_TEST_BRANCH: "codex/other" });
rejectedRecovery("missing prior provenance", (f) => fs.rmSync(path.join(f.repository, ".codex/runtime/latest-task.json")), "provenance");
rejectedRecovery("ambiguous prior provenance", (f) => fs.appendFileSync(path.join(f.repository, ".codex/runtime/recovery-first.json"), " "), "provenance");
rejectedRecovery("different worktree provenance", (f) => {
  const file = path.join(f.repository, ".codex/runtime/recovery-first.json");
  // A copied receipt/state is insufficient even with a valid digest.
  const data = JSON.parse(fs.readFileSync(file));
  data.WORKTREE = path.join(temp, "other-worktree");
  const serialized = JSON.stringify(data);
  fs.writeFileSync(file, serialized);
  fs.writeFileSync(path.join(f.repository, ".codex/runtime/latest-task.json"), JSON.stringify({
    path: "recovery-first.json", sha256: createHash("sha256").update(serialized).digest("hex"),
  }));
}, "provenance");
rejectedRecovery("conflict markers", (f) => fs.appendFileSync(path.join(f.repository, "src/allowed.ts"), "<<<<<<< ours\n=======\n>>>>>>> theirs\n"), "conflict markers");
rejectedRecovery("Git operation", (f) => fs.writeFileSync(path.join(f.repository, ".git/MERGE_HEAD"), f.git("rev-parse", "HEAD")), "MERGE_HEAD");
rejectedRecovery("unmerged index", (f) => {
  const blob = f.git("rev-parse", "HEAD:src/allowed.ts");
  mustRun("git", ["update-index", "--index-info"], { cwd: f.repository,
    input: `0 ${"0".repeat(40)}\tsrc/allowed.ts\n100644 ${blob} 1\tsrc/allowed.ts\n100644 ${blob} 2\tsrc/allowed.ts\n100644 ${blob} 3\tsrc/allowed.ts\n` });
}, "unmerged");
rejectedRecovery("locked dependencies", (f) => {
  fs.writeFileSync(path.join(f.repository, "package.json"), JSON.stringify({ dependencies: { unauthorized: "1.0.0" } }));
}, "locked dependency");
rejectedRecovery("locked staged dependencies", (f) => {
  const file = path.join(f.repository, "package.json");
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, JSON.stringify({ dependencies: { unauthorized: "1.0.0" } }));
  f.git("add", "package.json");
  fs.writeFileSync(file, original);
}, "locked staged dependency");
for (const intermediate of ["changed declarations", "removed manifest"]) {
  const f = recoveryFixture({ initial: "prepared" });
  assert(JSON.stringify(JSON.parse(f.entry().stdout)) === "{}", "actual entry admits the locked task first");
  const file = path.join(f.repository, "package.json");
  const original = fs.readFileSync(file);
  const before = f.git("rev-parse", "HEAD");
  const branch = "codex/policy-self-test";
  const ref = "refs/heads/" + branch;
  if (intermediate === "removed manifest") fs.rmSync(file);
  else fs.writeFileSync(file, JSON.stringify({ dependencies: { unauthorized: "1.0.0" } }));
  f.git("add", "--", "package.json");
  f.git("commit", "-m", intermediate);
  fs.writeFileSync(file, original);
  f.git("add", "--", "package.json");
  f.git("commit", "-m", "restore original manifest");
  const unpublished = f.git("rev-parse", "HEAD");
  assert(f.git("status", "--porcelain") === "" && f.git("diff", before, "HEAD", "--", "package.json") === "",
    "the reverted manifest matches the base in HEAD, index and worktree");
  const shell = { tool_name: "Bash", tool_input: { command: "git push -u origin " + branch } };
  const latest = path.join(f.repository, ".codex/runtime/latest-task.json");
  const receipt = fs.readFileSync(latest);
  const denial = JSON.parse(f.entry({ extra: shell }).stdout).hookSpecificOutput;
  const expected = "locked committed dependency declarations or manifest presence changed";
  assert(denial?.permissionDecision === "deny" && denial.permissionDecisionReason.includes(expected),
    "push cannot hide " + intermediate + " with a later revert");
  for (const report of ["TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED", "TASK_STATUS: BLOCKED\nBLOCKER: fixture stopped"]) {
    assert(f.invoke("Stop", { last_assistant_message: report }).reason?.includes(expected),
      "Stop cannot close over an unpublished locked-history violation");
  }
  assert(f.start({ turn_id: "interrupted-retry" }).reason?.includes(expected) &&
    f.git("ls-remote", "origin", ref) === `${before}\t${ref}` && f.git("rev-parse", "HEAD") === unpublished &&
    fs.readFileSync(latest).equals(receipt), "recovery cannot publish the chain and preserves local commits and receipt");
}
rejectedRecovery("incoming scope narrower", (f) => fs.writeFileSync(f.issue, prompt.replace("- src/allowed.ts\n", "")), "src/allowed.ts");
rejectedRecovery("prior scope narrower", (f) => {
  fs.mkdirSync(path.join(f.repository, "src/new"), { recursive: true });
  fs.writeFileSync(path.join(f.repository, "src/new/new.ts"), "// outside prior scope\n");
  fs.writeFileSync(f.issue, prompt);
}, "src/new/new.ts", {}, {}, { issueBody: prompt.replace("- src/new/**\n", "") });
rejectedRecovery("wrong origin", () => {}, "origin", {}, { PFM_POLICY_TEST_ORIGIN: "https://github.com/other/repository.git" });
rejectedRecovery("unknown/divergent remote", (f) => {
  const other = path.join(temp, "divergent-peer");
  mustRun("git", ["clone", "--branch", "codex/policy-self-test", f.remote, other]);
  mustRun("git", ["config", "user.name", "PFM Test"], { cwd: other });
  mustRun("git", ["config", "user.email", "pfm@example.test"], { cwd: other });
  fs.appendFileSync(path.join(other, "src/allowed.ts"), "// peer work\n");
  mustRun("git", ["add", "src/allowed.ts"], { cwd: other });
  mustRun("git", ["commit", "-m", "peer work"], { cwd: other });
  mustRun("git", ["push", "origin", "codex/policy-self-test"], { cwd: other });
}, "unknown or divergent");
rejectedRecovery("committed then reverted out-of-scope work", (f) => {
  fs.appendFileSync(path.join(f.repository, "src/outside.ts"), "// unrelated work\n");
  f.git("add", "src/outside.ts");
  f.git("commit", "-m", "unrelated commit");
  fs.writeFileSync(path.join(f.repository, "src/outside.ts"), f.git("show", "HEAD~1:src/outside.ts") + "\n");
  f.git("add", "src/outside.ts");
  f.git("commit", "-m", "undo unrelated work");
}, "src/outside.ts");

{
  const f = recoveryFixture({ initial: "none" });
  // Identical inline contracts have stable identity; different semantics do not.
  assert(f.invoke("UserPromptSubmit", { prompt }).hookSpecificOutput, "prepare inline contract");
  assert(JSON.stringify(f.claim()) === "{}", "admit inline writer");
  f.dirty();
  const rejected = f.invoke("UserPromptSubmit", { prompt: prompt.replace("implementation only", "implementation differently"), turn_id: "different" });
  assert(rejected.decision === "block" && rejected.reason.includes("provenance"), "changed inline identity blocks");
  const recovered = f.invoke("UserPromptSubmit", { prompt, turn_id: "same" });
  assert(recovered.hookSpecificOutput?.additionalContext.includes("authorization accepted"), "identical inline task recovers");
  f.assertNoUnsafeCommands();
}

{
  const f = recoveryFixture();
  f.start({ turn_id: "superseding" });
  f.dirty();
  const before = f.snapshot();
  const staleStop = f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: external decision" });
  assert(staleStop.decision === "block" && staleStop.reason.includes("superseded"), "old active turns cannot checkpoint a newer turn's work");
  assert(JSON.stringify(before) === JSON.stringify(f.snapshot()), "stale Stop must preserve all work");
  f.assertNoUnsafeCommands();
}

{
  const f = recoveryFixture();
  f.dirty();
  const rejectHook = path.join(f.remote, "hooks/pre-receive");
  fs.writeFileSync(rejectHook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const before = f.git("rev-parse", "HEAD");
  const failed = f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nLOOKUP_REQUIRED: external product decision" });
  assert(failed.decision === "block" && failed.reason.includes("checkpoint push failed")
    && failed.reason.includes("local commit/data preserved"), "push failure must report recoverable local work");
  const preserved = f.git("rev-parse", "HEAD");
  assert(before !== preserved && f.git("show", "HEAD:src/allowed.ts").includes("interrupted work"), "local checkpoint preserved");
  fs.rmSync(rejectHook);
  const retried = f.start({ turn_id: "retry" });
  assert(retried.hookSpecificOutput?.additionalContext.includes("authorization accepted")
    && f.git("rev-parse", "HEAD") === preserved && f.git("rev-parse", "@{u}") === preserved,
  "same task retries failed checkpoint push without another commit");
  f.assertNoUnsafeCommands();
}

{
  const f = recoveryFixture();
  const closed = f.invoke("Stop", { last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: external decision" });
  assert(closed.continue === true, "clean blocked behavior remains unchanged");
  f.dirty();
  const response = f.start({ turn_id: "after-closed" });
  assert(response.decision === "block" && response.reason.includes("start a NEW Codex conversation"), "closed old tasks cannot authorize fresh dirt");
  f.assertNoUnsafeCommands();
}

// Real flock contention in isolated repositories. Pipes acknowledge an actual
// failed acquisition before release, avoiding guessed sleeps/startup races.
{
  const f = recoveryFixture();
  const result = mustRun("python3", ["-c", String.raw`
import fcntl, importlib.util, json, os, pathlib, select, subprocess, sys, time, types
policy, repository = sys.argv[1:]
runtime = pathlib.Path(repository) / '.codex/runtime'
lock_path = runtime / 'policy.lock'
# A deterministic clock also proves the retry budget and absence of busy-spin;
# the process cases below exercise the real OS lock and real elapsed timeout.
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('deadline_under_test', policy)
deadline_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deadline_module)
ticks, sleeps, attempts = [0.0], [], [0]
def advance(seconds):
    assert 0 < seconds <= 0.05
    sleeps.append(seconds)
    ticks[0] += seconds
def collide(lock, operation):
    attempts[0] += 1
    raise BlockingIOError()
deadline_module.time = types.SimpleNamespace(monotonic=lambda: ticks[0], sleep=advance)
deadline_module.fcntl = types.SimpleNamespace(flock=collide, LOCK_EX=fcntl.LOCK_EX, LOCK_NB=fcntl.LOCK_NB)
assert deadline_module.acquire_policy_lock(None) is False
assert ticks[0] == 1.5 and 30 <= len(sleeps) <= 31 and attempts[0] == len(sleeps) + 1
def eventually_free(lock, operation):
    attempts[0] += 1
    if attempts[0] <= 3:
        raise BlockingIOError()
ticks[0], attempts[0] = 0.0, 0
sleeps.clear()
deadline_module.fcntl.flock = eventually_free
assert deadline_module.acquire_policy_lock(None) is True and attempts[0] == 4 and len(sleeps) == 3
worker = r'''
import fcntl, importlib.util, json, os, pathlib, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('policy_under_test', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
original_flock = fcntl.flock
notified = False
def observed_flock(lock, operation):
    global notified
    try:
        return original_flock(lock, operation)
    except BlockingIOError:
        if not notified:
            os.write(int(sys.argv[2]), b'C')
            notified = True
        raise
fcntl.flock = observed_flock
def guarded(handler):
    def invoke(payload, root):
        with (root / '.codex/runtime/policy.lock').open('a') as probe:
            try:
                original_flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise AssertionError('handler ran without exclusive OS lock')
        handler(payload, root)
    return invoke
for name in ('user_prompt', 'pre_tool', 'stop'):
    setattr(module, name, guarded(getattr(module, name)))
module.main()
'''
payloads = [
    dict(hook_event_name='UserPromptSubmit', session_id='reader', prompt='read only'),
    dict(hook_event_name='PreToolUse', session_id='recovery', turn_id='first', tool_name='apply_patch',
         tool_input=dict(command='*** Begin Patch\n*** Update File: unauthorized.ts\n*** End Patch')),
    dict(hook_event_name='Stop', session_id='no-task', last_assistant_message='TASK_STATUS: BLOCKED\nBLOCKER: done'),
]
def snapshot():
    return {p.name: p.read_bytes() for p in runtime.glob('*.json')}
before = snapshot()
inode = lock_path.stat().st_ino
def launch(payload):
    read_fd, write_fd = os.pipe()
    child = subprocess.Popen([sys.executable, '-c', worker, policy, str(write_fd)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        pass_fds=(write_fd,))
    os.close(write_fd)
    child.stdin.write(json.dumps(dict(cwd=repository, **payload)))
    child.stdin.close()
    child.stdin = None
    return child, read_fd
def finish(child):
    out, err = child.communicate(timeout=10)
    assert child.returncode == 0, err
    return json.loads(out)
def batch(items, prolonged=False):
    children = []
    with lock_path.open('a') as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        try:
            for payload in items:
                children.append(launch(payload))
            for child, fd in children:
                assert select.select([fd], [], [], 5)[0], 'no contention acknowledgment'
                assert os.read(fd, 1) == b'C', 'worker exited before collision'
            if prolonged:
                started = time.monotonic()
                responses = [finish(child) for child, fd in children]
                assert time.monotonic() - started < 8, 'lock refusal exceeded bounded elapsed allowance'
            else:
                fcntl.flock(held, fcntl.LOCK_UN)
                responses = [finish(child) for child, fd in children]
            return responses
        finally:
            for child, fd in children:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=5)
                os.close(fd)
def allowed(responses):
    assert responses[0]['hookSpecificOutput']['hookEventName'] == 'UserPromptSubmit'
    denial = responses[1]['hookSpecificOutput']
    assert denial['permissionDecision'] == 'deny' and 'Out-of-scope' in denial['permissionDecisionReason']
    assert responses[2]['continue'] is True
for payload in payloads:
    child, fd = launch(payload)
    response = finish(child)
    os.close(fd)
    assert 'POLICY_LOCK_BUSY' not in json.dumps(response), response
for repeat in range(2):
    allowed(batch(payloads))
for payload in payloads:
    response = batch([payload], prolonged=True)[0]
    event = payload['hook_event_name']
    if event == 'PreToolUse':
        assert response['hookSpecificOutput']['permissionDecision'] == 'deny'
        reason = response['hookSpecificOutput']['permissionDecisionReason']
    else:
        assert response['decision'] == 'block'
        reason = response['reason']
    assert 'POLICY_LOCK_BUSY: ' + event in reason and 'STATE_RECOVERY_REQUIRED' not in reason
    assert 'Preserve policy.lock and all receipts' in reason
# An already-blocked Stop must not recurse indefinitely when lock remains held.
recursive_stop = batch([dict(payloads[2], stop_hook_active=True)], prolonged=True)[0]
assert recursive_stop.get('continue') is False
assert 'TASK_INCOMPLETE: POLICY_LOCK_BUSY: Stop' in recursive_stop.get('stopReason', '')
assert 'Preserve policy.lock and all receipts' in recursive_stop['stopReason']
allowed(batch(payloads))
assert snapshot() == before and lock_path.stat().st_ino == inode, 'lock handling changed receipt or lock identity'

def single(payload):
    child, fd = launch(payload)
    os.close(fd)
    return finish(child)

blocked = 'TASK_STATUS: BLOCKED\nBLOCKER: done'
assert single(dict(payloads[2], session_id='recovery', turn_id='first', last_assistant_message=blocked))['continue']
for session in ('prepared-one', 'prepared-two'):
    response = single(dict(hook_event_name='UserPromptSubmit', session_id=session, turn_id='first',
                           prompt='PFM_TASK_ISSUE: 85'))
    assert 'hookSpecificOutput' in response, response
edits = [dict(payloads[1], session_id=session,
              tool_input=dict(command='*** Begin Patch\n*** Delete File: src/allowed.ts\n*** End Patch'))
         for session in ('prepared-one', 'prepared-two')]
loser, winner = batch(edits)
assert loser['hookSpecificOutput']['permissionDecision'] == 'deny' and winner == {}, (loser, winner)
claimed = snapshot()
assert single(dict(payloads[2], session_id='prepared-one', turn_id='first',
                   last_assistant_message=blocked))['continue']
assert snapshot() == claimed, 'old prepared Stop changed the active writer receipt'
assert single(dict(hook_event_name='UserPromptSubmit', session_id='third', turn_id='first',
                   prompt='PFM_TASK_ISSUE: 85'))['decision'] == 'block'
`, policy, f.repository], { cwd: f.repository,
    env: { PFM_POLICY_TEST_ORIGIN: "https://github.com/bensmullen/personal-finance-app.git",
      PFM_POLICY_TEST_ISSUE_BODY_FILE: f.issue } });
  assert(result.status === 0, "bounded real-lock scenarios must succeed");
  f.assertNoUnsafeCommands();
}

const taskSkill = fs.readFileSync(path.join(root, ".agents/skills/pfm-pr-task/SKILL.md"), "utf8");
function reservePreflightWitness({ f, command }) {
  f.claim(); f.dirty();
  const tool = { tool_name: 'Bash', tool_use_id: 'helper-process-witness', tool_input: { command } };
  assert(JSON.stringify(f.invoke('PreToolUse', tool)) === '{}', 'host reserves the exact helper command');
  return tool;
}

function sealPreflightWitness({ f, state }, tool, result, report) {
  f.invoke('PostToolUse', { ...tool, tool_response: { exit_code: result.status, stdout: result.stdout } });
  const receipt = state().PREFLIGHT.result;
  assert(receipt.host_observed && receipt.status === report.status && receipt.timeout_observed === report.timeoutObserved
    && receipt.retry_eligible === report.retryEligible && receipt.progress === report.progress, 'host seals the exact helper result');
  const push = f.invoke('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push origin codex/policy-self-test' } });
  assert(Boolean(push.hookSpecificOutput?.permissionDecisionReason?.includes('LOCAL_PREFLIGHT_FAILED')) === (report.status === 'FAIL'),
    'publication gate preserves a helper-observed failure');
}

// Exercise the sandbox-safe helper with synthetic process shims. No real
// compiler/test suite or package installation is run by these fixtures.
for (const failure of ['none', 'typecheck', 'unit', 'unit-timeout', 'unit-mixed',
  'unit-invalid', 'unit-truncated', 'unit-oversized', 'unit-overflow-mixed', 'unit-same-case-mixed', 'unit-overflow-same-case-mixed']) {
  const witness = preparePreflightHookFixture({ setup(directory) {
  for (const sub of ['node_modules/typescript/bin', 'node_modules/vitest']) fs.mkdirSync(path.join(directory, sub), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ scripts: {
    typecheck: 'tsc --noEmit && tsc -p tsconfig.next.json',
  } }));
  fs.writeFileSync(path.join(directory, 'node_modules/typescript/bin/tsc'),
    `console.log('tsc', process.argv.slice(2).join(' ')); process.exit(${failure === 'typecheck' ? 1 : 0});`);
  const completeCases = JSON.stringify({ phase: 'cases-complete', status: failure === 'none' ? 'passed' : 'failed' }) + '\n';
  let progressCases = failure === 'unit-timeout'
    ? JSON.stringify({ phase: 'end', status: 'timed_out', id: 'one' }) + '\n'
    : failure === 'unit-mixed' ? [
      JSON.stringify({ phase: 'end', status: 'timed_out', id: 'one' }),
      JSON.stringify({ phase: 'end', status: 'failed', id: 'two' }),
    ].join('\n') + '\n' : failure === 'unit' ? JSON.stringify({ phase: 'end', status: 'failed', id: 'one' }) + '\n' : '';
  if (failure === 'unit-overflow-mixed') progressCases = [
    { phase: 'case-limit' }, { phase: 'case-overflow-outcome', status: 'timed_out' },
    { phase: 'case-overflow-outcome', status: 'failed' },
  ].map(event => JSON.stringify(event)).join('\n') + '\n';
  if (failure === 'unit-invalid') progressCases = '{invalid}\n';
  if (failure === 'unit-oversized') progressCases = ' '.repeat(512 * 1024) + '\n';
  progressCases = failure === 'unit-truncated' ? completeCases.slice(0, -2) : progressCases + completeCases;
  const sameCaseMixed = failure.endsWith('same-case-mixed');
  fs.writeFileSync(path.join(directory, 'node_modules/vitest/vitest.mjs'),
    `import { appendFileSync } from 'node:fs';
console.log('unit', process.argv.slice(2).join(' '));
if (${sameCaseMixed}) {
  const { default: Reporter } = await import('../../tools/codex/local-preflight-progress-reporter.mjs');
  const reporter = new Reporter();
  if (${failure === 'unit-overflow-same-case-mixed'}) {
    for (let i = 0; i < 4096; i++) reporter.onTestCaseReady({ id: 'bounded-' + i });
  }
  const testCase = { id: 'same-case', result: () => ({ state: 'failed',
    errors: [{ name: 'Error', message: 'Hook timed out' }, { name: 'AssertionError', message: 'private-assertion' }] }) };
  reporter.onTestCaseReady(testCase);
  reporter.onTestCaseResult(testCase);
  reporter.onTestRunEnd([], [], 'failed');
} else if (process.env.PFM_PREFLIGHT_PROGRESS) appendFileSync(process.env.PFM_PREFLIGHT_PROGRESS, ${JSON.stringify(progressCases)});
process.exit(${failure === 'unit' || failure.startsWith('unit-') ? 1 : 0});`);
  } });
  const directory = witness.f.repository;
  const tool = reservePreflightWitness(witness);
  // This protected path is a sentinel for unintended helper writes.
  fs.writeFileSync(path.join(directory, '.codex/logs'), 'sandbox-protected');
  const result = run(process.execPath, [path.join(directory, witness.helper),
    'test/affected.test.ts'], { cwd: directory });
  const expected = failure === 'none' ? 'PASS' : failure === 'unit-timeout' ? 'TIMEOUT' : 'FAIL';
  assert(result.status === (expected === 'FAIL' ? 1 : 0), 'bounded helper preserves process failure and classifies case timeout');
  const outcome = JSON.parse(result.stdout.split('PFM_PREFLIGHT_RESULT ')[1]?.trim() ?? 'null');
  assert(outcome?.status === expected, 'compact truthful host result');
  assert(outcome.timeoutObserved === (failure === 'unit-timeout' || failure.endsWith('mixed')),
    'case timeout is explicit even when mixed with a separate assertion FAIL');
  assert(outcome.schema === 2 && outcome.retryEligible === ['typecheck', 'unit'].includes(failure),
    'only an ordinary failure with complete timeout classification admits a retry');
  const log = fs.readFileSync(path.join(directory, outcome.log), 'utf8');
  const progress = fs.readFileSync(path.join(directory, outcome.progress), 'utf8');
  const summary = JSON.parse(fs.readFileSync(path.join(directory, outcome.log + '.summary.json'), 'utf8'));
  const corrupt = ['unit-invalid', 'unit-truncated', 'unit-oversized'].includes(failure);
  assert(summary.progressStreamIntact === !corrupt, 'corrupt streams cannot establish complete timeout classification');
  const lines = progress.slice(0, -1).split('\n');
  const events = [];
  if (corrupt) {
    const damaged = lines.filter(line => {
      try { events.push(JSON.parse(line)); return false; }
      catch { return true; }
    });
    const expectedDamage = failure === 'unit-invalid' ? '{invalid}' : failure === 'unit-oversized'
      ? ' '.repeat(512 * 1024) : '"status":"failed"{"phase":"stage-end","stage":"unit"';
    assert(damaged.length === 1 && damaged[0].includes(expectedDamage), 'diagnostics retain the deliberate corruption');
  } else events.push(...lines.map(JSON.parse));
  const stages = events.filter(event => event.phase === 'stage-end');
  const expectedStages = failure === 'typecheck' ? 'typescript'
    : failure === 'unit-truncated' ? 'typescript,typescript-next' : 'typescript,typescript-next,unit';
  assert(stages.map(event => event.stage).join(',') === expectedStages,
    'corrupt truncation explicitly lacks a unit end; intact stage evidence follows actual execution');
  assert(!progress.includes('private-assertion'), 'case facts do not expose raw assertion content');
  assert(stages.every(event => Number.isSafeInteger(event.elapsed_ms) && event.elapsed_ms >= 0),
    'phase durations use bounded monotonic elapsed milliseconds');
  assert(log.includes('tsc --noEmit'), 'first complete project typecheck');
  assert(log.includes('tsc -p tsconfig.next.json') === (failure !== 'typecheck'), 'second project checked after first passes');
  assert(log.includes('unit run test/affected.test.ts') === (failure !== 'typecheck'), 'unit only after full typecheck success');
  assert(result.stdout.trim().startsWith('PFM_PREFLIGHT_RESULT ') && result.stdout.trim().split('\n').length === 1,
    'all raw test output remains in ignored diagnostics, not model context');
  assert(fs.readFileSync(path.join(directory, '.codex/logs'), 'utf8') === 'sandbox-protected',
    'sandboxed helper never writes to protected .codex paths');
  fs.unlinkSync(path.join(directory, '.codex/logs'));
  sealPreflightWitness(witness, tool, result, outcome);
  const repeated = run(process.execPath, [path.join(directory, witness.helper),
    'test/affected.test.ts'], { cwd: directory });
  assert(repeated.status === 0 && repeated.stdout.includes('SKIP') && repeated.stdout.includes('no tests executed'),
    'the same reserved helper invocation cannot execute tests twice');
  if (!outcome.retryEligible) {
    witness.f.dirty();
    assert(witness.f.invoke('PreToolUse', tool).hookSpecificOutput?.permissionDecisionReason?.includes('observed FAIL'),
      'corrupt, mixed and other nonretryable observations cannot reserve another attempt');
  }
}
// A successful direct-child close is insufficient when a real descendant
// still occupies that process group. The fixture has its own bounded exit.
for (const compilerExit of [0, 1]) {
  const witness = preparePreflightHookFixture({ setup(directory) {
    fs.mkdirSync(path.join(directory, 'node_modules/typescript/bin'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'node_modules/vitest'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
      scripts: { typecheck: 'tsc --noEmit && tsc -p tsconfig.next.json' },
    }));
    fs.writeFileSync(path.join(directory, 'node_modules/vitest/vitest.mjs'), "console.log('unexpected unit');");
    fs.writeFileSync(path.join(directory, 'node_modules/typescript/bin/tsc'), `
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
console.log('tsc', process.argv.slice(2).join(' '));
const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(`
const fs = require('node:fs');
fs.writeFileSync('residual-ready', String(process.pid));
const poll = setInterval(() => {
  if (fs.existsSync('residual-release')) {
    process.exit(0);
  }
}, 25);
setTimeout(() => clearInterval(poll), 6000);
`)}], { stdio: 'ignore' });
descendant.unref();
const wait = setInterval(() => {
  if (existsSync('residual-ready')) process.exit(${compilerExit});
}, 10);
setTimeout(() => { clearInterval(wait); process.exit(2); }, 2000);
`);
    fs.appendFileSync(path.join(directory, '.gitignore'), '\nresidual-ready\nresidual-release\n');
  } });
  const directory = witness.f.repository;
  const tool = reservePreflightWitness(witness);
  try {
    const result = run(process.execPath, [path.join(directory, witness.helper), 'test/affected.test.ts'],
      { cwd: directory, timeout: 8000 });
    const report = JSON.parse(result.stdout.split('PFM_PREFLIGHT_RESULT ')[1]?.trim() ?? 'null');
    assert(report?.status === (compilerExit === 0 ? 'INCOMPLETE' : 'FAIL') && report.retryEligible === false
      && report.timeoutObserved === false && report.reason.includes('cleanup quarantined'),
    'unconfirmed process group blocks later checks and preserves known compiler failure');
    const descendantPid = Number(fs.readFileSync(path.join(directory, 'residual-ready'), 'utf8'));
    assert(Number.isSafeInteger(descendantPid) && descendantPid > 0 && process.kill(descendantPid, 0),
      'direct child closed while a real same-group descendant was alive');
    const log = fs.readFileSync(path.join(directory, report.log), 'utf8');
    assert(log.trim() === 'tsc --noEmit', 'no subsequent phase after unconfirmed cleanup');
    sealPreflightWitness(witness, tool, result, report);
    witness.f.dirty();
    assert(witness.f.invoke('PreToolUse', tool).hookSpecificOutput?.permissionDecisionReason?.includes('observed FAIL'),
      'quarantined cleanup cannot reserve a correction');
  } finally {
    fs.writeFileSync(path.join(directory, 'residual-release'), '');
  }
}
// Only these synthetic child processes see short timer deadlines. Check the
// actual budgets passed to the timer independently from the test acceleration.
for (const scenario of ['first-timeout', 'second-timeout', 'unit-timeout', 'unit-mixed-timeout',
  'unit-interrupted', 'deadline-before-timer']) {
  const witness = preparePreflightHookFixture({ setup(directory) {
  for (const sub of ['node_modules/typescript/bin', 'node_modules/vitest']) {
    fs.mkdirSync(path.join(directory, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(directory, 'timers.mjs'), `
import { appendFileSync, existsSync } from 'node:fs';
if (${scenario === 'deadline-before-timer'}) {
  const clock = globalThis.performance;
  Object.defineProperty(globalThis, 'performance', { value: {
    now: () => clock.now() + (existsSync('elapsed-compiler-exit') ? 60_001 : 0),
  } });
}
const original = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => {
  if (delay > 25_000 && delay <= 60_000) {
    appendFileSync('timers.jsonl', JSON.stringify(delay) + '\\n');
    delay = 1500;
  }
  return original(callback, delay, ...args);
};
`);
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'tsc --noEmit && tsc -p tsconfig.next.json' },
  }));
  fs.writeFileSync(path.join(directory, 'node_modules/typescript/bin/tsc'), `
const first = process.argv[2] === '--noEmit';
if (${scenario === 'deadline-before-timer'}) {
  require('node:fs').writeFileSync('elapsed-compiler-exit', '');
  process.exit(1);
}
if (first ? ${scenario === 'first-timeout'} : ${scenario === 'second-timeout'}) setInterval(() => {}, 100);
else process.stdout.write('x'.repeat(600_000));
`);
  fs.writeFileSync(path.join(directory, 'node_modules/vitest/vitest.mjs'), `
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.PFM_PREFLIGHT_PROGRESS, [
  { phase: 'end', id: 'one', status: '${scenario === 'unit-mixed-timeout' ? 'failed' : 'passed'}' },
  { phase: 'start', id: 'two' },
].map(event => JSON.stringify(event) + '\\n').join(''));
if (${scenario === 'unit-interrupted'}) process.kill(process.pid, 'SIGTERM');
else setInterval(() => {}, 100);
`);
    fs.appendFileSync(path.join(directory, '.gitignore'), '\ntimers.jsonl\nelapsed-compiler-exit\n');
  } });
  const directory = witness.f.repository;
  const tool = reservePreflightWitness(witness);
  const executed = run(process.execPath, ['--import', path.join(directory, 'timers.mjs'),
    path.join(directory, witness.helper), 'test/affected.test.ts'],
  { cwd: directory, timeout: 8000 });
  const report = JSON.parse(executed.stdout.split('PFM_PREFLIGHT_RESULT ')[1]?.trim() ?? 'null');
  const expected = scenario === 'unit-interrupted' ? 'INCOMPLETE'
    : ['unit-mixed-timeout', 'deadline-before-timer'].includes(scenario) ? 'FAIL' : 'TIMEOUT';
  assert(report?.status === expected && report.timeoutObserved === (expected !== 'INCOMPLETE'),
    `truthful process outcome for ${scenario}: ${executed.stdout.slice(0, 600)} ${executed.stderr.slice(0, 600)}`);
  const timers = fs.readFileSync(path.join(directory, 'timers.jsonl'), 'utf8').trim().split('\n').map(Number);
  assert(report.retryEligible === false, 'deadline and interrupted outcomes never authorize retry');
  const phaseCount = ['first-timeout', 'deadline-before-timer'].includes(scenario) ? 1 : scenario === 'second-timeout' ? 2 : 3;
  assert(timers.length === phaseCount && timers[0] <= 60_000
    && (phaseCount < 2 || timers[1] < timers[0]) && (phaseCount < 3 || timers[2] <= 30_000),
  'compiler phases share a deadline, and the single unit has 30 seconds');
  const events = fs.readFileSync(path.join(directory, report.progress), 'utf8').trim().split('\n').map(JSON.parse);
  const stages = events.filter(event => event.phase.startsWith('stage-'));
  assert(stages.length === phaseCount * 2 &&
    stages.at(-1).status === (scenario === 'unit-mixed-timeout' ? 'TIMEOUT' : expected), 'no later phase or automatic retry');
  assert(phaseCount < 3 || (events.some(event => event.phase === 'end' && event.id === 'one')
    && events.some(event => event.phase === 'start' && event.id === 'two')
    && !events.some(event => event.phase === 'end' && event.id === 'two')), 'preserves partial unit progress');
  assert(fs.statSync(path.join(directory, report.log)).size <= 1024 * 1024, 'one aggregate log ceiling per attempt');
  sealPreflightWitness(witness, tool, executed, report);
  witness.f.dirty();
  assert(witness.f.invoke('PreToolUse', tool).hookSpecificOutput?.permissionDecision === 'deny',
    'observed deadline or interruption cannot reserve a correction');
}
// A malformed sandbox-writable directory is nonexecuting SKIP, not a test FAIL.
{
  const directory = path.join(temp, 'bounded-helper-logging-unavailable');
  fs.mkdirSync(path.join(directory, '.codex/runtime'), { recursive: true });
  fs.writeFileSync(path.join(directory, '.pfm-preflight'), 'not a directory');
  const data = JSON.stringify({ ACTIVE: true, WORKTREE: directory, AUTHORIZATION_ID: 'log-unavailable',
    PREFLIGHT: { count: 1, test: 'test/affected.test.ts', patch: 'a'.repeat(64), nonce: 'b'.repeat(32) } });
  fs.writeFileSync(path.join(directory, '.codex/runtime/owner.json'), data);
  fs.writeFileSync(path.join(directory, '.codex/runtime/latest-task.json'), JSON.stringify({
    path: 'owner.json', sha256: createHash('sha256').update(data).digest('hex'),
  }));
  const result = run(process.execPath, [path.join(root, 'tools/codex/limited-local-verification.mjs'),
    'test/affected.test.ts'], { cwd: directory });
  assert(result.status === 0 && result.stdout.includes('SKIP') && result.stdout.includes('no tests executed'),
    'unwritable sandbox diagnostic directory must skip without running a test');
}
// Codex may start with a non-login PATH that cannot see any Node executable.
// A separately installed Node 22 under a supported user manager must still run
// BOTH bounded compiler phases and the selected unit with no extra command.
{
  const directory = path.join(temp, 'bounded-launcher-sparse-path');
  const nodeHome = path.join(temp, 'preflight-node-home');
  const sparsePath = path.join(temp, 'preflight-sparse-path');
  const nodeBin = path.join(nodeHome, '.nvm/versions/node/v22.0.0/bin');
  for (const dest of [
    path.join(directory, '.codex/runtime'),
    path.join(directory, 'node_modules/typescript/bin'),
    path.join(directory, 'node_modules/vitest'),
    path.join(directory, 'tools/codex'),
    sparsePath, nodeBin,
  ]) fs.mkdirSync(dest, { recursive: true });
  for (const file of ['tools/codex/limited-local-verification.mjs',
                      'tools/codex/local-preflight-progress-reporter.mjs']) {
    fs.copyFileSync(path.join(root, file), path.join(directory, file));
  }
  fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
  fs.writeFileSync(path.join(nodeBin, 'npm'), '#!/bin/sh\necho 10.9.9\n', { mode: 0o755 });
  fs.writeFileSync(path.join(directory, '.codex/logs'), 'protected sandbox path');
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ scripts: {
    typecheck: 'tsc --noEmit && tsc -p tsconfig.next.json',
  } }));
  fs.writeFileSync(path.join(directory, 'node_modules/typescript/bin/tsc'),
    "console.log('tsc ' + process.argv.slice(2).join(' '));");
  fs.writeFileSync(path.join(directory, 'node_modules/vitest/vitest.mjs'),
    "import { appendFileSync } from 'node:fs';\n" +
    "appendFileSync(process.env.PFM_PREFLIGHT_PROGRESS, '{\"phase\":\"cases-complete\",\"status\":\"passed\"}\\n');\n" +
    "console.log('unit ' + process.argv.slice(2).join(' '));");
  const data = JSON.stringify({ ACTIVE: true, WORKTREE: directory,
    AUTHORIZATION_ID: 'sparse-path', PREFLIGHT: {
      count: 1, test: 'test/affected.test.ts', patch: 'a'.repeat(64), nonce: 'b'.repeat(32),
    } });
  fs.writeFileSync(path.join(directory, '.codex/runtime/owner.json'), data);
  fs.writeFileSync(path.join(directory, '.codex/runtime/latest-task.json'), JSON.stringify({
    path: 'owner.json', sha256: createHash('sha256').update(data).digest('hex'),
  }));
  const python = mustRun('python3', ['-c', 'import sys; print(sys.executable)']).stdout.trim();
  const environment = { HOME: nodeHome, PATH: sparsePath };
  assert(run('/bin/bash', ['-c', 'command -v node'], { cwd: directory, env: environment }).status !== 0,
    'launcher fixture must reproduce Node absent from Codex shell PATH');
  const invoked = run(python, [path.join(root, 'tools/codex/limited-local-verification-launcher.py'),
    'test/affected.test.ts'], { cwd: directory, env: environment });
  assert(invoked.status === 0 && invoked.stdout.includes('PFM_PREFLIGHT_RESULT '),
    'trusted launcher must find installed Node without packages: status=' +
      String(invoked.status) + ' stdout=' + String(invoked.stdout).slice(0,1500) +
      ' stderr=' + String(invoked.stderr).slice(0,1500));
  const report = JSON.parse(invoked.stdout.split('PFM_PREFLIGHT_RESULT ')[1].trim());
  assert(report.status === 'PASS', 'existing Node22 runs both typecheck phases and selected unit');
  const log = fs.readFileSync(path.join(directory, report.log), 'utf8');
  assert(log.includes('tsc --noEmit') && log.includes('tsc -p tsconfig.next.json') &&
    log.includes('unit run test/affected.test.ts'), 'bounded checks execute exactly once');
  assert(fs.readFileSync(path.join(directory, '.codex/logs'), 'utf8') === 'protected sandbox path',
    'PATH recovery does not require writing to protected receipts or logs');
  const second = run(python, [path.join(root, 'tools/codex/limited-local-verification-launcher.py'),
    'test/affected.test.ts'], { cwd: directory, env: environment });
  assert(second.status === 0 && second.stdout.includes('"status":"SKIP"'),
    'a consumed reservation cannot rerun tests even through the launcher');
}
// Per-test progress is append-only diagnostic evidence, not an acceptance gate.
// Simulate a killed run: one completed case survives, the next stays incomplete.
{
  const progress = path.join(temp, 'partial-local-progress.jsonl');
  fs.writeFileSync(progress, '');
  process.env.PFM_PREFLIGHT_PROGRESS = progress;
  const { default: Reporter } = await import('./local-preflight-progress-reporter.mjs?fixture=partial');
  delete process.env.PFM_PREFLIGHT_PROGRESS;
  const reporter = new Reporter();
  const passed = { id: 'case-one', result: () => ({ state: 'passed' }) };
  const pending = { id: 'case-two', result: () => ({ state: 'pending' }) };
  reporter.onTestCaseReady(passed);
  reporter.onTestCaseResult(passed);
  reporter.onTestCaseReady(pending);
  const timedOut = { id: 'case-three', result: () => ({ state: 'failed',
    errors: [{ name: 'Error', message: 'Test timed out in 5000ms.' }] }) };
  reporter.onTestCaseReady(timedOut);
  reporter.onTestCaseResult(timedOut);
  const events = fs.readFileSync(progress, 'utf8').trim().split('\n').map(JSON.parse);
  assert(events.length === 5 && events[0].phase === 'start' &&
    events[1].phase === 'end' && events[1].status === 'passed' &&
    events[2].phase === 'start' && events[4].status === 'timed_out' &&
    !events.some(e => e.id === events[2].id && e.phase === 'end'),
    'completed tests survive interruption, while test-case timeouts remain incomplete');
  for (let index = 0; index < 4096; index += 1) reporter.onTestCaseReady(pending);
  reporter.onTestCaseResult(timedOut);
  reporter.onTestCaseResult({ id: 'over-limit-failure', result: () => ({ state: 'failed' }) });
  reporter.onTestCaseResult(timedOut);
  const overflow = fs.readFileSync(progress, 'utf8').trim().split('\n').map(JSON.parse);
  assert(overflow.length === 4099 && overflow.slice(-3).map(event => event.phase).join(',') ===
    'case-limit,case-overflow-outcome,case-overflow-outcome',
  'bounded progress still records mixed failure and timeout beyond its case inventory cap');
  reporter.onTestRunEnd([], [], 'failed');
  assert(fs.readFileSync(progress, 'utf8').includes('"phase":"cases-complete","status":"failed"'),
    'only a completed run can close the bounded case stream');
}

// A foreign active session is never assumed interrupted, even with clean Git.
for (const dirty of [false, true]) {
  const f = recoveryFixture();
  if (dirty) f.dirty();
  const receipt = path.join(f.repository, '.codex/runtime/latest-task.json');
  const before = fs.readFileSync(receipt, 'utf8');
  const snapshot = f.snapshot();
  const foreign = f.start({ session_id: 'competing-writer', turn_id: 'foreign' });
  assert(foreign.decision === 'block' && foreign.reason.includes('Active foreign writer'), 'foreign writer rejected');
  assert(fs.readFileSync(receipt, 'utf8') === before && JSON.stringify(snapshot) === JSON.stringify(f.snapshot()),
    'foreign activation cannot replace receipt or checkpoint work');
  const detached = f.invoke('UserPromptSubmit', { prompt: 'PFM_TASK_ISSUE: 85' }, { PFM_POLICY_TEST_BRANCH: '' });
  assert(detached.decision === 'block' && detached.reason.includes('DETACHED'), 'detached activation rejected');
}
{
  const f = recoveryFixture();
  const closed = f.invoke('Stop', { last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: owner done' });
  assert(closed.continue === true, 'owner can close cleanly');
  assert(f.start({ session_id: 'new-owner', turn_id: 'new' }).hookSpecificOutput, 'closed owner permits fresh authorization');
  const receipt = path.join(f.repository, '.codex/runtime/latest-task.json');
  const before = fs.readFileSync(receipt, 'utf8');
  f.invoke('Stop', { last_assistant_message: 'TASK_STATUS: BLOCKED\nBLOCKER: owner done' });
  assert(fs.readFileSync(receipt, 'utf8') === before, 'idempotent old Stop cannot replace new owner');
}
function preparePreflightHookFixture({ startTask = true, legacy = false, unitShim = null, setup } = {}) {
  const f = recoveryFixture({ initial: "none" });
  const helper = 'tools/codex/limited-local-verification.mjs';
  const reporter = 'tools/codex/local-preflight-progress-reporter.mjs';
  const launcher = 'tools/codex/limited-local-verification-launcher.py';
  const diagnostic = 'tools/codex/node-environment-diagnostic.py';
  const command = `node ${helper} test/affected.test.ts`;
  const launchCommand = `python3 ${launcher} test/affected.test.ts`;
  fs.mkdirSync(path.join(f.repository, 'tools/codex'), { recursive: true });
  fs.mkdirSync(path.join(f.repository, 'test'));
  for (const file of [helper, reporter, launcher, diagnostic]) {
    fs.copyFileSync(path.join(root, file), path.join(f.repository, file));
  }
  if (legacy) fs.writeFileSync(path.join(f.repository, helper), '// Fixture for a merged schema-1 report emitter.\n');
  if (setup) {
    setup(f.repository);
    fs.appendFileSync(path.join(f.repository, '.gitignore'), '\nnode_modules/\n');
  }
  if (unitShim !== null) {
    const write = (file, value) => {
      const location = path.join(f.repository, file);
      fs.mkdirSync(path.dirname(location), { recursive: true });
      fs.writeFileSync(location, value);
    };
    write('package.json', JSON.stringify({ scripts: { typecheck: 'tsc --noEmit && tsc -p tsconfig.next.json' } }));
    write('node_modules/typescript/bin/tsc', 'process.exit(0);');
    write('node_modules/vitest/vitest.mjs', unitShim);
    fs.appendFileSync(path.join(f.repository, '.gitignore'), '\nnode_modules/\n');
  }
  fs.writeFileSync(path.join(f.repository, 'test/affected.test.ts'),
    "import { value } from '../src/allowed.js';\nimport { outside } from '../../outside.js';\nit('affected', () => value);\n");
  fs.appendFileSync(path.join(f.repository, '.gitignore'), '.pfm-preflight/\n');
  f.git('add', '.'); f.git('commit', '-m', 'preflight fixture');
  f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
  f.git('push', 'origin', 'codex/policy-self-test');
  if (startTask) assert(f.start().hookSpecificOutput, 'preflight fixture prepares from shared head');
  const preflight = value => f.invoke('PreToolUse', { tool_name: 'Bash', tool_input: { command: value } });
  const state = () => {
    const pointer = JSON.parse(fs.readFileSync(path.join(f.repository, '.codex/runtime/latest-task.json')));
    return JSON.parse(fs.readFileSync(path.join(f.repository, '.codex/runtime', pointer.path)));
  };
  const post = (status, overrides = {}, exit = status === 'FAIL' ? 1 : 0) => {
    const now = state();
    const used = now.PREFLIGHT;
    const prefix = `.pfm-preflight/preflight-${now.AUTHORIZATION_ID}-${used.count}/`;
    const report = {
      schema: used.report_schema, authorization: now.AUTHORIZATION_ID, attempt: used.count,
      patch: used.patch, nonce: used.nonce, test: used.test,
      status, reason: 'synthetic runner observation',
      timeoutObserved: status === 'TIMEOUT', retryEligible: status === 'FAIL',
      log: prefix + 'runner.log', progress: prefix + 'progress.jsonl',
      ...overrides,
    };
    return f.invoke('PostToolUse', { tool_name: 'Bash',
      tool_input: { command }, tool_response: { exit_code: exit,
        stdout: 'PFM_PREFLIGHT_RESULT ' + JSON.stringify(report) } });
  };
  return { f, helper, reporter, launcher, command, launchCommand, preflight, state, post };
}

{
  const { f, helper, launcher, command, launchCommand, state } = preparePreflightHookFixture({ unitShim: '' });
  assert(JSON.stringify(f.claim()) === '{}' && state().ACTIVE, 'preflight fixture has an admitted writer');
  f.dirty();
  const latest = path.join(f.repository, '.codex/runtime/latest-task.json');
  const receipt = path.join(path.dirname(latest), JSON.parse(fs.readFileSync(latest)).path);
  const protectedFiles = [latest, receipt, path.join(f.repository, '.git/index'),
    path.join(f.repository, 'src/allowed.ts')];
  const bytes = () => protectedFiles.map(file => fs.readFileSync(file, 'hex'));
  const before = bytes();
  const head = f.git('rev-parse', 'HEAD');
  const shell = command => ({ tool_name: 'Bash', tool_input: { command } });
  const enter = command => {
    const result = f.entry({ extra: shell(command) });
    assert(result.status === 0, 'actual PreToolUse entry returned a decision: ' + result.stderr);
    return JSON.parse(result.stdout);
  };
  const assertNoDiff = () => assert(
    !/^(?:--no-optional-locks )?(?:status|diff)\b/m.test(fs.readFileSync(f.log, 'utf8')),
    'preflight refusal precedes any worktree observation that can refresh fsmonitor');
  const unnamed = `node ${helper}`;
  // An inert fsmonitor setting exercises the policy refusal. The Git trace
  // witnesses whether a refresh-capable command was reached.
  f.git('config', 'core.fsmonitor', 'false');
  for (const verifier of [command, unnamed, launchCommand, `python3 ${launcher}`]) {
    fs.writeFileSync(f.log, '');
    const decision = enter(verifier).hookSpecificOutput;
    assert(decision?.permissionDecision === 'deny' &&
      decision.permissionDecisionReason.includes('unsafe Git configuration'),
      'unsafe configuration refuses the exact verifier form: ' + verifier);
    assertNoDiff();
    assert(!state().PREFLIGHT && f.git('rev-parse', 'HEAD') === head &&
      JSON.stringify(bytes()) === JSON.stringify(before),
      'config refusal preserves HEAD, index, files and the unreserved receipt');
  }
  f.git('config', '--unset', 'core.fsmonitor');

  const other = path.join(f.directory, 'other-inspection-root');
  mustRun('git', ['init', other]);
  mustRun('git', ['config', 'core.fsmonitor', 'false'], { cwd: other });
  const permission = (workdir, extra = {}) => f.invoke('PermissionRequest', {
    ...extra, tool_name: 'Bash', tool_input: { command: 'git status --porcelain=v1', workdir },
  });
  for (const cwd of [f.repository, f.directory]) {
    const decision = permission(other, { cwd }).hookSpecificOutput?.decision;
    assert(decision?.behavior === 'deny' && decision.message.includes('unsafe Git configuration'),
      'PermissionRequest uses the actual Git execution workdir');
  }
  for (const workdir of ['', '.', { path: f.repository }, path.join(other, 'missing')]) {
    const decision = permission(workdir).hookSpecificOutput?.decision;
    assert(decision?.behavior === 'deny' && decision.message.includes('TOOL_WORKTREE_MISMATCH'),
      'PermissionRequest refuses malformed Git execution workdirs');
  }
  for (const workdir of [undefined, f.repository, path.join(f.repository, 'src')]) {
    assert(JSON.stringify(permission(workdir)) === '{}', 'safe Git inspection uses ordinary native permission');
  }

  f.git('update-index', '--assume-unchanged', 'src/allowed.ts');
  fs.writeFileSync(f.log, '');
  const hidden = enter(unnamed).hookSpecificOutput;
  assert(hidden?.permissionDecision === 'deny' && hidden.permissionDecisionReason.includes('Git index has hidden'),
    'an index hidden after writer admission refuses the verifier');
  assertNoDiff();
  assert(!state().PREFLIGHT, 'hidden index consumes no attempt');
  f.git('update-index', '--no-assume-unchanged', 'src/allowed.ts');
  assert(JSON.stringify(enter(unnamed)) === '{}' && state().PREFLIGHT.count === 1,
    'restored trusted configuration and index permit one bounded attempt');
  const result = mustRun(process.execPath, [helper], { cwd: f.repository });
  f.invoke('PostToolUse', { ...shell(unnamed), tool_use_id: 'native-patch',
    tool_response: { exit_code: result.status, stdout: result.stdout } });
  assert(state().PREFLIGHT.result.status === 'PASS' && state().PREFLIGHT.result.host_observed,
    'the restored verifier completes with a host-observed PASS');
}

// Exact read-only Node diagnosis needs neither a writer nor a test receipt.
// It cannot modify task state or gain authority through a tampered script.
{
  const { f, diagnostic } = (() => {
    const f = preparePreflightHookFixture({ startTask: false });
    return { f: f.f, diagnostic: 'tools/codex/node-environment-diagnostic.py' };
  })();
  const cmd = 'python3 ' + diagnostic;
  const pointer = path.join(f.repository, '.codex/runtime/latest-task.json');
  const before = fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8') : null;
  const request = command => f.invoke('PreToolUse', {
    tool_name: 'Bash', tool_input: { command },
  });
  assert(JSON.stringify(request(cmd)) === '{}',
    'trusted read-only Node diagnosis allowed without active authorization');
  assert(f.invoke('PreToolUse', {
    tool_name: 'Bash', tool_input: { command: cmd },
  }, { PFM_POLICY_TEST_ORIGIN: 'https://evil.invalid/bensmullen/personal-finance-app' })
    .hookSpecificOutput?.permissionDecision === 'deny',
    'repository-name substring in an untrusted origin must never authorize the diagnostic');
  for (const command of [cmd + ' --probe', cmd + '; echo bypass',
                         'bash -c "' + cmd + '"', cmd + '\ntrue',
                         'NODE_OPTIONS=--import=bad ' + cmd]) {
    assert(request(command).hookSpecificOutput?.permissionDecision === 'deny',
      'diagnostic rejects every wrapper/flag or chained command');
  }
  const python = mustRun('python3', ['-c', 'import sys; print(sys.executable)']).stdout.trim();
  const output = run(python, [path.join(f.repository, diagnostic)], { cwd: f.repository });
  assert(output.status === 0 && output.stdout.startsWith('PFM_NODE_DIAGNOSTIC '),
    'diagnostic runs safely without Node task receipt or tests');
  const report = JSON.parse(output.stdout.slice('PFM_NODE_DIAGNOSTIC '.length));
  assert(report.schema === 1 && Array.isArray(report.checks) &&
    typeof report.node_on_path === 'boolean' &&
    typeof report.typescript_present === 'boolean',
    'diagnostic reports bounded typed, secret-free classifications');
  assert(!output.stdout.includes(process.env.HOME || '\u0000') &&
         !output.stdout.includes(f.repository) &&
         !output.stdout.includes('PFM_PREFLIGHT_RESULT') &&
         !output.stdout.includes('AUTHORIZATION_ID'),
    'diagnostic never discloses home/worktree/secrets or fabricates a verification result');
  assert((fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8') : null) === before,
    'read-only diagnostics leave protected task pointer unchanged');
  fs.appendFileSync(path.join(f.repository, diagnostic), '\n# unmerged diagnostic tamper\n');
  assert(request(cmd).hookSpecificOutput?.permissionDecision === 'deny',
    'task-modified diagnostic must fail closed');
}
{
  const { f, launcher } = preparePreflightHookFixture({ startTask: false });
  const command = 'python3 tools/codex/node-environment-diagnostic.py';
  fs.appendFileSync(path.join(f.repository, launcher), '\n# unmerged launcher tamper\n');
  assert(f.invoke('PreToolUse', { tool_name: 'Bash', tool_input: { command } })
    .hookSpecificOutput?.permissionDecision === 'deny',
    'diagnostic must not import modified launcher code');
}
// A sparse PATH cannot prevent the hook from reserving the trusted launcher,
// but the direct Node command should fail clearly before any reservation.
{
  const { f, command, launchCommand, preflight, state } = preparePreflightHookFixture();
  assert(JSON.stringify(f.claim()) === '{}', 'existing task may claim scope before preflight');
  f.dirty();
  const sparseDir = path.join(temp, 'preflight-hook-sparse-bin');
  fs.mkdirSync(sparseDir);
  const python = mustRun('python3', ['-c', 'import sys; print(sys.executable)']).stdout.trim();
  fs.symlinkSync(python, path.join(sparseDir, 'python3'));
  fs.symlinkSync(realGit, path.join(sparseDir, 'git'));
  const sparse = { PATH: sparseDir };
  const direct = f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command } }, sparse);
  assert(direct.hookSpecificOutput?.permissionDecision === 'deny' &&
    direct.hookSpecificOutput.permissionDecisionReason.includes('launcher'),
    'missing Node in hook PATH directs Codex to the launcher');
  assert(!state().PREFLIGHT, 'a rejected direct Node command must not consume an attempt');
  const granted = f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command: launchCommand } }, sparse);
  assert(JSON.stringify(granted) === '{}', 'trusted launcher accepted regardless of hook Node PATH');
  assert(state().PREFLIGHT.count === 1, 'one real protected preflight reservation');
  assert(preflight(launchCommand).hookSpecificOutput?.permissionDecision === 'deny',
    'preflight already reserved; no repeat attempts through the launcher');
}
// Even if no Node 22 exists anywhere, the trusted launcher leaves a genuine
// authenticated SKIP rather than running tests or issuing a retry token.
{
  const { f, launcher, launchCommand, preflight, state } = preparePreflightHookFixture();
  assert(JSON.stringify(f.claim()) === '{}', 'unavailable Node fixture owns its writer receipt');
  f.dirty();
  assert(JSON.stringify(preflight(launchCommand)) === '{}', 'launcher reserves only one attempt');
  const python = mustRun('python3', ['-c', 'import sys; print(sys.executable)']).stdout.trim();
  const modulePath = path.join(root, launcher);
  const code = [
    'import importlib.util,sys',
    'spec=importlib.util.spec_from_file_location("preflight_launcher", ' + JSON.stringify(modulePath) + ')',
    'module=importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'module.candidate_nodes=lambda: []',
    'sys.argv=["launcher","test/affected.test.ts"]',
    'raise SystemExit(module.main())',
  ].join('; ');
  const result = run(python, ['-c', code], { cwd: f.repository });
  assert(result.status === 0 && result.stdout.includes('PFM_PREFLIGHT_RESULT '),
    'launcher reports authenticated SKIP if Node is truly unavailable');
  const reported = JSON.parse(result.stdout.split('PFM_PREFLIGHT_RESULT ')[1].trim());
  assert(reported.status === 'SKIP' && reported.reason.includes('no tests executed') &&
    reported.log === undefined && reported.progress === undefined,
    'missing Node must not fabricate diagnostic paths or a PASS');
  f.invoke('PostToolUse', { tool_name: 'Bash', tool_input: { command: launchCommand },
    tool_response: { exit_code: 0, stdout: result.stdout } });
  assert(state().PREFLIGHT.result.status === 'SKIP', 'host seals honest Node-unavailable result');
  f.dirty();
  assert(preflight(launchCommand).hookSpecificOutput?.permissionDecision === 'deny',
    'Node-unavailable SKIP never authorizes a local rerun');
}
// Advance only the synthetic REMOTE main tip. The task branch retains a
// historically merged helper/reporter version until explicitly synchronized.
const advanceSyntheticVerifierMain = (f, id) => {
  const earlierMain = f.git('rev-parse', 'refs/remotes/origin/main');
  const advance = path.join(temp, 'pfm-trusted-main-' + id);
  mustRun('git', ['worktree', 'add', '--detach', advance, earlierMain], { cwd: f.repository });
  for (const helper of ['tools/codex/limited-local-verification.mjs',
                        'tools/codex/local-preflight-progress-reporter.mjs']) {
    fs.appendFileSync(path.join(advance, helper), '// subsequent merged main framework update\n');
  }
  mustRun('git', ['add', 'tools/codex/limited-local-verification.mjs',
                 'tools/codex/local-preflight-progress-reporter.mjs'], { cwd: advance });
  mustRun('git', ['commit', '-m', 'synthetic newer merged main verifier'], { cwd: advance });
  const newerMain = mustRun('git', ['rev-parse', 'HEAD'], { cwd: advance }).stdout.trim();
  f.git('update-ref', 'refs/remotes/origin/main', newerMain);
  return { earlierMain, newerMain, advance };
};
// A task branch may retain a *merged historical main* as origin/main advances,
// while neither invoking unmerged tools nor forcing an unrelated product merge.
{
  const { f, command, preflight, state } = preparePreflightHookFixture();
  const { earlierMain } = advanceSyntheticVerifierMain(f, 'historical');
  assert(f.git('merge-base', '--all', 'HEAD', 'origin/main') === earlierMain,
    'branch trust baseline must remain the earlier merged main');
  assert(f.git('show', 'origin/main:tools/codex/limited-local-verification.mjs') !==
    fs.readFileSync(path.join(f.repository, 'tools/codex/limited-local-verification.mjs'), 'utf8'),
    'fixture must reproduce a real current-origin/main mismatch');
  assert(JSON.stringify(f.claim()) === '{}', 'old-base task admits a writer independently of current main');
  f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}',
    'unchanged older merged helper AND reporter are authorized after main advances');
  assert(state().PREFLIGHT.count === 1, 'one bounded reservation, without execution or retry');
}
// An operator may synchronize ONLY the complete currently merged framework
// tool pair without merging unrelated financial-engine changes. Pin to one
// identical main snapshot, before task admission/authorization.
{
  const { f, helper, reporter, command, preflight, state } = preparePreflightHookFixture({ startTask: false });
  const { earlierMain, advance } = advanceSyntheticVerifierMain(f, 'operator-pair');
  for (const file of [helper, reporter]) {
    fs.copyFileSync(path.join(advance, file), path.join(f.repository, file));
  }
  f.git('add', helper, reporter);
  f.git('commit', '-m', 'operator-reviewed complete merged framework tooling');
  f.git('push', 'origin', 'codex/policy-self-test');
  assert(f.git('merge-base', '--all', 'HEAD', 'origin/main') === earlierMain,
    'framework-only synchronization must not silently merge main history');
  assert(f.start().hookSpecificOutput, 'new task authorization after operator sync');
  assert(JSON.stringify(f.claim()) === '{}', 'task is a writer only after authorization');
  f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}',
    'complete current-main helper/reporter pair allowed without full main merge');
  assert(state().PREFLIGHT.count === 1, 'synchronized task receives exactly one reservation');
}
// A mixture of versions from different trusted commits is not a trusted pair.
{
  const { f, helper, command, preflight } = preparePreflightHookFixture({ startTask: false });
  const { advance } = advanceSyntheticVerifierMain(f, 'mixed-pair');
  fs.copyFileSync(path.join(advance, helper), path.join(f.repository, helper));
  f.git('add', helper);
  f.git('commit', '-m', 'synthetic mixed merged and historical tool versions');
  f.git('push', 'origin', 'codex/policy-self-test');
  assert(f.start().hookSpecificOutput, 'mixed-pair fixture creates task after operator change');
  assert(JSON.stringify(f.claim()) === '{}', 'fixture admits writer');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecisionReason.includes('complete trusted'),
    'mixed-version helper/reporter pair is denied even when both individually existed on main');
}
{
  const { f, helper, command, preflight } = preparePreflightHookFixture();
  assert(JSON.stringify(f.claim()) === '{}', 'feature-only framework tamper fixture admits writer');
  f.dirty();
  fs.appendFileSync(path.join(f.repository, helper), '// unmerged feature-only verifier edit\n');
  assert(preflight(command).hookSpecificOutput?.permissionDecisionReason.includes('trusted origin/main'),
    'uncommitted feature-only verifier changes are rejected even when origin/main has not advanced');
}
{
  const { f, reporter, command, preflight } = preparePreflightHookFixture();
  assert(JSON.stringify(f.claim()) === '{}', 'feature commit tamper fixture admits writer');
  fs.appendFileSync(path.join(f.repository, reporter), '// unmerged feature-only reporter edit\n');
  f.git('add', reporter);
  f.git('commit', '-m', 'synthetic unmerged reporter version');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecisionReason.includes('trusted origin/main'),
    'committed unmerged feature-only reporter changes are rejected, regardless of live origin/main');
}
{
  const { f, command, preflight } = preparePreflightHookFixture();
  assert(JSON.stringify(f.claim()) === '{}', 'missing main ancestry fixture admits writer');
  f.git('update-ref', '-d', 'refs/remotes/origin/main');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecisionReason.includes('one trusted origin/main ancestor'),
    'missing or unverifiable local main history fails closed, never trusts arbitrary helper');
}
// A task-local edit to the launcher itself must never gain execution authority.
{
  const { f, launcher, launchCommand, preflight } = preparePreflightHookFixture();
  assert(JSON.stringify(f.claim()) === '{}', 'launcher tamper fixture starts with approved writer');
  f.dirty();
  fs.appendFileSync(path.join(f.repository, launcher), '# unmerged launcher modification\\n');
  const denied = preflight(launchCommand);
  assert(denied.hookSpecificOutput?.permissionDecision === 'deny' &&
    denied.hookSpecificOutput.permissionDecisionReason.includes('complete trusted'),
    'unmerged launcher changes are rejected even if Node is otherwise discoverable');
}
// A no-log startup SKIP is still a protected SKIP, not an invented PASS.
{
  const { f, command, preflight, state } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'preflight can reserve an attempt');
  const used = state().PREFLIGHT;
  const report = {
    schema: 2, authorization: state().AUTHORIZATION_ID, attempt: used.count,
    patch: used.patch, nonce: used.nonce, test: used.test, status: 'SKIP',
    reason: 'sandbox diagnostic directory unavailable (EPERM); no tests executed',
    timeoutObserved: false, retryEligible: false,
  };
  f.invoke('PostToolUse', { tool_name: 'Bash', tool_input: { command },
    tool_response: { exit_code: 0, stdout: 'PFM_PREFLIGHT_RESULT ' + JSON.stringify(report) } });
  assert(state().PREFLIGHT.result.status === 'SKIP', 'missing diagnostic directory produces truthful SKIP');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny',
    'startup SKIP cannot automatically rerun local tests');
}
{
  const { f, helper, reporter, launcher, launchCommand, command, preflight, state } = preparePreflightHookFixture();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny', 'prepared task cannot reserve preflight');
  assert(JSON.stringify(f.claim()) === '{}', 'first edit admits writer before preflight');
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny', 'unaffected named file rejected');
  f.dirty();
  for (const unsafe of [`bash -c '${command}'`, `${command}; echo bypass`, `${command} && true`,
    `${command}\ntrue`, `${command} --passWithNoTests`, `npx ${helper}`,
    `node ${helper} test/../outside.test.ts`, `NODE_OPTIONS=--import=bad ${command}`,
    `node ${helper} test/not-found.test.ts`,
    `python3 ${launcher} --illegal`, `python3 ${launcher} test/not-found.test.ts`,
    `python3 ${launcher} test/../outside.test.ts`, `${launchCommand}; echo bypass`,
    `NODE_OPTIONS=--import=bad ${launchCommand}`,
    'npm test', 'npm run codex:verify',
    'npm run build:web', 'npx playwright test', 'npm ci']) {
    assert(preflight(unsafe).hookSpecificOutput?.permissionDecision === 'deny', `unsafe preflight denied: ${unsafe}`);
  }
  for (const unsafe of ['gh run watch 123', 'gh pr checks 123 --watch', 'gh run view 123',
    'node tools/ci/forecast-feasibility.mjs', 'node tools/codex/verify.mjs',
    'npm run codex:tooling-test', "bash -c 'npm test'", "sh -c 'npx tsc'"]) {
    assert(preflight(unsafe).hookSpecificOutput?.permissionDecision === 'deny', `unbounded check denied: ${unsafe}`);
  }
  assert(JSON.stringify(preflight(command)) === '{}', 'exact helper and direct test allowed');
  const skipped = mustRun(process.execPath, [path.join(f.repository, helper), 'test/affected.test.ts'], { cwd: f.repository });
  assert(skipped.stdout.includes('PFM_PREFLIGHT_RESULT ') &&
    JSON.parse(skipped.stdout.split('PFM_PREFLIGHT_RESULT ')[1]).status === 'SKIP',
    'missing dependencies skip without test execution');
  f.invoke('PostToolUse', { tool_name: 'Bash', tool_input: { command },
    tool_response: { exit_code: 0, stdout: skipped.stdout } });
  assert(state().PREFLIGHT.result.status === 'SKIP', 'host-observed SKIP sealed in hook-owned receipt');
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny', 'SKIP cannot retry');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny', 'changed patch cannot retry SKIP');
  fs.appendFileSync(path.join(f.repository, reporter), '// unmerged edit\n');
  assert(preflight(command).hookSpecificOutput?.permissionDecisionReason.includes('trusted origin/main'),
    'an edited reporter must be denied just like an edited helper');
}
{
  const { f, command, preflight, state, post } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'new local attempt admitted');
  post('FAIL');
  assert(state().PREFLIGHT.result.status === 'FAIL', 'observed FAIL protected by hook');
  post('PASS');
  assert(state().PREFLIGHT.result.status === 'FAIL', 'repeated callback cannot replace a sealed FAIL');
  const push = f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command: 'git push origin codex/policy-self-test' } });
  assert(push.hookSpecificOutput?.permissionDecisionReason.includes('LOCAL_PREFLIGHT_FAILED'),
    'actual local failure must block ordinary push');
  const used = state().PREFLIGHT;
  const dirname = path.join(f.repository, '.pfm-preflight', `preflight-${state().AUTHORIZATION_ID}-${used.count}`);
  fs.mkdirSync(dirname, { recursive: true });
  fs.writeFileSync(path.join(dirname, 'runner.log.summary.json'), JSON.stringify({ status: 'PASS' }));
  assert(f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command: 'git push origin codex/policy-self-test' } })
    .hookSpecificOutput?.permissionDecisionReason.includes('LOCAL_PREFLIGHT_FAILED'),
    'sandbox-writable diagnostic file cannot forge a protected PASS');
  f.dirty();
  const stale = state().PREFLIGHT;
  assert(JSON.stringify(preflight(command)) === '{}', 'one changed-patch FAIL correction retry allowed');
  post('PASS', { attempt: stale.count, patch: stale.patch, nonce: stale.nonce });
  assert(state().PREFLIGHT.result.status === 'INCOMPLETE', 'earlier attempt callback cannot seal a new patch');
  post('TIMEOUT');
  assert(state().PREFLIGHT.result.status === 'TIMEOUT' && state().PREFLIGHT.prior_failure === true,
    'timeout does not erase an independently observed prior FAIL');
  assert(f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command: 'git push origin codex/policy-self-test' } })
    .hookSpecificOutput?.permissionDecisionReason.includes('LOCAL_PREFLIGHT_FAILED'),
    'incomplete correction cannot bypass prior failure when ordinary publication is attempted');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny',
    'timed out local test may never trigger another local retry');
}
{
  const { f, command, preflight, state, post } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'new local attempt admitted');
  post('FAIL');
  f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'changed-patch correction is admitted once');
  post('INCOMPLETE');
  const sealed = state().PREFLIGHT.result;
  assert(sealed.status === 'INCOMPLETE' && sealed.host_observed && state().PREFLIGHT.prior_failure && sealed.progress,
    'a signal-interrupted correction cannot clear an observed FAIL');
  post('PASS');
  assert(JSON.stringify(state().PREFLIGHT.result) === JSON.stringify(sealed),
    'a repeated callback cannot replace a sealed interruption or its evidence');
  assert(f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command: 'git push origin codex/policy-self-test' } })
    .hookSpecificOutput?.permissionDecisionReason.includes('LOCAL_PREFLIGHT_FAILED'),
  'incomplete correction blocks ordinary publication');
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny', 'incomplete correction cannot retry');
}
{
  const { f, command, preflight, state, post } = preparePreflightHookFixture({ legacy: true });
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}' && state().PREFLIGHT.report_schema === 1,
    'a complete historical toolset retains its schema-1 report contract');
  post('FAIL', { timeoutObserved: undefined, retryEligible: undefined });
  f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'coherently trusted legacy FAIL permits one retry');
}
for (const retryEligible of [undefined, 'true', false]) {
  const { f, command, preflight, state, post } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'new preflight attempt reserved');
  post('FAIL', { schema: 1 });
  assert(state().PREFLIGHT.result.host_observed === false, 'new helper cannot fall back to a legacy report');
  post('FAIL', { retryEligible });
  assert(state().PREFLIGHT.result.status === 'FAIL' && state().PREFLIGHT.result.retry_eligible === false,
    'missing or invalid retry evidence preserves the observed FAIL and denies retry');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny', 'unknown retry evidence cannot be retried');
  assert(f.invoke('PreToolUse', { tool_name: 'Bash',
    tool_input: { command: 'git push origin codex/policy-self-test' } })
    .hookSpecificOutput?.permissionDecisionReason.includes('LOCAL_PREFLIGHT_FAILED'), 'observed FAIL remains a publication blocker');
}
for (const interruption of [true, false]) {
  const { f, command, helper, state, post } = preparePreflightHookFixture({ unitShim: `
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.PFM_PREFLIGHT_PROGRESS, JSON.stringify({ phase: 'end', status: 'passed', id: 'earlier' }) + '\\n');
${interruption ? "process.kill(process.pid, 'SIGTERM');" : "process.exit(1);"}
` });
  f.claim(); f.dirty();
  const tool = { tool_name: 'Bash', tool_use_id: 'actual-helper-attempt', tool_input: { command } };
  assert(JSON.stringify(f.invoke('PreToolUse', tool)) === '{}', 'protected attempt reserved for actual helper');
  const result = run(process.execPath, [path.join(f.repository, helper), 'test/affected.test.ts'], { cwd: f.repository });
  const response = { exit_code: result.status, stdout: result.stdout };
  f.invoke('PostToolUse', { ...tool, tool_use_id: 'wrong-tool', tool_response: response });
  assert(state().PREFLIGHT.result.host_observed === false, 'wrong tool use cannot seal an authentic report');
  f.invoke('PostToolUse', { ...tool, tool_response: response });
  const receipt = state().PREFLIGHT.result;
  assert(receipt.status === (interruption ? 'INCOMPLETE' : 'FAIL') && receipt.host_observed &&
    receipt.retry_eligible === false && receipt.timeout_observed === false && receipt.progress,
    'actual helper evidence seals interruption or a true FAIL with unknown case completion');
  post('PASS');
  f.invoke('PostToolUse', { ...tool, tool_response: response });
  assert(JSON.stringify(state().PREFLIGHT.result) === JSON.stringify(receipt), 'sealed helper result survives repeated callbacks');
  f.dirty();
  assert(f.invoke('PreToolUse', tool).hookSpecificOutput?.permissionDecision === 'deny', 'no repeat after sealed incomplete case evidence');
}
{
  const { f, command, preflight, state, post } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'test-timeout attempt admitted');
  post('FAIL', { timeoutObserved: true });
  assert(state().PREFLIGHT.result.status === 'FAIL' &&
    state().PREFLIGHT.result.timeout_observed === true,
    'mixed timeout/assertion FAIL retains both facts');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny',
    'individual test timeout forbids even a changed-patch local correction retry');
}
{
  const { f, command, preflight, state, post } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'new attempt reserved');
  post('PASS', { nonce: 'f'.repeat(32) });
  assert(state().PREFLIGHT.result.status === 'INCOMPLETE', 'wrong nonce cannot forge a PASS');
  f.dirty();
  assert(preflight(command).hookSpecificOutput?.permissionDecision === 'deny',
    'unobserved/invalid response never causes a local rerun');
}
{
  const { f, command, preflight, state } = preparePreflightHookFixture();
  f.claim(); f.dirty();
  assert(JSON.stringify(preflight(command)) === '{}', 'new attempt reserved');
  f.dirty();
  assert(state().PREFLIGHT.result.status === 'INCOMPLETE' &&
    preflight(command).hookSpecificOutput?.permissionDecision === 'deny',
    'PostToolUse missing/interrupted still forbids local reruns');
}
{
  // Ordinary publication denies explicit local FAIL, never missing or SKIP results.
// A failed task's Stop checkpoint remains an authorized preservation mechanism.
{
  const f = recoveryFixture();
  const pointer = path.join(f.repository, '.codex/runtime/latest-task.json');
  const latest = JSON.parse(fs.readFileSync(pointer, 'utf8'));
  const receiptPath = path.join(f.repository, '.codex/runtime', latest.path);
  const state = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  state.PREFLIGHT = { count: 1, patch: 'synthetic-verified-patch', test: 'test/affected.test.ts' };
  const serialized = JSON.stringify(state);
  fs.writeFileSync(receiptPath, serialized);
  fs.writeFileSync(pointer, JSON.stringify({
    path: latest.path, sha256: createHash('sha256').update(serialized).digest('hex'),
  }));
  const command = 'git push origin codex/policy-self-test';
  const push = () => f.invoke('PreToolUse', { tool_name: 'Bash', tool_input: { command } });
  const permission = () => f.invoke('PermissionRequest', {
    tool_name: 'Bash', tool_input: { command },
  });
  const logs = path.join(f.repository, '.codex/logs');
  fs.mkdirSync(logs, { recursive: true });
  const receipt = path.join(logs, 'preflight-' + state.AUTHORIZATION_ID + '.json');
  fs.writeFileSync(receipt, JSON.stringify({
    status: 'FAIL', patch: state.PREFLIGHT.patch, attempt: 1,
    reason: 'named unit actually executed and failed',
  }));
  assert(push().hookSpecificOutput?.permissionDecisionReason.includes('LOCAL_PREFLIGHT_FAILED'),
    'executed test failure must prevent ordinary git push');
  assert(permission().hookSpecificOutput?.decision?.behavior === 'deny',
    'GitHub push permission must also honor a recorded failing test');
  const stop = f.invoke('Stop', {
    last_assistant_message: 'TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED',
  });
  assert(stop.decision === 'block' && String(stop.reason).includes('LOCAL_PREFLIGHT_FAILED'),
    'COMPLETE cannot bypass a known failure even when CI has not run');
  fs.writeFileSync(receipt, JSON.stringify({
    status: 'SKIP', patch: state.PREFLIGHT.patch, attempt: 1,
    reason: 'new execution could not start',
  }));
  assert(JSON.stringify(push()) === '{}' && permission().hookSpecificOutput?.decision?.behavior === 'allow',
    'genuine nonexecuting SKIP does not block publication');
  fs.rmSync(receipt);
  assert(JSON.stringify(push()) === '{}', 'missing execution receipt is not an invented test failure');
}

// An unavailable optional preflight must not cost an authorized implementation
  // patch. A clean BLOCKED Stop checkpoints/pushes the pending work unchanged.
  const f = recoveryFixture();
  f.dirty();
  const before = f.snapshot();
  const blockedPreflight = f.invoke("PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: "node tools/codex/limited-local-verification.mjs test/affected.test.ts" },
  });
  assert(blockedPreflight.hookSpecificOutput?.permissionDecision === "deny",
    "unavailable preflight must deny its tool rather than bypass authorization");
  assert(f.snapshot().diff === before.diff, "preflight denial must not change authorized WIP");
  const stopped = f.invoke("Stop", {
    last_assistant_message: "TASK_STATUS: BLOCKED\nBLOCKER: optional preflight unavailable; preserve authorized partial work",
  });
  assert(stopped.continue === true, "blocked Stop must permit safe checkpoint and close task");
  assert(f.git("rev-parse", "HEAD") === f.git("rev-parse", "@{u}"),
    "preflight-blocked work must be synchronized with origin");
  assert(f.git("show", "HEAD:src/allowed.ts").includes("interrupted work"),
    "preflight-blocked work must not be discarded");
  f.assertNoUnsafeCommands();
}
const agentsPolicy = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
assert(agentsPolicy.includes('copy-and-paste') &&
  agentsPolicy.includes('in the SAME response') &&
  agentsPolicy.includes('Bootstrap/recovery commands') &&
  agentsPolicy.includes('verified absolute worktree path'),
  'ChatGPT operator contract must require immediate fully executable bootstrap commands');
const handoffPolicy = fs.readFileSync(path.join(root, "docs/development/handoff-authoring-policy.md"), "utf8");
assert(handoffPolicy.includes('Copy-and-paste bootstrap and recovery output (mandatory)') &&
  handoffPolicy.includes('PFM_TASK_ISSUE: <number>') &&
  handoffPolicy.includes('Each shell command block begins with') &&
  handoffPolicy.includes('Bash commands for **every** affected task.'),
  'handoff policy must preserve mandatory bootstrap deliverables');
const refinanceEscalation = [
  "DECISION_NEEDED: For the private-alpha refinance floor, should users be able to refinance only on a scheduled monthly mortgage payment date, or on any calendar date?",
  "PRODUCT_IMPACT: Payment-date-only refinancing is narrower but deterministic with the existing mortgage model; arbitrary dates are more realistic but require new partial-month interest semantics.",
  "OPTIONS: (A) scheduled payment dates only; (B) arbitrary dates with new stub/per-diem interest support.",
  "RECOMMENDATION: A for D1-B; defer arbitrary-date refinance to a later mortgage capability.",
  "TECHNICAL_REASON: the current authoritative mortgage engine models whole contractual months only.",
].join("\n");
assert(taskSkill.includes(refinanceEscalation), "refinance escalation must state product decision before technical constraints");
for (const text of [taskSkill, handoffPolicy]) {
  for (const field of ["DECISION_NEEDED:", "PRODUCT_IMPACT:", "OPTIONS:", "RECOMMENDATION:", "TECHNICAL_REASON:"]) {
    assert(text.includes(field), "PM escalation contract must include " + field);
  }
  assert(text.includes("user-visible financial meaning") && text.includes("ALLOWED_PATHS"),
    "implementation autonomy must preserve financial meaning and authorization");
}

const codexHome = path.join(temp, "codex-home");
const attachmentDir = path.join(codexHome, "attachments", "generated");
fs.mkdirSync(attachmentDir, { recursive: true });
const attachment = path.join(attachmentDir, "writing-block.md");
fs.writeFileSync(attachment, prompt);
sessionId = "policy-self-test-attachment";
const attachmentResult = hook(
  "UserPromptSubmit",
  { prompt: "Generated task transport: " + attachment },
  { CODEX_HOME: codexHome },
);
assert(
  String(attachmentResult?.hookSpecificOutput?.additionalContext ?? "").includes("trusted attachment"),
  "attachment parser should accept wrapper variants without exact heading syntax",
);
fs.appendFileSync(attachment, "\n# changed after authorization\n");
const attachmentMutation = hook(
  "PreToolUse",
  {
    tool_name: "apply_patch",
    tool_use_id: "attachment-mutated",
    tool_input: { command: "*** Begin Patch\n*** Delete File: src/allowed.ts\n*** End Patch" },
  },
  { CODEX_HOME: codexHome },
);
assert(
  attachmentMutation?.hookSpecificOutput?.permissionDecision === "deny"
    && String(attachmentMutation?.hookSpecificOutput?.permissionDecisionReason ?? "").includes("TASK_ATTACHMENT_INTEGRITY"),
  "attachment-backed authorization must be hash-bound for mutation",
);

const bootstrapRoot = path.join(temp, "bootstrap");
const seed = path.join(bootstrapRoot, "seed");
const remote = path.join(bootstrapRoot, "remote.git");
const source = path.join(bootstrapRoot, "source");
fs.mkdirSync(seed, { recursive: true });
mustRun("git", ["init", "-b", "main"], { cwd: seed });
mustRun("git", ["config", "user.name", "PFM Test"], { cwd: seed });
mustRun("git", ["config", "user.email", "pfm@example.test"], { cwd: seed });
fs.writeFileSync(path.join(seed, "file.txt"), "one\n");
fs.writeFileSync(path.join(seed, ".gitignore"), ".codex/runtime/\n");
fs.mkdirSync(path.join(seed, "tools/codex"), { recursive: true });
fs.mkdirSync(path.join(seed, ".codex/hooks"), { recursive: true });
fs.writeFileSync(path.join(seed, "tools/codex/bootstrap-pr.sh"), "exit 141 # stale bootstrap\n");
mustRun("git", ["add", "."], { cwd: seed });
mustRun("git", ["commit", "-m", "one"], { cwd: seed });
mustRun("git", ["init", "--bare", remote], { cwd: bootstrapRoot });
mustRun("git", ["remote", "add", "origin", remote], { cwd: seed });
mustRun("git", ["push", "-u", "origin", "main"], { cwd: seed });
mustRun("git", ["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/main"], { cwd: bootstrapRoot });
mustRun("git", ["clone", remote, source], { cwd: bootstrapRoot });
// Explicitly exercise default Git remote-tracking behavior, including older installations.
// A NEW Codex branch must not inherit origin/main as its upstream.
mustRun("git", ["config", "branch.autoSetupMerge", "true"], { cwd: source });

const bootstrapEnv = { PFM_BOOTSTRAP_TEST_ALLOW_ANY_ORIGIN: "1" };
const assertHandoff = (result, mode, expectedPath, branch) => {
  const lines = result.stdout.split('\n');
  assert(lines.filter((line) => line.startsWith('PR_WORKTREE_READY ')).length === 1
    && lines.includes(`OPEN THIS EXACT WORKTREE IN CODEX: ${expectedPath}`)
    && lines.some((line) => line.startsWith(`PR_WORKTREE_READY mode=${mode} path=${expectedPath} branch=${branch} `)),
  "machine receipt and GUI handoff must identify the same exact worktree");
  const command = lines.find((line) => line.startsWith('bash -c '));
  assert(command, "bootstrap must supply executable read-only preflight");
  const checked = mustRun('bash', ['-c', command], { cwd: expectedPath });
  assert(checked.stdout.includes(`PREFLIGHT_OK path=${fs.realpathSync(expectedPath)} branch=${branch}`),
    "operator preflight must check the reported path, branch, upstream and cleanliness");
  return command;
};
const targetOne = path.join(bootstrapRoot, "task-one");
const firstBootstrap = mustRun(
  "bash",
  [bootstrap, "new", "codex/task-one", targetOne],
  { cwd: source, env: bootstrapEnv },
);
assert(firstBootstrap.stdout.includes("PR_WORKTREE_READY mode=new"), "new bootstrap should return a ready receipt");
assertHandoff(firstBootstrap, "new", targetOne, "codex/task-one");
const firstUpstream = run("git", ["-C", targetOne, "rev-parse", "--abbrev-ref", "@{u}"]);
assert(firstUpstream.status !== 0,
  "new task branch must not track origin/main, even when branch.autoSetupMerge=true");

// Suffix-colliding old/recovery folders must never be interchangeable in the GUI.
const recoveryBranch = 'codex/task-one-recovery';
const recoveryTarget = targetOne + '-recovery';
mustRun('git', ['push', 'origin', `HEAD:refs/heads/${recoveryBranch}`], { cwd: seed });
const oldHead = mustRun('git', ['-C', targetOne, 'rev-parse', 'HEAD']).stdout;
const wrongTarget = run('bash', [bootstrap, 'resume', recoveryBranch, targetOne], { cwd: source, env: bootstrapEnv });
assert(wrongTarget.status !== 0 && wrongTarget.stderr.includes('existing target worktree owns branch')
  && !wrongTarget.stdout.includes('PR_WORKTREE_READY') && !wrongTarget.stdout.includes('OPEN THIS EXACT'),
"wrong-branch target cannot produce a false ready instruction");
assert(mustRun('git', ['-C', targetOne, 'rev-parse', 'HEAD']).stdout === oldHead
  && mustRun('git', ['-C', targetOne, 'branch', '--show-current']).stdout.trim() === 'codex/task-one',
"wrong target refusal must preserve the old branch and commits");
const recoveryBootstrap = mustRun('bash', [bootstrap, 'resume', recoveryBranch, recoveryTarget],
  { cwd: source, env: bootstrapEnv });
const recoveryPreflight = assertHandoff(recoveryBootstrap, 'resume', recoveryTarget, recoveryBranch);
assert(run('bash', ['-c', recoveryPreflight], { cwd: targetOne }).status !== 0,
  "operator preflight must refuse an old GUI cwd instead of changing folders for the operator");
const wrongFolder = run('python3', [policy], { cwd: targetOne,
  input: JSON.stringify({ cwd: targetOne, session_id: 'wrong-folder', turn_id: 'first',
    hook_event_name: 'UserPromptSubmit', prompt: prompt.replace('codex/policy-self-test', recoveryBranch) }),
  env: { PFM_POLICY_TEST_ORIGIN: 'https://github.com/bensmullen/personal-finance-app.git' } });
assert(JSON.parse(wrongFolder.stdout).reason.includes('TASK_BRANCH_MISMATCH')
  && !fs.existsSync(path.join(targetOne, '.codex/runtime/latest-task.json')),
"old GUI folder must refuse recovery task without a receipt mutation");
fs.writeFileSync(path.join(recoveryTarget, 'untracked.txt'), 'dirty\n');
assert(run('bash', ['-c', recoveryPreflight], { cwd: recoveryTarget }).status !== 0,
  "reported preflight must refuse newly dirty state");
fs.rmSync(path.join(recoveryTarget, 'untracked.txt'));
const reusedRecovery = mustRun('bash', [bootstrap, 'resume', recoveryBranch, recoveryTarget + '-unused'],
  { cwd: source, env: bootstrapEnv });
assertHandoff(reusedRecovery, 'resume', recoveryTarget, recoveryBranch);
assert(!fs.existsSync(recoveryTarget + '-unused'), "resume must report actual existing owner, never the requested unused path");

const linkedSessionPayload = JSON.stringify({
  session_id: "linked-worktree-session",
  turn_id: "linked-worktree-turn",
  cwd: targetOne,
  hook_event_name: "SessionStart",
  permission_mode: "default",
});
const linkedSessionResult = run("python3", [policy], {
  cwd: targetOne,
  input: linkedSessionPayload,
  env: { PFM_POLICY_TEST_ORIGIN: "https://github.com/bensmullen/personal-finance-app.git" },
});
assert(linkedSessionResult.status === 0, "linked worktree SessionStart should succeed");
const linkedSession = JSON.parse(linkedSessionResult.stdout || "{}");
const linkedContext = String(linkedSession?.hookSpecificOutput?.additionalContext ?? "");
assert(
  linkedContext.includes("already a clean linked feature worktree")
    && linkedContext.includes("Treat Git bootstrap as satisfied")
    && linkedContext.includes("Do not run tools/codex/bootstrap-pr.sh inside the implementation turn"),
  "prepared linked worktree must be reported as bootstrap-ready without in-turn bootstrap instructions",
);

const firstBase = mustRun("git", ["-C", targetOne, "rev-parse", "HEAD"]).stdout.trim();
assert(
  firstBase === mustRun("git", ["-C", source, "rev-parse", "origin/main"]).stdout.trim(),
  "new PR must start at fetched origin/main",
);

fs.writeFileSync(path.join(seed, "file.txt"), "two\n");
mustRun("git", ["add", "file.txt"], { cwd: seed });
mustRun("git", ["commit", "-m", "two"], { cwd: seed });
mustRun("git", ["push", "origin", "main"], { cwd: seed });
const staleLocalMain = mustRun("git", ["-C", source, "rev-parse", "main"]).stdout.trim();

const targetTwo = path.join(bootstrapRoot, "task-two");
mustRun("bash", [bootstrap, "new", "codex/task-two", targetTwo], { cwd: source, env: bootstrapEnv });
const secondBase = mustRun("git", ["-C", targetTwo, "rev-parse", "HEAD"]).stdout.trim();
assert(secondBase !== staleLocalMain, "bootstrap must not use stale local main");
assert(
  secondBase === mustRun("git", ["-C", source, "rev-parse", "origin/main"]).stdout.trim(),
  "bootstrap must fetch and pin the current origin/main commit",
);

mustRun("git", ["-C", targetTwo, "config", "user.name", "PFM Test"]);
mustRun("git", ["-C", targetTwo, "config", "user.email", "pfm@example.test"]);
fs.writeFileSync(path.join(targetTwo, "feature.txt"), "feature\n");
mustRun("git", ["-C", targetTwo, "add", "feature.txt"]);
mustRun("git", ["-C", targetTwo, "commit", "-m", "feature"]);
mustRun("git", ["-C", targetTwo, "push", "-u", "origin", "codex/task-two"]);
const remoteFeatureHead = mustRun("git", ["-C", targetTwo, "rev-parse", "HEAD"]).stdout.trim();

{
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(temp, "strict-")));
  const fixture = disposableGit(directory);
  const { checkout, main, remote, realGit } = fixture;
  const bytes = fs.readFileSync(bootstrap);
  const branch = "codex/strict-witness";
  const target = path.join(directory, "exact worktree");
  const branchRef = `refs/heads/${branch}`;
  const git = fixture.run;
  const strict = (mode, head = "", receipt = "absent", mainPin = main, destination = target) =>
    fixture.strict(bytes, mode, branch, destination, head, receipt, mainPin);
  const denied = (result, label) => {
    assert(result.status !== 0 && !result.stdout.toString().includes("PR_WORKTREE_READY"), label);
  };
  function ready(result, mode, head = null, receipt = "absent", destination = target) {
    assert(result.status === 0, result.stderr.toString());
    parseBootstrapOutput(result.stdout, { mode, branch, target: destination, expected_main: main, expected_head: head }, receipt);
    const observed = inspectWorkspace({ directory: destination, git: realGit, environment: "strict-fixture",
      repository: supervisorRepository, base: head ?? main, verify: () => true });
    assert(observed.branch === branch && observed.head === (head ?? main) && observed.linked
      && !observed.conflicted && !observed.dirty && observed.receipt.status === receipt
      && observed.upstream_head === head, "independent strict Git/receipt preflight");
  }
  denied(strict("new", "", "absent", "a".repeat(40)), "changed main refuses");
  assert(fixture.read(checkout, "show-ref", "--verify", "refs/remotes/origin/main").status !== 0,
    "main mismatch causes no fetch mutation");
  fs.mkdirSync(target);
  denied(strict("new"), "existing path refuses");
  fs.rmdirSync(target);
  fs.symlinkSync(checkout, target);
  denied(strict("new"), "symlink target refuses");
  fs.unlinkSync(target);
  git(checkout, "config", "filter.untrusted.smudge", "never-run");
  denied(strict("new"), "unsafe repository Git config refuses");
  git(checkout, "config", "--remove-section", "filter.untrusted");
  git(checkout, "branch", branch);
  denied(strict("new"), "existing branch is preserved");
  assert(git(checkout, "rev-parse", branch) === main, "no branch cleanup");
  git(checkout, "branch", "-d", branch);
  git(checkout, "push", remote, `HEAD:${branchRef}`);
  denied(strict("new"), "existing live remote branch refuses even before fetch");
  git(checkout, "push", remote, "--delete", branch);
  ready(strict("new"), "new");
  denied(strict("new"), "new never removes an existing linked checkout");
  git(target, "push", remote, `HEAD:${branchRef}`);
  denied(strict("resume", "b".repeat(40)), "changed target ref refuses");
  denied(strict("resume", main, "absent", main, target + "-wrong"), "wrong owner path refuses");
  ready(strict("resume", main), "resume", main);

  const runtime = path.join(target, ".codex", "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  const pointer = path.join(runtime, "latest-task.json");
  const receiptPath = path.join(runtime, "fixture.json");
  function witness(active, prepared, directory = target) {
    const data = JSON.stringify({ WORKTREE: directory, TARGET_BRANCH: branch, ACTIVE: active, PREPARED: prepared,
      SESSION_ID: "fixture-session", AUTHORIZATION_ID: "fixture-authorization" });
    const digest = createHash("sha256").update(data).digest("hex");
    fs.writeFileSync(receiptPath, data);
    fs.writeFileSync(pointer, JSON.stringify({ path: "fixture.json", sha256: digest }));
    return digest;
  }
  for (const [active, prepared, owner] of [[true, false, target], [false, true, target], [false, false, checkout]]) {
    const digest = witness(active, prepared, owner);
    denied(strict("resume", main, digest), "active, prepared and foreign receipts refuse at the identical head");
    assert(createHash("sha256").update(fs.readFileSync(receiptPath)).digest("hex") === digest, "prior receipt bytes preserved");
  }
  const receipt = witness(false, false);
  fs.appendFileSync(receiptPath, "\n");
  denied(strict("resume", main, receipt), "tampered closed receipt refuses");
  witness(false, false);
  ready(strict("resume", main, receipt), "resume", main, "closed");

  const publisher = path.join(directory, "publisher");
  git(directory, "clone", remote, publisher);
  git(publisher, "switch", branch);
  git(publisher, "-c", "user.name=PFM Fixture", "-c", "user.email=pfm@example.invalid", "commit", "--allow-empty", "-m", "published");
  git(publisher, "push", "origin", branch);
  const published = git(publisher, "rev-parse", "HEAD");
  denied(strict("resume", main, receipt), "advanced remote head refuses before moving the old worktree");
  assert(git(target, "rev-parse", "HEAD") === main, "old worktree is unchanged on stale resume");
  fs.writeFileSync(path.join(target, "untracked.txt"), "dirty");
  denied(strict("resume", published, receipt), "dirty checkpoint refuses");
  fs.unlinkSync(path.join(target, "untracked.txt"));
  const drift = path.join(target, "changed-during-fetch.txt");
  denied(fixture.strict(bytes, "resume", branch, target, published, receipt, main, drift),
    "dirt created during fetch refuses before branch movement");
  assert(fs.existsSync(drift) && git(target, "rev-parse", "HEAD") === main
    && git(checkout, "rev-parse", `refs/remotes/origin/${branch}`) === published
    && createHash("sha256").update(fs.readFileSync(receiptPath)).digest("hex") === receipt,
  "fetch was observed but the target branch and receipt were preserved");
  fs.unlinkSync(drift);
  ready(strict("resume", published, receipt), "resume", published, "closed");
  assert(createHash("sha256").update(fs.readFileSync(receiptPath)).digest("hex") === receipt, "fast-forward retains prior receipt");
  const sibling = git(checkout, "commit-tree", `${main}^{tree}`, "-p", main, "-m", "unrelated published descendant");
  git(checkout, "push", remote, `+${sibling}:${branchRef}`);
  denied(strict("resume", sibling, receipt), "divergent local branch refuses");
  assert(git(target, "rev-parse", "HEAD") === published, "divergent refusal preserves branch");
  git(checkout, "push", remote, `+${published}:${branchRef}`);
  git(target, "commit", "--allow-empty", "-m", "unpublished fixture commit");
  const unpublished = git(target, "rev-parse", "HEAD");
  denied(strict("resume", published, receipt), "locally ahead branch refuses");
  assert(git(target, "rev-parse", "HEAD") === unpublished
    && createHash("sha256").update(fs.readFileSync(receiptPath)).digest("hex") === receipt,
  "resume preserves unpublished work and prior receipt");
  git(checkout, "worktree", "remove", target);
  denied(strict("resume", published), "existing unowned branch requires operator");
  git(checkout, "branch", "-D", branch);
  ready(strict("resume", published), "resume", published);
}

const existingResume = mustRun('bash', [bootstrap, 'resume', 'codex/task-two', targetTwo + '-resumed'],
  { cwd: source, env: bootstrapEnv });
assertHandoff(existingResume, 'resume', targetTwo, 'codex/task-two');
mustRun("git", ["-C", source, "worktree", "remove", targetTwo]);

const resumed = path.join(bootstrapRoot, "task-two-resumed");
const resumeResult = mustRun(
  "bash",
  [bootstrap, "resume", "codex/task-two", resumed],
  { cwd: source, env: bootstrapEnv },
);
assert(resumeResult.stdout.includes("PR_WORKTREE_READY mode=resume"), "resume should return a ready receipt");
assertHandoff(resumeResult, 'resume', resumed, 'codex/task-two');
assert(
  mustRun("git", ["-C", resumed, "rev-parse", "HEAD"]).stdout.trim() === remoteFeatureHead,
  "resume must use the fetched remote feature head",
);

// Reproduce the previously silent macOS failure: the target worktree occurs
// near the start of a large porcelain stream. With pipefail an awk 'exit' on
// the matching branch can SIGPIPE its git producer and end bootstrap after
// PR_BOOTSTRAP_FETCH, with neither FAIL nor READY.
{
  const bin = path.join(bootstrapRoot, 'git-porcelain-stress');
  fs.mkdirSync(bin);
  const realGitPath = mustRun('sh', ['-c', 'command -v git']).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), String.raw`#!/bin/sh
if [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ "$3" = "--porcelain" ]; then
  "$PFM_REAL_GIT" "$@" || exit
  i=0
  while [ "$i" -lt 20000 ]; do
    printf "worktree /tmp/pfm-unused-%s\\nHEAD 0123456789012345678901234567890123456789\\nbranch refs/heads/codex/unused-%s\\n\\n" "$i" "$i"
    i=$((i+1))
  done
  exit 0
fi
exec "$PFM_REAL_GIT" "$@"
`, { mode: 0o755 });
  const stressed = run('bash', [bootstrap, 'resume', 'codex/task-two'],
    { cwd: source, env: { ...bootstrapEnv, PFM_REAL_GIT: realGitPath,
      PATH: bin + path.delimiter + process.env.PATH } });
  assert(stressed.status === 0 && stressed.stdout.includes('PR_WORKTREE_READY mode=resume') &&
    stressed.stdout.includes(`path=${resumed}`),
    'early-matching owner must drain porcelain output without SIGPIPE / silent exit');
  assertHandoff(stressed, 'resume', resumed, 'codex/task-two');
}

fs.writeFileSync(path.join(resumed, "local-only.txt"), "local\n");
mustRun("git", ["-C", resumed, "add", "local-only.txt"]);
mustRun("git", ["-C", resumed, "commit", "-m", "local only"]);
const unpushedHead = mustRun('git', ['-C', resumed, 'rev-parse', 'HEAD']).stdout;
const unsafeResume = run(
  "bash",
  [bootstrap, "resume", "codex/task-two", resumed],
  { cwd: source, env: bootstrapEnv },
);
assert(
  unsafeResume.status !== 0 && unsafeResume.stderr.includes("unpushed local commits"),
  "resume must never overwrite unpushed local commits",
);
assert(!unsafeResume.stdout.includes('PR_WORKTREE_READY')
  && mustRun('git', ['-C', resumed, 'rev-parse', 'HEAD']).stdout === unpushedHead,
"failed resume must retain the unpublished commit and emit no ready receipt");

const selfTarget = run(
  "bash",
  [bootstrap, "new", "codex/self-target", source],
  { cwd: source, env: bootstrapEnv },
);
assert(
  selfTarget.status !== 0 && selfTarget.stderr.includes("current/source checkout"),
  "bootstrap must never replace its own source checkout",
);

// Crash recovery must preserve an ACTIVE foreign-session receipt and the
// exact UNPUBLISHED local checkpoint, then build a distinct clean worktree.
const crashHelper = path.join(root, 'tools', 'codex', 'recover-interrupted-task.sh');
const crashed = path.join(bootstrapRoot, 'crashed-task');
const recovered = path.join(bootstrapRoot, 'crashed-task-recovery');
mustRun('bash', [bootstrap, 'new', 'codex/crashed-task', crashed], { cwd: source, env: bootstrapEnv });
mustRun('git', ['-C', crashed, 'config', 'user.name', 'PFM Test']);
mustRun('git', ['-C', crashed, 'config', 'user.email', 'pfm@example.test']);
fs.writeFileSync(path.join(crashed, 'crashed-work.txt'), 'unpublished source work\\n');
mustRun('git', ['-C', crashed, 'add', 'crashed-work.txt']);
mustRun('git', ['-C', crashed, 'commit', '-m', 'WIP: crash checkpoint']);
const crashHead = mustRun('git', ['-C', crashed, 'rev-parse', 'HEAD']).stdout.trim();
const crashReceiptDir = path.join(crashed, '.codex', 'runtime');
fs.mkdirSync(crashReceiptDir, { recursive: true });
const crashReceipt = path.join(crashReceiptDir, 'latest-task.json');
const crashState = JSON.stringify({ ACTIVE: true, SESSION_ID: "interrupted", AUTHORIZATION_ID: "crash-fixture",
  WORKTREE: fs.realpathSync(crashed), TARGET_BRANCH: "codex/crashed-task", TASK_ISSUE: { number: 309 } });
fs.writeFileSync(path.join(crashReceiptDir, "interrupted-first.json"), crashState);
const originalReceiptBytes = JSON.stringify({ path: "interrupted-first.json",
  sha256: createHash("sha256").update(crashState).digest("hex") });
fs.writeFileSync(crashReceipt, originalReceiptBytes);
const crashArgs = [crashHelper, crashed, 'codex/crashed-task',
  'codex/crashed-task-recovery', crashHead.slice(0, 10), recovered];
const crashIssue = path.join(bootstrapRoot, "crash-issue.md");
fs.writeFileSync(crashIssue, prompt.replace("codex/policy-self-test", "codex/crashed-task-recovery"));
const crashEnv = { ...bootstrapEnv, PFM_CRASH_RECOVERY_CONFIRMED: '1', PFM_CRASH_RECOVERY_ISSUE: "309",
  PFM_POLICY_TEST_ISSUE_BODY_FILE: crashIssue };
const deniedUnconfirmed = run('bash', crashArgs, { cwd: source, env: bootstrapEnv });
assert(deniedUnconfirmed.status !== 0 && deniedUnconfirmed.stderr.includes('CONFIRMED'),
  'crash helper requires explicit operator assurance writer stopped');
const deniedSha = run('bash', crashArgs.map((s, i) => i === 4 ? 'abcdef0123456789' : s),
  { cwd: source, env: crashEnv });
assert(deniedSha.status !== 0 && deniedSha.stderr.includes('expected checkpoint SHA'),
  'crash helper must reject an incorrect source checkpoint');
fs.writeFileSync(path.join(crashed, 'unrelated-untracked.txt'), 'preserve\\n');
const deniedDirty = run('bash', crashArgs, { cwd: source, env: crashEnv });
assert(deniedDirty.status !== 0 && deniedDirty.stderr.includes('is dirty'),
  'crash helper must not publish a dirty interrupted worktree');
fs.rmSync(path.join(crashed, 'unrelated-untracked.txt'));
// A different existing remote recovery branch must never be reused or
// overwritten; refusal must occur BEFORE publishing the source branch.
const collisionBranch = 'codex/crashed-task-collision';
mustRun('git', ['-C', seed, 'push', 'origin', `HEAD:refs/heads/${collisionBranch}`]);
const collisionArgs = crashArgs.map((value, index) => index === 3 ? collisionBranch : value);
const refusedCollision = run('bash', collisionArgs, { cwd: source, env: crashEnv });
assert(refusedCollision.status !== 0 && refusedCollision.stderr.includes('different remote history') &&
  !refusedCollision.stdout.includes('CRASH_RECOVERY_PUBLISHED'),
  'crash recovery must refuse conflicting existing remote branch before any writes');
const missingHelper = run("bash", crashArgs, { cwd: source, env: crashEnv });
assert(missingHelper.status !== 0 && missingHelper.stderr.includes("cannot verify origin/main helper"),
  "missing trusted policy must fail before publication");
fs.copyFileSync(bootstrap, path.join(seed, "tools/codex/bootstrap-pr.sh"));
fs.copyFileSync(policy, path.join(seed, ".codex/hooks/pfm-policy.py"));
mustRun("git", ["-C", seed, "add", "tools/codex/bootstrap-pr.sh", ".codex/hooks/pfm-policy.py"]);
mustRun("git", ["-C", seed, "commit", "-m", "Publish trusted recovery helpers"]);
mustRun("git", ["-C", seed, "push", "origin", "main"]);
const wrongOwner = run("bash", crashArgs, { cwd: source, env: { ...crashEnv, PFM_CRASH_RECOVERY_ISSUE: "310" } });
assert(wrongOwner.status !== 0 && wrongOwner.stderr.includes("no matching hash-bound active owner"),
  "wrong issue pointer cannot publish the old checkpoint");
assert(mustRun("git", ["-C", source, "ls-remote", "--heads", "origin", "refs/heads/codex/crashed-task*"])
  .stdout.split("\n").filter(Boolean).length === 1, "failed recovery must leave only the collision fixture branch");
const rescued = mustRun('bash', crashArgs, { cwd: source, env: crashEnv });
assert(rescued.stdout.includes('CRASH_RECOVERY_PUBLISHED') &&
  rescued.stdout.includes('PR_WORKTREE_READY mode=resume'),
  'exact preserved WIP checkpoint must publish to two remote branches and bootstrap recovery');
assert(fs.readFileSync(path.join(source, "tools/codex/bootstrap-pr.sh"), "utf8").includes("exit 141") &&
  rescued.stdout.includes("PR_TASK_RECEIPT status=absent"), "recovery executes pinned bootstrap without updating stale main");
assertHandoff(rescued, 'resume', recovered, 'codex/crashed-task-recovery');
assert(fs.readFileSync(crashReceipt, 'utf8') === originalReceiptBytes &&
  mustRun('git', ['-C', crashed, 'rev-parse', 'HEAD']).stdout.trim() === crashHead &&
  !fs.existsSync(path.join(recovered, '.codex/runtime/latest-task.json')),
  'crash workflow must not rewrite old active receipt or Git history and must create a receipt-free recovery worktree');
assert(mustRun('git', ['-C', recovered, 'rev-parse', 'HEAD']).stdout.trim() === crashHead &&
  mustRun('git', ['-C', recovered, 'rev-parse', '@{u}']).stdout.trim() === crashHead,
  'recovery branch and tracking must start from the precise checkpoint, not origin/main');
const repeatCrash = mustRun('bash', crashArgs, { cwd: source, env: crashEnv });
assert(repeatCrash.stdout.includes('PR_WORKTREE_READY mode=resume') &&
  fs.readFileSync(crashReceipt, 'utf8') === originalReceiptBytes,
  'repeating an exact-SHA recovery is idempotent and preserves the old receipt');
const originalResume = mustRun("bash", [bootstrap, "resume", "codex/crashed-task", crashed],
  { cwd: source, env: bootstrapEnv });
assert(originalResume.stdout.includes("PR_TASK_RECEIPT status=active-foreign-writer"),
  "Git-ready original worktree still reports active ownership without inferring death");
const worktreeReceipt = path.join(recovered, ".codex/runtime");
fs.mkdirSync(worktreeReceipt, { recursive: true });
for (const [prepared, expected] of [[true, "prepared-non-owning"], [false, "closed"]]) {
  const stored = JSON.stringify({ ...JSON.parse(crashState), ACTIVE: false, PREPARED: prepared,
    WORKTREE: fs.realpathSync(recovered), TARGET_BRANCH: "codex/crashed-task-recovery" });
  fs.writeFileSync(path.join(worktreeReceipt, "diagnosis-first.json"), stored);
  fs.writeFileSync(path.join(worktreeReceipt, "latest-task.json"), JSON.stringify({
    path: "diagnosis-first.json", sha256: createHash("sha256").update(stored).digest("hex"),
  }));
  const diagnosis = mustRun("bash", [bootstrap, "resume", "codex/crashed-task-recovery", recovered],
    { cwd: source, env: bootstrapEnv });
  assert(diagnosis.stdout.includes("PR_TASK_RECEIPT status=" + expected), "valid receipt status " + expected);
}
fs.appendFileSync(path.join(worktreeReceipt, "diagnosis-first.json"), " ");
const tampered = mustRun("bash", [bootstrap, "resume", "codex/crashed-task-recovery", recovered],
  { cwd: source, env: bootstrapEnv });
assert(tampered.stdout.includes("PR_TASK_RECEIPT status=malformed-or-tampered"), "receipt digest mismatch is visible");

const preparedBytes = JSON.stringify({ ...JSON.parse(crashState), ACTIVE: false, PREPARED: true,
  BASE_HEAD: crashHead, WORKTREE: fs.realpathSync(recovered), TARGET_BRANCH: "codex/crashed-task-recovery" });
const preparedStatePath = path.join(worktreeReceipt, "diagnosis-first.json");
const preparedPointerPath = path.join(worktreeReceipt, "latest-task.json");
const preparedPointer = JSON.stringify({
  path: "diagnosis-first.json", sha256: createHash("sha256").update(preparedBytes).digest("hex"),
});
fs.writeFileSync(preparedStatePath, preparedBytes);
fs.rmSync(preparedPointerPath);
const orphaned = mustRun("bash", [bootstrap, "resume", "codex/crashed-task-recovery", recovered],
  { cwd: source, env: bootstrapEnv });
assert(orphaned.stdout.includes("PR_TASK_RECEIPT status=malformed-or-tampered"),
  "missing prepared pointer remains visible as receipt ambiguity");
fs.writeFileSync(preparedPointerPath, preparedPointer);
const advancedCommit = mustRun("git", ["-C", recovered, "commit-tree", crashHead + "^{tree}",
  "-p", crashHead, "-m", "external checkpoint advance"]).stdout.trim();
mustRun("git", ["-C", recovered, "push", "origin", advancedCommit + ":refs/heads/codex/crashed-task-recovery"]);
const refusedAdvance = run("bash", [bootstrap, "resume", "codex/crashed-task-recovery", recovered],
  { cwd: source, env: bootstrapEnv });
assert(refusedAdvance.status !== 0 && refusedAdvance.stderr.includes("status=prepared-non-owning")
  && mustRun("git", ["-C", recovered, "rev-parse", "HEAD"]).stdout.trim() === crashHead
  && fs.readFileSync(preparedStatePath, "utf8") === preparedBytes
  && fs.readFileSync(preparedPointerPath, "utf8") === preparedPointer,
  "bootstrap must preserve the existing checkpoint and receipt when a prepared branch is behind");

fs.rmSync(temp, { recursive: true, force: true });
console.log(
  "PASS codex tooling — V3 scope authorization, issue-pointer transport, guarded interruption recovery/checkpoints, PM escalation policy, completion enforcement, untracked scope detection, publication safety, attachment compatibility, and origin-based PR bootstrap",
);
