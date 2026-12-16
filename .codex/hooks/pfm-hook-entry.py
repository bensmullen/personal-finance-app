#!/usr/bin/env python3
"""Bound the PreToolUse policy child inside Codex's ten-second hook window."""

import hashlib
import json
import os
import re
import select
import signal
import subprocess
import sys
import time
from pathlib import Path


POLICY_SECONDS = 7.5
REAP_SECONDS = 0.5
INPUT_BYTES = 1024 * 1024
OUTPUT_BYTES = 8192
IDENTITY = re.compile(r"[A-Za-z0-9_.-]{1,128}")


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
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Receipt too large")
    return data


def verify_writer(result, payload, root):
    runtime = root / ".codex" / "runtime"
    name = f"{payload['session_id']}-{payload['turn_id']}.json"
    try:
        pointer = json.loads(read_record(runtime / "latest-task.json", 2048))
        data = read_record(runtime / name, INPUT_BYTES)
        state = json.loads(data)
        if (pointer != {"path": name, "sha256": hashlib.sha256(data).hexdigest()} or
                state.get("ACTIVE") is not True or state.get("PREPARED") is not False or
                state.get("WORKTREE") != str(root) or state.get("SESSION_ID") != payload["session_id"] or
                state.get("TURN_ID") != payload["turn_id"] or state.get("ADMISSION_TOOL_USE_ID") != payload["tool_use_id"] or
                not isinstance(result["authorization"], str) or not result["authorization"] or
                state.get("AUTHORIZATION_ID") != result["authorization"]):
            raise ValueError("Receipt does not identify this admission")
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        raise Refusal("WRITER_ADMISSION_ACK_MISSING: preserve the receipt and worktree.") from None


def interpret(output, payload, root):
    try:
        result = json.loads(output)
    except (UnicodeError, ValueError):
        raise Refusal("HOOK_OUTPUT_INVALID: policy child returned malformed JSON.") from None
    if result == {"pfm_policy_result": "pass"}:
        return {}
    if isinstance(result, dict) and set(result) == {"pfm_policy_result", "authorization"} and result["pfm_policy_result"] == "writer":
        verify_writer(result, payload, root)
        return {}
    if isinstance(result, dict) and set(result) == {"hookSpecificOutput"}:
        specific = result["hookSpecificOutput"]
        if (isinstance(specific, dict) and set(specific) == {"hookEventName", "permissionDecision", "permissionDecisionReason"} and
                specific["hookEventName"] == "PreToolUse" and specific["permissionDecision"] == "deny" and
                isinstance(specific["permissionDecisionReason"], str) and specific["permissionDecisionReason"].strip()):
            return result
    raise Refusal("HOOK_OUTPUT_INVALID: policy child returned no supported decision or acknowledgement.")


def run(policy, root, seconds=POLICY_SECONDS):
    deadline = time.monotonic() + seconds
    try:
        raw = read_pipe(sys.stdin.fileno(), INPUT_BYTES, deadline)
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
    remaining(deadline)
    child = subprocess.Popen([sys.executable, "-I", str(policy), "--pre-tool-entry", str(deadline), str(root)],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        try:
            write_pipe(child.stdin.fileno(), raw, deadline)
        except BrokenPipeError:
            # A child that exits early still has to produce a supported result.
            pass
        finally:
            child.stdin.close()
        output = read_pipe(child.stdout.fileno(), OUTPUT_BYTES, deadline)
        if child.wait(timeout=remaining(deadline)) != 0:
            raise Refusal("HOOK_CHILD_FAILED: PreToolUse policy did not exit successfully.")
        result = interpret(output, payload, root)
        remaining(deadline)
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
                child.wait(timeout=REAP_SECONDS)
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
