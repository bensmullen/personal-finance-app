#!/usr/bin/env python3
import fnmatch
import fcntl
import hashlib
import itertools
import json
import os
import re
import secrets
import selectors
import shlex
import shutil
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path

APPROVED_REPOSITORY = "bensmullen/personal-finance-app"
APPROVED_BRANCH_PREFIXES = ("codex/", "agent/")
CONTROL_PATHS = (
    "AGENTS.md", ".codex/", ".agents/", ".github/workflows/", "tools/codex/", "tools/ci/",
    "docs/development/handoff-authoring-policy.md", "docs/development/verification-policy.md",
    "docs/development/agent-", "docs/development/goal-framework/",
    "docs/development/milestone-issue-", "tools/roadmap/",
    "test/goalFramework", "test/fixtures/goalFramework/",
    "test/nativeCiContinuation.test.ts", "test/nativeCiPilot.test.ts", "test/fixtures/nativeCiContinuation/",
    "test/nativeGoalCiLoop.test.ts", "test/fixtures/nativeGoalCiLoop/",
    "docs/development/native-goal-ci-loop.md",
    "test/goalIssueMetadata.test.ts", "test/milestoneIssueRegister.test.ts",
)
TASK_MARKERS = ("PFM_TASK_V3", "PFM_TASK_V2")
TASK_ATTACHMENT_NAMES = {"pasted-text.txt", "writing-block.md"}
TASK_ATTACHMENT_MAX_BYTES = 256 * 1024
TASK_ISSUE_MAX_BYTES = 256 * 1024
ISSUE_RESPONSE_MAX_BYTES = 2 * 1024 * 1024
ADMISSION_DEADLINE = None
ADMISSION_ENTRY_ROOT = None
HOST_GIT_EXECUTABLE = None
GIT_STREAM_MAX_BYTES = 4 * 1024 * 1024
STATE_MAX_BYTES = 1024 * 1024
GIT_INJECTED_ENV = {
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_REPLACE_REF_BASE",
    "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF",
}
REQUIRED_SCALARS = ("TASK_KIND", "TARGET_BRANCH", "DEPENDENCY_POLICY")
REQUIRED_SECTIONS = ("ALLOWED_PATHS", "OBJECTIVE", "ACCEPTANCE")
NATIVE_GOAL_CI_MARKER = "NATIVE_GOAL_CI_REPAIR: native-goal-ci/v1"
NATIVE_CI_MODE = "native-ci-repair-v1"
NATIVE_CI_COMMAND = "node tools/codex/native-ci-continuation.mjs"
NATIVE_CI_TOKENS = 60000
NATIVE_CI_SECONDS = 90 * 60
NATIVE_CI_MAX_PROBES = 120
NATIVE_CI_MAX_REPAIRS = 5
NATIVE_CI_USAGE_SECONDS = 120
NATIVE_CI_PROBE_SECONDS = 25
NATIVE_CI_GATES = {
    "spec": ["spec"], "architecture": ["architecture"], "tooling": ["codex-tooling"],
    "typecheck": ["typecheck"], "build": ["build"], "feasibility": ["forecast-feasibility"],
    "unit": [f"unit (shard {i}/6)" for i in range(1, 7)],
    "e2e": [f"e2e (shard {i}/8)" for i in range(1, 9)],
}


class GitOutputLimitError(ValueError):
    pass


def emit(value):
    if ADMISSION_ENTRY_ROOT is not None and value == {}:
        value = {"pfm_policy_result": "pass"}
    sys.stdout.write(json.dumps(value, separators=(",", ":")))


def run_git(args, cwd, bounded=False):
    command = [HOST_GIT_EXECUTABLE or "git", *args]
    if ADMISSION_DEADLINE is None and not bounded:
        result = subprocess.run(command, cwd=cwd, capture_output=True)
        return subprocess.CompletedProcess(command, result.returncode,
                                           result.stdout.decode("utf-8", errors="surrogateescape"),
                                           result.stderr.decode("utf-8", errors="surrogateescape"))
    deadline = ADMISSION_DEADLINE if ADMISSION_DEADLINE is not None else time.monotonic() + 8

    def remaining():
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("Git observation deadline expired")
        return seconds

    remaining()
    # Remain in the entry's owned group, including Git's transport children.
    # Bound both pipes even when one is continuously ready.
    with subprocess.Popen(command, cwd=cwd, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child, selectors.DefaultSelector() as poll:
        output = {child.stdout: bytearray(), child.stderr: bytearray()}
        try:
            for pipe in output:
                poll.register(pipe, selectors.EVENT_READ)
            while poll.get_map():
                for key, _ in poll.select(remaining()):
                    data = output[key.fileobj]
                    chunk = os.read(key.fd, min(65536, GIT_STREAM_MAX_BYTES + 1 - len(data)))
                    if not chunk:
                        poll.unregister(key.fileobj)
                    data.extend(chunk)
                    if len(data) > GIT_STREAM_MAX_BYTES:
                        raise GitOutputLimitError("Git output exceeded the policy limit")
            code = child.wait(timeout=remaining())
        except BaseException:
            # The outer supervisor owns group cleanup if this child or one of
            # its descendants does not drain before the same deadline.
            child.kill()
            raise
        stdout, stderr = (data.decode("utf-8", errors="surrogateescape") for data in output.values())
        return subprocess.CompletedProcess(command, code, stdout, stderr)


def admission_remaining():
    if ADMISSION_DEADLINE is None:
        return 8
    remaining = ADMISSION_DEADLINE - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Writer admission deadline expired")
    return remaining


def git_value(args, cwd):
    result = run_git(args, cwd)
    return result.stdout.strip() if result.returncode == 0 else ""


def repo_root(cwd):
    value = git_value(["rev-parse", "--show-toplevel"], cwd)
    return Path(value) if value else None


def current_branch(root):
    override = os.environ.get("PFM_POLICY_TEST_BRANCH")
    if override is not None:
        return override
    return git_value(["symbolic-ref", "--quiet", "--short", "HEAD"], root)


def origin_url(root):
    return os.environ.get("PFM_POLICY_TEST_ORIGIN") or git_value(["remote", "get-url", "origin"], root)


def is_linked_worktree(root):
    git_dir = git_value(["rev-parse", "--git-dir"], root)
    common_dir = git_value(["rev-parse", "--git-common-dir"], root)
    if not git_dir or not common_dir:
        return False

    def absolute(value):
        path = Path(value)
        return path.resolve() if path.is_absolute() else (root / path).resolve()

    return absolute(git_dir) != absolute(common_dir)


def state_path(root, payload):
    sid = str(payload.get("session_id") or "session")
    tid = str(payload.get("turn_id") or "turn")
    if not all(re.fullmatch(r"[A-Za-z0-9_.-]+", item) for item in (sid, tid)):
        raise ValueError("Invalid hook session or turn identity")
    return runtime_directory(root) / f"{sid}-{tid}.json"


def task_receipt(task_prompt, metadata, values, paths, root, head, session, turn):
    state = {
        **values,
        "ALLOWED_PATHS": paths,
        "BASE_HEAD": head,
        "OBJECTIVE": section(task_prompt, "OBJECTIVE"),
        "ACCEPTANCE": section(task_prompt, "ACCEPTANCE"),
        "WORKTREE": str(root.resolve()),
        "ACTIVE": False,
        "PREPARED": True,
        "TASK_IDENTITY": task_identity(task_prompt, metadata),
        "AUTHORIZATION_ID": os.urandom(16).hex(),
        "SESSION_ID": session,
        "TURN_ID": turn,
    }
    for key, field in (("attachment", "TASK_ATTACHMENT"), ("issue", "TASK_ISSUE")):
        if metadata and metadata.get(key) is not None:
            state[field] = metadata[key]
    return state


def runtime_directory(root):
    directory = root / ".codex" / "runtime"
    for part in (directory.parent, directory):
        part.mkdir(exist_ok=True)
        if part.is_symlink() or not part.is_dir():
            raise ValueError("Unsafe runtime receipt directory")
    return directory


def bounded_regular_bytes(path, limit):
    admission_remaining()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError("Unsafe file type or size")
        data = file.read(limit + 1)
        if len(data) != info.st_size:
            raise ValueError("File changed during bounded read")
    admission_remaining()
    return data


def load_state(root, payload):
    path = state_path(root, payload)
    if not path.exists():
        return None
    try:
        return json.loads(bounded_regular_bytes(path, STATE_MAX_BYTES))
    except Exception:
        return None


def save_state(root, payload, state, durable=False):
    admission_remaining()
    path = state_path(root, payload)
    data = json.dumps(state, indent=2) + "\n"
    temporary = path.with_suffix(".tmp")
    write_receipt_file(temporary, path, data, durable)
    admission_remaining()
    latest = path.parent / "latest-task.json"
    temporary = latest.with_suffix(".tmp")
    write_receipt_file(temporary, latest, json.dumps({
        "path": path.name, "sha256": hashlib.sha256(data.encode()).hexdigest(),
    }), durable)


def write_receipt_file(temporary, destination, data, durable):
    admission_remaining()
    with temporary.open("x", encoding="utf-8") as output:
        output.write(data)
        if durable:
            output.flush()
            os.fsync(output.fileno())
    admission_remaining()
    temporary.replace(destination)
    if durable:
        directory = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    admission_remaining()


def prior_state(root, include_closed=False):
    # A single durable receipt avoids guessing among sessions or tied mtimes.
    directory = root / ".codex" / "runtime"
    try:
        pointer = directory / "latest-task.json"
        if pointer.is_symlink():
            return None
        if directory.is_symlink() or directory.parent.is_symlink():
            return None
        receipt = json.loads(bounded_regular_bytes(pointer, 2048))
        name = receipt["path"]
        if Path(name).name != name or name == "latest-task.json" or (directory / name).is_symlink():
            return None
        data = bounded_regular_bytes(directory / name, STATE_MAX_BYTES)
        if hashlib.sha256(data).hexdigest() != receipt["sha256"]:
            return None
        state = json.loads(data)
        if (state.get("WORKTREE") != str(root.resolve()) or
                type(state.get("ACTIVE")) is not bool or
                type(state.get("PREPARED", False)) is not bool or
                not isinstance(state.get("AUTHORIZATION_ID"), str) or
                not isinstance(state.get("SESSION_ID"), str) or
                (state.get("ACTIVE") and state.get("PREPARED")) or
                (not include_closed and not state.get("ACTIVE"))):
            return None
        return state
    except Exception:
        return None


def current_grant(root, payload, state):
    return (state == prior_state(root, include_closed=True) and
            state.get("SESSION_ID") == str(payload.get("session_id") or "session") and
            state.get("TURN_ID", str(payload.get("turn_id") or "turn")) ==
            str(payload.get("turn_id") or "turn") and
            (state.get("ACTIVE") or state.get("PREPARED")))


def acknowledge_receipt(root, identity, state, active=False):
    return (prior_state(root, include_closed=True) == state and load_state(root, identity) == state and
            (not active or current_grant(root, identity, state)))


def receipt_diagnostic(root, state=None):
    owner = prior_state(root, include_closed=True)
    return ("STATE_RECOVERY_REQUIRED: active task receipt was superseded or became ambiguous; "
            f"worktree={root} branch={current_branch(root) or 'DETACHED'} "
            f"session={(state or {}).get('SESSION_ID', 'unknown')} "
            f"receipt_session={(owner or {}).get('SESSION_ID', 'unknown')} "
            f"receipt_active={(owner or {}).get('ACTIVE', 'unknown')}. "
            "Read-only diagnosis: inspect .codex/runtime/latest-task.json and its hash-bound state, "
            "git status --porcelain=v1, git rev-parse HEAD and git rev-parse '@{u}'. "
            "Do not delete/rewrite receipts or infer divergence. Stop the owning writer first; "
            "for ambiguous ownership use a fresh operator-bootstrap worktree and authorized task "
            "only after preserving and proving clean/synchronized Git state. "
            "If the old computer/session crashed, use the operator-only "
            "tools/codex/recover-interrupted-task.sh from the canonical checkout "
            "with a pinned clean checkpoint and a separately authorized recovery branch; "
            "never run it inside an active Codex turn.")


def preflight_patch(root, paths):
    digest = hashlib.sha256()
    for name in paths:
        digest.update(name.encode())
        path = root / name
        digest.update(path.read_bytes() if path.is_file() else b"<deleted>")
    return digest.hexdigest()


def limited_preflight(command, root, payload, state):
    # Exact one-command transport: direct Node for normal PATHs, or an
    # audited Python launcher when Codex's non-login shell hides installed Node.
    # Neither path permits shell chaining, arbitrary flags or installations.
    match = re.fullmatch(
        r"(?:node tools/codex/limited-local-verification\.mjs|"
        r"python3 tools/codex/limited-local-verification-launcher\.py)"
        r"(?: (test/[A-Za-z0-9_/-]+\.test\.ts))?", command)
    if not match:
        return ("Only the exact bounded preflight command is permitted: "
                "python3 tools/codex/limited-local-verification-launcher.py "
                "[directly affected test/name.test.ts]")
    if command.startswith("node ") and not shutil.which("node"):
        return ("Codex PATH does not expose node; use the audited "
                "python3 tools/codex/limited-local-verification-launcher.py "
                "command instead (no test attempt reserved)")
    # A worktree diff can refresh fsmonitor despite --no-optional-locks.
    # Check configuration and the complete index before enumerating changes.
    error = git_publication_config_error(root, inspection_only=True) or git_operation_error(root)
    if error:
        return error
    try:
        _, index = index_inventory(root)
    except ValueError as error:
        return str(error)
    head = git_value(["rev-parse", "--verify", "HEAD"], root)
    base = state["BASE_HEAD"]
    if (not re.fullmatch(r"[0-9a-f]{40}", base) or not head or
            run_git(["merge-base", "--is-ancestor", base, head], root).returncode):
        return "Bounded verifier cannot establish task BASE_HEAD ancestry"
    # A task branch may legitimately retain its already-merged verifier after
    # main advances, or receive an operator-reviewed framework-only update.
    # Trust ONLY one complete helper/reporter pair from either the unique
    # branch/main ancestor or the current merged main tip, never arbitrary
    # local tool edits or a mixture of versions from different commits.
    baseline = run_git(["merge-base", "--all", "HEAD", "refs/remotes/origin/main"], root)
    ancestors = baseline.stdout.splitlines() if baseline.returncode == 0 else []
    tip = run_git(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], root)
    main_tip = tip.stdout.strip() if tip.returncode == 0 else ""
    if (len(ancestors) != 1 or not re.fullmatch(r"[0-9a-f]{40}", ancestors[0]) or
            not re.fullmatch(r"[0-9a-f]{40}", main_tip)):
        return ("Bounded verifier cannot establish one trusted origin/main "
                "ancestor/tip; operator bootstrap/fetch and branch diagnosis required")
    helper_paths = ("tools/codex/limited-local-verification.mjs",
                    "tools/codex/local-preflight-progress-reporter.mjs",
                    "tools/codex/limited-local-verification-launcher.py")
    local_tools = []
    for helper in helper_paths:
        local = root / helper
        if not local.is_file() or local.is_symlink():
            return ("Bounded helper/reporter is missing or unsafe in this "
                    "worktree; operator-owned merged framework synchronization required")
        local_tools.append(local.read_text())
    trusted_versions = tuple(dict.fromkeys((ancestors[0], main_tip)))
    def matches_merged_pair(commit):
        for helper, contents in zip(helper_paths, local_tools):
            trusted = run_git(["show", f"{commit}:{helper}"], root)
            if trusted.returncode or trusted.stdout != contents:
                return False
        return True
    if not any(matches_merged_pair(commit) for commit in trusted_versions):
        return ("Bounded helper/reporter pair is not one complete trusted "
                "origin/main version; operator-owned reviewed framework "
                "synchronization required, never bypass hooks")
    report_schema = 2 if "schema: 2, authorization:" in local_tools[0] else 1
    test = match.group(1)
    if test:
        test_path = root / test
        if not test_path.is_file() or test_path.is_symlink() or ".." in Path(test).parts:
            return "Named test must be an existing regular test file"
        if run_git(["ls-files", "--error-unmatch", test], root).returncode:
            return "Named test must be tracked"
    changed = changed_paths(root, base)
    for path in changed:
        if not scoped_git_paths([path], root, state, observed=True):
            return f"Bounded verifier requires safe, authorized changed paths: {path}"
    if test:
        imports = re.findall(r"from\s+[\"'](\.[^\"']+)[\"']", test_path.read_text())
        # Python 3.8 lacks Path.is_relative_to and str.removesuffix.
        # Resolve before relative_to so symlinks cannot authorize out-of-tree sources.
        affected = set()
        trusted_root = root.resolve()
        for item in imports:
            try:
                relative = str((test_path.parent / item).resolve().relative_to(trusted_root))
            except ValueError:
                continue
            affected.add((relative[:-3] if relative.endswith('.js') else relative) + '.ts')
        if test not in changed and not affected.intersection(changed):
            return "Named test must itself change or directly import a changed source"
        if not re.search(r"\b(it|test)\s*\(", test_path.read_text()):
            return "Named test has no verified test declarations"
    used = state.get("PREFLIGHT", {})
    fingerprint = preflight_patch(root, changed)
    if used:
        previous = used.get("result")
        if previous is None:
            # Backwards compatibility: previously protected receipt from an old turn.
            try:
                previous = json.loads((root / ".codex/logs" /
                    f"preflight-{state['AUTHORIZATION_ID']}.json").read_text())
            except (OSError, ValueError):
                previous = {"status": "INCOMPLETE"}
        if (used.get("count", 0) >= 2 or not preflight_retry_eligible(used, previous) or
                previous.get("patch", used.get("patch")) != used.get("patch") or
                fingerprint == used.get("patch") or test != used.get("test")):
            return ("Only a corrected, observed FAIL permits one local retry. "
                    "TIMEOUT, SKIP, INCOMPLETE, PASS and missing results never rerun locally")
    error = git_publication_config_error(root, inspection_only=True) or git_operation_error(root)
    if error:
        return error
    try:
        _, current_index = index_inventory(root)
    except ValueError as error:
        return str(error)
    if current_branch(root) != state["TARGET_BRANCH"]:
        return "TASK_BRANCH_DRIFT: current branch no longer matches the authorized task branch."
    if (current_index != index or head != git_value(["rev-parse", "--verify", "HEAD"], root) or
            repo_root(root) != root):
        return "Bounded verifier worktree, HEAD or index changed during admission"
    if not current_grant(root, payload, state):
        return receipt_diagnostic(root, state)
    count = used.get("count", 0) + 1
    tool_use_id = payload.get("tool_use_id")
    state["PREFLIGHT"] = {
        "count": count, "patch": fingerprint, "test": test,
        "command": command, "report_schema": report_schema,
        "nonce": secrets.token_hex(16),
        "tool_use_id": str(tool_use_id) if tool_use_id else None,
        "prior_failure": bool(used and previous.get("status") == "FAIL"),
        "result": {"status": "INCOMPLETE", "patch": fingerprint, "attempt": count,
                   "host_observed": False, "retry_eligible": False,
                   "reason": "No verified host result; no local retry"},
    }
    return None


def preflight_retry_eligible(used, result):
    if result.get("status") != "FAIL" or result.get("timeout_observed"):
        return False
    if "retry_eligible" in result or used.get("report_schema") == 2:
        return result.get("host_observed") is True and result.get("retry_eligible") is True
    return used.get("report_schema", 1) == 1


