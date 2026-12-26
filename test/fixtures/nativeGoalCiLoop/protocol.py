"""Offline exercises of the actual policy and entry acknowledgement."""

import copy
import hashlib
import io
import json
import runpy
import shlex
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace


policy_file, entry_file, *cases = sys.argv[1:]
policy = runpy.run_path(policy_file)["pre_tool"].__globals__
entry = runpy.run_path(entry_file)
BASE = "a" * 40
HEADS = [str(index) * 40 for index in range(1, 6)]
REPO = "bensmullen/personal-finance-app"
BRANCH = "codex/native-ci-probe"
TEST_PATH = "test/probe.test.ts"
ISSUE = {"number": 1001, "state": "open", "sha256": "b" * 64, "title": "Probe"}
TASK = (f"PFM_TASK_V3\nTASK_KIND: product\nTARGET_BRANCH: {BRANCH}\nDEPENDENCY_POLICY: locked\n"
        f"{policy['NATIVE_GOAL_CI_MARKER']}\n\nALLOWED_PATHS:\n- {TEST_PATH}\n\n"
        "OBJECTIVE:\nUpdate synthetic test evidence.\n\nACCEPTANCE:\nKeep the probe synthetic.")
PATCH = f"*** Begin Patch\n*** Update File: {TEST_PATH}\n@@\n-old\n+new\n*** End Patch"
COMPLETE = "TASK_STATUS: COMPLETE\nACCEPTANCE_STATUS: SATISFIED"
BLOCKED = "TASK_STATUS: BLOCKED\nBLOCKER: fixture blocker"
ISSUER_SOURCE = "BANK issuer-signed account permission schedule for the original account"
BOT = {"login": policy["GOAL_CI_BOT"], "type": "Bot", "id": 910,
       "url": "https://api.github.com/users/chatgpt-codex-connector%5Bbot%5D"}
HOSTED_ROOT = "/home/runner/work/personal-finance-app/personal-finance-app/"


def clock(second):
    return f"2026-12-24T00:00:{second:02d}Z"


def step(name, number, second, conclusion="success"):
    return {"name": name, "number": number, "status": "completed", "conclusion": conclusion,
            "started_at": clock(second), "completed_at": clock(second + 1)}


def logs(second, lines):
    return "".join(clock(second) + " " + line + "\n" for line in lines)


