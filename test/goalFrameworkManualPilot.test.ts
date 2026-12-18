import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

function fixture(mode: string) {
  const file = fileURLToPath(new URL("./fixtures/goalFramework/scheduler/manual-kickoff.py", import.meta.url));
  return JSON.parse(execFileSync("python3", ["-B", file, mode], { encoding: "utf8", maxBuffer: 32 * 1024 }));
}

it("prepares new and published worktrees with the real helper and hands off one foreground pointer", () => {
  expect(fixture("round-trip")).toEqual([[expect.stringMatching(/\/target with space$/), [
    expect.stringMatching(/\/codex$/), "--no-daemon", "--model", "gpt-6.2-sol", "-c", 'model_reasoning_effort="medium"',
    "-c", 'approvals_reviewer="auto_review"', "--sandbox", "workspace-write", "--ask-for-approval", "on-request",
    "PFM_TASK_ISSUE: 369",
  ]]]);
});

it("rechecks the prepared worktree without another bootstrap, preflight helper or launch", () => {
  expect(fixture("verify-prepared")).toMatchObject({ status: "VERIFIED_PREPARED",
    authority: "MANUAL_V3_HOOK_REQUIRED", receipt_sha256: "absent", restart_key: null,
    task_identity: "issue:bensmullen/personal-finance-app#369" });
});

it("signals only an owned, unreaped preparation process and probes drainage after exit", () => {
  expect(fixture("process-drainage")).toEqual({ nonzero: [0], timeout: [9, 0] });
});

it("refuses moved issue, source, exact scope, branch, receipt and lock evidence before launch", () => {
  expect(fixture("refusals")).toEqual([
    "ISSUE_BODY_PIN", "ISSUE_CONTRACT_REFUSED", "ISSUE_CONTRACT_REFUSED", "ISSUE_SCOPE_REFUSED", "REMOTE_REF_CHANGED",
    "ORIGIN_REFUSED", "WORKTREE_OWNER_REFUSED", "WORKTREE_OWNER_REFUSED", "TARGET_DIRTY",
    "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS", "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS", "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS",
    "RECEIPT_PIN_MISMATCH", "POLICY_LOCK_ACTIVE",
  ]);
});

it.each([
  ["dirty", "TARGET_DIRTY"],
  ["prepared", "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS"],
  ["active", "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS"],
  ["lock", "POLICY_LOCK_ACTIVE"],
  ["tracking", "TRACKING_REF_CHANGED"],
  ["remote-feature", "REMOTE_REF_CHANGED"],
  ["remote-main", "REMOTE_REF_CHANGED"],
  ["source", "MERGED_SOURCE_REQUIRED"],
  ["cli", "CLI_CHANGED"],
  ["control", "TARGET_DIRTY"],
  ["source-control", "MERGED_SOURCE_REQUIRED"],
  ["target-entry-missing", "TARGET_DIRTY"],
  ["source-entry-missing", "MERGED_SOURCE_REQUIRED"],
  ["target-entry-substituted", "TARGET_DIRTY"],
  ["source-entry-substituted", "MERGED_SOURCE_REQUIRED"],
  ["body", "ISSUE_BODY_PIN"],
  ["inline-body", "ISSUE_BODY_PIN"],
])("refuses %s drift during the final issue lookup without launching or bootstrapping again", (scenario, reason) => {
  expect(fixture(scenario)).toBe(reason);
});

it.each(["high", "low"])("uses explicit %s and one exact host-fetched inline argument with the actual hook identity", (effort) => {
  const body = `PFM_TASK_V3
TASK_KIND: framework
TARGET_BRANCH: codex/manual-fixture
DEPENDENCY_POLICY: locked

ALLOWED_PATHS:
- src/fixture.txt
- test/fixtures/goalFramework/scheduler/**

OBJECTIVE:
Implement a coherent outcome.

ACCEPTANCE:
Exercise the source and replay routes.
Exact "quotes", apostrophe's and café.
Another line.
`;
  expect(fixture(effort)).toEqual({ effort, sha256: createHash("sha256").update(body).digest("hex"), exact_arguments: 13 });
});

it("refuses invalid options and an oversize body, then prepares safely when the OS argument bound is too small", () => {
  expect(fixture("arguments")).toBe("ARGV_BOUND");
});

it("refuses Python 3.8.5 before host preparation or Git effects", () => {
  expect(fixture("diagnostic-unsupported")).toBe(
    "GF_KICKOFF_REFUSED UNSUPPORTED_PYTHON_RUNTIME. Select an already installed Python 3.9 or newer.\n",
  );
});

it.each([
  ["request", "REQUEST_VALIDATION", "DATA_OR_RUNTIME_ERROR"],
  ["bootstrap", "BOOTSTRAP", "SUBPROCESS_ERROR"],
  ["post-bootstrap", "POST_BOOTSTRAP_VALIDATION", "DATA_OR_RUNTIME_ERROR"],
  ["preflight", "READ_ONLY_PREFLIGHT", "SUBPROCESS_ERROR"],
  ["final", "FINAL_RECHECK", "OS_ERROR"],
  ["exec", "FOREGROUND_EXEC", "OS_ERROR"],
])("reports a bounded %s failure and preserves Git and receipt evidence", (scenario, phase, category) => {
  const effect = scenario === "request"
    ? "Bootstrap was not attempted."
    : "Bootstrap may already have created the target. Use read-only operator diagnosis.";
  expect(fixture(`diagnostic-${scenario}`)).toBe(
    "GF_KICKOFF_REFUSED LOCAL_INPUT_OR_PROCESS_UNAVAILABLE. Preserve existing work and receipts.\n" +
    `GF_KICKOFF_DIAGNOSTIC phase=${phase} category=${category}. ${effect}\n`,
  );
});