def actionable_preflight_failure(root, state):
    """Only an actual, persisted FAIL blocks ordinary publication.

    A missing receipt means the bounded verifier never proved an assertion
    failure; absent tools, permissions, and interrupted launches are not gates.
    A corrected patch must be rechecked once, not silently pushed past FAIL.
    """
    used = state.get("PREFLIGHT")
    if not used:
        return None
    if "result" in used:
        receipt = used["result"]
    else:
        try:
            receipt = json.loads((root / ".codex/logs" /
                f"preflight-{state['AUTHORIZATION_ID']}.json").read_text())
        except (OSError, ValueError):
            return None
    status = receipt.get("status")
    if (receipt.get("attempt") == used.get("count") and
            receipt.get("patch") == used.get("patch")):
        if used.get("prior_failure") and (status in ("TIMEOUT", "INCOMPLETE") or
                (status == "SKIP" and used.get("report_schema") == 2 and not receipt.get("environment_skip"))):
            return ("LOCAL_PREFLIGHT_FAILED: an earlier executed FAIL remains unresolved; "
                    "the one correction attempt did not establish a result or an unavailable environment. "
                    "No further local retry is permitted. Report TASK_STATUS: BLOCKED "
                    "and preserve the checkpoint for reviewer investigation.")
        if status == "FAIL":
            if used.get("count", 0) >= 2 or not preflight_retry_eligible(used, receipt):
                return ("LOCAL_PREFLIGHT_FAILED: executed checks failed; local retry "
                        "is unavailable. Report TASK_STATUS: BLOCKED "
                        "and preserve the checkpoint.")
            return ("LOCAL_PREFLIGHT_FAILED: bounded verification executed and failed; "
                    "correct the authorized patch and use the permitted single retry. "
                    "Do not deliberately skip a known failure; if out of scope, "
                    "report TASK_STATUS: BLOCKED and preserve the checkpoint.")
    return None



def observe_preflight_response(response, state, tool_use_id=None, command=None):
    """Only the host-provided Bash result may become a protected test receipt."""
    used = state.get("PREFLIGHT") or {}
    fallback = {"status": "INCOMPLETE", "patch": used.get("patch"),
                "attempt": used.get("count"), "host_observed": False, "retry_eligible": False,
                "reason": "No verifiable host result; no local retry"}
    if used.get("tool_use_id") and str(tool_use_id) != used["tool_use_id"]:
        return fallback

    texts = []
    def collect(value, depth=0):
        if depth > 5 or len(texts) >= 32:
            return
        if isinstance(value, str):
            texts.append(value[:131072])
            if value.lstrip().startswith("{"):
                try:
                    collect(json.loads(value), depth + 1)
                except (ValueError, TypeError):
                    pass
        elif isinstance(value, dict):
            for key in ("output", "stdout", "content", "text", "result", "message"):
                if key in value:
                    collect(value[key], depth + 1)
        elif isinstance(value, list):
            for item in value[:12]:
                collect(item, depth + 1)
    collect(response)
    observed_exit = None
    if isinstance(response, dict):
        for key in ("exit_code", "exitCode"):
            if type(response.get(key)) is int:
                observed_exit = response[key]
                break
    if observed_exit is None:
        code = re.search(r"Process exited with code (\d+)", "\n".join(texts))
        if code:
            observed_exit = int(code.group(1))

    prefix = f".pfm-preflight/preflight-{state['AUTHORIZATION_ID']}-{used.get('count')}/"
    expected_schema = used.get("report_schema", 1)
    outcomes = ("PASS", "FAIL", "SKIP", "TIMEOUT")
    if expected_schema == 2:
        outcomes += ("INCOMPLETE",)
    for output in texts:
        for line in output.splitlines():
            if "PFM_PREFLIGHT_RESULT " not in line:
                continue
            try:
                report = json.loads(line.split("PFM_PREFLIGHT_RESULT ", 1)[1].strip())
            except (ValueError, TypeError):
                continue
            if not isinstance(report, dict):
                continue
            if type(report.get("schema")) is not int:
                continue
            status = report.get("status")
            reason = report.get("reason")
            launcher_skip = (report.get("schema") == 1 and status == "SKIP" and
                isinstance(command, str) and command.startswith("python3 tools/codex/limited-local-verification-launcher.py") and
                report.get("log") is None and report.get("progress") is None and
                reason == "Node 22 executable unavailable in Codex environment; no tests executed" and
                report.get("timeoutObserved") is False)
            if ((report.get("schema") != expected_schema and not launcher_skip) or status not in outcomes or
                report.get("authorization") != state.get("AUTHORIZATION_ID") or
                report.get("attempt") != used.get("count") or
                report.get("patch") != used.get("patch") or
                report.get("nonce") != used.get("nonce") or
                report.get("test") != used.get("test")):
                continue
            # Before any tests start, the log directory may be unavailable.
            # An authenticated SKIP with neither path is still a real SKIP.
            no_paths = report.get("log") is None and report.get("progress") is None
            normal_paths = (report.get("log") == prefix + "runner.log" and
                            report.get("progress") == prefix + "progress.jsonl")
            if not normal_paths and not (status == "SKIP" and no_paths and
                    "no tests executed" in str(report.get("reason") or "")):
                continue
            if observed_exit is not None and ((status == "FAIL") != (observed_exit != 0)):
                continue
            timeout_evidence = report.get("timeoutObserved", False if expected_schema == 1 else None)
            timeout_observed = timeout_evidence is True or status == "TIMEOUT"
            if (type(timeout_evidence) is not bool and status not in ("FAIL", "TIMEOUT")) or (
                    timeout_observed and status not in ("FAIL", "TIMEOUT", "INCOMPLETE")):
                continue
            retry_eligible = (status == "FAIL" and timeout_evidence is False and
                              (expected_schema == 1 or report.get("retryEligible") is True))
            environment_skip = status == "SKIP" and (launcher_skip or
                reason == "Node 22/npm/node_modules unavailable; no installation attempted")
            return {"status": status, "patch": used["patch"], "attempt": used["count"],
                    "host_observed": True, "timeout_observed": timeout_observed, "retry_eligible": retry_eligible,
                    "environment_skip": environment_skip, "report_schema": report.get("schema"),
                    "reason": reason[:200] if isinstance(reason, str) else "",
                    "log": report.get("log"), "progress": report.get("progress")}
    return fallback


def task_identity(prompt, metadata):
    issue = (metadata or {}).get("issue")
    if issue:
        return f"issue:{APPROVED_REPOSITORY}#{issue['number']}"
    return "contract:" + hashlib.sha256(prompt.strip().encode()).hexdigest()


def git_paths(args, root):
    if args[:1] == ["diff"]:
        args = ["--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", *args[1:]]
    result = run_git(args, root, bounded=True)
    if result.returncode or (result.stdout and not result.stdout.endswith("\0")):
        raise ValueError("cannot enumerate Git paths safely")
    return {value for value in result.stdout.split("\0") if value}


def committed_paths(root, commit):
    raw = run_git(["diff-tree", "--no-commit-id", "--no-renames", "--no-abbrev", "--raw", "-r", "-z", commit],
                  root, bounded=True)
    if raw.returncode or raw.stdout and not raw.stdout.endswith("\0"):
        raise ValueError("Cannot enumerate committed task paths safely")
    fields = raw.stdout.split("\0")[:-1]
    if len(fields) % 2:
        raise ValueError("Invalid committed task path inventory")
    paths = set()
    for metadata, path in zip(fields[::2], fields[1::2]):
        if not re.fullmatch(r":(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]{40} [a-f0-9]{40} [ADMT]", metadata):
            raise ValueError("Task commits contain unsupported Git entry modes")
        paths.add(path)
    return paths


def git_operation_error(root):
    markers = ("MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD",
               "REVERT_HEAD", "sequencer", "BISECT_LOG", "AUTO_MERGE", "index.lock")
    locations = git_value(["rev-parse", *(arg for marker in markers for arg in ("--git-path", marker))], root).splitlines()
    if len(locations) != len(markers):
        return "cannot resolve Git operation metadata"
    for marker, location in zip(markers, locations):
        candidate = root / location
        if not location or candidate.exists() or candidate.is_symlink():
            return f"ambiguous Git operation: {marker}"
    return None


def index_inventory(root):
    result = run_git(["ls-files", "--stage", "-v", "-z"], root, bounded=True)
    raw = result.stdout
    if result.returncode or (raw and not raw.endswith("\0")):
        raise ValueError("unreadable Git index inventory")
    entries = {}
    for row in raw.split("\0")[:-1]:
        metadata, separator, path = row.partition("\t")
        if not separator or not path or path in entries or not re.fullmatch(
                r"H (?:100644|100755|120000|160000) [a-f0-9]{40} 0", metadata):
            raise ValueError("Git index has hidden, unmerged/conflicted or unreadable entries")
        entries[path] = metadata[2:8]
    return entries, hashlib.sha256(raw.encode("utf-8", errors="surrogateescape")).hexdigest()


def worktree_status(root):
    return run_git(["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"], root, bounded=True)


def checkpoint_guard(root, state, exact=False):
    target = state["TARGET_BRANCH"]
    error = local_publication_error(root, state)
    if error:
        return error
    ok, reason = safe_push(f"git push origin {target}", root, target)
    if not ok:
        return reason
    return publication_tracking_error(root, state, exact=exact)


def publication_tracking_error(root, state, exact=False):
    target = state["TARGET_BRANCH"]
    ref = f"refs/heads/{target}"
    if not tracking_configuration_matches(root, target):
        return "tracking branch differs from task branch"
    upstream = git_value(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], root)
    if upstream and upstream != f"origin/{target}":
        return "tracking branch differs from task branch"
    remote = run_git(["ls-remote", "--exit-code", "origin", ref], root)
    if remote.returncode == 2 and not exact and not upstream and not git_value(["rev-parse", f"refs/remotes/origin/{target}"], root):
        return None
    if remote.returncode:
        return "cannot read live origin task branch"
    fields = remote.stdout.split()
    if len(fields) != 2 or fields[1] != ref or not re.fullmatch(r"[a-f0-9]{40}", fields[0]):
        return "ambiguous remote task branch"
    remote_head = fields[0]
    if exact:
        if (upstream != f"origin/{target}" or git_value(["rev-parse", "@{u}"], root) != remote_head or
                git_value(["rev-parse", "HEAD"], root) != remote_head):
            return "task branch is not fully pushed/up-to-date with its live origin tracking branch"
    elif (run_git(["merge-base", "--is-ancestor", remote_head, "HEAD"], root).returncode or
          (upstream and git_value(["rev-parse", "@{u}"], root) != remote_head)):
        return "origin task branch has unknown or divergent commits or differs from tracking"
    return None


def local_publication_error(root, state):
    target = state["TARGET_BRANCH"]
    if current_branch(root) != target or not state.get("ACTIVE") or state.get("WORKTREE") != str(root.resolve()):
        return "branch changed/detached, worktree differs or task state is inactive"
    config_error = git_publication_config_error(root)
    if config_error:
        return config_error
    operation_error = git_operation_error(root)
    if operation_error:
        return operation_error
    try:
        index, _ = index_inventory(root)
    except ValueError as error:
        return str(error)
    if not re.fullmatch(r"[a-f0-9]{40}", state["BASE_HEAD"]):
        return "invalid task BASE_HEAD"
    if run_git(["merge-base", "--is-ancestor", state["BASE_HEAD"], "HEAD"], root).returncode:
        return "prior BASE_HEAD is not an ancestor of HEAD"
    paths = set()
    for args in (["diff", "--no-renames", "--name-only", "-z", f"{state['BASE_HEAD']}..HEAD"],
                 ["diff", "--no-renames", "--name-only", "-z"],
                 ["diff", "--cached", "--no-renames", "--name-only", "-z"],
                 ["ls-files", "--others", "--exclude-standard", "-z"]):
        paths.update(git_paths(args, root))
    commits = run_git(["log", "--format=%H %P", f"{state['BASE_HEAD']}..HEAD"], root, bounded=True)
    if commits.returncode:
        return "cannot enumerate prior task commits"
    parent = git_value(["rev-parse", "HEAD"], root)
    manifest_commits = []
    for line in commits.stdout.splitlines():
        fields = line.split()
        if len(fields) != 2 or fields[0] != parent:
            return "task commits do not form a single-parent chain from BASE_HEAD"
        commit, parent = fields
        committed = committed_paths(root, commit)
        paths.update(committed)
        if "package.json" in committed:
            manifest_commits.append(commit)
    if parent != state["BASE_HEAD"]:
        return "task commits do not end at BASE_HEAD"
    for path in sorted(paths):
        if not allowed(path, state["ALLOWED_PATHS"]):
            return f"out-of-scope path: {path}"
        if state.get("NATIVE_CI") and not native_ci_pilot_path(path):
            return f"out-of-pilot path: {path}"
        if is_control_path(path) and state["TASK_KIND"] != "framework":
            return f"protected control path: {path}"
        if index.get(path) in {"120000", "160000"} or not scoped_git_paths([path], root, state, observed=True):
            return f"unsafe publication path: {path}"
        file = root / path
        if file.exists():
            if re.search(rb"(?m)^(?:<{7}|={7}|>{7})(?: |\r?$)", bounded_regular_bytes(file, GIT_STREAM_MAX_BYTES)):
                return f"conflict markers: {path}"
        if path in index:
            staged = run_git(["show", f":{path}"], root, bounded=True)
            if staged.returncode:
                return f"unreadable staged file: {path}"
            if re.search(r"(?m)^(?:<{7}|={7}|>{7})(?: |\r?$)", staged.stdout):
                return f"staged conflict markers: {path}"
    if state["DEPENDENCY_POLICY"] == "locked":
        try:
            before = commit_dependency_declarations(root, state["BASE_HEAD"])
            if worktree_dependency_declarations(root) != before:
                return "locked dependency declarations or manifest presence changed"
            staged = read_dependency_blob(root, ":package.json") if "package.json" in index else None
            if staged != before:
                return "locked staged dependency declarations or manifest presence changed"
            for commit in manifest_commits:
                if commit_dependency_declarations(root, commit) != before:
                    return "locked committed dependency declarations or manifest presence changed"
        except ValueError:
            return "unreadable locked dependency declarations"
    return attachment_integrity_error(state)


def checkpoint(root, state, incoming=None):
    latest = prior_state(root)
    if not latest or latest != state:
        return "STATE_RECOVERY_REQUIRED: missing/ambiguous active task receipt"
    error = live_task_issue_error(incoming or state)
    if error:
        return "STATE_RECOVERY_REQUIRED: " + error
    for authorization in (state, incoming):
        if authorization is not None:
            error = checkpoint_guard(root, authorization)
            if error:
                return "STATE_RECOVERY_REQUIRED: " + error
    dirty = set()
    for args in (["diff", "--no-renames", "--name-only", "-z"],
                 ["diff", "--cached", "--no-renames", "--name-only", "-z"],
                 ["ls-files", "--others", "--exclude-standard", "-z"]):
        dirty.update(git_paths(args, root))
    if dirty:
        result = run_git(["--literal-pathspecs", "add", "--", *sorted(dirty)], root)
        if result.returncode:
            return "STATE_RECOVERY_REQUIRED: checkpoint staging failed; all work preserved"
        issue = state.get("TASK_ISSUE", {}).get("number")
        label = f" #{issue}" if issue else ""
        result = run_git(["commit", "-m", f"WIP: checkpoint blocked PFM task{label}",
                          "-m", "PFM-Checkpoint: true"], root)
        if result.returncode:
            return "STATE_RECOVERY_REQUIRED: checkpoint commit failed; staged work preserved"
    for authorization in (state, incoming):
        if authorization is not None:
            error = checkpoint_guard(root, authorization)
            if error:
                return "STATE_RECOVERY_REQUIRED: post-commit " + error + "; local work preserved"
    status = worktree_status(root)
    if status.returncode or status.stdout:
        return "STATE_RECOVERY_REQUIRED: worktree changed during checkpoint; local work preserved"
    if prior_state(root) != state:
        return "STATE_RECOVERY_REQUIRED: active receipt changed during checkpoint; local work preserved"
    target = state["TARGET_BRANCH"]
    result = run_git(["-c", "push.followTags=false", "-c", "remote.origin.mirror=false",
                      "push", "--no-follow-tags", "-u", "origin", f"HEAD:refs/heads/{target}"], root)
    if result.returncode:
        return "STATE_RECOVERY_REQUIRED: checkpoint push failed; local commit/data preserved; retry ordinary feature-branch push"
    config_error = git_publication_config_error(root)
    if config_error:
        return "STATE_RECOVERY_REQUIRED: checkpoint post-push " + config_error
    head = git_value(["rev-parse", "HEAD"], root)
    remote = run_git(["ls-remote", "--exit-code", "origin", f"refs/heads/{target}"], root)
    status = worktree_status(root)
    if (remote.returncode or remote.stdout.split() != [head, f"refs/heads/{target}"] or
            not tracking_configuration_matches(root, target) or
            git_value(["rev-parse", "@{u}"], root) != head or status.returncode or status.stdout):
        return "STATE_RECOVERY_REQUIRED: checkpoint post-push clean/tracking/remote verification failed; work preserved"
    return None


def clean_closed_checkpoint(root, state):
    """Prepare the exact published checkpoint, reconciling only safe drift.

    A synchronized closed branch needs one live observation in this prompt
    transaction. A fetch/fast-forward crosses an effect boundary and must
    have its own subsequent live observation. Never reuse either observation
    for first-write admission or any later turn.
    """
    target = state["TARGET_BRANCH"]
    head = state["BASE_HEAD"]
    if prepared_local_error(root, state, capture_index=True) or not tracking_configuration_matches(root, target):
        return False
    ok, _ = safe_push(f"git push origin {target}", root, target)
    if not ok:
        return False
    if git_value(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], root) != f"origin/{target}":
        return False
    ref = f"refs/heads/{target}"
    refs = prepared_remote_refs(root, target)
    if refs is None or ref not in refs:
        return False
    remote_head = refs[ref]
    if head == remote_head and git_value(["rev-parse", "@{u}"], root) == head:
        return True
    # Only a linked, clean, closed worktree may take the non-destructive
    # fetch/ff-only path. Preserve the original local index pin until merge.
    if not is_linked_worktree(root):
        return False
    fetched = run_git(["fetch", "--no-tags", "origin",
                       f"refs/heads/{target}:refs/remotes/origin/{target}"], root)
    if fetched.returncode or git_value(["rev-parse", "@{u}"], root) != remote_head:
        return False
    if prepared_local_error(root, state) or not tracking_configuration_matches(root, target):
        return False
    if run_git(["merge-base", "--is-ancestor", head, remote_head], root).returncode:
        return False
    if run_git(["merge", "--ff-only", f"refs/remotes/origin/{target}"], root).returncode:
        return False
    state["BASE_HEAD"] = remote_head
    state.pop("PREPARED_INDEX_SHA256", None)
    if prepared_local_error(root, state, capture_index=True):
        return False
    ok, _ = safe_push(f"git push origin {target}", root, target)
    if not ok or not tracking_configuration_matches(root, target):
        return False
    final = prepared_remote_refs(root, target)
    return final is not None and final.get(ref) == remote_head


def prepared_local_error(root, state, capture_index=False):
    error = git_publication_config_error(root) or git_operation_error(root)
    if error:
        return error
    head = state["BASE_HEAD"]
    if not head or current_branch(root) != state["TARGET_BRANCH"] or git_value(["rev-parse", "HEAD"], root) != head:
        return "prepared branch or HEAD changed"
    try:
        _, index_digest = index_inventory(root)
    except ValueError as error:
        return str(error)
    status = worktree_status(root)
    if status.returncode or status.stdout:
        return "STATE_DIRTY: prepared task requires a proven clean worktree"
    digest = state.get("PREPARED_INDEX_SHA256")
    if digest is not None and index_digest != digest:
        return "prepared index changed"
    if capture_index:
        state["PREPARED_INDEX_SHA256"] = index_digest
    return None


def prepared_remote_refs(root, target):
    ref = f"refs/heads/{target}"
    main_ref = "refs/heads/main"
    # One live observation, not two sequential network exchanges. Absence of
    # the feature is established only by a successful, complete ref response.
    remote = run_git(["ls-remote", "--exit-code", "--refs", "origin", ref, main_ref], root, bounded=True)
    if remote.returncode or not remote.stdout.endswith("\n"):
        return None
    refs = {}
    for row in remote.stdout[:-1].split("\n"):
        sha, separator, name = row.partition("\t")
        if (separator != "\t" or not re.fullmatch(r"[a-f0-9]{40}", sha) or
                name not in {ref, main_ref} or name in refs):
            return None
        refs[name] = sha
    return refs