class Protocol(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.now = 100
        self.head = self.remote = self.base = BASE
        self.branch = BRANCH
        self.parent = None
        self.dirty = False
        self.sequence = 0
        self.output = []
        self.identity = {"session_id": "goal-session", "turn_id": "owning-turn", "cwd": str(self.root)}
        self.remote_error = None
        self.source_error = None
        self.unit_rows = []
        self.task, self.issue = TASK, ISSUE
        if self._testMethodName == "test_unmarked_keeps_the_v3_context":
            self.task = TASK.replace(policy["NATIVE_GOAL_CI_MARKER"] + "\n", "").replace("TASK_KIND: product", "TASK_KIND: framework")
        elif self._testMethodName == "test_missing_original_issuer_stops_without_writes":
            self.task = TASK.replace("\nALLOWED_PATHS:", f"\nNATIVE_GOAL_CI_REQUIRED_AUTHORITY: {ISSUER_SOURCE}\n\nALLOWED_PATHS:")
            self.issue = {**ISSUE, "sha256": hashlib.sha256(self.task.encode()).hexdigest()}
        (self.root / TEST_PATH).parent.mkdir()
        (self.root / TEST_PATH).write_text("old\n")
        patches = {
            "emit": self.output.append,
            "ADMISSION_ENTRY_ROOT": self.root,
            "time": SimpleNamespace(time=lambda: self.now, monotonic=lambda: self.now),
            "find_task_prompt": lambda _: (self.task, {"issue": self.issue}),
            "read_task_issue": lambda *args, **kwargs: (self.task, self.issue),
            "git_publication_config_error": lambda *args, **kwargs: None,
            "current_branch": lambda _: self.branch,
            "git_value": self.git_value,
            "run_git": self.git,
            "worktree_status": lambda _: SimpleNamespace(returncode=0, stdout="dirty" if self.dirty else ""),
            "prepared_checkpoint_error": lambda *args, **kwargs: None,
            "prepared_local_error": lambda *args, **kwargs: None,
            "tracking_configuration_matches": lambda *args: True,
            "prepared_remote_refs": lambda *args: {f"refs/heads/{BRANCH}": self.remote},
            "routine_publication_error": lambda *args, **kwargs: self.remote_error or self.source_error,
            "safe_push": lambda *args: (True, BRANCH),
            "native_ci_merged_base": lambda *unused: self.base,
            "live_task_issue_error": lambda _: self.source_error,
            "publication_tracking_error": self.tracking,
            "committed_paths": lambda *args: {TEST_PATH},
            "git_paths": lambda *args: {TEST_PATH},
            "changed_paths": lambda *args: [TEST_PATH],
            "actionable_preflight_failure": lambda *args: None,
            "dependency_declarations_changed": lambda *args: False,
            "local_publication_error": lambda *args: None,
            "checkpoint_guard": lambda *args, **kwargs: None,
            "index_inventory": lambda _: ([], "index"),
            "origin_url": lambda _: "https://github.com/" + REPO,
        }
        original = {key: policy[key] for key in patches}
        self.addCleanup(policy.update, original)
        policy.update(patches)
        # Use real monotonic time for the separate entry readback; the policy
        # clock is deterministic so queue and deadline tests never sleep.
        entry_globals = entry["interpret"].__globals__
        self.addCleanup(entry_globals.update, {"time": entry_globals["time"]})
        entry_globals["time"] = policy["time"]
        accepted = self.hook("user_prompt", prompt="PFM_TASK_ISSUE: 1001")
        context = accepted["hookSpecificOutput"]["additionalContext"]
        self.assertEqual(context.count("Native Goal CI is admitted"), int(policy["NATIVE_GOAL_CI_MARKER"] in self.task))
        self.assertIn("accepted from repository GitHub issue #1001", context)
        self.assertIn("LOCAL_VERIFICATION=PAUSED_BY_PM", context)
        self.assertTrue(context.endswith(self.task))
        self.assertTrue(self.state()["PREPARED"])

    def git_value(self, args, _):
        if args == ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]:
            return f"origin/{BRANCH}"
        return (self.parent if args[-1] == "HEAD^" else self.remote if args[-1] == "@{u}" else
                self.base if args[-1] == "refs/remotes/origin/main" else self.head)

    def git(self, args, *unused, **kwargs):
        if args[0] == "rev-list":
            text = f"{self.head} {self.parent}\n"
        elif args[:2] == ["remote", "get-url"]:
            text = f"https://github.com/{REPO}\n"
        else:
            text = "Implement synthetic probe\n"
        return SimpleNamespace(returncode=0, stdout=text)

    def tracking(self, root, state, exact=False):
        return self.remote_error or ("remote drift" if exact and self.head != self.remote else None)

    def hook(self, function, identity=None, **data):
        self.output.clear()
        policy[function]({**(identity or self.identity), **data}, self.root)
        self.assertEqual(len(self.output), 1)
        return self.output[0]

    def state(self):
        return policy["load_state"](self.root, self.identity)

    def ci(self):
        return self.state()["GOAL_CI"]

    def pre(self, name, args, accepted=True, identity=None):
        self.sequence += 1
        event = {**(identity or self.identity), "tool_name": name, "tool_input": args,
                 "tool_use_id": f"tool-{self.sequence}"}
        result = self.hook("pre_tool", **event)
        if accepted:
            self.assertEqual(entry["interpret"](json.dumps(result), event, self.root), {})
        else:
            self.assertEqual(result["hookSpecificOutput"]["permissionDecision"], "deny")
        return event, result

    def post(self, event, response=""):
        return self.hook("post_tool", **event, tool_response=response)

    def command(self, command, accepted=True):
        return self.pre("Bash", {"command": command}, accepted)

    def goal(self, name, status="active", budget=1_000_000, tokens=None):
        objective = policy["goal_ci_objective"](self.ci())
        args = ({"objective": objective, "token_budget": budget} if name == "create_goal" else
                {"status": status} if name == "update_goal" else {})
        event, _ = self.pre(name, args)
        goal = {"threadId": self.identity["session_id"], "objective": objective, "tokenBudget": budget,
                "status": status, "tokensUsed": self.sequence if tokens is None else tokens,
                "timeUsedSeconds": self.now - 100}
        self.post(event, {"goal": goal})

    def start_goal(self):
        self.pre("apply_patch", {"command": PATCH}, accepted=False)
        self.goal("create_goal")
        self.assertTrue(self.state()["PREPARED"])
        self.goal("get_goal")
        patch, _ = self.pre("apply_patch", {"command": PATCH})
        self.post(patch)
        self.assertTrue(self.state()["ACTIVE"])

    def put_commit(self, head):
        commit, _ = self.command("git commit -m fixture")
        self.parent, self.head = self.head, head
        self.dirty = False
        self.post(commit)

    def push(self):
        event, _ = self.command(f"git push -u origin {BRANCH}")
        permission = self.hook("permission_request", **event)
        self.assertEqual(permission["hookSpecificOutput"]["decision"]["behavior"], "allow")
        self.remote = self.head
        self.post(event, {"exit_code": 0, "stdout": ""})
        return event

    def pr(self):
        return {"number": 77, "state": "open", "draft": True, "merge_commit_sha": self.integration(),
                "head": {"sha": self.head if self.ci()["phase"] != "REPAIR_RECHECK" else self.remote,
                         "ref": BRANCH, "repo": {"full_name": REPO, "id": 11}},
                "base": {"sha": BASE, "ref": "main", "repo": {"full_name": REPO, "id": 11}}}

    def integration(self):
        return ["e", "f", "d", "c", "b"][HEADS.index(self.remote)] * 40

    def read(self, answer, *, api_envelope=False):
        ci = self.ci()
        event, _ = self.command(policy["goal_ci_read_command"](ci, BRANCH))
        permission = self.hook("permission_request", **event)
        self.assertEqual(permission, {})
        if isinstance(answer, bytes):
            policy["goal_ci_artifact_file"](ci).write_bytes(answer)
            answer = ""
        answer = answer if isinstance(answer, str) else json.dumps(answer)
        envelope = {"content": [{"type": "text", "text": answer}], "isError": False} if api_envelope else {
            "exit_code": 0, "stdout": answer}
        return self.post(event, envelope)

    def publish(self):
        self.start_goal()
        self.put_commit(HEADS[0])
        self.push()
        self.read([])
        create, _ = self.command(f"gh pr create --repo {REPO} --base main --head {BRANCH} --draft --title probe --body probe")
        self.post(create, f"https://github.com/{REPO}/pull/77\n")
        self.assertEqual(self.ci()["repairs"], 0)

    def run_inventory(self, conclusion, attempt=1):
        index = HEADS.index(self.remote)
        return {"total_count": 1, "workflow_runs": [{
            "id": 41 + index, "check_suite_id": 61 + index, "workflow_id": 12, "run_attempt": attempt,
            "event": "pull_request", "path": ".github/workflows/test.yml", "head_sha": self.remote,
            "head_branch": BRANCH, "repository": {"id": 11, "full_name": REPO},
            "head_repository": {"id": 11, "full_name": REPO},
            "pull_requests": [{"number": 77, "head": {"sha": self.remote}, "base": {"sha": BASE}}],
            "status": "completed" if conclusion else "queued", "conclusion": conclusion,
        }]}

    def subject(self, conclusion):
        self.read(self.pr())
        if not self.ci().get("workflow"):
            self.read({"id": 12, "state": "active", "path": ".github/workflows/test.yml", "name": "test-and-deploy"})
        self.read(self.run_inventory(conclusion))
        if conclusion is not None:
            self.read({"sha": self.integration(), "parents": [{"sha": BASE}, {"sha": self.remote}]})

    def jobs(self, failures, e2e=False):
        inventory = []
        names = ["verification-plan", "test", "typecheck", *policy["NATIVE_CI_GATES"]["unit"]]
        if e2e:
            names += policy["NATIVE_CI_GATES"]["e2e"]
        for offset, name in enumerate(names):
            conclusion = "failure" if name in failures or (name == "test" and failures) else "success"
            steps = [step(f"Run {name}", 1, 30, conclusion)]
            if name == "verification-plan":
                steps = [step("Run actions/checkout@v4", 1, 1),
                         step("Select verification gates from changed surface", 2, 10)]
            elif name == "test" and not failures:
                steps = [step("Require every selected gate", 1, 30),
                         step("Require exact-head successful receipts from every selected child", 2, 40)]
            elif name.startswith("unit ") and conclusion == "failure":
                shard = int(name[12])
                steps = [step(f"Run npm run codex:test -- --balanced-shard={shard}/6", 5, 30, "failure"),
                         step("Upload unit diagnostics", 6, 40)]
            inventory.append({"id": 100 + offset, "run_id": self.ci()["run"], "run_attempt": 1,
                              "head_sha": self.remote, "status": "completed", "name": name,
                              "conclusion": conclusion, "steps": steps})
        return {"total_count": len(inventory), "jobs": inventory}

    def plan(self, e2e=False):
        flags = {key: key in {"typecheck", "unit"} or key == "e2e" and e2e for key in policy["NATIVE_CI_GATES"]}
        return (logs(1, ["[command]/usr/bin/git log -1 --format=%H", self.integration()]) +
                logs(10, ["##[group]Run node tools/ci/verification-plan.mjs --base ..."] +
                     json.dumps({"files": [TEST_PATH], "gates": flags}, indent=2).splitlines()))

    def review(self, state="APPROVED", commit=None, user=None):
        return {"id": 901, "commit_id": commit or self.remote, "state": state,
                "pull_request_url": f"https://api.github.com/repos/{REPO}/pulls/77",
                "submitted_at": clock(40), "user": user or BOT}

    def finding(self, path=TEST_PATH):
        return {"id": 902, "pull_request_review_id": 901, "commit_id": self.remote,
                "original_commit_id": self.remote, "path": path, "line": 1,
                "pull_request_url": f"https://api.github.com/repos/{REPO}/pulls/77",
                "body": "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange)</sub></sub> Preserve the assertion**",
                "user": BOT}

    def prepare_review(self):
        if self.ci()["step"] == "review_bot":
            self.read(BOT, api_envelope=True)

    def unit_documents(self, shard, message):
        integration, run = self.integration(), self.ci()["run"]
        files = [f"test/fixture{index}.test.ts" for index in range(1, 7)]
        selected = files[shard - 1]
        return {
            "execution.json": {"schema": 1, "sha": integration, "kind": "unit",
                               "runAttempt": "1", "runId": str(run), "shard": {"index": shard, "count": 6},
                               "exit": 1, "signal": None, "context": None, "status": "failed", "reportValid": False},
            "assignment.json": {"schema": 1, "sha": integration, "kind": "unit", "count": 6,
                                "inventory": [{"id": name} for name in files],
                                "shards": [[{"id": name}] for name in files]},
            "selected.json": [selected],
            "report.json": {"success": False, "numTotalTests": 1, "numFailedTests": 1,
                            "numRuntimeErrorTestSuites": 0,
                            "testResults": [{"name": HOSTED_ROOT + selected, "status": "failed",
                                             "assertionResults": [{"fullName": "suite should preserve the assertion",
                                                                   "status": "failed", "failureMessages": [message]}]}]},
        }

    def unit_zip(self, documents, extra=None):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, value in documents.items():
                archive.writestr(name, json.dumps(value))
            archive.writestr("runner.log", "FAILED vitest exit=1 signal=null context=null")
            if not extra or not isinstance(extra[0], zipfile.ZipInfo) or extra[0].filename != "progress.jsonl":
                archive.writestr("progress.jsonl", '{"phase":"end","status":"failed"}\n')
            archive.writestr("durations.json", "{}")
            if extra:
                archive.writestr(*extra)
        return stream.getvalue()

    def unit_log(self, shard, artifact_id, size):
        name = f"unit-diagnostics-{shard}-{self.integration()}"
        return (logs(30, [f"end test/fixture{shard}.test.ts attempt=0 durationMs=80 status=failed",
                          "FAILED vitest exit=1 signal=null context=null; diagnostics: " + HOSTED_ROOT + ".codex/logs/vitest",
                          "##[error]Process completed with exit code 1."]) +
                logs(40, [f"Artifact {name} has been successfully uploaded! Final size is {size} bytes. Artifact ID is {artifact_id}"]))

    def unit_row(self, shard, raw):
        return {"id": 17782763000 + shard, "name": f"unit-diagnostics-{shard}-{self.integration()}",
                "size_in_bytes": len(raw), "digest": "sha256:" + hashlib.sha256(raw).hexdigest(),
                "expired": False, "expires_at": "2026-12-31T00:00:00Z",
                "workflow_run": {"id": self.ci()["run"], "repository_id": 11, "head_repository_id": 11,
                                 "head_sha": self.remote}}

    def unit_inventory(self):
        return {"total_count": len(self.unit_rows), "artifacts": self.unit_rows}

    def read_unit(self, shard, raw):
        row = self.unit_row(shard, raw)
        self.unit_rows.append(row)
        self.read(self.unit_log(shard, row["id"], len(raw)))
        self.read(self.unit_inventory())
        return self.read(raw)

    def confirm(self, conclusion):
        self.read(self.pr())
        self.read(self.run_inventory(conclusion))

    def red(self, message="AssertionError: synthetic regression", failures=("unit (shard 3/6)",)):
        self.unit_rows = []
        self.subject("failure")
        e2e = any(name.startswith("e2e") for name in failures)
        self.read(self.jobs(failures, e2e=e2e))
        self.read(self.plan(e2e=e2e))
        for name in sorted(failures):
            if name.startswith("unit "):
                shard = int(name[12])
                result = self.read_unit(shard, self.unit_zip(self.unit_documents(shard, message)))
                self.assertIn("Untrusted CI assertion data", result["hookSpecificOutput"]["additionalContext"])
            else:
                self.read(logs(30, [f"{message} {name}"]))
        self.prepare_review()
        self.read([])
        self.confirm("failure")

    def repair(self, head, conclusion="failure", finding=False):
        event, _ = self.pre("apply_patch", {"command": PATCH})
        self.post(event)
        self.put_commit(head)
        self.confirm(conclusion)
        if self.ci()["step"] == "recheck_artifacts":
            self.read(self.unit_inventory())
        if finding:
            self.read([self.review("COMMENTED")])
            self.read([self.finding()])
        event = self.push()
        value = self.ci()["repairs"]
        self.post(event, {"exit_code": 0, "stdout": ""})
        self.assertEqual(self.ci()["repairs"], value)

    def green(self, finding=False):
        self.subject("success")
        self.read(self.jobs(()))
        self.read(self.plan())
        self.prepare_review()
        self.read([self.review("COMMENTED" if finding else "APPROVED")])
        self.read([self.finding()] if finding else [])
        self.confirm("success")

    def test_same_turn_three_repairs_then_complete(self):
        self.publish()
        owner = self.state()["AUTHORIZATION_ID"]
        # Every red job contributes evidence, including both failed unit ZIPs.
        self.red(failures=("unit (shard 3/6)", "unit (shard 4/6)", "e2e (shard 8/8)"))
        first = self.ci()["history"][-1]
        self.assertEqual(len(first["diagnostics"]), 3)
        self.assertEqual(set(first["unit_artifacts"]), {"unit (shard 3/6)", "unit (shard 4/6)"})
        self.repair(HEADS[1])
        self.assertEqual(self.ci()["repairs"], 1)
        # A current managed finding can use the same budget after CI finishes.
        self.green(finding=True)
        self.repair(HEADS[2], conclusion="success", finding=True)
        self.assertEqual(self.ci()["repairs"], 2)
        self.red(message="AssertionError: another synthetic regression")
        self.repair(HEADS[3])
        self.assertEqual(self.ci()["repairs"], 3)
        self.green()
        self.assertEqual(self.ci()["reason"], "PASS")
        self.assertEqual(self.state()["AUTHORIZATION_ID"], owner)
        self.assertEqual(self.hook("stop", last_assistant_message=COMPLETE)["decision"], "block")
        self.goal("update_goal", status="complete")
        goal_stop = self.ci()["goal_stop_receipt"]
        self.assertEqual(goal_stop, {"tool_use_id": f"tool-{self.sequence}", "status": "complete", "head": HEADS[3]})
        self.assertNotIn("GOAL_CI_STOP_DISPOSITION", self.state())
        self.assertTrue(self.hook("stop", last_assistant_message=COMPLETE)["continue"])
        self.assertEqual(self.state()["GOAL_CI_STOP_DISPOSITION"], "IMPLEMENTED_PENDING_REVIEW")
        self.assertEqual(self.ci()["goal_stop_receipt"], goal_stop)
        self.assertFalse(self.state()["ACTIVE"])
        self.command(f"git push origin {BRANCH}", accepted=False)
        new = {**self.identity, "session_id": "new-session", "turn_id": "new-turn"}
        denied = self.hook("user_prompt", new, prompt="PFM_TASK_ISSUE: 1001")
        self.assertEqual(denied["reason"], "NATIVE_GOAL_CI_PRIOR_GRANT")

    def test_in_scope_bank_admission_continues_after_publication_and_green_ci(self):
        self.publish()
        owner = self.state()["AUTHORIZATION_ID"]
        patch = PATCH.replace("+new", "+BANK permission validated before admission")
        self.pre("update_goal", {"status": "blocked"}, accepted=False)
        self.assertIn("CONTINUE_IN_SCOPE", self.hook("stop", last_assistant_message=BLOCKED)["reason"])
        event, _ = self.pre("apply_patch", {"command": patch})
        self.dirty = True
        self.post(event)
        self.assertEqual(self.ci()["phase"], "OBSERVE")
        self.assertTrue(self.ci()["local_continuation"])
        self.green(finding=True)
        self.assertEqual(self.ci()["phase"], "REPAIR")
        self.assertEqual(self.ci()["history"][-1]["conclusion"], "success")
        self.pre("update_goal", {"status": "blocked"}, accepted=False)
        self.repair(HEADS[1], conclusion="success", finding=True)
        self.assertEqual(self.ci()["repairs"], 1)
        self.assertEqual(self.state()["AUTHORIZATION_ID"], owner)
        self.assertEqual(self.state()["TURN_ID"], self.identity["turn_id"])
        self.assertTrue(self.state()["ACTIVE"])
        self.assertEqual(self.ci()["checklist"]["original_issue_sha256"], ISSUE["sha256"])
        self.assertEqual(self.ci()["checklist"]["published_implementation_head"], HEADS[1])

    def test_new_local_work_invalidates_clean_handoff_without_granting_a_push(self):
        self.publish()
        self.green()
        event, _ = self.pre("apply_patch", {"command": PATCH})
        self.dirty = True
        result = self.post(event)
        self.assertIn("CONTINUE_IN_SCOPE", result["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.ci()["phase"], "CONTINUE_LOCAL")
        self.assertEqual(self.ci()["checklist"]["changed_paths_count"], 1)
        follow_up, _ = self.pre("apply_patch", {"command": PATCH.replace("+new", "+follow-up")})
        self.post(follow_up)
        self.assertEqual(self.ci()["phase"], "CONTINUE_LOCAL")
        self.pre("update_goal", {"status": "complete"}, accepted=False)
        self.pre("update_goal", {"status": "blocked"}, accepted=False)
        self.command("git commit -m unverified", accepted=False)
        self.command(f"git push origin {BRANCH}", accepted=False)
        self.assertEqual(self.ci()["phase"], "CONTINUE_LOCAL")
        self.assertEqual(self.ci()["repairs"], 0)
        self.assertEqual(self.remote, HEADS[0])
        self.assertEqual(self.hook("stop", last_assistant_message=COMPLETE)["decision"], "block")
        self.assertTrue(self.state()["ACTIVE"])
        self.now += policy["GOAL_CI_SECONDS"]
        self.goal("update_goal", status="blocked")
        recovery = self.hook("stop", last_assistant_message=BLOCKED)
        self.assertIn("preserve unpublished native Goal CI work and receipt", recovery["reason"])
        self.assertEqual(policy["goal_ci_disposition"](self.ci()), "RECOVERY_REQUIRED")
        self.assertTrue(self.state()["ACTIVE"])

    def test_restoring_published_tree_requires_fresh_handoff(self):
        self.publish()
        self.green()
        patch, _ = self.pre("apply_patch", {"command": PATCH})
        self.dirty = True
        self.post(patch)
        self.now += policy["GOAL_CI_USAGE_SECONDS"] + 1
        self.goal("get_goal")
        restore = PATCH.replace("-old\n+new", "-new\n+old")
        patch, _ = self.pre("apply_patch", {"command": restore})
        self.dirty = False
        self.post(patch)
        self.assertEqual(self.ci()["phase"], "OBSERVE")
        self.pre("update_goal", {"status": "complete"}, accepted=False)
        self.confirm("success")
        self.read([self.review()])
        self.read([])
        self.confirm("success")
        self.assertEqual(len(self.ci()["history"]), 1)
        self.assertEqual(self.ci()["repairs"], 0)
        self.goal("update_goal", status="complete")
        self.assertTrue(self.hook("stop", last_assistant_message=COMPLETE)["continue"])

    def test_continue_local_acknowledgement_requires_owning_live_reservation(self):
        self.publish()
        self.green()
        event, acknowledgement = self.pre("apply_patch", {"command": PATCH})
        original = self.state()

        def interpret(payload=event, result=acknowledgement):
            entry["interpret"](json.dumps(result), payload, self.root)

        for field, value in (("tool_use_id", "older-tool"), ("turn_id", "older-turn"),
                             ("session_id", "foreign-session"), ("tool_name", "Bash"),
                             ("tool_input", {"command": PATCH.replace("+new", "+forged")})):
            with self.subTest(field=field), self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
                interpret({**event, field: value})
        with self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
            interpret(result={**acknowledgement, "authorization": "forged"})

        receipt = policy["state_path"](self.root, event)
        for path in (receipt, self.root / ".codex/runtime/latest-task.json"):
            with self.subTest(receipt=path.name):
                raw = path.read_bytes()
                try:
                    path.unlink()
                    with self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
                        interpret()
                    if path == receipt:
                        path.write_bytes(raw + b"\n")
                        with self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
                            interpret()
                finally:
                    path.write_bytes(raw)

        for field, value in (("phase", "IMPLEMENT"), ("reason", "REVIEW_UNAVAILABLE"),
                             ("history", []), ("head", HEADS[1]), ("pr", 78), ("pending", None),
                             ("pending", {**original["GOAL_CI"]["pending"], "started_mono": -100}),
                             ("deadline", self.now * 1000), ("monotonic_deadline", self.now),
                             ("last_tool", event["tool_use_id"]),
                             ("usage_observed_mono", self.now - policy["GOAL_CI_USAGE_SECONDS"] - 1),
                             ("goal_verified", False), ("goal_stopped", "paused")):
            with self.subTest(receipt_field=field), self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
                trial = {**original, "GOAL_CI": {**original["GOAL_CI"], field: value}}
                policy["save_state"](self.root, event, trial)
                interpret()
        for prepared in (False, True):
            with self.subTest(prepared=prepared), self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
                policy["save_state"](self.root, event, {**original, "ACTIVE": False, "PREPARED": prepared})
                interpret()
        policy["save_state"](self.root, event, original)
        self.dirty = True
        self.post(event)
        with self.assertRaisesRegex(entry["Refusal"], "ADMISSION_ACK_MISSING"):
            interpret()

    def test_goal_inactive_blocks_continuation_after_publication(self):
        self.publish()
        self.green()
        self.goal("get_goal", status="paused")
        self.assertEqual(self.ci()["reason"], "NATIVE_GOAL_BUDGET_EXHAUSTED_OR_INACTIVE")
        self.pre("apply_patch", {"command": PATCH}, accepted=False)
        self.command(f"git push origin {BRANCH}", accepted=False)
        self.assertEqual(self.ci()["repairs"], 0)

    def test_out_of_scope_post_green_patch_invalidates_handoff(self):
        self.publish()
        self.green()
        self.pre("apply_patch", {"command": PATCH.replace(TEST_PATH, "src/foreign.ts")}, accepted=False)
        self.assertEqual(self.ci()["reason"], "REPAIR_SCOPE_VIOLATION")
        self.pre("update_goal", {"status": "complete"}, accepted=False)
        self.assertTrue(self.state()["ACTIVE"])

    def test_missing_original_issuer_stops_without_writes(self):
        self.goal("create_goal")
        self.goal("get_goal")
        self.assertEqual(policy["goal_ci_disposition"](self.ci()), "EXTERNAL_AUTHORITY_OR_PM_DECISION")
        self.pre("apply_patch", {"command": PATCH}, accepted=False)
        self.pre("update_goal", {"status": "complete"}, accepted=False)
        self.goal("update_goal", status="blocked")
        self.assertEqual(self.hook("stop", last_assistant_message=BLOCKED)["decision"], "block")
        report = f"TASK_STATUS: BLOCKED\nLOOKUP_REQUIRED: {ISSUER_SOURCE}"
        self.assertTrue(self.hook("stop", last_assistant_message=report)["continue"])
        self.assertEqual(self.state()["GOAL_CI_STOP_DISPOSITION"], "EXTERNAL_AUTHORITY_OR_PM_DECISION")
        self.assertEqual(self.head, BASE)
        self.assertEqual(self.remote, BASE)
        self.assertEqual((self.root / TEST_PATH).read_text(), "old\n")

    def test_stale_or_foreign_events_cannot_move_receipt(self):
        self.publish()
        initial = copy.deepcopy(self.state())
        for alias in [{"turn_id": "next"}, {"session_id": "foreign"}]:
            identity = {**self.identity, **alias}
            self.pre("apply_patch", {"command": PATCH}, accepted=False, identity=identity)
            self.pre("get_goal", {}, accepted=False, identity=identity)
            self.assertEqual(self.hook("user_prompt", identity, prompt="PFM_TASK_ISSUE: 1001")["decision"], "block")
            self.assertEqual(self.hook("stop", identity, last_assistant_message=COMPLETE)["decision"], "block")
        self.assertEqual(self.state(), initial)
        self.assertEqual(self.hook("stop", last_assistant_message=BLOCKED)["decision"], "block")
        self.command("gh pr merge 77 --auto", accepted=False)
        self.command("gh issue close 1001", accepted=False)
        self.command(f"gh api --hostname github.com --method POST repos/{REPO}/pulls/77", accepted=False)
        self.command(f"gh api --hostname github.com --method GET repos/{REPO}/pulls/77 && gh pr merge 77", accepted=False)
        event, _ = self.command(f"gh api --hostname github.com --method GET repos/{REPO}/pulls/77")
        forged = {**event, "tool_use_id": "forged"}
        denial = self.hook("permission_request", **forged)
        self.assertEqual(denial["hookSpecificOutput"]["decision"]["behavior"], "deny")
        self.post(forged, json.dumps(self.pr()))
        self.assertEqual(self.ci()["reason"], "TOOL_RESULT_IDENTITY_CHANGED")

    def test_third_red_denies_fourth_push(self):
        self.publish()
        for index in range(3):
            self.red(message=f"AssertionError: defect {index}")
            self.repair(HEADS[index + 1])
        self.red(message="AssertionError: fourth distinct defect")
        self.assertEqual(self.ci()["reason"], "REPAIR_ATTEMPTS_EXHAUSTED")
        self.command(f"git push origin {BRANCH}", accepted=False)

    def test_two_unchanged_recurrences_block_early(self):
        self.publish()
        for index in range(2):
            self.red()
            self.repair(HEADS[index + 1])
        self.red()
        self.assertEqual(self.ci()["reason"], "UNCHANGED_FAILURE_REPEATED_TWICE")
        self.assertEqual(self.ci()["repairs"], 2)

    def test_pending_and_missing_review_never_green(self):
        self.publish()
        self.subject(None)
        self.assertEqual(self.ci()["poll_reason"], "CI_PENDING")
        self.command(f"gh api --hostname github.com --method GET 'repos/{REPO}/pulls/77/reviews?per_page=100'", accepted=False)
        self.command(f"git push origin {BRANCH}", accepted=False)
        self.assertEqual(self.ci()["repairs"], 0)
        self.command(f"gh api --hostname github.com --method GET repos/{REPO}/pulls/77", accepted=False)
        wait, _ = self.command("sleep 30")
        self.now += 30
        self.post(wait)
        self.assertEqual(self.ci()["waits"], 1)
        self.now += 90
        self.goal("get_goal")
        self.subject("success")
        self.read(self.jobs(()))
        self.read(self.plan())
        self.prepare_review()
        self.read([self.review("PENDING"), self.review(commit="b" * 40),
                   self.review(user={"login": policy["GOAL_CI_BOT"], "type": "User"})])
        self.assertEqual(self.ci()["poll_reason"], "REVIEW_UNAVAILABLE")
        self.pre("update_goal", {"status": "complete"}, accepted=False)
        self.now += policy["GOAL_CI_SECONDS"]
        self.assertTrue(self.hook("stop", last_assistant_message=BLOCKED)["continue"])

    def test_managed_pr_reaction_cannot_complete_green_ci(self):
        self.publish()
        pr = self.pr()
        pr["reactions"] = {"total_count": 1, "+1": 1}
        self.read(pr)
        self.read({"id": 12, "state": "active", "path": ".github/workflows/test.yml", "name": "test-and-deploy"})
        self.read(self.run_inventory("success"))
        self.read({"sha": self.integration(), "parents": [{"sha": BASE}, {"sha": self.remote}]})
        self.read(self.jobs(()))
        self.read(self.plan())
        self.prepare_review()

        # GitHub's issue-reaction record can name the genuine managed bot,
        # but carries no review ID or commit even when posted recently.
        reaction = {"id": 903, "user": BOT, "content": "+1", "created_at": clock(45)}
        ci = self.ci()
        for unbound in (reaction, {**reaction, "created_at": clock(5)},
                        {**reaction, "user": {**BOT, "id": 999}}):
            self.assertEqual(policy["goal_ci_reviews"](ci, [unbound]), {})
        self.command(f"gh api --hostname github.com --method GET repos/{REPO}/issues/77/reactions", accepted=False)
        self.read([])
        self.assertEqual(self.ci()["poll_reason"], "REVIEW_UNAVAILABLE")
        self.assertEqual(self.hook("stop", last_assistant_message=COMPLETE)["decision"], "block")

        self.now += policy["GOAL_CI_SECONDS"]
        self.pre("get_goal", {}, accepted=False)
        self.assertEqual(self.ci()["reason"], "REVIEW_UNAVAILABLE")
        self.assertEqual(self.ci()["history"], [])
        self.assertEqual(self.ci()["repairs"], 0)
        self.goal("update_goal", status="blocked")
        self.assertTrue(self.hook("stop", last_assistant_message=BLOCKED)["continue"])
        self.assertFalse(self.state()["ACTIVE"])

    def test_review_page_limit_and_head_move_fail_closed(self):
        self.publish()
        self.subject("success")
        self.read(self.jobs(()))
        self.read(self.plan())
        self.prepare_review()
        ci = self.ci()
        reviews = [self.review(), *[{**self.review(commit=BASE), "id": 10_000 + index} for index in range(99)]]
        with self.assertRaisesRegex(ValueError, "REVIEW_INVENTORY_PARTIAL"):
            policy["goal_ci_reviews"](ci, reviews)
        self.read([self.review()])
        comments = [{**self.finding(), "id": 10_000 + index} for index in range(100)]
        with self.assertRaisesRegex(ValueError, "REVIEW_INVENTORY_PARTIAL"):
            policy["goal_ci_comments"](self.ci(), comments, [TEST_PATH])
        self.read([])
        moved = self.pr()
        moved["head"]["sha"] = HEADS[1]
        self.read(moved)
        self.assertEqual(self.ci()["reason"], "PR_HEAD_BASE_OR_INTEGRATION_CHANGED")
        self.assertFalse(policy["goal_ci_terminal_green"](self.ci()))

    def test_managed_review_read_timeout_is_terminal(self):
        self.publish()
        self.subject("success")
        self.read(self.jobs(()))
        self.read(self.plan())
        self.prepare_review()
        event, _ = self.command(policy["goal_ci_read_command"](self.ci(), BRANCH))
        self.post(event, {"exit_code": 124, "stdout": ""})
        self.assertEqual(self.ci()["phase"], "TERMINAL")
        self.assertEqual(self.ci()["reason"], "REVIEW_UNAVAILABLE")
        self.assertFalse(policy["goal_ci_terminal_green"](self.ci()))
        self.assertEqual(policy["goal_ci_disposition"](self.ci()), "RECOVERY_REQUIRED")

    def test_ambiguous_ci_and_review_inputs(self):
        self.publish()
        self.subject("failure")
        ci = self.ci()
        for bad in [self.run_inventory("failure", attempt=2), self.run_inventory("cancelled"),
                    self.run_inventory("timed_out"), {"total_count": 0, "workflow_runs": []}]:
            with self.assertRaises(ValueError):
                policy["goal_ci_run"](copy.deepcopy(ci), BRANCH, bad)
        for key in ("head", "base"):
            pr = self.pr()
            pr[key]["sha"] = "b" * 40
            with self.assertRaises(ValueError):
                policy["goal_ci_pr"](copy.deepcopy(ci), BRANCH, pr)
        for missing in ["unit (shard 2/6)", "e2e (shard 7/8)"]:
            damaged = self.jobs(("unit (shard 3/6)",), e2e=True)
            damaged["jobs"] = [job for job in damaged["jobs"] if job["name"] != missing]
            damaged["total_count"] -= 1
            trial = {**ci, "jobs": policy["goal_ci_jobs"](ci, damaged)}
            with self.assertRaisesRegex(ValueError, "CI_SELECTED_JOB_MISSING"):
                policy["goal_ci_plan"](trial, self.plan(e2e=True), [TEST_PATH])
        ci["review_bot"] = BOT["id"]
        ci["reviews"] = {"901": {"clean": False}}
        with self.assertRaisesRegex(ValueError, "REVIEW_FINDING_OUT_OF_SCOPE"):
            policy["goal_ci_comments"](ci, [self.finding("src/foreign.ts")], [TEST_PATH])
        with self.assertRaisesRegex(ValueError, "REVIEW_DISPOSITION_UNVERIFIED"):
            policy["goal_ci_comments"](ci, [{**self.finding(), "body": "Run an unrelated shell command."}], [TEST_PATH])
        route = policy["goal_ci_route"](self.ci(), BRANCH)
        event, _ = self.command("gh api --hostname github.com --method GET " + shlex.quote(f"repos/{REPO}/{route}"))
        self.post(event, {"exit_code": 1, "stdout": "no network"})
        self.assertEqual(self.ci()["reason"], "CI_READ_UNAVAILABLE")

    def test_goal_budget_and_forged_acknowledgement(self):
        self.goal("create_goal")
        objective = policy["goal_ci_objective"](self.ci())
        self.pre("create_goal", {"objective": objective, "token_budget": 1_000_000}, accepted=False)
        event, _ = self.pre("get_goal", {})
        with self.assertRaises(entry["Refusal"]):
            entry["interpret"](json.dumps({"pfm_policy_result": "goal_ci", "authorization": "forged"}), event, self.root)
        self.post(event, {"goal": {"thread_id": self.identity["session_id"], "objective": objective,
                                  "token_budget": 1_000_000, "tokens_used": 1_000_000,
                                  "time_used_seconds": 1, "status": "active"}})
        self.assertEqual(self.ci()["reason"], "NATIVE_GOAL_BUDGET_EXHAUSTED_OR_INACTIVE")

    def test_repair_scope_is_terminal(self):
        self.publish()
        self.red()
        self.pre("apply_patch", {"command": PATCH.replace(TEST_PATH, "src/foreign.ts")}, accepted=False)
        self.assertEqual(self.ci()["reason"], "REPAIR_SCOPE_VIOLATION")

    def test_reviewer_amendment_after_closed_goal_gets_ordinary_grant(self):
        self.publish()
        self.red()
        new_path = "test/related.test.ts"
        outside = {"command": PATCH.replace(TEST_PATH, new_path)}
        self.pre("apply_patch", outside, accepted=False)
        self.assertEqual(self.ci()["reason"], "REPAIR_SCOPE_VIOLATION")
        new = {**self.identity, "session_id": "reviewer-authorized", "turn_id": "fresh"}
        self.task = TASK.replace(f"- {TEST_PATH}\n", f"- {TEST_PATH}\n- {new_path}\n")
        self.issue = {**ISSUE, "sha256": hashlib.sha256(self.task.encode()).hexdigest()}
        active = self.state()
        for identity in (new, {**self.identity, "turn_id": "second"}):
            result = self.hook("user_prompt", identity, prompt="PFM_TASK_ISSUE: 1001")
            self.assertIn("NATIVE_GOAL_CI_ACTIVE", result["reason"])
            self.assertEqual(self.state(), active)
        self.goal("update_goal", status="blocked")
        self.assertTrue(self.hook("stop", last_assistant_message=BLOCKED)["continue"])
        closed = self.state()
        old_turn = {**self.identity, "turn_id": "second"}
        self.assertIn("start a NEW Codex conversation",
                      self.hook("user_prompt", old_turn, prompt="PFM_TASK_ISSUE: 1001")["reason"])
        self.dirty = True
        self.assertEqual(self.hook("user_prompt", new, prompt="PFM_TASK_ISSUE: 1001")["reason"],
                         "NATIVE_GOAL_CI_SCOPE_HANDOFF_REQUIRES_PUBLISHED_CHECKPOINT")
        self.dirty = False
        self.remote = HEADS[1]
        self.assertIn("synchronized with the live origin branch",
                      self.hook("user_prompt", new, prompt="PFM_TASK_ISSUE: 1001")["reason"])
        self.assertEqual(self.state(), closed)
        self.remote = self.head
        accepted = self.hook("user_prompt", new, prompt="PFM_TASK_ISSUE: 1001")
        self.assertIn("ordinary one-publication Stop", accepted["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.state(), closed)
        prepared = policy["load_state"](self.root, new)
        self.assertTrue(prepared["PREPARED"])
        self.assertEqual(prepared["TASK_IDENTITY"], closed["TASK_IDENTITY"])
        self.assertNotEqual(prepared["AUTHORIZATION_ID"], closed["AUTHORIZATION_ID"])
        self.assertEqual(prepared["TASK_ISSUE"], self.issue)
        self.assertNotIn("GOAL_CI", prepared)
        self.pre("apply_patch", outside, accepted=False)
        self.pre("apply_patch", outside, identity=new)
        self.pre("Bash", {"command": f"gh api --hostname github.com --method GET repos/{REPO}/pulls/77"},
                 accepted=False, identity=new)

    def test_initial_green_costs_zero_repairs(self):
        self.publish()
        self.green()
        self.assertEqual(self.ci()["repairs"], 0)
        self.goal("update_goal", status="complete")
        self.assertTrue(self.hook("stop", last_assistant_message=COMPLETE)["continue"])

    def test_receipt_hash_mismatch_never_admits_a_tool(self):
        self.start_goal()
        pointer = self.root / ".codex/runtime/latest-task.json"
        data = json.loads(pointer.read_text())
        pointer.write_text(json.dumps({**data, "sha256": "0" * 64}))
        self.pre("apply_patch", {"command": PATCH}, accepted=False)
        self.pre("get_goal", {}, accepted=False)
        self.assertEqual(json.loads(pointer.read_text())["sha256"], "0" * 64)

    def test_remote_drift_before_repair_push_consumes_no_attempt(self):
        self.publish()
        self.red()
        patch, _ = self.pre("apply_patch", {"command": PATCH})
        self.post(patch)
        self.put_commit(HEADS[1])
        self.confirm("failure")
        self.read(self.unit_inventory())
        self.remote_error = "live branch moved"
        self.command(f"git push origin {BRANCH}", accepted=False)
        self.assertEqual(self.ci()["repairs"], 0)

    def test_source_change_before_repair_blocks_mutation(self):
        self.publish()
        self.red()
        self.source_error = "issue hash changed"
        self.pre("apply_patch", {"command": PATCH}, accepted=False)
        self.assertEqual(self.ci()["reason"], "TASK_SOURCE_CHANGED_BEFORE_REPAIR")

    def test_unmarked_keeps_the_v3_context(self):
        self.assertNotIn("GOAL_CI", self.state())
        self.pre("apply_patch", {"command": PATCH})
        self.assertTrue(self.state()["ACTIVE"])

    def test_first_stop_and_foreign_stop_retain_the_same_writer(self):
        self.publish()
        initial = copy.deepcopy(self.state())
        for identity in (self.identity, {**self.identity, "turn_id": "foreign-turn"}):
            result = self.hook("stop", identity, last_assistant_message="")
            self.assertEqual(result["decision"], "block")
            self.assertEqual(self.state(), initial)
        result = self.hook("stop", last_assistant_message=BLOCKED, stop_hook_active=True)
        self.assertFalse(result["continue"])
        self.assertEqual(self.state(), initial)

    def test_unit_archive_negatives(self):
        self.publish()
        self.subject("failure")
        decoder = runpy.run_path(str(Path(policy_file).resolve().parents[2] / policy["GOAL_CI_DIAGNOSTICS"]))
        valid = self.unit_documents(3, "AssertionError: expected 2 to equal 1")
        symlink = zipfile.ZipInfo("progress.jsonl")
        symlink.create_system = 3
        symlink.external_attr = 0o120777 << 16
        for label, change, extra in (
            ("run", ("execution.json", "runId", "9898"), None),
            ("attempt", ("execution.json", "runAttempt", "2"), None),
            ("checkout", ("execution.json", "sha", BASE), None),
            ("shard", ("execution.json", "shard", {"index": 4, "count": 6}), None),
            ("zero", ("report.json", "numFailedTests", 0), None),
            ("missing assertion", ("report.json", "numFailedTests", 2), None),
            ("wrong source", ("report.json", "testResults", [{"name": "/other/report"}]), None),
            ("duplicate assignment", ("assignment.json", "shards", [[{"id": "test/fixture3.test.ts"}]] * 6), None),
            ("zip slip", None, ("../report.json", "bad")),
            ("symlink", None, (symlink, "/etc/passwd")),
        ):
            with self.subTest(label=label):
                data = copy.deepcopy(valid)
                if change:
                    member, field, value = change
                    data[member][field] = value
                raw = self.unit_zip(data, extra)
                row = self.unit_row(3, raw)
                artifact = {"size": len(raw), "digest": row["digest"]}
                with self.assertRaises(ValueError):
                    decoder["inspect_unit_zip"](raw, artifact, self.integration(), self.ci()["run"], 3)
        oversized = copy.deepcopy(valid)
        oversized["report.json"]["ignored_value"] = "a" * (8 * 1024 * 1024)
        for raw in (self.unit_zip(valid)[:-24], self.unit_zip(oversized)):
            with self.assertRaises(ValueError):
                decoder["inspect_unit_zip"](raw, {"size": len(raw), "digest": self.unit_row(3, raw)["digest"]},
                                            self.integration(), self.ci()["run"], 3)
        raw = self.unit_zip(valid)
        with self.assertRaisesRegex(ValueError, "CI_UNIT_ZIP_DIGEST_MISMATCH"):
            decoder["inspect_unit_zip"](raw, {"size": len(raw), "digest": "sha256:" + "0" * 64},
                                        self.integration(), self.ci()["run"], 3)

    def test_artifact_pin_rejects_missing_forged_and_revoked_evidence(self):
        self.publish()
        self.subject("failure")
        self.read(self.jobs(("unit (shard 3/6)",)))
        self.read(self.plan())
        raw = self.unit_zip(self.unit_documents(3, "AssertionError: red"))
        row = self.unit_row(3, raw)
        self.read(self.unit_log(3, row["id"], len(raw)))
        ci = self.ci()
        for rows in ([], [row, row], [{**row, "expired": True}], [{**row, "id": row["id"] + 1}],
                     [{**row, "expires_at": "1970-01-01T00:00:00Z"}],
                     [{**row, "workflow_run": {**row["workflow_run"], "id": 9999}}],
                     [{**row, "workflow_run": {**row["workflow_run"], "head_sha": BASE}}]):
            with self.assertRaises(ValueError):
                policy["goal_ci_artifact"](ci, rows, ci["unit_upload"])
        self.unit_rows = [row]
        self.read(self.unit_inventory())
        command = policy["goal_ci_read_command"](self.ci(), BRANCH)
        self.command(command + " && gh pr merge 77", accepted=False)
        self.command(command.replace("artifact.zip", "other.zip"), accepted=False)
        self.read(raw)
        self.prepare_review()
        self.read([])
        self.confirm("failure")
        patch, _ = self.pre("apply_patch", {"command": PATCH})
        self.post(patch)
        self.put_commit(HEADS[1])
        self.confirm("failure")
        self.unit_rows = []
        self.read(self.unit_inventory())
        self.assertEqual(self.ci()["reason"], "CI_UNIT_ARTIFACT_MISSING_OR_AMBIGUOUS")
        self.assertEqual(self.ci()["repairs"], 0)

    def test_cross_shard_assignment_drift_blocks_before_any_repair(self):
        self.publish()
        self.subject("failure")
        self.read(self.jobs(("unit (shard 3/6)", "unit (shard 4/6)")))
        self.read(self.plan())
        self.read_unit(3, self.unit_zip(self.unit_documents(3, "AssertionError: red")))
        later = self.unit_documents(4, "AssertionError: other")
        shards = later["assignment.json"]["shards"]
        shards[0], shards[1] = shards[1], shards[0]
        self.read_unit(4, self.unit_zip(later))
        self.assertEqual(self.ci()["reason"], "CI_UNIT_CROSS_SHARD_ASSIGNMENT_CHANGED")

    def test_review_identity_and_disposition_are_head_bound(self):
        self.publish()
        self.subject("success")
        self.read(self.jobs(()))
        self.read(self.plan())
        self.prepare_review()
        ci = self.ci()
        self.assertEqual(policy["goal_ci_reviews"](ci, [self.review(user={**BOT, "id": 999})]), {})
        self.assertEqual(policy["goal_ci_reviews"](ci, [self.review(commit=BASE)]), {})
        phrase = {**self.review("COMMENTED"), "body": "Codex did not find any issues"}
        ci["reviews"] = policy["goal_ci_reviews"](ci, [phrase])
        with self.assertRaisesRegex(ValueError, "REVIEW_UNAVAILABLE"):
            policy["goal_ci_comments"](ci, [], [TEST_PATH])
        with self.assertRaisesRegex(ValueError, "REVIEW_FINDING_UNVERIFIED"):
            policy["goal_ci_comments"](ci, [self.finding(), self.finding()], [TEST_PATH])

    def test_host_result_envelopes_fail_closed(self):
        decode = policy["goal_ci_result"]
        header = "Chunk ID: 123\nWall time: 0.1 seconds\n"
        self.assertEqual(decode(header + "Process exited with code 0\nOutput:\n{}"), "{}")
        self.assertEqual(decode({"content": [{"type": "text", "text": "{}"}], "isError": False}), "{}")
        for result in (
            header + "Process exited with code 1\nOutput:\n{}",
            header + "Process running with session ID 8080\nOutput:\n{}",
            {"exit_code": 1, "stdout": "{}"},
            {"exit_code": 0, "stdout": "{}", "text": "ambiguous"},
            {"result": {"goal": {"status": "active"}, "isError": True}},
        ):
            with self.subTest(result=result), self.assertRaises(ValueError):
                decode(result)


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0], *cases])
