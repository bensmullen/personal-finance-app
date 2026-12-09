import { execFileSync } from "node:child_process";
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

it("refuses moved issue, source, exact scope, branch, receipt and lock evidence before launch", () => {
  expect(fixture("refusals")).toEqual([
    "ISSUE_BODY_PIN", "ISSUE_CONTRACT_REFUSED", "ISSUE_CONTRACT_REFUSED", "ISSUE_SCOPE_REFUSED", "REMOTE_REF_CHANGED",
    "ORIGIN_REFUSED", "WORKTREE_OWNER_REFUSED", "WORKTREE_OWNER_REFUSED", "TARGET_DIRTY",
    "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS", "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS", "RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS",
    "RECEIPT_PIN_MISMATCH", "POLICY_LOCK_ACTIVE",
  ]);
});