def prepared_checkpoint_error(root, state, capture_index=False):
    error = prepared_local_error(root, state, capture_index=capture_index)
    if error:
        return error
    target = state["TARGET_BRANCH"]
    head = state["BASE_HEAD"]
    ok, reason = safe_push(f"git push origin {target}", root, target)
    if not ok:
        return reason
    if not tracking_configuration_matches(root, target):
        return "prepared branch has unexpected upstream or unpublished commits"
    upstream = git_value(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], root)
    ref = f"refs/heads/{target}"
    main_ref = "refs/heads/main"
    mismatch = "prepared branch is not at its published head or unpublished bootstrap base"
    refs = prepared_remote_refs(root, target)
    if refs is None:
        return mismatch
    if upstream and (upstream != f"origin/{target}" or git_value(["rev-parse", "@{u}"], root) != head):
        return "prepared branch has unexpected upstream or unpublished commits"
    if ref in refs:
        if refs[ref] == head and (upstream or git_value(["rev-parse", f"refs/remotes/origin/{target}"], root) == head):
            return None
    elif (not upstream and refs.get(main_ref) == head and
            git_value(["rev-parse", "refs/remotes/origin/main"], root) == head):
        return None  # New, unpublished branch at the live bootstrap base.
    return mismatch


def scalar(prompt, key):
    match = re.search(rf"(?m)^{re.escape(key)}:\s*(.+?)\s*$", prompt)
    return match.group(1).strip() if match else None


def section(prompt, key):
    match = re.search(
        rf"(?ms)^{re.escape(key)}:\s*\n(.*?)(?=^[A-Z][A-Z0-9_]*:\s*(?:\n|$)|\Z)",
        prompt,
    )
    return match.group(1).strip() if match else ""


def list_section(prompt, key):
    return [
        match.group(1).strip()
        for match in re.finditer(r"(?m)^\s*-\s+(.+?)\s*$", section(prompt, key))
    ]


def normalize(value):
    value = value.strip().replace("\\", "/")
    if value.startswith("./"):
        value = value[2:]
    return value.rstrip("/") or "."


def allowed(path, patterns):
    path = normalize(path)
    for raw in patterns:
        pattern = normalize(raw)
        if pattern == "." or fnmatch.fnmatch(path, pattern):
            return True
        if pattern.endswith("/**"):
            prefix = pattern[:-3].rstrip("/")
            if path == prefix or path.startswith(prefix + "/"):
                return True
        if not any(ch in pattern for ch in "*?[") and (
            path == pattern or path.startswith(pattern.rstrip("/") + "/")
        ):
            return True
    return False


def is_control_path(path):
    # Worktrees can live on case-insensitive macOS volumes. Compare protected
    # control names without case while keeping the stored path unchanged.
    path = normalize(path).casefold()
    return any(path == item.rstrip("/").casefold() or path.startswith(item.casefold()) for item in CONTROL_PATHS)


def validate_task(prompt):
    errors = []
    values = {key: scalar(prompt, key) for key in REQUIRED_SCALARS}
    for key, value in values.items():
        if not value:
            errors.append(f"missing {key}")
    for key in REQUIRED_SECTIONS:
        if not section(prompt, key):
            errors.append(f"missing/empty {key}")

    writes = list_section(prompt, "ALLOWED_PATHS")
    if not writes:
        errors.append("ALLOWED_PATHS must contain at least one entry")

    if values.get("TASK_KIND") not in {"product", "framework", "repair"}:
        errors.append("TASK_KIND must be product, framework, or repair")

    target = values.get("TARGET_BRANCH") or ""
    if not target.startswith(APPROVED_BRANCH_PREFIXES) or not re.fullmatch(r"[A-Za-z0-9._/-]+", target):
        errors.append("TARGET_BRANCH must be an approved codex/ or agent/ branch")

    if values.get("DEPENDENCY_POLICY") not in {"locked", "manifest_edit"}:
        errors.append("DEPENDENCY_POLICY must be locked or manifest_edit")

    if values.get("TASK_KIND") != "framework":
        protected = [path for path in writes if is_control_path(path.replace("**", ""))]
        if protected:
            errors.append("product/repair task may not authorize control paths: " + ", ".join(protected))

    return errors, values, writes


class TaskAttachmentError(ValueError):
    pass


class TaskIssueError(ValueError):
    pass


def task_issue_numbers(prompt):
    matches = re.findall(r"\bPFM_TASK_ISSUE\s*:\s*#?(\d+)\b", prompt, flags=re.I)
    unique = []
    for match in matches:
        number = int(match)
        if number not in unique:
            unique.append(number)
    return unique


