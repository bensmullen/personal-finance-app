#!/usr/bin/env python3
"""Bound the PreToolUse policy child inside Codex's ten-second hook window."""

import hashlib
import json
import os
import re
import select
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path


POLICY_SECONDS = 7.5
REAP_SECONDS = 0.5
INPUT_BYTES = 1024 * 1024
OUTPUT_BYTES = 8192
IDENTITY = re.compile(r"[A-Za-z0-9_.-]{1,128}")
GOAL_CI_USAGE_SECONDS = 120


class Refusal(Exception):
    pass


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError()
    return seconds


def read_pipe(fd, limit, deadline):
    data = bytearray()
    while len(data) <= limit:
        if not select.select([fd], [], [], remaining(deadline))[0]:
            raise TimeoutError()
        chunk = os.read(fd, min(65536, limit + 1 - len(data)))
        if not chunk:
            return bytes(data)
        data.extend(chunk)
    raise ValueError("Hook message too large")


def write_pipe(fd, data, deadline):
    os.set_blocking(fd, False)
    pending = memoryview(data)
    while pending:
        if not select.select([], [fd], [], remaining(deadline))[1]:
            raise TimeoutError()
        try:
            pending = pending[os.write(fd, pending):]
        except BlockingIOError:
            continue


def read_record(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Receipt is not a regular file")
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Receipt too large")
    return data


def verify_writer(result, payload, root):
    runtime = root / ".codex" / "runtime"
    name = f"{payload['session_id']}-{payload['turn_id']}.json"
    try:
        if runtime.is_symlink() or runtime.parent.is_symlink():
            raise ValueError("Receipt directory is aliased")
        pointer_bytes = read_record(runtime / "latest-task.json", 2048)
        pointer = json.loads(pointer_bytes)
        data = read_record(runtime / name, INPUT_BYTES)
        state = json.loads(data)
        if (pointer != {"path": name, "sha256": hashlib.sha256(data).hexdigest()} or
                pointer_bytes != read_record(runtime / "latest-task.json", 2048) or
                state.get("ACTIVE") is not True or state.get("PREPARED") is not False or
                state.get("WORKTREE") != str(root) or state.get("SESSION_ID") != payload["session_id"] or
                state.get("TURN_ID") != payload["turn_id"] or state.get("ADMISSION_TOOL_USE_ID") != payload["tool_use_id"] or
                not isinstance(result["authorization"], str) or not result["authorization"] or
                state.get("AUTHORIZATION_ID") != result["authorization"]):
            raise ValueError("Receipt does not identify this admission")
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        raise Refusal("WRITER_ADMISSION_ACK_MISSING: preserve the receipt and worktree.") from None


def verify_ci_reservation(result, payload, root):
    """Acknowledge only the historical synthetic CI reservation in its owning turn."""
    runtime = root / ".codex" / "runtime"
    name = f"{payload['session_id']}-{payload['turn_id']}.json"
    try:
        if runtime.is_symlink() or runtime.parent.is_symlink():
            raise ValueError("Receipt directory is aliased")
        pointer_bytes = read_record(runtime / "latest-task.json", 2048)
        data = read_record(runtime / name, INPUT_BYTES)
        state = json.loads(data)
        ci = state["NATIVE_CI"]
        pending = ci["pending"]
        phases = {"push": {"PUSHING"}, "pr": {"AWAIT_PR"}, "probe": {"AWAIT_CI"},
                  "goal": {"AWAIT_CI", "REPAIR", "REPAIR_COMMITTED"}, "goal_stop": {"TERMINAL"},
                  "commit": {"REPAIR"}, "repair": {"REPAIR"}}
        kind = pending["kind"]
        if (json.loads(pointer_bytes) != {"path": name, "sha256": hashlib.sha256(data).hexdigest()} or
                pointer_bytes != read_record(runtime / "latest-task.json", 2048) or
                state.get("ACTIVE") is not True or state.get("PREPARED") is not False or
                state.get("WORKTREE") != str(root) or state.get("SESSION_ID") != payload["session_id"] or
                state.get("TURN_ID") != payload["turn_id"] or
                not isinstance(result["authorization"], str) or not result["authorization"] or
                state.get("AUTHORIZATION_ID") != result["authorization"] or
                ci.get("mode") != "native-ci-repair-v1" or ci.get("issue") != state["TASK_ISSUE"]["number"] or
                ci.get("phase") not in phases.get(kind, set()) or
                (kind != "goal_stop" and (time.time() * 1000 >= ci["deadline"] or
                                         time.monotonic() >= ci["monotonic_deadline"])) or
                (kind == "probe" and (time.time() * 1000 >= pending["probe_deadline_ms"] or
                                      time.monotonic() >= pending["probe_monotonic_deadline"])) or
                ci.get("admitted_tool_use_id") != payload["tool_use_id"] or
                not re.fullmatch(r"[a-f0-9]{32}", pending.get("nonce", "")) or
                pending.get("tool_use_id") != payload["tool_use_id"] or pending.get("tool") != payload["tool_name"] or
                pending.get("input_digest") != hashlib.sha256(json.dumps(payload["tool_input"], sort_keys=True,
                    separators=(",", ":")).encode()).hexdigest()):
            raise ValueError("Receipt does not identify this CI reservation")
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        raise Refusal("NATIVE_CI_ADMISSION_ACK_MISSING: preserve the receipt and worktree.") from None


def verify_goal_ci_reservation(result, payload, root):
    runtime = root / ".codex" / "runtime"
    name = f"{payload['session_id']}-{payload['turn_id']}.json"
    try:
        if runtime.is_symlink() or runtime.parent.is_symlink():
            raise ValueError("Receipt directory is aliased")
        pointer = read_record(runtime / "latest-task.json", 2048)
        raw = read_record(runtime / name, INPUT_BYTES)
        state = json.loads(raw)
        ci = state["GOAL_CI"]
        pending = ci["pending"]
        kind = pending["kind"]
        tool = payload["tool_name"]
        goal_tools = {"goal_create": "create_goal", "goal_get": "get_goal", "goal_stop": "update_goal"}
        phases = {"read": {"OBSERVE", "REPAIR_RECHECK"}, "wait": {"OBSERVE"},
                  "pr_create": {"CREATE_PR"}, "push": {"IMPLEMENT", "REPAIR_COMMITTED"},
                  "commit": {"REPAIR"}, "repair": {"REPAIR"}, "implement": {"IMPLEMENT"}}
        owns_writer = state.get("ACTIVE") is True and state.get("PREPARED") is False
        prepared = state.get("ACTIVE") is False and state.get("PREPARED") is True
        if (json.loads(pointer) != {"path": name, "sha256": hashlib.sha256(raw).hexdigest()} or
                pointer != read_record(runtime / "latest-task.json", 2048) or
                state["WORKTREE"] != str(root) or state["SESSION_ID"] != payload["session_id"] or
                state["TURN_ID"] != payload["turn_id"] or not result["authorization"] or
                state["AUTHORIZATION_ID"] != result["authorization"] or ci["mode"] != "native-goal-ci/v1" or
                ci["issue"] != state["TASK_ISSUE"]["number"] or pending["tool_use_id"] != payload["tool_use_id"] or
                pending["tool"] != tool or pending["input_digest"] != hashlib.sha256(json.dumps(payload["tool_input"],
                    sort_keys=True, separators=(",", ":")).encode()).hexdigest() or
                (kind != "goal_stop" and (time.time() * 1000 >= ci["deadline"] or
                                         time.monotonic() >= ci["monotonic_deadline"]))):
            raise ValueError("Receipt does not identify the native Goal CI operation")
        if kind in goal_tools:
            if tool != goal_tools[kind] or not (owns_writer or prepared):
                raise ValueError("Goal operation lacks a current grant")
        elif kind == "continue_local":
            history = ci["history"]
            last = history[-1] if history else {}
            green = (last.get("head") == ci.get("head") and last.get("conclusion") == "success" and
                     last.get("fingerprint") is None and bool(last.get("reviews")) and
                     all(review["clean"] is True for review in last["reviews"].values()))
            phase = ci["phase"]
            continuing = (phase == "OBSERVE" or (green and (
                (phase == "CONTINUE_LOCAL" and ci.get("local_continuation") is True) or
                (phase == "TERMINAL" and ci.get("reason") == "PASS"))))
            now = time.monotonic()
            current_goal = (ci.get("goal_verified") is True and not ci.get("goal_stopped") and
                            0 <= now - ci["usage_observed_mono"] <= GOAL_CI_USAGE_SECONDS)
            current_subject = (type(ci.get("pr")) is int and 0 < ci["pr"] < 2**53 and pending["pr"] == ci["pr"] and
                               re.fullmatch(r"[a-f0-9]{40}", ci.get("head", "")) and pending["head"] == ci["head"])
            if (not owns_writer or tool != "apply_patch" or not current_goal or not current_subject or
                    not continuing or pending["tool_use_id"] == ci.get("last_tool") or
                    not 0 <= now - pending["started_mono"] <= GOAL_CI_USAGE_SECONDS):
                raise ValueError("Continuation lacks a current writer, Goal and published subject")
        elif not owns_writer or ci["phase"] not in phases.get(kind, set()) or tool not in {"Bash", "apply_patch"}:
            raise ValueError("Repository operation lacks a current writer and phase")
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        raise Refusal("NATIVE_GOAL_CI_ADMISSION_ACK_MISSING: preserve the receipt and worktree.") from None


def interpret(output, payload, root):
    try:
        result = json.loads(output)
    except (UnicodeError, ValueError):
        raise Refusal("HOOK_OUTPUT_INVALID: policy child returned malformed JSON.") from None
    if result == {"pfm_policy_result": "deadline"}:
        raise TimeoutError()
    if result == {"pfm_policy_result": "pass"}:
        return {}
    if isinstance(result, dict) and set(result) == {"pfm_policy_result", "authorization"} and result["pfm_policy_result"] == "writer":
        verify_writer(result, payload, root)
        return {}
    if isinstance(result, dict) and set(result) == {"pfm_policy_result", "authorization"} and result["pfm_policy_result"] == "ci":
        verify_ci_reservation(result, payload, root)
        return {}
    if isinstance(result, dict) and set(result) == {"pfm_policy_result", "authorization"} and result["pfm_policy_result"] == "goal_ci":
        verify_goal_ci_reservation(result, payload, root)
        return {}
    if isinstance(result, dict) and set(result) == {"hookSpecificOutput"}:
        specific = result["hookSpecificOutput"]
        if (isinstance(specific, dict) and set(specific) == {"hookEventName", "permissionDecision", "permissionDecisionReason"} and
                specific["hookEventName"] == "PreToolUse" and specific["permissionDecision"] == "deny" and
                isinstance(specific["permissionDecisionReason"], str) and specific["permissionDecisionReason"].strip()):
            return result
    raise Refusal("HOOK_OUTPUT_INVALID: policy child returned no supported decision or acknowledgement.")


def group_absent(pid):
    # A zero signal only probes. Once wait reaps the leader, the numeric
    # group ID can be reused and must never be used to deliver a signal.
    try:
        os.killpg(pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        pass
    return False


def run(policy, root, seconds=POLICY_SECONDS):
    deadline = time.monotonic() + seconds
    work_deadline = deadline - REAP_SECONDS
    try:
        raw = read_pipe(sys.stdin.fileno(), INPUT_BYTES, work_deadline)
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError("Expected event object")
    except TimeoutError:
        raise
    except (OSError, ValueError):
        raise Refusal("HOOK_INPUT_INVALID: expected a bounded PreToolUse input object.") from None
    if payload.get("hook_event_name") != "PreToolUse":
        raise Refusal("HOOK_EVENT_MISSING: expected PreToolUse.")
    for key in ("session_id", "turn_id", "tool_use_id"):
        value = payload.get(key)
        if not isinstance(value, str) or not IDENTITY.fullmatch(value):
            raise Refusal("TOOL_IDENTITY_INVALID: missing or malformed session, turn or tool-use identity.")
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd.startswith("/") or "\0" in cwd:
        raise Refusal("HOOK_INPUT_INVALID: expected an absolute local tool working directory.")
    remaining(work_deadline)
    child = subprocess.Popen([sys.executable, "-I", str(policy), "--pre-tool-entry", str(work_deadline), str(root)],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        try:
            write_pipe(child.stdin.fileno(), raw, work_deadline)
        except BrokenPipeError:
            # A child that exits early still has to produce a supported result.
            pass
        finally:
            child.stdin.close()
        try:
            output = read_pipe(child.stdout.fileno(), OUTPUT_BYTES, work_deadline)
        except ValueError:
            raise Refusal("HOOK_OUTPUT_INVALID: policy child exceeded the output limit.") from None
        status = child.wait(timeout=remaining(work_deadline))
        if not group_absent(child.pid):
            raise Refusal("HOOK_CLEANUP_UNVERIFIED: reaped policy leader left a residual process group.")
        if status != 0:
            raise Refusal("HOOK_CHILD_FAILED: PreToolUse policy did not exit successfully.")
        result = interpret(output, payload, root)
        remaining(work_deadline)
        return result
    finally:
        # A None return code means we still own the unreaped group leader.
        # Kill the group before waiting so Git/SSH children cannot hold pipes open.
        try:
            if child.returncode is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait(timeout=remaining(deadline))
                while not group_absent(child.pid):
                    if time.monotonic() >= deadline:
                        raise Refusal("HOOK_DEADLINE_OR_CLEANUP: policy process group drainage is unverified.")
                    time.sleep(min(0.01, remaining(deadline)))
        finally:
            child.stdout.close()


def main(policy, root, seconds=POLICY_SECONDS):
    try:
        print(json.dumps(run(policy, root, seconds), separators=(",", ":")))
        return 0
    except (TimeoutError, subprocess.TimeoutExpired):
        reason = "HOOK_DEADLINE: PreToolUse did not complete and acknowledge admission in time."
    except Refusal as error:
        reason = str(error)
    except Exception:
        reason = "HOOK_ENTRY_FAILED: PreToolUse entry could not obtain a policy decision."
    print(reason, file=sys.stderr)
    return 2


if __name__ == "__main__":
    entry = Path(__file__).resolve()
    sys.exit(main(entry.with_name("pfm-policy.py"), entry.parents[2]))