def read_task_issue(prompt, native=False):
    numbers = task_issue_numbers(prompt)
    if not numbers:
        return None, None
    if len(numbers) != 1:
        raise TaskIssueError(
            f"TASK_ISSUE_AMBIGUOUS: expected exactly one PFM_TASK_ISSUE pointer, found {len(numbers)}."
        )
    number = numbers[0]
    if number <= 0:
        raise TaskIssueError("TASK_ISSUE_INVALID: issue number must be positive.")

    test_path = os.environ.get("PFM_POLICY_TEST_ISSUE_BODY_FILE")
    if native and (test_path or not (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"))):
        raise TaskIssueError("NATIVE_CI_AUTHENTICATED_ISSUE_REQUIRED")
    if test_path:
        try:
            with Path(test_path).open("rb") as fixture:
                body_bytes = fixture.read(TASK_ISSUE_MAX_BYTES + 1)
        except Exception:
            raise TaskIssueError("TASK_ISSUE_TEST_SOURCE_MISSING: configured issue fixture is unreadable.")
        title = "PFM policy test issue"
        state = "open"
    else:
        url = f"https://api.github.com/repos/{APPROVED_REPOSITORY}/issues/{number}"
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "personal-finance-app-pfm-policy-hook",
        }
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(url, headers=headers)
        try:
            if native:
                class NoRedirect(urllib.request.HTTPRedirectHandler):
                    def redirect_request(self, request, fp, code, message, headers, newurl):
                        return None
                open_issue = urllib.request.build_opener(NoRedirect()).open
            else:
                open_issue = urllib.request.urlopen
            with open_issue(request, timeout=min(8, admission_remaining())) as response:
                if native and response.geturl() != url:
                    raise ValueError("Native issue source redirected")
                data = response.read(ISSUE_RESPONSE_MAX_BYTES + 1)
            if len(data) > ISSUE_RESPONSE_MAX_BYTES:
                raise ValueError("GitHub issue response exceeds the byte limit")
            payload = json.loads(data.decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raise TaskIssueError(f"TASK_ISSUE_FETCH_FAILED: GitHub issue #{number} returned HTTP {exc.code}.")
        except Exception:
            raise TaskIssueError(f"TASK_ISSUE_FETCH_FAILED: unable to read GitHub issue #{number} within limits.")

        if native and payload.get("number") != number:
            raise TaskIssueError("NATIVE_CI_ISSUE_IDENTITY_CHANGED")
        if payload.get("pull_request") is not None:
            raise TaskIssueError("TASK_ISSUE_INVALID: task pointer must reference a GitHub Issue, not a pull request.")
        if payload.get("state") != "open":
            raise TaskIssueError(f"TASK_ISSUE_CLOSED: GitHub issue #{number} is not open.")
        body = payload.get("body")
        if not isinstance(body, str) or not body.strip():
            raise TaskIssueError(f"TASK_ISSUE_EMPTY: GitHub issue #{number} has no task body.")
        body_bytes = body.encode("utf-8")
        title = str(payload.get("title") or "")
        state = str(payload.get("state") or "")

    if len(body_bytes) > TASK_ISSUE_MAX_BYTES:
        raise TaskIssueError(
            f"TASK_ISSUE_TOO_LARGE: GitHub issue #{number} exceeds {TASK_ISSUE_MAX_BYTES} bytes."
        )
    try:
        text = body_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise TaskIssueError(f"TASK_ISSUE_ENCODING: GitHub issue #{number} must be UTF-8 text.")

    if "PFM_TASK_V3" not in text:
        raise TaskIssueError(f"TASK_ISSUE_INVALID: GitHub issue #{number} does not contain PFM_TASK_V3.")

    errors, _, _ = validate_task(text)
    if errors:
        raise TaskIssueError(
            f"TASK_ISSUE_INVALID: GitHub issue #{number} has an invalid PFM task contract: " + "; ".join(errors)
        )

    return text, {
        "number": number,
        "title": title,
        "state": state,
        "sha256": hashlib.sha256(body_bytes).hexdigest(),
    }


def codex_attachments_root():
    home = Path(os.environ.get("CODEX_HOME") or str(Path.home() / ".codex")).expanduser()
    return home / "attachments"


def task_attachment_candidates(prompt):
    candidates = []
    for line in prompt.splitlines():
        if not any(name in line.lower() for name in TASK_ATTACHMENT_NAMES):
            continue
        for match in re.finditer(r"(/[^\n\r\t`\"']+?(?:pasted-text\.txt|writing-block\.md))", line, flags=re.I):
            candidates.append(match.group(1).strip())
        if ": " in line:
            tail = line.rsplit(": ", 1)[1].strip().strip("`").strip('"').strip("'")
            if Path(tail).name.lower() in TASK_ATTACHMENT_NAMES:
                candidates.append(tail)

    unique = []
    for candidate in candidates:
        if candidate not in unique:
            unique.append(candidate)
    return unique


def read_task_attachment(prompt):
    candidates = task_attachment_candidates(prompt)
    if not candidates:
        return None, None
    if len(candidates) != 1:
        raise TaskAttachmentError(
            f"TASK_ATTACHMENT_AMBIGUOUS: expected one generated task attachment, found {len(candidates)}."
        )

    raw = Path(candidates[0]).expanduser()
    if not raw.is_absolute():
        raise TaskAttachmentError("TASK_ATTACHMENT_PATH_INVALID: task attachment path must be absolute.")

    root_path = codex_attachments_root()
    if root_path.is_symlink():
        raise TaskAttachmentError("TASK_ATTACHMENT_ROOT_INVALID: Codex attachments root may not be a symlink.")
    try:
        trusted_root = root_path.resolve(strict=True)
        resolved = raw.resolve(strict=True)
    except Exception:
        raise TaskAttachmentError("TASK_ATTACHMENT_MISSING: task attachment does not exist.")

    try:
        if os.path.commonpath([str(trusted_root), str(resolved)]) != str(trusted_root):
            raise TaskAttachmentError("TASK_ATTACHMENT_OUTSIDE_ROOT: task attachment is outside the Codex attachments root.")
    except ValueError:
        raise TaskAttachmentError("TASK_ATTACHMENT_OUTSIDE_ROOT: task attachment is outside the Codex attachments root.")

    current = raw
    while True:
        if current.is_symlink():
            raise TaskAttachmentError("TASK_ATTACHMENT_SYMLINK: task attachment path may not contain symlinks.")
        if current == trusted_root or current == current.parent:
            break
        current = current.parent

    if not resolved.is_file():
        raise TaskAttachmentError("TASK_ATTACHMENT_NOT_FILE: task attachment must be a regular file.")
    data = resolved.read_bytes()
    if len(data) > TASK_ATTACHMENT_MAX_BYTES:
        raise TaskAttachmentError(
            f"TASK_ATTACHMENT_TOO_LARGE: task attachment exceeds {TASK_ATTACHMENT_MAX_BYTES} bytes."
        )
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise TaskAttachmentError("TASK_ATTACHMENT_ENCODING: task attachment must be UTF-8 text.")

    return text, {
        "path": str(resolved),
        "root": str(trusted_root),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


def attachment_integrity_error(state):
    metadata = state.get("TASK_ATTACHMENT")
    if not metadata:
        return None
    try:
        path = Path(metadata["path"])
        trusted_root = Path(metadata["root"])
        expected = str(metadata["sha256"])
        if path.is_symlink():
            return "TASK_ATTACHMENT_INTEGRITY: validated attachment became a symlink."
        resolved = path.resolve(strict=True)
        if str(resolved) != str(path):
            return "TASK_ATTACHMENT_INTEGRITY: validated attachment path changed."
        if os.path.commonpath([str(trusted_root), str(resolved)]) != str(trusted_root):
            return "TASK_ATTACHMENT_INTEGRITY: validated attachment escaped its trusted root."
        data = resolved.read_bytes()
    except Exception:
        return "TASK_ATTACHMENT_INTEGRITY: validated attachment is missing or unreadable."
    if len(data) > TASK_ATTACHMENT_MAX_BYTES:
        return "TASK_ATTACHMENT_INTEGRITY: validated attachment now exceeds the size limit."
    if hashlib.sha256(data).hexdigest() != expected:
        return "TASK_ATTACHMENT_INTEGRITY: validated attachment changed after authorization."
    return None


def find_task_prompt(prompt):
    issue_text, issue_metadata = read_task_issue(prompt)
    if issue_text is not None:
        return issue_text, {"issue": issue_metadata}

    inline_has_marker = any(marker in prompt for marker in TASK_MARKERS)
    if inline_has_marker:
        errors, _, _ = validate_task(prompt)
        if not errors:
            return prompt, None

    attached, metadata = read_task_attachment(prompt)
    if attached is not None and any(marker in attached for marker in TASK_MARKERS):
        return attached, {"attachment": metadata}

    if inline_has_marker:
        errors, _, _ = validate_task(prompt)
        raise ValueError("Invalid PFM task contract: " + "; ".join(errors))

    return None, None


def changed_paths(root, base_head):
    paths = set()
    for args in (
        ["diff", "--no-renames", "--name-only", "-z", f"{base_head}..HEAD"],
        ["diff", "--no-renames", "--name-only", "-z"],
        ["diff", "--cached", "--no-renames", "--name-only", "-z"],
        ["ls-files", "--others", "--exclude-standard", "-z"],
    ):
        paths.update(git_paths(args, root))
    return sorted(paths)


def dependency_declarations(raw):
    manifest = json.loads(raw)
    if not isinstance(manifest, dict):
        raise ValueError("package.json must be an object")
    keys = ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "packageManager")
    return {key: manifest[key] for key in keys if key in manifest}


def read_dependency_blob(root, spec):
    result = run_git(["show", spec], root, bounded=True)
    if result.returncode:
        raise ValueError("cannot read locked package.json")
    return dependency_declarations(result.stdout)


def commit_dependency_declarations(root, head):
    result = run_git(["ls-tree", "-z", head, "--", "package.json"], root, bounded=True)
    if result.returncode or (result.stdout and not re.fullmatch(
            r"100(?:644|755) blob [a-f0-9]{40}\tpackage\.json\x00", result.stdout)):
        raise ValueError("cannot inspect locked package.json in commit")
    return read_dependency_blob(root, f"{head}:package.json") if result.stdout else None


def worktree_dependency_declarations(root):
    try:
        return dependency_declarations(bounded_regular_bytes(root / "package.json", GIT_STREAM_MAX_BYTES))
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("cannot read worktree package.json") from error


def dependency_declarations_changed(root, base_head):
    try:
        return commit_dependency_declarations(root, base_head) != worktree_dependency_declarations(root)
    except ValueError:
        return True


def tokens(command):
    try:
        return shlex.split(command)
    except Exception:
        return command.split()


# Accept one simple command with literal arguments. Quoted search patterns can
# contain shell punctuation, but only single quotes can quote substitutions.
SHELL_LITERAL = r"""(?:[a-zA-Z0-9_./:@%+=,-]|'[^'\n\r]*'|"[^"\\`$\n\r]*")+"""


def literal_shell_args(command):
    word = SHELL_LITERAL
    if not re.fullmatch(rf"[ \t]*{word}(?:[ \t]+{word})*[ \t]*", command):
        return []
    return shlex.split(command)


def read_only_shell(command):
    parts = literal_shell_args(command)
    if not parts:
        return False
    name, *args = parts
    if name in {"pwd", "cat", "ls", "head", "tail", "wc"}:
        options = {
            "pwd": {"-L", "-P"},
            "cat": {"-n", "-b", "-s", "-v", "-e", "-t"},
            "ls": {"-a", "-A", "-l", "-la", "-al", "-d", "-h", "-1"},
            "head": {"-n", "-c"},
            "tail": {"-n", "-c"},
            "wc": {"-l", "-w", "-c", "-m"},
        }
        return all(not arg.startswith("-") or arg in options[name] or arg == "--" for arg in args)
    if name == "sed":
        return (args[:1] == ["-n"] and len(args) >= 3 and
                all(re.fullmatch(r"\d+(?:,\d+)?p", script) for script in args[1].split(";")) and
                all(not arg.startswith("-") for arg in args[2:]))
    if name == "rg":
        options = {
            "-n", "-i", "-F", "-S", "-l", "-c", "-H", "-N", "-o", "-v", "-w",
            "--files", "--hidden", "--no-ignore", "--no-heading", "--line-number",
            "--fixed-strings", "--count", "--stats",
        }
        values = {"-g", "--glob", "-e", "--regexp", "-A", "-B", "-C", "-m", "--max-count"}
        arguments = iter(args)
        for arg in arguments:
            if arg == "--":
                return True
            if arg in values:
                if next(arguments, None) is None:
                    return False
            elif arg.startswith("-") and arg not in options:
                return False
        return True
    if name == "git":
        if args[:1] == ["--no-pager"]:
            args = args[1:]
        if not args:
            return False
        subcommand, *args = args
        if subcommand == "branch":
            return args == ["--show-current"]
        if subcommand == "worktree":
            return args in (["list"], ["list", "--porcelain"])
        options = {
            "status": {"-s", "-b", "-sb", "--short", "--branch", "--porcelain",
                       "--porcelain=v1", "--porcelain=v2", "--untracked-files=all",
                       "--untracked-files=normal", "--untracked-files=no"},
            "show": {"--stat", "--name-only", "--name-status", "--oneline", "--no-patch",
                     "--no-ext-diff", "--no-textconv"},
            "diff": {"--stat", "--name-only", "--name-status", "--cached", "--staged",
                     "--no-ext-diff", "--no-textconv", "--check"},
            "rev-parse": {"--show-toplevel", "--git-dir", "--git-common-dir", "--short",
                          "--verify", "--abbrev-ref", "--symbolic-full-name"},
            "log": {"--oneline", "--stat", "--name-only", "--name-status", "--no-patch",
                    "--no-ext-diff", "--no-textconv", "-n"},
            "ls-files": {"--stage", "--cached", "--others", "--exclude-standard", "-z"},
        }
        if subcommand not in options:
            return False
        option_args = args[:args.index("--")] if "--" in args else args
        if subcommand in {"diff", "show", "log"} and not (
                {"--no-ext-diff", "--no-textconv"} <= set(option_args) or
                set(option_args) & {"--no-patch", "--name-only", "--name-status"} or
                (subcommand == "log" and "--oneline" in option_args) or
                (subcommand == "show" and len(args) == 1 and re.fullmatch(r"(?:HEAD|[a-f0-9]{7,40}):[^\s]+", args[0]))):
            return False
        for arg in args:
            if arg == "--":
                return True
            if not arg.startswith("-") or arg in options[subcommand]:
                continue
            if subcommand == "log" and re.fullmatch(r"-[1-9][0-9]*", arg):
                continue
            return False
        return True
    return False


def patch_paths(command):
    lines = command.strip().split("\n")
    if len(lines) < 2 or lines[0] != "*** Begin Patch" or lines[-1] != "*** End Patch":
        raise ValueError("Unsupported patch envelope")
    paths = []
    update = False
    for line in lines[1:-1]:
        header = re.fullmatch(r"\*\*\* (Update File|Add File|Delete File|Move to): (.*)", line)
        if header:
            kind, path = header.groups()
            if kind == "Move to" and not update:
                raise ValueError("Unexpected patch move header")
            paths.append(path)
            update = kind == "Update File"
        elif line == "*** End of File" or line.startswith(("+", "-", " ", "@@")):
            update = False
        else:
            raise ValueError("Unsupported patch directive")
    return paths


def direct_worktree_path(root, path, observed=False):
    # The checkpoint receives NUL-delimited paths and passes them as literal
    # argv. Only that inventory can represent a filename with an embedded LF.
    controls = r"[\x00-\x09\x0b-\x1f\x7f]" if observed else r"[\x00-\x1f\x7f]"
    if not path or path != path.strip() or "\\" in path or re.search(controls, path):
        return False
    parts = (path[2:] if path.startswith("./") else path).split("/")
    relative = Path(path)
    if not (not any(part in {"", ".", ".."} or part.casefold() == ".git" for part in parts) and
            tuple(part.casefold() for part in parts[:2]) != (".codex", "runtime") and
            not relative.is_absolute() and
            (root / relative).resolve() == root.resolve() / relative):
        return False
    try:
        info = (root / relative).lstat()
    except FileNotFoundError:
        return True
    return stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) and info.st_nlink == 1


def safe_mkdir(command, root, patterns):
    parts = literal_shell_args(command)
    if parts[:2] != ["mkdir", "-p"]:
        return False
    paths = parts[2:]
    return bool(paths) and all(
        path and not path.startswith("-") and path == path.strip() and "\\" not in path and
        direct_worktree_path(root, path) and allowed(path, patterns) for path in paths
    )


def is_local_verification(command):
    patterns = (
        r"(^|\s)(npm|pnpm|yarn|bun)\s+(run\s+)?(test|test:e2e|codex:test|codex:e2e|codex:tooling-test|codex:verify|typecheck|build:web|architecture:validate|spec:validate|editor:check|perf:capture|benchmark|stochastic:validate|onboarding:dry-run)(\s|$)",
        r"(^|\s)(npx\s+)?(vitest|playwright|jest|mocha|tsc)(\s|$)",
        r"(^|\s)(npm|pnpm|yarn|bun)\s+run\s+(dev|start)(\s|$)",
        r"(^|\s)(node|npx|bash|sh)[ \t]+[\"']?(tools/codex/(verify|quiet-vitest|quiet-playwright|tooling-self-test)\.mjs|tools/ci/forecast-feasibility\.mjs|node_modules/(typescript|vitest|vite-node|\.bin)/(tsc|vitest|vite-node))",
    )
    # Quoted shell wrappers must not hide an otherwise forbidden command.
    candidates = [command.strip(), *tokens(command)]
    return any(re.search(pattern, candidate) for candidate in candidates for pattern in patterns)


def is_install(command):
    patterns = (
        r"(^|\s)npm\s+(ci|install|i|update)(\s|$)",
        r"(^|\s)(pnpm|yarn|bun)\s+(install|add|update|up)(\s|$)",
        r"(^|\s)(corepack|npx\s+npm)(\s|$)",
    )
    return any(re.search(pattern, command.strip()) for pattern in patterns)


def is_forbidden_git_state_change(command):
    return bool(
        re.search(
            r"(^|\s)git\s+(switch|checkout|reset|merge|rebase|cherry-pick|clean|worktree|pull|restore|mv|rm)(\s|$)",
            command,
        )
        or re.search(r"(^|\s)git\s+branch\s+(-d|-D|-f|--delete|--force)(\s|$)", command)
    )


def scoped_git_paths(paths, root, state, observed=False):
    return bool(paths) and all(
        not path.startswith(("-", ":")) and not any(char in path for char in "*?[") and
        direct_worktree_path(root, path, observed=observed) and
        allowed(path, state["ALLOWED_PATHS"]) and
        (state["TASK_KIND"] == "framework" or not is_control_path(path)) for path in paths
    )


def config_values(root, key):
    result = run_git(["config", "--null", "--get-all", key], root)
    if result.returncode not in (0, 1) or result.returncode == 0 and not result.stdout.endswith("\0"):
        raise ValueError("Cannot read effective Git configuration")
    return result.stdout.split("\0")[:-1]


def tracking_configuration_matches(root, branch):
    remote = config_values(root, f"branch.{branch}.remote")
    merge = config_values(root, f"branch.{branch}.merge")
    return (remote, merge) in (([], []), (["origin"], [f"refs/heads/{branch}"]))


def safe_credential_helper(key, value):
    if value in {"", "osxkeychain", "libsecret", "manager", "manager-core", "wincred"}:
        return True
    # This is the exact scoped helper installed by `gh auth setup-git`.
    # Arbitrary shell snippets, task-relative executables and extra flags fail.
    return (key in {"credential.https://github.com.helper", "credential.https://gist.github.com.helper"} and
            value in {f"!{binary} auth git-credential" for binary in
                      ("/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh")})


def git_environment_error():
    if GIT_INJECTED_ENV.intersection(os.environ) or os.environ.get("GIT_CONFIG_COUNT", "0") != "0":
        return "unsafe Git environment for publication"
    return None


def git_publication_config_error(root, inspection_only=False):
    error = git_environment_error()
    if error:
        return error
    # Include directives are themselves prohibited. Inventory their keys
    # without opening arbitrary included paths during the initial inspection.
    config = run_git(["config", "--null", "--list", "--no-includes"], root, bounded=True)
    if config.returncode or not config.stdout.endswith("\0"):
        return "cannot read effective Git configuration"
    prohibited = {"core.hookspath", "core.fsmonitor", "core.sshcommand", "core.worktree", "core.attributesfile",
                  "core.sparsecheckout", "core.splitindex", "core.ignorestat", "remote.origin.mirror",
                  "remote.origin.push", "remote.origin.receivepack", "remote.origin.uploadpack", "remote.origin.proxy",
                  "push.recursesubmodules", "submodule.recurse", "commit.template", "log.showsignature", "core.gitproxy",
                  "remote.origin.vcs", "remote.origin.serveroption"}
    for record in config.stdout.split("\0")[:-1]:
        key, _, value = record.partition("\n")
        key = key.lower()
        if (key in prohibited or key.startswith(("alias.", "filter.", "include.", "includeif.", "gpg.", "protocol.")) or
                key.startswith("diff.") and key.rsplit(".", 1)[-1] in {"command", "textconv", "external"} or
                key.endswith(".helper") and key.startswith("credential.") and not safe_credential_helper(key, value) or
                key.endswith((".pushinsteadof", ".insteadof")) or
                key in {"push.followtags", "commit.gpgsign"} and value.lower() not in {"false", "no", "off", "0"}):
            return "unsafe Git configuration for publication"
    if inspection_only:
        return None
    if config_values(root, "remote.origin.fetch") != ["+refs/heads/*:refs/remotes/origin/*"]:
        return "origin fetch refspec differs or is ambiguous"
    for name in ("hooks", "info/grafts"):
        location = git_value(["rev-parse", "--git-path", name], root)
        if not location:
            return "cannot resolve protected Git metadata"
        path = root / location
        if path.is_symlink() or (name == "hooks" and path.exists() and
                                  (not path.is_dir() or any(not entry.name.endswith(".sample") for entry in path.iterdir()))) or (
                name != "hooks" and path.exists()):
            return f"unsafe Git metadata for publication: {name}"
    replacements = run_git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace"], root)
    if replacements.returncode or replacements.stdout:
        return "replacement Git ancestry is unverified"
    return None


def git_shell_inspection_error(root, command):
    parts = literal_shell_args(command)
    if parts[:1] != ["git"]:
        return None
    subcommand = parts[2] if parts[1] == "--no-pager" else parts[1]
    if subcommand in {"status", "diff", "log", "show", "ls-files"}:
        return git_publication_config_error(root, inspection_only=True)
    return None


def safe_push(command, root, expected_branch):
    parts = literal_shell_args(command)
    if parts[:2] != ["git", "push"]:
        return False, "push must invoke git directly"
    args = parts[2:]
    if any(
        arg in {"-f", "--force", "--force-with-lease", "--delete"} or arg.startswith("--force=")
        for arg in args
    ):
        return False, "force/delete pushes are forbidden"

    branch = current_branch(root)
    if branch != expected_branch:
        return False, f"current branch {branch or 'DETACHED'} does not match task branch {expected_branch}"
    if not branch.startswith(APPROVED_BRANCH_PREFIXES):
        return False, "current branch is not approved"

    valid_origins = {
        "https://github.com/bensmullen/personal-finance-app",
        "https://github.com/bensmullen/personal-finance-app.git",
        "git@github.com:bensmullen/personal-finance-app.git",
        "ssh://git@github.com/bensmullen/personal-finance-app.git",
    }
    url = origin_url(root)
    if url not in valid_origins:
        return False, "origin is not the approved repository"

    if args[:1] in (["-u"], ["--set-upstream"]):
        args = args[1:]
    ref = f"refs/heads/{branch}"
    if len(args) != 2 or args[0] != "origin":
        return False, "push must explicitly target only the current task branch at origin"
    spec = args[1]
    if spec not in {branch, "HEAD", f"HEAD:{branch}", f"HEAD:{ref}", f"{branch}:{branch}", f"{branch}:{ref}"}:
        source, separator, destination = spec.partition(":")
        if not separator:
            destination = source
        if not destination or not source or source.startswith(("-", "+")) or destination.startswith(("-", "+")):
            return False, "push must explicitly target only the current task branch at origin"
        full_destination = destination if destination.startswith("refs/") else f"refs/heads/{destination}"
        full_source = source if source.startswith("refs/") else f"refs/heads/{source}"
        if (full_destination == ref or run_git(["check-ref-format", full_destination], root).returncode or
                source != "HEAD" and run_git(["check-ref-format", full_source], root).returncode):
            return False, "push must explicitly target only the current task branch at origin"
        return False, "push may target only the current task branch"
    urls = run_git(["remote", "get-url", "--push", "--all", "origin"], root)
    fetch = run_git(["remote", "get-url", "--all", "origin"], root)
    expected = fetch.stdout.splitlines() if os.environ.get("PFM_POLICY_TEST_ORIGIN") else [url]
    if (urls.returncode or fetch.returncode or len(expected) != 1 or
            urls.stdout.splitlines() != expected or fetch.stdout.splitlines() != expected):
        return False, "origin push destination differs or is ambiguous"
    return True, branch


def safe_pr_create(command, root, expected_branch):
    return safe_pr_create_args(literal_shell_args(command), root, expected_branch)


def safe_pr_create_args(parts, root, expected_branch):
    if len(parts) < 3 or parts[0:3] != ["gh", "pr", "create"]:
        return False, "not a gh pr create command"
    if current_branch(root) != expected_branch:
        return False, "current branch does not match task branch"
    ok, reason = safe_push(f"git push origin {expected_branch}", root, expected_branch)
    if not ok:
        return False, reason
    values = {}
    args = iter(parts[3:])
    for name in args:
        if name in values or name not in {"--repo", "--base", "--head", "--draft", "--title", "--body", "--body-file"}:
            return False, "unsupported or duplicate PR creation option"
        value = True if name == "--draft" else next(args, None)
        if value is None or isinstance(value, str) and (not value or value.startswith("-")):
            return False, "missing or ambiguous PR creation option value"
        values[name] = value
    if "--body" in values and "--body-file" in values:
        return False, "PR creation must use one body source"
    if values.get("--repo") != APPROVED_REPOSITORY or os.environ.get("GH_HOST") not in {None, "github.com"}:
        return False, "PR creation must explicitly select the approved GitHub repository"
    body_path = values.get("--body-file")
    if body_path and (not direct_worktree_path(root, body_path) or not (root / body_path).is_file()):
        return False, "PR body file must be a regular file within this worktree"
    if values.get("--base") != "main":
        return False, "PR creation must explicitly target --base main"
    if values.get("--head") != expected_branch:
        return False, f"PR creation must explicitly use --head {expected_branch}"
    return True, expected_branch


def live_task_issue_error(state):
    issue = state.get("TASK_ISSUE")
    if state.get("NATIVE_CI") and not issue:
        return "NATIVE_CI_AUTHENTICATED_ISSUE_REQUIRED"
    if issue:
        try:
            _, live = read_task_issue(f"PFM_TASK_ISSUE: {issue['number']}", native=bool(state.get("NATIVE_CI")))
        except (TaskIssueError, ValueError) as exc:
            return str(exc)
        if live["sha256"] != issue["sha256"]:
            return "TASK_ISSUE_INTEGRITY: issue body changed since authorization. Submit the live issue in a fresh turn."
    return None


def routine_publication_error(root, payload, state, require_published=False):
    error = git_publication_config_error(root)
    if error:
        return error
    head = git_value(["rev-parse", "--verify", "HEAD"], root)
    try:
        _, index = index_inventory(root)
    except ValueError as error:
        return str(error)
    # The exact check subsumes the weaker tracking check in this same phase.
    error = live_task_issue_error(state) or checkpoint_guard(root, state, exact=require_published)
    if not error and not current_grant(root, payload, state):
        error = receipt_diagnostic(root, state)
    if not error:
        try:
            _, current_index = index_inventory(root)
        except ValueError as error:
            return str(error)
        if (not head or head != git_value(["rev-parse", "--verify", "HEAD"], root) or
                index != current_index or current_branch(root) != state["TARGET_BRANCH"]):
            return "publication HEAD or index changed during admission; preserve the worktree"
    return error


def native_ci_merged_base(root):
    """Only merged, byte-identical framework tooling may admit the experiment."""
    ok, _ = safe_push(f"git push origin {current_branch(root)}", root, current_branch(root))
    if not ok:
        raise ValueError("NATIVE_CI_ORIGIN_UNVERIFIED")
    main = git_value(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], root)
    remote = run_git(["ls-remote", "--exit-code", "origin", "refs/heads/main"], root, bounded=True)
    if (not re.fullmatch(r"[a-f0-9]{40}", main) or remote.returncode or
            remote.stdout.split() != [main, "refs/heads/main"]):
        raise ValueError("NATIVE_CI_MERGED_BASE_UNAVAILABLE")
    # Include every transitive repository import of the ordinary evidence
    # reader and the actual hook entry. The implementing issue is never
    # allowed to qualify its own unmerged policy or observer.
    paths = ["tools/codex", "tools/ci", ".codex", ".github/workflows", "package.json", "package-lock.json"]
    required = [".codex/config.toml", ".github/workflows/test.yml", "tools/ci/verification-plan.mjs",
                "tools/ci/goal-framework-evidence.mjs", "tools/ci/test-shard-config.mjs",
                "tools/ci/collect-test-durations.mjs", "tools/ci/plan-test-shards.mjs",
                "tools/codex/goal-framework/events.mjs", "tools/codex/goal-framework/contracts.mjs",
                "tools/codex/goal-framework/schemas/v1.mjs", "tools/codex/goal-framework/cli-entrypoint.mjs"]
    tree = run_git(["ls-tree", "-r", "-z", main, "--", *required], root, bounded=True)
    entries = tree.stdout.split("\0")[:-1]
    if (tree.returncode or not tree.stdout.endswith("\0") or len(entries) != len(required) or
            any(not re.fullmatch(r"100(?:644|755) blob [a-f0-9]{40}\t[^\0]+", entry) for entry in entries) or
            {entry.split("\t", 1)[1] for entry in entries} != set(required) or
            any(not direct_worktree_path(root, name) or not (root / name).is_file() for name in required)):
        raise ValueError("NATIVE_CI_MERGED_DEPENDENCIES_UNVERIFIED")
    for name in (".codex/hooks/pfm-policy.py", ".codex/hooks/pfm-hook-entry.py",
                 "tools/codex/native-ci-continuation.mjs"):
        result = run_git(["show", f"{main}:{name}"], root, bounded=True)
        if result.returncode or not direct_worktree_path(root, name) or (root / name).read_text() != result.stdout:
            raise ValueError("NATIVE_CI_MERGED_TOOLING_UNVERIFIED")
    untracked = run_git(["ls-files", "--others", "--exclude-standard", "--", *paths], root)
    if (run_git(["diff", "--quiet", "--no-ext-diff", "--no-textconv", main, "--", *paths], root).returncode or
            untracked.returncode or untracked.stdout):
        raise ValueError("NATIVE_CI_MERGED_TOOLING_UNVERIFIED")
    return main


def native_ci_pilot_path(path, pattern=False):
    if path == "test/nativeCiPilot.test.ts":
        return True
    leaf = path.rsplit("/", 1)[-1].casefold()
    if leaf in {"agents.md", "agents.override.md", "package.json", "package-lock.json"}:
        return False
    return bool(re.fullmatch(r"test/fixtures/nativeCiContinuation/pilot/(?:[A-Za-z0-9_-]+/)*"
        r"(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*" + (r"|\*\*" if pattern else "") + r")", path))


def native_ci_opt_in(prompt, metadata, values, paths, root):
    lines = prompt.strip().splitlines()
    markers = [line.partition(":")[2].strip() for line in lines if line.startswith("NATIVE_CI_CONTINUATION:")]
    if not markers:
        return None
    issue = (metadata or {}).get("issue")
    if any(name.startswith("PFM_POLICY_TEST_") for name in os.environ):
        raise ValueError("NATIVE_CI_TEST_SOURCE_FORBIDDEN")
    header = lines[:next((index for index, line in enumerate(lines) if line.rstrip() == "ALLOWED_PATHS:"), len(lines))]
    if (markers != [NATIVE_CI_MODE] or not header or header[0] != "PFM_TASK_V3" or
            not any(line.startswith("NATIVE_CI_CONTINUATION:") for line in header) or any(line.startswith("```") for line in header) or
            not issue or issue["number"] == 466 or values["TASK_KIND"] != "framework" or
            values["DEPENDENCY_POLICY"] != "locked" or
            not all(native_ci_pilot_path(path, pattern=True) for path in paths)):
        raise ValueError("NATIVE_CI_OPT_IN_INVALID: requires a distinct live issue and synthetic nonfinancial pilot paths.")
    if os.environ.get("NODE_OPTIONS") or os.environ.get("NODE_PATH"):
        raise ValueError("NATIVE_CI_OBSERVER_ENVIRONMENT_UNVERIFIED")
    _, authenticated = read_task_issue(f"PFM_TASK_ISSUE: {issue['number']}", native=True)
    if authenticated != issue:
        raise ValueError("NATIVE_CI_ISSUE_IDENTITY_CHANGED")
    base = native_ci_merged_base(root)
    # An already published branch may contain prior synthetic pilot commits.
    # Its entire history above the merged base must obey the same narrow scope.
    commits = run_git(["log", "--format=%H %P", f"{base}..HEAD"], root, bounded=True)
    if commits.returncode or len(commits.stdout.splitlines()) > 20:
        raise ValueError("NATIVE_CI_BASELINE_HISTORY_UNVERIFIED")
    parent = git_value(["rev-parse", "HEAD"], root)
    for line in commits.stdout.splitlines():
        fields = line.split()
        if len(fields) != 2 or fields[0] != parent or any(not native_ci_pilot_path(path) or not allowed(path, paths)
                for path in committed_paths(root, fields[0])):
            raise ValueError("NATIVE_CI_BASELINE_SCOPE_VIOLATION")
        parent = fields[1]
    if parent != base:
        raise ValueError("NATIVE_CI_BASELINE_HISTORY_UNVERIFIED")
    runtime = root / ".codex/runtime"
    if runtime.exists():
        receipts = list(itertools.islice(runtime.glob("*.json"), 257))
        if len(receipts) > 256:
            raise ValueError("NATIVE_CI_RECEIPT_HISTORY_UNVERIFIED")
        for path in receipts:
            if path.name == "latest-task.json":
                continue
            try:
                historical = json.loads(bounded_regular_bytes(path, STATE_MAX_BYTES))
                if historical.get("NATIVE_CI", {}).get("issue") == issue["number"]:
                    raise ValueError("NATIVE_CI_ALREADY_AUTHORIZED")
            except ValueError:
                raise
            except (OSError, AttributeError, TypeError):
                raise ValueError("NATIVE_CI_RECEIPT_HISTORY_UNVERIFIED") from None
    return {"mode": NATIVE_CI_MODE, "issue": issue["number"], "base": base,
            "phase": "IMPLEMENT", "repairs": 0, "probes": 0, "history": [], "pushes": [], "pending": None}


def native_ci_save(root, payload, state):
    prior = prior_state(root, include_closed=True)
    if (not prior or not prior.get("ACTIVE") or not current_grant(root, payload, prior) or
            load_state(root, payload) != prior or
            any(prior.get(key) != state.get(key) for key in ("AUTHORIZATION_ID", "TASK_IDENTITY", "TASK_ISSUE",
                "WORKTREE", "SESSION_ID", "TURN_ID", "BASE_HEAD", "TARGET_BRANCH", "ALLOWED_PATHS", "DEPENDENCY_POLICY"))):
        raise ValueError("NATIVE_CI_RECEIPT_OWNERSHIP_CHANGED")
    save_state(root, payload, state, durable=True)
    if not acknowledge_receipt(root, payload, state, active=True):
        raise ValueError("NATIVE_CI_RECEIPT_ACK_MISSING")


def native_ci_terminal(ci, reason):
    if ci.get("pending"):
        ci["unresolved_tool"] = ci["pending"]
    ci.update(phase="TERMINAL", reason=reason, pending=None, usage_ready=False)


def native_ci_refuse(root, payload, state, reason):
    native_ci_terminal(state["NATIVE_CI"], reason)
    native_ci_save(root, payload, state)
    deny("NATIVE_CI_STOP: " + reason)


def native_ci_source_error(root, state):
    ci = state["NATIVE_CI"]
    if (any(name.startswith("PFM_POLICY_TEST_") for name in os.environ) or
            (state.get("TASK_ISSUE") or {}).get("number") != ci["issue"] or
            ci.get("mode") != NATIVE_CI_MODE or not state.get("ACTIVE") or
            current_branch(root) != state["TARGET_BRANCH"]):
        return "TASK_OR_BRANCH_CHANGED"
    if not (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")):
        return "CI_AUTH_UNAVAILABLE"
    if os.environ.get("NODE_OPTIONS") or os.environ.get("NODE_PATH"):
        return "OBSERVER_ENVIRONMENT_UNVERIFIED"
    if live_task_issue_error(state):
        return "TASK_SOURCE_CHANGED"
    if git_publication_config_error(root) or local_publication_error(root, state):
        return "WORKTREE_OR_SCOPE_CHANGED"
    try:
        if native_ci_merged_base(root) != ci["base"]:
            return "BASE_CHANGED"
    except ValueError:
        return "MERGED_BASE_OR_TOOLING_UNVERIFIED"
    return None


def native_ci_deadline(ci):
    return (time.time() * 1000 >= ci.get("deadline", 0) or
            time.monotonic() >= ci.get("monotonic_deadline", 0))


def native_ci_take_usage(ci):
    return (ci.pop("usage_ready", False) and
            0 <= time.monotonic() - ci.get("usage_observed_mono", 0) <= NATIVE_CI_USAGE_SECONDS)


def native_ci_input_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def native_ci_reserve(root, payload, state, kind):
    ci = state["NATIVE_CI"]
    tool_id = payload.get("tool_use_id")
    if not isinstance(tool_id, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", tool_id):
        raise ValueError("NATIVE_CI_TOOL_ID_MISSING")
    ci["pending"] = {"kind": kind, "tool": payload["tool_name"], "input_digest": native_ci_input_digest(payload["tool_input"]),
                     "tool_use_id": tool_id, "nonce": secrets.token_hex(16)}
    if kind == "goal_stop":
        ci["pending"]["status"] = payload["tool_input"]["status"]
    if kind == "probe":
        ci["pending"]["probe_deadline_ms"] = int(time.time() * 1000) + NATIVE_CI_PROBE_SECONDS * 1000
        ci["pending"]["probe_monotonic_deadline"] = time.monotonic() + NATIVE_CI_PROBE_SECONDS
    ci["admitted_tool_use_id"] = tool_id
    native_ci_save(root, payload, state)
    if ADMISSION_ENTRY_ROOT is not None:
        emit({"pfm_policy_result": "ci", "authorization": state["AUTHORIZATION_ID"]})
    else:
        emit({})


def native_ci_goal_objective(ci):
    return f"PFM issue #{ci['issue']} bounded native CI repair qualification"


def native_ci_current_green(ci):
    row = ci["history"][-1] if ci.get("history") else {}
    return (ci.get("phase") == "TERMINAL" and ci.get("reason") == "PASS" and row.get("status") == "PASS" and
            all(ci.get(key) is not None and row.get(key) == ci[key] for key in ("head", "base", "integration", "run", "workflow", "check_suite")))


def native_ci_live_subject_error(ci, branch):
    """Recheck an already authenticated disposition before repair/publication/Stop."""
    if not ci.get("history"):
        return "CI_EVIDENCE_MISSING"
    row = ci["history"][-1]
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not token:
        return "CI_AUTH_UNAVAILABLE"
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, request, fp, code, message, headers, newurl):
            return None
    opener = urllib.request.build_opener(NoRedirect())
    deadline = time.monotonic() + min(6, admission_remaining())
    def read(route):
        request = urllib.request.Request(f"https://api.github.com/repos/{APPROVED_REPOSITORY}/{route}", headers={
            "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
            "User-Agent": "personal-finance-app-pfm-policy-hook"})
        remaining = min(deadline - time.monotonic(), admission_remaining())
        if remaining <= 0:
            raise TimeoutError("CI subject deadline")
        with opener.open(request, timeout=min(2, remaining)) as response:
            if response.geturl() != request.full_url:
                raise ValueError("CI_PROVIDER_REDIRECT")
            data = response.read(ISSUE_RESPONSE_MAX_BYTES + 1)
        if len(data) > ISSUE_RESPONSE_MAX_BYTES:
            raise ValueError("CI_PROVIDER_LIMIT")
        if time.monotonic() >= deadline:
            raise TimeoutError("CI subject deadline")
        return json.loads(data)
    try:
        pr = read(f"pulls/{ci['pr']}")
        head, base = pr["head"], pr["base"]
        if (pr["number"] != ci["pr"] or pr["state"] != "open" or pr["draft"] is not True or
                head["ref"] != branch or base["ref"] != "main" or head["sha"] != row["head"] or
                base["sha"] != row["base"] or pr["merge_commit_sha"] != row["integration"] or
                head["repo"]["full_name"] != APPROVED_REPOSITORY or base["repo"]["full_name"] != APPROVED_REPOSITORY or
                head["repo"]["id"] != base["repo"]["id"]):
            return "CI_PR_CHANGED"
        run = read(f"actions/runs/{row['run']}")
        associations = run["pull_requests"]
        if (run["id"] != row["run"] or run["run_attempt"] != row["attempt"] or run["status"] != "completed" or
                run["workflow_id"] != row["workflow"] or run["check_suite_id"] != row["check_suite"] or
                run["conclusion"] != ("success" if row["status"] == "PASS" else "failure") or
                run["event"] != "pull_request" or run["path"] != ".github/workflows/test.yml" or
                run["head_sha"] != row["head"] or run["head_branch"] != branch or
                run["repository"]["id"] != base["repo"]["id"] or run["head_repository"]["id"] != base["repo"]["id"] or
                run["repository"]["full_name"] != APPROVED_REPOSITORY or run["head_repository"]["full_name"] != APPROVED_REPOSITORY or
                len(associations) != 1 or associations[0]["number"] != ci["pr"] or
                associations[0]["head"]["sha"] != row["head"] or associations[0]["base"]["sha"] != row["base"] or
                associations[0]["head"]["ref"] != branch or associations[0]["base"]["ref"] != "main" or
                associations[0]["head"]["repo"]["id"] != base["repo"]["id"] or
                associations[0]["base"]["repo"]["id"] != base["repo"]["id"]):
            return "CI_RUN_CHANGED"
        listing = read(f"actions/workflows/test.yml/runs?event=pull_request&head_sha={row['head']}&per_page=50")
        runs = listing["workflow_runs"]
        if (listing["total_count"] != len(runs) or len(runs) > 50 or
                any(item["head_sha"] != row["head"] for item in runs) or
                [tuple(item[key] for key in ("id", "run_attempt", "workflow_id", "check_suite_id", "status", "conclusion"))
                 for item in runs if item["head_branch"] == branch] !=
                [tuple(run[key] for key in ("id", "run_attempt", "workflow_id", "check_suite_id", "status", "conclusion"))]):
            return "CI_RUN_SUPERSEDED"
        listing = read(f"actions/runs/{row['run']}/attempts/{row['attempt']}/jobs?per_page=50")
        jobs = listing["jobs"]
        if (listing["total_count"] != len(jobs) or len(jobs) > 23 or
                any(job["run_id"] != row["run"] or job["run_attempt"] != row["attempt"] or
                    job["head_sha"] != row["head"] or job["status"] != "completed" for job in jobs) or
                sorted((job["id"], job["name"], job["conclusion"]) for job in jobs) !=
                sorted((job["id"], job["name"], job["conclusion"]) for job in row["jobs"])):
            return "CI_JOB_INVENTORY_CHANGED"
    except Exception:
        return "CI_SUBJECT_UNAVAILABLE"
    return None


def native_ci_goal_pre(payload, root, state):
    ci = state["NATIVE_CI"]
    tool = payload["tool_name"]
    arguments = payload["tool_input"]
    if not state.get("ACTIVE") or ci["phase"] == "IMPLEMENT":
        deny("NATIVE_CI_GOAL_INACTIVE: requires the active published task with no outstanding tool.")
        return
    if current_branch(root) != state["TARGET_BRANCH"]:
        native_ci_refuse(root, payload, state, "TASK_OR_BRANCH_CHANGED")
        return
    if tool == "update_goal":
        if ci.get("goal_stopped"):
            deny("NATIVE_CI_GOAL_ALREADY_STOPPED")
            return
        if arguments["status"] == "complete" and not native_ci_current_green(ci):
            deny("NATIVE_CI_GOAL_INCOMPLETE: complete requires verified all-selected green CI.")
            return
        if arguments["status"] == "complete":
            error = native_ci_source_error(root, state) or native_ci_live_subject_error(ci, state["TARGET_BRANCH"])
            status = worktree_status(root)
            if (error or native_ci_deadline(ci) or status.returncode or status.stdout or
                    git_value(["rev-parse", "HEAD"], root) != ci["head"]):
                native_ci_refuse(root, payload, state, error or "CI_COMPLETION_CHANGED")
                return
        if ci["phase"] != "TERMINAL":
            native_ci_terminal(ci, "NATIVE_GOAL_STOPPED")
        elif ci.get("pending"):
            deny("NATIVE_CI_TOOL_RESULT_OUTSTANDING")
            return
        native_ci_reserve(root, payload, state, "goal_stop")
        return
    if ci.get("pending"):
        native_ci_refuse(root, payload, state, "MISSING_OR_CONCURRENT_TOOL_RESULT")
        return
    if ci["phase"] == "TERMINAL":
        deny("NATIVE_CI_STOP: " + ci["reason"])
        return
    if native_ci_deadline(ci):
        native_ci_refuse(root, payload, state, "WALL_TIME_EXHAUSTED")
        return
    if live_task_issue_error(state) or not (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")):
        native_ci_refuse(root, payload, state, "TASK_SOURCE_OR_CREDENTIALS_UNAVAILABLE")
        return
    ci["usage_ready"] = False
    if tool == "create_goal":
        if (ci.get("goal_created") or ci["phase"] != "AWAIT_CI" or
                arguments != {"objective": native_ci_goal_objective(ci), "token_budget": NATIVE_CI_TOKENS}):
            deny("NATIVE_CI_GOAL_INVALID: requires the single issue-bound native Goal and fixed token ceiling.")
            return
        ci["goal_created"] = True
        native_ci_reserve(root, payload, state, "goal")
    elif not ci.get("goal_created"):
        deny("NATIVE_CI_GOAL_MISSING: create the issue-bound native Goal first.")
    else:
        native_ci_reserve(root, payload, state, "goal")


def native_ci_before(root, payload, state, command):
    """Return True when the opt-in gate emitted the tool decision."""
    ci = state.get("NATIVE_CI")
    if not ci or state.get("PREPARED"):
        return False
    phase = ci["phase"]
    parts = literal_shell_args(command) if payload["tool_name"] == "Bash" else []
    pushing = parts[:2] == ["git", "push"]
    creating = parts[:3] == ["gh", "pr", "create"]
    if phase == "IMPLEMENT" and not pushing:
        if creating or command == NATIVE_CI_COMMAND:
            deny("NATIVE_CI_FIRST_PUSH_REQUIRED")
            return True
        error = native_ci_source_error(root, state)
        if error:
            native_ci_refuse(root, payload, state, error)
            return True
        return False
    if ci.get("pending"):
        native_ci_refuse(root, payload, state, "MISSING_OR_CONCURRENT_TOOL_RESULT")
        return True
    if phase == "TERMINAL":
        deny("NATIVE_CI_STOP: " + ci["reason"])
        return True
    if phase != "IMPLEMENT" and native_ci_deadline(ci):
        native_ci_refuse(root, payload, state, "WALL_TIME_EXHAUSTED")
        return True
    head = git_value(["rev-parse", "HEAD"], root)
    if ((phase not in ("IMPLEMENT", "REPAIR_COMMITTED") and head != ci["head"]) or
            (phase == "REPAIR_COMMITTED" and head != ci["repair_head"])):
        native_ci_refuse(root, payload, state, "HEAD_CHANGED")
        return True
    if pushing or creating or command == NATIVE_CI_COMMAND:
        error = native_ci_source_error(root, state)
        if error:
            native_ci_refuse(root, payload, state, error)
            return True
    if pushing:
        status = worktree_status(root)
        if (phase not in ("IMPLEMENT", "REPAIR_COMMITTED") or status.returncode or status.stdout or
                head == state["BASE_HEAD"] or (phase == "REPAIR_COMMITTED" and head == ci["head"])):
            native_ci_refuse(root, payload, state, "PUSH_REQUIRES_NEW_CLEAN_IMPLEMENTATION")
            return True
        if phase == "IMPLEMENT":
            ci["deadline"] = int(time.time() * 1000) + NATIVE_CI_SECONDS * 1000
            ci["monotonic_deadline"] = time.monotonic() + NATIVE_CI_SECONDS
        elif not native_ci_take_usage(ci):
            deny("NATIVE_CI_USAGE_REQUIRED: obtain a fresh native get_goal result before push.")
            return True
        elif native_ci_live_subject_error(ci, state["TARGET_BRANCH"]):
            native_ci_refuse(root, payload, state, "CI_SUBJECT_CHANGED_BEFORE_REPAIR_PUSH")
            return True
        ci["head"] = head
        ci.pop("run", None)
        ci.pop("integration", None)
        ci.pop("workflow", None)
        ci.pop("check_suite", None)
        ci["phase"] = "PUSHING"
        native_ci_reserve(root, payload, state, "push")
        return True
    if creating:
        if phase != "AWAIT_PR" or "--draft" not in parts or ci.get("pr"):
            native_ci_refuse(root, payload, state, "PR_CREATION_NOT_ALLOWED")
        else:
            native_ci_reserve(root, payload, state, "pr")
        return True
    if command == NATIVE_CI_COMMAND:
        status = worktree_status(root)
        if (phase != "AWAIT_CI" or ci["probes"] >= NATIVE_CI_MAX_PROBES or
                publication_tracking_error(root, state, exact=True) or status.returncode or status.stdout):
            native_ci_refuse(root, payload, state, "OBSERVATION_NOT_ADMISSIBLE")
        elif not native_ci_take_usage(ci):
            deny("NATIVE_CI_USAGE_REQUIRED: obtain a fresh native get_goal result before observation.")
        else:
            ci["probes"] += 1
            native_ci_reserve(root, payload, state, "probe")
        return True
    if phase != "REPAIR":
        deny("NATIVE_CI_REPAIR_NOT_GRANTED: await the complete authenticated CI result.")
        return True
    error = native_ci_source_error(root, state)
    if error:
        native_ci_refuse(root, payload, state, error)
        return True
    if not ci.get("repair_started"):
        if native_ci_live_subject_error(ci, state["TARGET_BRANCH"]):
            native_ci_refuse(root, payload, state, "CI_SUBJECT_CHANGED_BEFORE_REPAIR")
            return True
        ci["repair_started"] = True
    if not native_ci_take_usage(ci):
        deny("NATIVE_CI_USAGE_REQUIRED: obtain a fresh native get_goal result before repair mutation.")
        return True
    native_ci_reserve(root, payload, state, "commit" if parts[:2] == ["git", "commit"] else "repair")
    return True


def native_ci_response_values(response):
    values = []
    def collect(value, depth=0):
        if depth > 6 or len(values) >= 48:
            return
        if isinstance(value, dict):
            values.append(value)
            for key in ("output", "stdout", "content", "text", "result", "message"):
                if key in value:
                    collect(value[key], depth + 1)
        elif isinstance(value, list):
            for item in value[:12]:
                collect(item, depth + 1)
        elif isinstance(value, str) and len(value) <= 64000:
            values.append(value)
            try:
                if value.lstrip().startswith("{"):
                    collect(json.loads(value), depth + 1)
            except ValueError:
                pass
    collect(response)
    return values


def native_ci_accept_report(ci, report):
    if (type(report.get("pr")) is not int or report["pr"] != ci["pr"] or report.get("head") != ci["head"] or
            report.get("base") != ci["base"] or type(report.get("attempt")) is not int or report["attempt"] != 1 or
            type(report.get("run")) is not int or report["run"] <= 0 or
            type(report.get("workflow")) is not int or report["workflow"] <= 0 or
            type(report.get("check_suite")) is not int or report["check_suite"] <= 0 or
            not re.fullmatch(r"[a-f0-9]{40}", str(report.get("integration"))) or
            any(ci.get(key) is not None and ci[key] != report[key] for key in ("run", "integration", "workflow", "check_suite")) or
            any(row["run"] == report["run"] or row["check_suite"] == report["check_suite"] or row["integration"] == report["integration"] or
                row["workflow"] != report["workflow"] for row in ci["history"])):
        raise ValueError("CI_IDENTITY_CHANGED")
    for key in ("run", "integration", "workflow", "check_suite"):
        ci[key] = report[key]
    status = report.get("status")
    if status == "PENDING":
        if set(report) != {"authorization", "nonce", "issue", "pr", "head", "base", "integration", "run", "attempt", "workflow", "check_suite", "status"}:
            raise ValueError("PENDING_EVIDENCE_INVALID")
        return
    flags, jobs, shards = report.get("flags"), report.get("jobs"), report.get("shards")
    if (set(report) != {"authorization", "nonce", "issue", "pr", "head", "base", "integration", "run",
                        "attempt", "workflow", "check_suite", "status", "flags", "jobs", "shards", "failure_signatures", "fingerprint"} or
            status not in ("PASS", "FAIL") or not isinstance(flags, dict) or
            set(flags) != set(NATIVE_CI_GATES) or any(type(flag) is not bool for flag in flags.values()) or
            not flags["typecheck"] or not flags["unit"] or
            not isinstance(jobs, list) or not 2 <= len(jobs) <= 23):
        raise ValueError("CI_EVIDENCE_INVALID")
    selected = {"verification-plan", "test"}
    excluded = {"deploy"}
    for gate, names in NATIVE_CI_GATES.items():
        (selected if flags[gate] else excluded).update(names)
        if not flags[gate] and gate in ("unit", "e2e"):
            count = len(names)
            excluded.update((gate, f"{gate} (shard /{count})", f"{gate} (shard ${{{{ matrix.shard }}}}/{count})"))
    by_name = {}
    ids = set()
    for job in jobs:
        if (not isinstance(job, dict) or set(job) != {"id", "name", "conclusion"} or
                type(job["id"]) is not int or job["id"] <= 0 or job["id"] in ids or
                job["name"] in by_name or job["name"] not in selected | excluded or
                job["conclusion"] not in (("success", "failure") if job["name"] in selected else ("skipped",))):
            raise ValueError("CI_JOB_INVALID")
        ids.add(job["id"])
        by_name[job["name"]] = job["conclusion"]
    if not selected.issubset(by_name) or by_name["verification-plan"] != "success":
        raise ValueError("CI_SELECTED_JOB_MISSING")
    selected_shards = selected.intersection(NATIVE_CI_GATES["unit"] + NATIVE_CI_GATES["e2e"])
    if not isinstance(shards, list) or len(shards) != len(selected_shards):
        raise ValueError("CI_SHARD_EVIDENCE_MISSING")
    seen_shards = set()
    assignments = {}
    artifacts = set()
    for row in shards:
        if (not isinstance(row, dict) or set(row) != {"name", "artifact", "digest", "assignment", "outcome"} or
                row["name"] not in selected_shards or row["name"] in seen_shards or
                not re.fullmatch(r"github-artifact:[1-9][0-9]*", str(row["artifact"])) or row["artifact"] in artifacts or
                not re.fullmatch(r"[a-f0-9]{64}", str(row["digest"])) or
                not re.fullmatch(r"[a-f0-9]{64}", str(row["assignment"])) or
                row["outcome"] != ("PASS" if by_name[row["name"]] == "success" else "FAIL")):
            raise ValueError("CI_SHARD_EVIDENCE_INVALID")
        seen_shards.add(row["name"])
        artifacts.add(row["artifact"])
        kind = row["name"].split()[0]
        if assignments.setdefault(kind, row["assignment"]) != row["assignment"]:
            raise ValueError("CI_SHARD_ASSIGNMENT_DRIFT")
    failures = sorted(name for name in selected - {"test"} if by_name[name] == "failure")
    signatures = report["failure_signatures"]
    if (not isinstance(signatures, list) or len(signatures) != len(failures) or
            any(not isinstance(entry, list) or len(entry) != 2 or entry[0] != name or
                not isinstance(entry[1], list) or not 1 <= len(entry[1]) <= 40 or
                any(not isinstance(detail, list) or len(detail) != 2 or type(detail[0]) is not int or
                    (not 1 <= detail[0] <= 64 if name == "typecheck" else detail[0] != 0) or
                    not re.fullmatch(r"[a-f0-9]{64}", str(detail[1])) for detail in entry[1])
                for name, entry in zip(failures, signatures))):
        raise ValueError("CI_FAILURE_EVIDENCE_INCOMPLETE")
    fingerprint = report.get("fingerprint")
    expected_fingerprint = native_ci_input_digest(signatures) if failures else None
    if (by_name["test"] != ("failure" if failures else "success") or
            status != ("FAIL" if failures else "PASS") or
            any(name != "typecheck" and name not in NATIVE_CI_GATES["unit"] for name in failures) or
            fingerprint != expected_fingerprint):
        raise ValueError("CI_AGGREGATE_OR_FINGERPRINT_INVALID")
    ci["history"].append({key: report[key] for key in ("head", "base", "integration", "run", "attempt", "workflow", "check_suite", "status", "flags", "jobs", "shards", "failure_signatures", "fingerprint")})
    if status == "PASS":
        native_ci_terminal(ci, "PASS")
    elif ci["repairs"] >= NATIVE_CI_MAX_REPAIRS:
        native_ci_terminal(ci, "REPAIR_ATTEMPTS_EXHAUSTED")
    elif sum(row["fingerprint"] == fingerprint for row in ci["history"]) >= 3:
        native_ci_terminal(ci, "UNCHANGED_FAILURE_REPEATED_TWICE")
    else:
        ci["repairs"] += 1
        ci["phase"] = "REPAIR"
        ci["repair_started"] = False


def native_ci_post(payload, root, state):
    ci = state.get("NATIVE_CI")
    if not ci or not ci.get("pending"):
        return
    pending = ci["pending"]
    if (pending["tool_use_id"] != payload.get("tool_use_id") or pending["tool"] != payload.get("tool_name") or
            pending["input_digest"] != native_ci_input_digest(payload.get("tool_input"))):
        native_ci_terminal(ci, "TOOL_RESULT_IDENTITY_CHANGED")
        native_ci_save(root, payload, state)
        return
    kind = pending["kind"]
    ci["last_tool"] = {"kind": kind, "tool_use_id": pending["tool_use_id"],
                       "input_digest": pending["input_digest"], "observed_at_ms": int(time.time() * 1000)}
    ci["pending"] = None
    values = native_ci_response_values(payload.get("tool_response"))
    try:
        if current_branch(root) != state["TARGET_BRANCH"]:
            raise ValueError("TASK_OR_BRANCH_CHANGED")
        if kind == "probe" and (time.time() * 1000 >= pending["probe_deadline_ms"] or
                                time.monotonic() >= pending["probe_monotonic_deadline"]):
            raise ValueError("PROBE_TIME_EXHAUSTED")
        observed = any((isinstance(value, str) and value.strip()) or
                       (isinstance(value, dict) and (isinstance(value.get("goal"), dict) or
                        type(value.get("exit_code")) is int or type(value.get("exitCode")) is int)) for value in values)
        if not observed or (native_ci_deadline(ci) and kind != "goal_stop"):
            raise ValueError("MISSING_RESULT_OR_DEADLINE")
        if any((isinstance(value, dict) and (value.get("isError") is True or value.get("is_error") is True or
                any(key in value and (type(value[key]) is not int or value[key] != 0)
                    for key in ("exit_code", "exitCode")))) or (isinstance(value, str) and
                re.search(r"Process exited with code [1-9]\d*", value)) for value in values):
            raise ValueError("TOOL_EXECUTION_FAILED")
        if kind == "push":
            status = worktree_status(root)
            if (git_value(["rev-parse", "HEAD"], root) != ci["head"] or
                    publication_tracking_error(root, state, exact=True) or status.returncode or status.stdout):
                raise ValueError("PUSH_NOT_PROVEN")
            ci["pushes"].append({"head": ci["head"], "at_ms": int(time.time() * 1000)})
            ci["phase"] = "AWAIT_CI" if ci.get("pr") else "AWAIT_PR"
            ci["repair_started"] = False
        elif kind == "pr":
            urls = {int(number) for value in values if isinstance(value, str) for number in
                    re.findall(r"(?m)^https://github\.com/bensmullen/personal-finance-app/pull/([1-9]\d*)$", value.strip())}
            if len(urls) != 1:
                raise ValueError("PR_PUBLICATION_UNPROVEN")
            ci["pr"] = urls.pop()
            ci["phase"] = "AWAIT_CI"
        elif kind in ("goal", "goal_stop"):
            goals = [value["goal"] for value in values if isinstance(value, dict) and isinstance(value.get("goal"), dict)]
            if not goals or any(goal != goals[0] for goal in goals):
                raise ValueError("NATIVE_GOAL_RESULT_UNVERIFIED")
            goal = goals[0]
            tokens = goal.get("tokens_used")
            if (goal.get("objective") != native_ci_goal_objective(ci) or goal.get("token_budget") != NATIVE_CI_TOKENS or
                    type(tokens) is not int or not ci.get("tokens_used", 0) <= tokens <= NATIVE_CI_TOKENS):
                raise ValueError("NATIVE_GOAL_USAGE_UNVERIFIED")
            ci["tokens_used"] = tokens
            if kind == "goal_stop":
                if goal.get("status") != pending["status"]:
                    raise ValueError("NATIVE_GOAL_STOP_UNVERIFIED")
                ci["goal_stopped"] = pending["status"]
            elif goal.get("status") != "active" or tokens >= NATIVE_CI_TOKENS:
                raise ValueError("NATIVE_GOAL_BUDGET_EXHAUSTED_OR_INACTIVE")
            elif pending["tool"] == "get_goal":
                ci["usage_ready"] = True
                ci["usage_observed_mono"] = time.monotonic()
        elif kind == "probe":
            reports = []
            for value in values:
                if isinstance(value, str):
                    for line in value.splitlines():
                        if line.startswith("PFM_NATIVE_CI_RESULT ") and len(line) <= 16000:
                            reports.append(json.loads(line[len("PFM_NATIVE_CI_RESULT "):]))
            if (not reports or not isinstance(reports[0], dict) or any(report != reports[0] for report in reports) or
                    reports[0].get("authorization") != state["AUTHORIZATION_ID"] or
                    reports[0].get("nonce") != pending["nonce"] or reports[0].get("issue") != ci["issue"]):
                raise ValueError("CI_RESULT_UNVERIFIED")
            report = reports[0]
            if report.get("status") == "BLOCKED":
                if (report.get("pr") == ci["pr"] and report.get("head") == ci["head"] and
                        report.get("base") == ci["base"] and type(report.get("run")) is int and report["run"] > 0 and
                        report.get("attempt") == 1 and re.fullmatch(r"[a-f0-9]{40}", str(report.get("integration")))):
                    ci["blocked_observation"] = {key: report[key] for key in ("pr", "head", "base", "run", "attempt", "integration")}
                reason = report.get("reason")
                raise ValueError(reason if isinstance(reason, str) and reason != "PASS" and re.fullmatch(r"[A-Z0-9_]{1,80}", reason)
                                 else "CI_OBSERVATION_UNCERTAIN")
            status = worktree_status(root)
            if (git_value(["rev-parse", "HEAD"], root) != ci["head"] or status.returncode or status.stdout or
                    publication_tracking_error(root, state, exact=True)):
                raise ValueError("CI_HEAD_CHANGED")
            error = native_ci_source_error(root, state)
            if error:
                raise ValueError(error)
            # Validate the shape before recording it, then independently bind
            # the complete disposition to the live PR, run and job inventory.
            candidate = {**ci, "history": list(ci["history"])}
            native_ci_accept_report(candidate, report)
            if report["status"] != "PENDING":
                error = native_ci_live_subject_error(candidate, state["TARGET_BRANCH"])
                if error:
                    raise ValueError(error)
            if native_ci_deadline(candidate):
                raise ValueError("WALL_TIME_EXHAUSTED")
            ci.update(candidate)
        elif kind == "commit":
            head = git_value(["rev-parse", "HEAD"], root)
            status = worktree_status(root)
            if (head == ci["head"] or git_value(["rev-parse", "HEAD^"], root) != ci["head"] or
                    status.returncode or status.stdout):
                raise ValueError("REPAIR_COMMIT_UNVERIFIED")
            ci["repair_head"] = head
            ci["phase"] = "REPAIR_COMMITTED"
        elif kind == "repair" and git_value(["rev-parse", "HEAD"], root) != ci["head"]:
            raise ValueError("REPAIR_HEAD_CHANGED")
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        reason = str(error)
        native_ci_terminal(ci, reason if reason != "PASS" and re.fullmatch(r"[A-Z0-9_]{1,96}", reason) else "UNVERIFIED_TOOL_RESULT")
    native_ci_save(root, payload, state)


def deny(reason):
    emit(
        {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }
        }
    )


def session_start(payload, root):
    owner = prior_state(root, include_closed=True)
    if owner and owner.get("NATIVE_CI") and (owner.get("ACTIVE") or owner.get("PREPARED")):
        emit({"continue": False, "stopReason": "NATIVE_CI_SESSION_REENTRY_FORBIDDEN",
              "systemMessage": "Preserve the existing native CI receipt and worktree for operator recovery."})
        return
    error = git_publication_config_error(root, inspection_only=True)
    if error:
        emit({"continue": False, "stopReason": "ENV_NOT_READY: " + error})
        return
    origin = origin_url(root)
    if origin and APPROVED_REPOSITORY not in origin:
        emit(
            {
                "continue": False,
                "stopReason": "ENV_NOT_READY: origin is not the Personal Finance App repository.",
                "systemMessage": "PFM repository preflight failed.",
            }
        )
        return

    branch = current_branch(root) or "DETACHED"
    head = git_value(["rev-parse", "HEAD"], root) or "unknown"
    status = worktree_status(root)
    if status.returncode:
        emit({"continue": False, "stopReason": "ENV_NOT_READY: Git status is unreadable."})
        return
    dirty = bool(status.stdout)
    linked_worktree = is_linked_worktree(root)
    linked = "yes" if linked_worktree else "no"
    prepared_feature_worktree = linked_worktree and branch.startswith(APPROVED_BRANCH_PREFIXES) and not dirty
    if prepared_feature_worktree:
        bootstrap_context = (
            "This checkout is already a clean linked feature worktree. "
            "Treat Git bootstrap as satisfied for a task whose TARGET_BRANCH matches the current branch. "
            "Do not run tools/codex/bootstrap-pr.sh inside the implementation turn; "
            "UserPromptSubmit will validate task/branch alignment."
        )
    elif linked_worktree and branch.startswith(APPROVED_BRANCH_PREFIXES) and dirty:
        bootstrap_context = (
            "This linked feature worktree contains interrupted or unknown changes. "
            "Resubmit the same PFM task; UserPromptSubmit will attempt guarded continuation recovery "
            "only when active task provenance and authorization can be proven. "
            "Do not run bootstrap or discard work inside the implementation turn."
        )
    else:
        bootstrap_context = (
            "This checkout is not a prepared clean linked feature worktree. "
            "Git bootstrap is an external operator action that must happen before an implementation turn. "
            "Do not run tools/codex/bootstrap-pr.sh from inside the implementation turn; "
            "the operator should prepare/reopen the reported worktree."
        )
    context = (
        f"PFM repo state: root={root} branch={branch} head={head} "
        f"dirty={'yes' if dirty else 'no'} linked_worktree={linked}. "
        f"{bootstrap_context} "
        "Node/npm/dependencies are not implementation-start requirements; GitHub CI owns verification."
    )
    emit(
        {
            "continue": True,
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": context,
            },
        }
    )


def native_goal_ci_marker_lines(text):
    return [line for line in text.splitlines() if re.match(r"NATIVE_GOAL_CI_REPAIR[ \t]*:", line)]


def native_goal_ci_admission_error(prompt, task_prompt, metadata):
    if native_goal_ci_marker_lines(prompt):
        return "NATIVE_GOAL_CI_ISSUE_ONLY: put the opt-in on the original open V3 issue."
    markers = native_goal_ci_marker_lines(task_prompt or "")
    if not markers:
        return None
    if not (metadata or {}).get("issue"):
        return "NATIVE_GOAL_CI_ISSUE_ONLY: put the opt-in on the original open V3 issue."
    section_headers = {f"{name}:" for name in REQUIRED_SECTIONS}
    header = []
    for line in task_prompt.splitlines():
        if line.rstrip() in section_headers:
            break
        if line.strip():
            header.append(line)
    if (markers != [NATIVE_GOAL_CI_MARKER] or not header or header[0] != "PFM_TASK_V3" or
            NATIVE_GOAL_CI_MARKER not in header):
        return "NATIVE_GOAL_CI_MARKER_INVALID: use one exact marker in the original V3 issue header."
    # A Goal on this thread is insufficient. A trusted host lifecycle event
    # must establish which next turn may inherit the current writer. Until
    # qualified, refuse before preparing, checkpointing or transferring one.
    return ("NATIVE_GOAL_CI_RUNTIME_UNQUALIFIED: authenticated native turn handoff, "
            "sandbox GitHub reads and managed exact-head review are required.")


def user_prompt(payload, root):
    prompt = str(payload.get("prompt") or "")
    try:
        task_prompt, attachment_metadata = find_task_prompt(prompt)
    except (TaskAttachmentError, TaskIssueError, ValueError) as exc:
        emit({"decision": "block", "reason": str(exc)})
        return

    error = native_goal_ci_admission_error(prompt, task_prompt, attachment_metadata)
    if error:
        emit({"decision": "block", "reason": error})
        return

    if task_prompt is None:
        owner = prior_state(root, include_closed=True)
        closed = owner is not None and not owner.get("ACTIVE") and not owner.get("PREPARED")
        recovery_hint = (
            " A previous PFM task has stopped and its authorization is closed. "
            "After the operator verifies a clean/upstream-synchronized worktree, "
            "start a fresh Codex chat in that worktree and submit the live "
            f"PFM_TASK_ISSUE: {owner['TASK_ISSUE']['number']} pointer."
            if closed and isinstance(owner.get("TASK_ISSUE"), dict)
            else ""
        )
        emit(
            {
                "hookSpecificOutput": {
                    "hookEventName": "UserPromptSubmit",
                    "additionalContext": (
                        "No PFM task authorization is active. This turn is read-only: "
                        "do not edit, install, test, build, commit, or push."
                        + recovery_hint
                    ),
                }
            }
        )
        return

    errors, values, writes = validate_task(task_prompt)
    if errors:
        emit({"decision": "block", "reason": "Invalid PFM task contract: " + "; ".join(errors)})
        return

    config_error = git_publication_config_error(root)
    if config_error:
        emit({"decision": "block", "reason": "STATE_RECOVERY_REQUIRED: " + config_error})
        return
    branch = current_branch(root) or "DETACHED"
    target = values["TARGET_BRANCH"]
    if branch != target:
        emit(
            {
                "decision": "block",
                "reason": (
                    f"TASK_BRANCH_MISMATCH: root={root} current branch is {branch}; task requires {target}. "
                    "Prepare/resume the branch with tools/codex/bootstrap-pr.sh and open the reported worktree."
                ),
            }
        )
        return

    state = task_receipt(task_prompt, attachment_metadata, values, writes, root,
                         git_value(["rev-parse", "HEAD"], root),
                         str(payload.get("session_id") or "session"),
                         str(payload.get("turn_id") or "turn"))
    prior = prior_state(root)
    pointer = root / '.codex/runtime/latest-task.json'
    receipt_exists = pointer.exists() or pointer.is_symlink()
    owner = prior_state(root, include_closed=True)
    if receipt_exists and not owner:
        emit({"decision": "block", "reason": receipt_diagnostic(root, state) + " Missing valid prior provenance."})
        return
    if owner and owner.get("MEDIATOR") is not None and (owner["ACTIVE"] or owner.get("PREPARED")):
        emit({"decision": "block", "reason": "MEDIATOR_OWNERSHIP: preserve the mediated task receipt."})
        return
    if owner and owner.get("NATIVE_CI") and (owner.get("ACTIVE") or owner.get("PREPARED")):
        emit({"decision": "block", "reason": "NATIVE_CI_ACTIVE: preserve the owning turn and its finite budget; no reauthorization or transfer."})
        return
    if owner and owner.get("NATIVE_CI") and (state.get("TASK_ISSUE") or {}).get("number") == owner["NATIVE_CI"]["issue"]:
        emit({"decision": "block", "reason": "NATIVE_CI_ALREADY_AUTHORIZED: no reuse of a historical experiment receipt."})
        return
    try:
        opt_in = native_ci_opt_in(task_prompt, attachment_metadata, values, writes, root)
    except ValueError as error:
        emit({"decision": "block", "reason": str(error)})
        return
    if opt_in:
        if owner and owner.get("NATIVE_CI"):
            emit({"decision": "block", "reason": "NATIVE_CI_ALREADY_AUTHORIZED: no reuse of a historical experiment receipt."})
            return
        state["NATIVE_CI"] = opt_in
    if (owner is not None and not owner.get("ACTIVE") and not owner.get("PREPARED") and
            owner.get("SESSION_ID") == state["SESSION_ID"]):
        emit({"decision": "block", "reason": (
            "Closed PFM task session: start a NEW Codex conversation in the verified worktree "
            "and submit the live task authorization. Preserve the closed receipt; "
            "a new turn in this conversation does not create a new session."
        )})
        return
    if state_path(root, payload).exists():
        emit({"decision": "block", "reason": "Duplicate PFM authorization for this session and turn."})
        return
    if not receipt_exists:
        for path in (root / '.codex/runtime').glob('*.json'):
            try:
                orphan = json.loads(path.read_text())
            except Exception:
                continue
            if orphan.get('ACTIVE'):
                emit({"decision": "block", "reason": receipt_diagnostic(root, state) + " Missing receipt with active prior provenance."})
                return
            if orphan.get("PREPARED"):
                emit({"decision": "block", "reason": receipt_diagnostic(root, state) + " Missing receipt with prepared prior provenance."})
                return
    if prior and prior.get('SESSION_ID') != state['SESSION_ID']:
        emit({"decision": "block", "reason": receipt_diagnostic(root, state) + " Active foreign writer; activation refused."})
        return
    # A terminal BLOCKED/COMPLETE stop closes the old grant. Reauthorization is
    # allowed only on a newly validated task turn, and only from a truly shared
    # clean checkpoint; never inherit a stale local tracking ref as provenance.
    if owner and owner.get("TARGET_BRANCH") != target:
        emit({"decision": "block", "reason": receipt_diagnostic(root, state) + " Receipt branch mismatch."})
        return
    if owner and owner.get("PREPARED"):
        error = prepared_local_error(root, owner)
        if error:
            emit({"decision": "block", "reason": "STATE_RECOVERY_REQUIRED: " + error})
            return
    try:
        index_inventory(root)
    except ValueError as error:
        emit({"decision": "block", "reason": "STATE_RECOVERY_REQUIRED: " + str(error)})
        return
    status = worktree_status(root)
    if status.returncode:
        emit({"decision": "block", "reason": "STATE_RECOVERY_REQUIRED: Git status is unreadable."})
        return
    dirty = bool(status.stdout)
    closed_owner = owner is not None and not owner.get("ACTIVE") and not owner.get("PREPARED")
    unpublished_closed_base = (closed_owner and owner["BASE_HEAD"] == state["BASE_HEAD"] and
                               not git_value(["rev-parse", "@{u}"], root))
    closed_published = closed_owner and not dirty and not unpublished_closed_base
    if closed_published:
        if not clean_closed_checkpoint(root, state):
            emit({"decision": "block", "reason": (
                "STATE_RECOVERY_REQUIRED: closed task checkpoint is not proven clean and "
                "synchronized with the live origin branch. Preserve receipts and work; "
                "perform read-only Git/receipt diagnosis and operator-owned bootstrap "
                "before opening a fresh Codex chat. Do not delete receipts or reset."
            )})
            return
    if prior:
        if prior.get("TASK_IDENTITY") != state["TASK_IDENTITY"]:
            emit({"decision": "block", "reason": receipt_diagnostic(root, state) + " Task provenance differs."})
            return
        state["ACTIVE"] = True
        state["PREPARED"] = False
        state["BASE_HEAD"] = prior["BASE_HEAD"]
    # Also retry an interrupted checkpoint push when its local commit is clean.
    pending = (prior and prior.get("TASK_IDENTITY") == state["TASK_IDENTITY"] and
               git_value(["rev-parse", "HEAD"], root) != git_value(["rev-parse", "@{u}"], root) and
               "PFM-Checkpoint: true" in git_value(["log", "-1", "--format=%B"], root))
    if dirty or pending or (prior and state["BASE_HEAD"] != git_value(["rev-parse", "HEAD"], root)):
        if not prior or prior.get("TASK_IDENTITY") != state["TASK_IDENTITY"] or prior.get("TARGET_BRANCH") != target:
            emit({"decision": "block", "reason": "STATE_RECOVERY_REQUIRED: STATE_DIRTY has no matching active prior task provenance; preserve work for operator recovery."})
            return
        state["BASE_HEAD"] = prior["BASE_HEAD"]
        error = checkpoint(root, prior, state)
        if error:
            emit({"decision": "block", "reason": error})
            return
        state["BASE_HEAD"] = git_value(["rev-parse", "HEAD"], root)
    if not prior:
        if closed_published:
            # Same locked authorization transaction: the exact live ref
            # observation already succeeded. Recheck the pinned local state,
            # origin/tracking configuration and historical receipt before save.
            error = prepared_local_error(root, state)
            if not error:
                ok, reason = safe_push(f"git push origin {target}", root, target)
                if not ok:
                    error = reason
            if not error and (
                    not tracking_configuration_matches(root, target) or
                    git_value(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], root) != f"origin/{target}" or
                    git_value(["rev-parse", "@{u}"], root) != state["BASE_HEAD"]):
                error = "closed task tracking changed during authorization"
            if not error and prior_state(root, include_closed=True) != owner:
                error = "closed task receipt changed during authorization"
        else:
            state["BASE_HEAD"] = git_value(["rev-parse", "HEAD"], root)
            error = prepared_checkpoint_error(root, state, capture_index=True)
        if error:
            reason = "closed task checkpoint: " if closed_owner else ""
            emit({"decision": "block", "reason": "STATE_RECOVERY_REQUIRED: " + reason + error})
            return
    save_state(root, payload, state)

    issue_metadata = state.get("TASK_ISSUE")
    attachment_source = state.get("TASK_ATTACHMENT") is not None
    if issue_metadata is not None:
        source = f" from repository GitHub issue #{issue_metadata['number']}"
    elif attachment_source:
        source = " from a trusted attachment"
    else:
        source = ""
    context = (
        f"PFM task authorization accepted{source}. Repository edits are restricted to ALLOWED_PATHS. "
        + ("Writer ownership begins at the first permitted mutation. " if state["PREPARED"] else "")
        + "Use apply_patch for repository file edits. Optional bounded preflight only: "
        "node tools/codex/limited-local-verification.mjs [directly affected test/name.test.ts]; "
        "one invocation and one correction retry after FAIL. No other local verification or installs. "
        "Before stopping, report either TASK_STATUS: COMPLETE with ACCEPTANCE_STATUS: SATISFIED, "
        "or TASK_STATUS: BLOCKED with BLOCKER:/LOOKUP_REQUIRED:. "
        "COMPLETE is accepted only after the task branch is clean, contains an implementation commit, "
        "and is pushed/up-to-date with its origin tracking branch."
    )
    if issue_metadata is not None:
        if state.get("NATIVE_CI"):
            context += ("\nNamed synthetic native CI opt-in admitted from merged main. Publish one draft PR, "
                        "then create the native Goal with objective " + native_ci_goal_objective(state["NATIVE_CI"]) +
                        f" and token_budget {NATIVE_CI_TOKENS}. Obtain a fresh native get_goal result before each "
                        "observation or repair tool. Use exactly " + NATIVE_CI_COMMAND +
                        ". Stay in this turn. On complete red CI, repair only original paths and publish one new clean commit. "
                        "On green or any uncertain/exhausted result, mark the Goal complete or blocked as appropriate and Stop.")
        if closed_owner and owner.get("TASK_IDENTITY") == state["TASK_IDENTITY"]:
            additions = [path for path in writes if path not in owner.get("ALLOWED_PATHS", [])]
            context += (
                "\nClosed-task reauthorization: a NEW, live GitHub issue grant has replaced "
                "the previously closed receipt. Ignore the former scope. "
                f"Updated ALLOWED_PATHS count={len(writes)}, "
                f"issue_sha256={issue_metadata['sha256']}. "
                + ("Newly permitted paths: " + ", ".join(additions) + ". " if additions else "")
                + "This is not permission to revive the old turn or bypass Git ownership."
            )
        context += (
            "\n\nThe complete repository-owned task contract follows. Treat this as the authoritative "
            "implementation handoff for the current task; do not ask the user to paste it again.\n\n"
            + task_prompt
        )
    emit(
        {
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": context,
            }
        }
    )


def pre_tool(payload, root):
    tool = payload.get("tool_name")
    tool_input = payload.get("tool_input")
    if tool in ("spawn_agent", "Agent"):
        deny("Subagents are disabled for PFM implementation turns.")
        return
    if tool == "github_issue_read":
        # Legacy read-only lookup envelope. MCP tools and aliases are not inferred.
        if (not isinstance(tool_input, dict) or set(tool_input) != {"number"} or
                type(tool_input["number"]) is not int or tool_input["number"] <= 0):
            deny("TOOL_INPUT_INVALID: GitHub issue lookup requires one positive issue number.")
        else:
            emit({})
        return
    # Native Goals update thread-local objective state, not repository content.
    # Exact built-in tool names are stable across Codex's goals namespace;
    # these calls grant neither V3 writer ownership nor CI/repair authority.
    if tool in ("get_goal", "create_goal", "update_goal"):
        if not isinstance(tool_input, dict):
            deny("GOAL_INPUT_INVALID: expected native Goal arguments.")
            return
        if tool == "get_goal":
            valid = not tool_input
        elif tool == "create_goal":
            objective = tool_input.get("objective")
            budget = tool_input.get("token_budget")
            valid = (
                set(tool_input) <= {"objective", "token_budget"} and
                isinstance(objective, str) and
                0 < len(objective.strip()) <= 8192 and
                "\0" not in objective and
                (budget is None or (type(budget) is int and 0 < budget <= 1_000_000))
            )
        else:
            valid = (set(tool_input) == {"status"} and
                     tool_input["status"] in ("complete", "blocked", "paused"))
        if not valid:
            deny("GOAL_INPUT_INVALID: unsupported Goal operation or arguments.")
        else:
            state = load_state(root, payload)
            if state and state.get("NATIVE_CI"):
                if not current_grant(root, payload, state):
                    deny(receipt_diagnostic(root, state))
                else:
                    native_ci_goal_pre(payload, root, state)
            else:
                emit({})
        return
    if tool not in ("Bash", "apply_patch"):
        deny("TOOL_UNSUPPORTED: PFM has no admission rule for this tool identity.")
        return
    if (not isinstance(tool_input, dict) or set(tool_input) != {"command"} or
            not isinstance(tool_input["command"], str) or not tool_input["command"] or
            "\0" in tool_input["command"]):
        deny("TOOL_INPUT_INVALID: expected a nonempty command string in the supported tool envelope.")
        return
    command = tool_input["command"]
    if tool == "Bash" and read_only_shell(command):
        error = git_shell_inspection_error(root, command)
        if error:
            deny(error)
        else:
            emit({})
        return
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not Path(cwd).is_absolute() or Path(cwd).resolve() != root.resolve():
        deny("TOOL_WORKTREE_MISMATCH: mutation and diagnostics require the exact worktree root.")
        return
    identities = [payload.get("session_id"), payload.get("turn_id")]
    if any(not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", value)
           for value in identities):
        deny("TOOL_IDENTITY_INVALID: missing or malformed session or turn identity.")
        return
    state = load_state(root, payload)
    if state and state.get("MEDIATOR") is not None:
        deny("MEDIATOR_OWNERSHIP: native tools cannot mutate a mediated task.")
        return

    # One strictly read-only diagnostic, usable even after a task receipt
    # closes. Never authorize a modified script or launcher from a task branch.
    # No reservation, writer admission, tests, installs or receipt writes.
    diagnostic = "python3 tools/codex/node-environment-diagnostic.py"
    if tool == "Bash" and "node-environment-diagnostic.py" in command:
        if command != diagnostic:
            deny("Only the exact read-only Node diagnostic command is permitted.")
            return
        error = git_publication_config_error(root, inspection_only=True)
        if error:
            deny(error)
            return
        trusted_origins = {
            "https://github.com/bensmullen/personal-finance-app",
            "https://github.com/bensmullen/personal-finance-app.git",
            "git@github.com:bensmullen/personal-finance-app.git",
            "ssh://git@github.com/bensmullen/personal-finance-app.git",
        }
        if origin_url(root) not in trusted_origins:
            deny("Node diagnostic requires the exact approved repository origin.")
            return
        for name in ("tools/codex/node-environment-diagnostic.py",
                     "tools/codex/limited-local-verification-launcher.py"):
            trusted = run_git(["show", f"origin/main:{name}"], root)
            local = root / name
            if (trusted.returncode or not local.is_file() or local.is_symlink() or
                    local.read_text() != trusted.stdout):
                deny("Node diagnostic and launcher must equal trusted merged origin/main.")
                return
        emit({})
        return

    current = state is not None and current_grant(root, payload, state)
    matching_branch = current and current_branch(root) == state["TARGET_BRANCH"]
    if not matching_branch:
        if state is None:
            deny("No active PFM task authorization. Bash is limited to verified read-only inspection.")
        elif not current:
            deny(receipt_diagnostic(root, state))
        else:
            deny("TASK_BRANCH_DRIFT: current branch no longer matches the authorized task branch.")
        return

    if tool == "Bash" and state.get("PREPARED"):
        if not safe_mkdir(command, root, state["ALLOWED_PATHS"]):
            deny("Prepared task Bash requires a verified read-only command or authorized mkdir -p. Use apply_patch for file edits.")
            return
        if all((root / path).is_dir() for path in literal_shell_args(command)[2:]):
            deny("All requested directories already exist. No writer was admitted.")
            return
    attachment_error = attachment_integrity_error(state)
    if attachment_error:
        deny(attachment_error)
        return

    if tool == "Bash":
        parts = literal_shell_args(command)
        if command == NATIVE_CI_COMMAND:
            if not state.get("NATIVE_CI"):
                deny("NATIVE_CI_DEFAULT_OFF: CI observation requires the merged, named task opt-in.")
            else:
                native_ci_before(root, payload, state, command)
            return
        if parts[:1] == ["gh"] and parts[:3] != ["gh", "pr", "create"]:
            deny('GitHub CLI is publication-only; CI polling/watching is prohibited.')
            return
        if re.search(r'(^|\s)(node|npx|bash|sh|env|python[0-9]*)[ \t]+[^\n]*limited-local-verification', command):
            error = limited_preflight(command, root, payload, state)
            if error:
                deny(error)
            elif native_ci_before(root, payload, state, command):
                return
            else:
                save_state(root, payload, state)
                emit({})
            return
        if is_local_verification(command):
            deny("Local tests/builds/validators/benchmarks/dev servers are prohibited; GitHub CI owns verification.")
            return
        if is_install(command):
            deny("Dependency installation/package-manager changes are prohibited during implementation.")
            return
        if is_forbidden_git_state_change(command):
            deny("Git branch/worktree/history mutation is blocked inside an active task. Use the bootstrap helper before the task.")
            return
        if parts[:2] == ["git", "update-index"]:
            paths = parts[4:] if parts[3:4] == ["--"] else parts[3:]
            if (len(parts) < 4 or parts[2] not in {"--chmod=+x", "--chmod=-x"} or
                    not scoped_git_paths(paths, root, state)):
                deny("git update-index is allowed only for --chmod on authorized paths.")
                return
        elif parts[:2] == ["git", "add"]:
            paths = parts[3:] if parts[2:3] == ["--"] else parts[2:]
            if parts[2:] != ["-A"] and not scoped_git_paths(paths, root, state):
                deny("git add requires scoped paths or the exact -A operation.")
                return
        elif parts[:2] == ["git", "commit"]:
            if len(parts) != 4 or parts[2] != "-m" or not parts[3].strip():
                deny("git commit requires exactly one explicit -m message.")
                return
        elif parts[:2] == ["git", "push"]:
            failure = actionable_preflight_failure(root, state)
            if failure:
                deny(failure)
                return
            ok, reason = safe_push(command, root, state["TARGET_BRANCH"])
            if not ok:
                deny("Unsafe git push blocked: " + reason)
                return
        elif parts[:3] == ["gh", "pr", "create"]:
            ok, reason = safe_pr_create(command, root, state["TARGET_BRANCH"])
            if not ok:
                deny("Unsafe PR creation blocked: " + reason)
                return
        elif not safe_mkdir(command, root, state["ALLOWED_PATHS"]):
            deny("Repository file edits must use apply_patch so ALLOWED_PATHS can be enforced before mutation.")
            return
        if parts[:1] in (["git"], ["gh"]):
            error = routine_publication_error(root, payload, state, require_published=parts[0] == "gh")
            if error:
                deny(error)
                return

    if tool == "apply_patch":
        try:
            paths = patch_paths(command)
        except ValueError:
            deny("TOOL_INPUT_INVALID: unsupported patch envelope or directive.")
            return
        if not paths:
            deny("Patch must identify at least one repository file.")
            return
        for path in paths:
            if state.get("NATIVE_CI") and not native_ci_pilot_path(path):
                if state.get("ACTIVE"):
                    native_ci_refuse(root, payload, state, "SCOPE_VIOLATION")
                else:
                    deny("NATIVE_CI_SCOPE_VIOLATION")
                return
            if not direct_worktree_path(root, path):
                if state.get("NATIVE_CI") and state["NATIVE_CI"]["phase"] != "IMPLEMENT" and state.get("ACTIVE"):
                    native_ci_refuse(root, payload, state, "SCOPE_VIOLATION")
                else:
                    deny(f"Patch path must stay within this worktree: {path}")
                return
            if not allowed(path, state["ALLOWED_PATHS"]):
                if state.get("NATIVE_CI") and state["NATIVE_CI"]["phase"] != "IMPLEMENT":
                    native_ci_refuse(root, payload, state, "SCOPE_VIOLATION")
                else:
                    deny(f"Out-of-scope edit blocked: {path}")
                return
            if is_control_path(path) and state["TASK_KIND"] != "framework":
                deny(f"Protected framework edit blocked: {path}")
                return

    if native_ci_before(root, payload, state, command):
        return

    if state.get("PREPARED"):
        if state.get("TURN_ID") != payload["turn_id"]:
            deny("TOOL_IDENTITY_INVALID: prepared receipt has no matching turn identity.")
            return
        error = live_task_issue_error(state)
        if error:
            deny(error)
            return
        error = prepared_checkpoint_error(root, state)
        if error:
            deny("STATE_RECOVERY_REQUIRED: " + error)
            return
        error = prepared_local_error(root, state)
        if error:
            deny("STATE_RECOVERY_REQUIRED: " + error)
            return
        if not current_grant(root, payload, state):
            deny(receipt_diagnostic(root, state))
            return
        state["ACTIVE"] = True
        state["PREPARED"] = False
        if state.get("NATIVE_CI"):
            error = native_ci_source_error(root, state)
            if error:
                deny("NATIVE_CI_ADMISSION_CHANGED: " + error)
                return
        state["ADMISSION_TOOL_USE_ID"] = payload.get("tool_use_id")
        save_state(root, payload, state, durable=True)
        admission_remaining()
        if not acknowledge_receipt(root, payload, state, active=True):
            deny("WRITER_ADMISSION_READBACK_FAILED: preserve the receipt and worktree.")
            return
        if ADMISSION_ENTRY_ROOT is not None:
            emit({"pfm_policy_result": "writer", "authorization": state["AUTHORIZATION_ID"]})
            return
    emit({})


def permission_request(payload, root):
    if str(payload.get("tool_name") or "") != "Bash":
        emit({})
        return
    # PermissionRequest carries native approval metadata alongside the command.
    # Only PreToolUse uses the command-only tool envelope.
    tool_input = payload.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(command, str) or not command or "\0" in command:
        emit({"hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": {"behavior": "deny", "message": "TOOL_INPUT_INVALID: unsupported Bash permission envelope."},
        }})
        return
    parts = literal_shell_args(command)
    if read_only_shell(command):
        error = None
        if parts[:1] == ["git"]:
            workdir = tool_input.get("workdir")
            if workdir is None:
                workdir = payload.get("cwd")
            if (not isinstance(workdir, str) or "\0" in workdir or
                    not Path(workdir).is_absolute() or not Path(workdir).is_dir()):
                error = "TOOL_WORKTREE_MISMATCH: Git inspection requires a valid absolute execution workdir."
            else:
                error = git_shell_inspection_error(Path(workdir), command)
        if error:
            emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                        "decision": {"behavior": "deny", "message": error}}})
        else:
            emit({})
        return
    if root is None:
        emit({})
        return
    is_push = parts[:2] == ["git", "push"]
    is_pr_create = parts[:3] == ["gh", "pr", "create"]
    state = load_state(root, payload)
    if not (state and state.get("MEDIATOR") is None and state.get("ACTIVE") and current_grant(root, payload, state) and
            current_branch(root) == state["TARGET_BRANCH"]):
        reason = receipt_diagnostic(root, state) if state else "No active PFM task authorization."
        emit({"hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": {"behavior": "deny", "message": reason},
        }})
        return
    ci = state.get("NATIVE_CI")
    if command == NATIVE_CI_COMMAND or (ci and (is_push or is_pr_create or ci["phase"] != "IMPLEMENT")):
        pending = (ci or {}).get("pending") or {}
        expected = ("probe" if command == NATIVE_CI_COMMAND else "push" if is_push else
                    "pr" if is_pr_create else "commit" if parts[:2] == ["git", "commit"] else "repair")
        cwd = tool_input.get("workdir", payload.get("cwd"))
        if (pending.get("kind") != expected or pending.get("tool") != "Bash" or
                pending.get("tool_use_id") != payload.get("tool_use_id") or
                pending.get("input_digest") != native_ci_input_digest({"command": command}) or
                not isinstance(cwd, str) or Path(cwd).resolve() != root.resolve() or native_ci_deadline(ci) or
                (expected == "probe" and (time.time() * 1000 >= pending.get("probe_deadline_ms", 0) or
                                          time.monotonic() >= pending.get("probe_monotonic_deadline", 0)))):
            emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {
                "behavior": "deny", "message": "NATIVE_CI_ADMISSION_REQUIRED: no matching bounded tool reservation."}}})
            return
        # The normal runtime approval layer still owns sandbox permission.
        error = native_ci_source_error(root, state)
        if error or not current_grant(root, payload, state):
            emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {
                "behavior": "deny", "message": "NATIVE_CI_ADMISSION_CHANGED"}}})
            return
    if not is_push and not is_pr_create:
        emit({})
        return

    attachment_error = attachment_integrity_error(state)
    if attachment_error:
        emit(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": {"behavior": "deny", "message": attachment_error},
                }
            }
        )
        return

    ok, reason = (
        safe_push(command, root, state["TARGET_BRANCH"])
        if is_push
        else safe_pr_create(command, root, state["TARGET_BRANCH"])
    )
    label = "push" if is_push else "PR creation"
    if is_push:
        failure = actionable_preflight_failure(root, state)
        if failure:
            ok, reason = False, failure
    if ok:
        cwd = payload.get("cwd")
        workdir = tool_input.get("workdir")
        if workdir is None:
            workdir = cwd
        whole_worktree = all(isinstance(value, str) and Path(value).resolve() == root.resolve()
                             for value in (cwd, workdir))
        reason = (routine_publication_error(root, payload, state, require_published=is_pr_create)
                  if whole_worktree else "publication requires the exact worktree root")
        ok = reason is None
    if not current_grant(root, payload, state):
        ok, reason = False, receipt_diagnostic(root, state)
    decision = {"behavior": "allow"} if ok else {"behavior": "deny", "message": f"Unsafe {label} blocked: {reason}"}
    emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}})


def post_tool(payload, root):
    state = load_state(root, payload)
    if state is None or state.get("MEDIATOR") is not None or not current_grant(root, payload, state):
        if state and state.get("NATIVE_CI") and state.get("ACTIVE"):
            emit({"continue": False, "stopReason": "NATIVE_CI_RECEIPT_OWNERSHIP_CHANGED"})
        else:
            emit({})
        return

    if state.get("PREPARED"):
        error = prepared_local_error(root, state)
        if error and current_grant(root, payload, state):
            emit({
                "continue": False,
                "stopReason": "STATE_RECOVERY_REQUIRED: " + error,
                "systemMessage": "Prepared checkpoint changed before writer admission. Preserve Git changes and receipts for operator diagnosis.",
            })
        else:
            emit({})
        return

    config_error = git_publication_config_error(root, inspection_only=True)
    if config_error:
        emit({"continue": False, "stopReason": "STATE_RECOVERY_REQUIRED: " + config_error})
        return
    command = str((payload.get("tool_input") or {}).get("command") or "")
    used = state.get("PREFLIGHT") or {}
    if (state.get("ACTIVE") and payload.get("tool_name") == "Bash" and
            re.fullmatch(
                r"(?:node tools/codex/limited-local-verification\.mjs|"
                r"python3 tools/codex/limited-local-verification-launcher\.py)"
                r"(?: test/[A-Za-z0-9_/-]+\.test\.ts)?", command) and
            used.get("command", command) == command and
            used.get("result", {}).get("status") == "INCOMPLETE" and
            not used["result"].get("host_observed")):
        result = observe_preflight_response(payload.get("tool_response"), state, payload.get("tool_use_id"), command)
        if result["host_observed"]:
            used["result"] = result
            save_state(root, payload, state)

    attachment_error = attachment_integrity_error(state)
    if attachment_error:
        emit(
            {
                "continue": False,
                "stopReason": attachment_error,
                "systemMessage": "PFM attachment integrity guard stopped the turn.",
            }
        )
        return

    changed = changed_paths(root, state["BASE_HEAD"])
    bad = [path for path in changed if not allowed(path, state["ALLOWED_PATHS"]) or
           (state.get("NATIVE_CI") and not native_ci_pilot_path(path))]
    if bad:
        if state.get("NATIVE_CI"):
            native_ci_terminal(state["NATIVE_CI"], "SCOPE_VIOLATION")
            native_ci_save(root, payload, state)
        emit(
            {
                "continue": False,
                "stopReason": "SCOPE_VIOLATION: " + ", ".join(bad),
                "systemMessage": "PFM scope guard stopped the turn. Out-of-scope tracked or untracked changes were detected.",
            }
        )
        return

    controls = [path for path in changed if is_control_path(path)]
    if controls and state["TASK_KIND"] != "framework":
        if state.get("NATIVE_CI"):
            native_ci_terminal(state["NATIVE_CI"], "CONTROL_PATH_VIOLATION")
            native_ci_save(root, payload, state)
        emit(
            {
                "continue": False,
                "stopReason": "CONTROL_PATH_VIOLATION: " + ", ".join(controls),
                "systemMessage": "Product/repair task modified protected framework files.",
            }
        )
        return

    if state["DEPENDENCY_POLICY"] == "locked" and dependency_declarations_changed(root, state["BASE_HEAD"]):
        if state.get("NATIVE_CI"):
            native_ci_terminal(state["NATIVE_CI"], "DEPENDENCY_POLICY_VIOLATION")
            native_ci_save(root, payload, state)
        emit(
            {
                "continue": False,
                "stopReason": "DEPENDENCY_POLICY_VIOLATION",
                "systemMessage": "Dependency declarations changed under locked policy.",
            }
        )
        return

    native_ci_post(payload, root, state)
    emit({})


def completion_problems(root, state):
    problems = []
    failure = actionable_preflight_failure(root, state)
    if failure:
        problems.append(failure)
    branch = current_branch(root) or "DETACHED"
    head = git_value(["rev-parse", "HEAD"], root)
    ci = state.get("NATIVE_CI")
    if ci and (not native_ci_current_green(ci) or ci.get("goal_stopped") != "complete" or
               ci.get("pending") or ci.get("head") != head or native_ci_deadline(ci)):
        problems.append("native CI has no complete, current exact-head green result and stopped Goal")
    elif ci:
        try:
            if native_ci_merged_base(root) != ci["base"]:
                problems.append("native CI base changed before Stop")
        except ValueError:
            problems.append("native CI merged base could not be reverified before Stop")
        error = native_ci_live_subject_error(ci, state["TARGET_BRANCH"])
        if error:
            problems.append("native CI subject could not be reverified before Stop: " + error)

    if branch != state["TARGET_BRANCH"]:
        problems.append(f"final branch is {branch}, expected {state['TARGET_BRANCH']}")
    publication_error = local_publication_error(root, state) or live_task_issue_error(state)
    if publication_error:
        problems.append(publication_error)
        return problems
    status = worktree_status(root)
    if status.returncode or status.stdout:
        problems.append("working tree is dirty or unreadable")
    message = run_git(["show", "-s", "--format=%B", head], root)
    if (head == state["BASE_HEAD"] or message.returncode or "PFM-Checkpoint: true" in message.stdout or
            message.stdout.startswith("WIP:") or
            not git_paths(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", head], root)):
        problems.append("no implementation commit exists")
    ok, reason = safe_push(f"git push origin {branch}", root, state["TARGET_BRANCH"])
    remote_error = publication_tracking_error(root, state, exact=True) if ok else reason
    if remote_error:
        problems.append(remote_error)
    if git_value(["rev-parse", "HEAD"], root) != head:
        problems.append("HEAD changed during completion verification")
    return problems


def block_or_stop(payload, reason):
    if not payload.get("stop_hook_active"):
        emit({"decision": "block", "reason": reason})
    else:
        emit(
            {
                "continue": False,
                "stopReason": "TASK_INCOMPLETE: " + reason,
                "systemMessage": "PFM completion enforcement stopped the turn rather than allowing a false COMPLETE report.",
            }
        )


def stop(payload, root):
    state = load_state(root, payload)
    message = str(payload.get("last_assistant_message") or "")
    complete = "TASK_STATUS: COMPLETE" in message
    blocked = ("TASK_STATUS: BLOCKED" in message and
               ("BLOCKER:" in message or "LOOKUP_REQUIRED:" in message))
    if state and state.get("MEDIATOR") is not None:
        block_or_stop(payload, "MEDIATOR_OWNERSHIP: native Stop cannot close a mediated receipt.")
        return
    if state is None:
        if complete:
            block_or_stop(payload, "Cannot report COMPLETE without a valid task receipt")
        else:
            emit({"continue": True})
        return

    if not current_grant(root, payload, state):
        if not state.get("ACTIVE") and blocked and not complete:
            # A historical prepared or closed turn cannot publish anything.
            emit({"continue": True})
        else:
            reason = receipt_diagnostic(root, state)
            if complete and not state.get("ACTIVE") and not state.get("PREPARED"):
                reason = "Cannot report COMPLETE: no implementation commit can be accepted under a closed grant"
            elif not complete and not state.get("ACTIVE") and not state.get("PREPARED"):
                reason = "Report TASK_STATUS: BLOCKED with an explicit BLOCKER:/LOOKUP_REQUIRED: reason."
            block_or_stop(payload, reason)
        return

    attachment_error = attachment_integrity_error(state)
    if attachment_error:
        block_or_stop(payload, attachment_error)
        return

    invalid = None
    if complete:
        if "TASK_STATUS: BLOCKED" in message:
            invalid = "final report contains both COMPLETE and BLOCKED"
        elif "ACCEPTANCE_STATUS: SATISFIED" not in message:
            invalid = "COMPLETE requires ACCEPTANCE_STATUS: SATISFIED"
        elif state.get("PREPARED"):
            invalid = "Cannot report COMPLETE: no implementation commit under this grant"
        else:
            problems = completion_problems(root, state)
            if problems:
                invalid = "Cannot report COMPLETE: " + "; ".join(problems)
    elif not blocked:
        invalid = "Finish the authorized task, or report TASK_STATUS: BLOCKED with an explicit BLOCKER:/LOOKUP_REQUIRED: reason."
    if invalid and not payload.get("stop_hook_active"):
        block_or_stop(payload, invalid)
        return

    prepared = state.get("PREPARED")
    if prepared:
        error = prepared_checkpoint_error(root, state)
        if error:
            block_or_stop(payload, "STATE_RECOVERY_REQUIRED: " + error)
            return
    elif blocked or invalid:
        config_error = git_publication_config_error(root)
        if config_error:
            block_or_stop(payload, "STATE_RECOVERY_REQUIRED: " + config_error)
            return
        status = worktree_status(root)
        if status.returncode:
            block_or_stop(payload, "STATE_RECOVERY_REQUIRED: Git status is unreadable.")
            return
        if status.stdout or (state.get("NATIVE_CI") and
                             git_value(["rev-parse", "HEAD"], root) != git_value(["rev-parse", "@{u}"], root)):
            ci = state.get("NATIVE_CI")
            if ci and ci.get("pushes"):
                # A terminal Stop may preserve an admitted repair as WIP, but
                # must never publish new work without the original red grant
                # or after the PR/base/source ceased to identify that repair.
                error = native_ci_source_error(root, state)
                if not error and ci.get("repair_started"):
                    error = native_ci_live_subject_error(ci, state["TARGET_BRANCH"])
                if error or not ci.get("repair_started"):
                    block_or_stop(payload, "STATE_RECOVERY_REQUIRED: native CI checkpoint publication unverified; "
                                  "preserve local work and receipt. " + (error or "REPAIR_NOT_ADMITTED"))
                    return
            error = checkpoint(root, state)
            if error:
                block_or_stop(payload, error)
                return
        blocked_problems = []
        if current_branch(root) != state["TARGET_BRANCH"]:
            blocked_problems.append("task branch changed")
        status = worktree_status(root)
        if status.returncode or status.stdout:
            blocked_problems.append("working tree is dirty")
        head = git_value(["rev-parse", "HEAD"], root)
        if head != state["BASE_HEAD"]:
            error = checkpoint_guard(root, state, exact=True)
            if error:
                blocked_problems.append("partial committed work is not proven shared: " + error)
        elif not blocked_problems:
            error = checkpoint_guard(root, state)
            if error:
                blocked_problems.append(error)
        if blocked_problems:
            block_or_stop(payload, "Blocked task must leave shared Git state understandable: " + "; ".join(blocked_problems))
            return
    if not current_grant(root, payload, state):
        block_or_stop(payload, receipt_diagnostic(root, state))
        return
    state["CLOSED_HEAD"] = git_value(["rev-parse", "HEAD"], root)
    state["STOP_DISPOSITION"] = "published" if complete and not invalid else "blocked"
    if state.get("NATIVE_CI"):
        ci = state["NATIVE_CI"]
        if ci.get("phase") != "TERMINAL" or ci.get("pending"):
            native_ci_terminal(ci, "STOPPED_WITHOUT_COMPLETE_CI")
    state["ACTIVE"] = False
    state["PREPARED"] = False
    save_state(root, payload, state, durable=True)
    if prior_state(root, include_closed=True) != state or load_state(root, payload) != state:
        block_or_stop(payload, "STATE_RECOVERY_REQUIRED: closed receipt acknowledgement missing; preserve work and receipt.")
        return
    if invalid:
        block_or_stop(payload, invalid)
    else:
        emit({"continue": True})


def acquire_policy_lock(lock):
    # One OS lock per worktree. Retry at 50ms intervals for at most 1.5s;
    # monotonic time bounds contention without wall-clock jumps or busy-spinning.
    deadline = time.monotonic() + min(1.5, admission_remaining())
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(0.05, remaining))


@contextmanager
def policy_lock(root):
    flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(runtime_directory(root) / "policy.lock", flags, 0o600), "a") as lock:
        info = os.fstat(lock.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Unsafe worktree policy lock")
        yield acquire_policy_lock(lock)


def recovery_issue(root, old_branch, new_branch, number):
    """Read-only operator check, called from a verified origin/main blob."""
    state = prior_state(root)
    if (not state or current_branch(root) != old_branch or state.get("TARGET_BRANCH") != old_branch or
            str(state.get("TASK_ISSUE", {}).get("number")) != number):
        raise ValueError("no matching hash-bound active owner for the original branch and issue")
    task, metadata = read_task_issue(f"PFM_TASK_ISSUE: {number}")
    _, values, _ = validate_task(task)
    if values["TARGET_BRANCH"] != new_branch:
        raise ValueError(f"live issue #{number} does not authorize {new_branch}")
    print(metadata["sha256"])


def refuse_git_observation(payload, reason):
    event = payload.get("hook_event_name")
    if event == "PreToolUse":
        deny(reason)
    elif event == "PermissionRequest":
        emit({"hookSpecificOutput": {"hookEventName": event,
                                    "decision": {"behavior": "deny", "message": reason}}})
    elif event == "Stop":
        block_or_stop(payload, reason)
    elif event == "UserPromptSubmit":
        emit({"decision": "block", "reason": reason})
    else:
        emit({"continue": False, "stopReason": reason})


def main():
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            raise ValueError("Expected hook event object")
    except Exception:
        if ADMISSION_ENTRY_ROOT is not None:
            deny("HOOK_INPUT_INVALID: malformed PreToolUse event.")
        else:
            emit({})
        return

    event = payload.get("hook_event_name")
    if ADMISSION_ENTRY_ROOT is not None and event != "PreToolUse":
        deny("HOOK_EVENT_MISSING: expected PreToolUse.")
        return
    error = git_environment_error()
    if error:
        refuse_git_observation(payload, "STATE_RECOVERY_REQUIRED: " + error)
        return

    handlers = {
        "SessionStart": session_start,
        "UserPromptSubmit": user_prompt,
        "PreToolUse": pre_tool,
        "PermissionRequest": permission_request,
        "PostToolUse": post_tool,
        "Stop": stop,
    }
    handler = handlers.get(event)
    if handler is None:
        emit({})
        return

    try:
        root = repo_root(payload.get("cwd") or os.getcwd())
        if ADMISSION_ENTRY_ROOT is not None and (root is None or root.resolve() != ADMISSION_ENTRY_ROOT):
            deny("TOOL_WORKTREE_MISMATCH: hook and tool worktree differ.")
            return
        if root is None and event != "PermissionRequest":
            emit({})
            return
        native_post = event == "PostToolUse" and (prior_state(root, include_closed=True) or {}).get("NATIVE_CI")
        if event in {"UserPromptSubmit", "Stop", "PreToolUse"} or native_post:
            with policy_lock(root) as acquired:
                if not acquired:
                    reason = (
                        f"POLICY_LOCK_BUSY: {event} could not acquire the worktree policy lock within 1.5s. "
                        "Another hook is authorizing/checkpointing; let it finish, then retry this event "
                        "in the owning conversation. Preserve policy.lock and all receipts. "
                        "If contention persists, inspect the owning hook process before retrying; "
                        "lock contention alone is not receipt corruption."
                    )
                    if event == 'PreToolUse':
                        deny(reason)
                    elif event == 'Stop':
                        # Avoid another Stop loop if the current Stop was itself blocked.
                        block_or_stop(payload, reason)
                    elif native_post:
                        emit({"continue": False, "stopReason": reason})
                    else:
                        emit({"decision": "block", "reason": reason})
                    return
                handler(payload, root)
        else:
            handler(payload, root)
    except GitOutputLimitError:
        refuse_git_observation(payload, "HOOK_GIT_OUTPUT_LIMIT: Git output exceeded the policy limit.")
    except (TimeoutError, subprocess.TimeoutExpired):
        if ADMISSION_ENTRY_ROOT is None:
            refuse_git_observation(payload, "HOOK_GIT_DEADLINE: Git observation exceeded the policy deadline.")
        else:
            emit({"pfm_policy_result": "deadline"})
    except Exception as exc:
        if event == "PreToolUse":
            deny("PFM_POLICY_ERROR: PreToolUse failed closed. Preserve the worktree and receipt for diagnosis.")
        elif event == "PermissionRequest":
            emit(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PermissionRequest",
                        "decision": {"behavior": "deny", "message": f"PFM policy hook failed closed: {exc}"},
                    }
                }
            )
        else:
            emit(
                {
                    "continue": False,
                    "stopReason": f"PFM policy hook error: {exc}",
                    "systemMessage": "Repository policy hook failed; stop and repair the framework.",
                }
            )


if __name__ == "__main__":
    if len(sys.argv) == 6 and sys.argv[1] == "--recovery-issue":
        try:
            recovery_issue(Path(sys.argv[2]).resolve(), *sys.argv[3:])
        except (TaskIssueError, ValueError) as exc:
            sys.exit(f"CRASH_RECOVERY_FAIL {exc}")
    elif len(sys.argv) == 4 and sys.argv[1] == "--pre-tool-entry":
        ADMISSION_DEADLINE = float(sys.argv[2])
        ADMISSION_ENTRY_ROOT = Path(sys.argv[3]).resolve()
        try:
            main()
        except GitOutputLimitError:
            deny("HOOK_GIT_OUTPUT_LIMIT: Git output exceeded the admission limit.")
        except (TimeoutError, subprocess.TimeoutExpired):
            emit({"pfm_policy_result": "deadline"})
    else:
        main()
