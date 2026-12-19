#!/usr/bin/env python3
"""Private pipe endpoint for the foreground pilot's dedicated OS accounts.

The supervisor supplies the immutable startup configuration. This process is
unprivileged and owns only its child process group. It never obtains host Git
or GitHub credentials, performs publication, or interprets a shell command.
"""

import base64
import hashlib
import json
import os
import re
import selectors
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path


FRAME_LIMIT = 384 * 1024
OUTPUT_LIMIT = 2 * 1024 * 1024
ERROR_LIMIT = 32 * 1024
SESSION_REQUEST_LIMIT = 4096
# The host supplies the independently admitted lineage cap. Qualification
# admits at most two starts, while a future fully witnessed pilot allows three.
MAX_STARTS = 3
PATH_LIMIT = 100000


class Refused(ValueError):
    pass


def require(condition):
    if not condition:
        raise Refused("ROLE_RUNNER_REFUSED")


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def record(raw, fields):
    require(0 < len(raw) <= FRAME_LIMIT)
    value = json.loads(raw, object_pairs_hook=unique)
    require(isinstance(value, dict) and value.keys() == set(fields.split()))
    return value


def absolute(raw):
    path = Path(raw)
    require(path.is_absolute() and path.resolve(strict=True) == path)
    return path


def pin(raw, digest, executable=False):
    path = absolute(raw)
    require(re.fullmatch(r"[a-f0-9]{64}", digest))
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
        before = os.fstat(stream.fileno())
        require(stat.S_ISREG(before.st_mode) and 0 < before.st_size <= 512 * 1024 ** 2 and
                not before.st_mode & 0o022 and before.st_uid != os.getuid() and
                (not executable or os.access(path, os.X_OK)))
        checksum = hashlib.sha256()
        for chunk in iter(lambda: stream.read(65536), b""):
            checksum.update(chunk)
        after = os.fstat(stream.fileno())
        def identity(info):
            return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        require(checksum.hexdigest() == digest and identity(after) == identity(before))
    return str(path)


def verify_provider_session(cfg):
    # The independent launch signature pins the dedicated account's private
    # provider login. Read its bytes only inside that account and communicate
    # failure through the closed runner protocol, never through stdout.
    path = absolute(str(Path(cfg["codexHome"]) / "auth.json"))
    require(re.fullmatch(r"[a-f0-9]{64}", cfg["authDigest"]))
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        before = os.fstat(stream.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_uid == cfg["uid"] and before.st_nlink == 1 and
                not before.st_mode & 0o077 and 0 < before.st_size <= 128 * 1024)
        data = stream.read(128 * 1024 + 1)
        after = os.fstat(stream.fileno())
        require(len(data) == before.st_size and hashlib.sha256(data).hexdigest() == cfg["authDigest"] and
                (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) ==
                (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns))


def write(frame):
    data = json.dumps(frame, separators=(",", ":")).encode() + b"\n"
    require(len(data) <= FRAME_LIMIT)
    deadline = time.monotonic() + 2
    with selectors.DefaultSelector() as poll:
        poll.register(sys.stdout.fileno(), selectors.EVENT_WRITE)
        while data:
            require(time.monotonic() < deadline and poll.select(max(0, deadline - time.monotonic())))
            try:
                data = data[os.write(sys.stdout.fileno(), data):]
            except BlockingIOError:
                continue


def configure(raw):
    cfg = record(raw, "role uid home codexHome cwd cli cliDigest configDigest authDigest model reasoning schema schemaDigest expiresAt maxStarts protectedRoots privateRoots")
    require(cfg["role"] in {"implementation", "review"} and type(cfg["uid"]) is int and
            cfg["uid"] == os.getuid() == os.geteuid() and cfg["uid"] > 0 and
            re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", cfg["model"]) and
            cfg["reasoning"] in {"low", "medium", "high", "xhigh"} and
            type(cfg["expiresAt"]) is int and time.time() * 1000 < cfg["expiresAt"] <= time.time() * 1000 + 86400000 and
            type(cfg["maxStarts"]) is int and 1 <= cfg["maxStarts"] <= MAX_STARTS)
    home, codex_home = absolute(cfg["home"]), absolute(cfg["codexHome"])
    require(home in codex_home.parents and all(path.is_dir() and path.stat().st_uid == cfg["uid"] and
            not path.stat().st_mode & 0o077 for path in (home, codex_home)))
    cwd = Path(cfg["cwd"])
    if cwd.exists():
        require(absolute(str(cwd)).is_dir() and cwd.stat().st_uid != cfg["uid"] and not os.access(cwd, os.W_OK))
    else:
        require(cfg["role"] == "implementation" and absolute(str(cwd.parent)).is_dir() and
                not os.access(cwd.parent, os.W_OK))
    cfg["cli"] = pin(cfg["cli"], cfg["cliDigest"], executable=True)
    pin(str(codex_home / "config.toml"), cfg["configDigest"])
    verify_provider_session(cfg)
    if cfg["role"] == "review":
        cfg["schema"] = pin(cfg["schema"], cfg["schemaDigest"])
    else:
        require(cfg["schema"] is None and cfg["schemaDigest"] is None)
    require(isinstance(cfg["protectedRoots"], list) and 1 <= len(cfg["protectedRoots"]) <= 8 and
            all(isinstance(raw, str) and Path(raw).is_absolute() for raw in cfg["protectedRoots"]))
    require(isinstance(cfg["privateRoots"], list) and len(cfg["privateRoots"]) == 2 and
            all(isinstance(raw, str) and Path(raw).is_absolute() for raw in cfg["privateRoots"]))
    return cfg


def verify_read_only(cfg):
    # Test effective write permission as the actual dedicated account. The
    # operator independently pins the filesystem and account boundary; this
    # check can refuse but cannot confer host authority.
    count = 0
    deadline = time.monotonic() + 5
    require(all(not any(os.access(path, mode) for mode in (os.R_OK, os.W_OK, os.X_OK)) for path in cfg["privateRoots"]))
    # A reviewer must be able to inspect the exact candidate checkout and the
    # pinned source. Refuse a configuration that merely hides the target from
    # the reviewer while offering a read-only source checkout.
    if cfg["role"] == "review":
        require(all(os.access(path, os.R_OK | os.X_OK) for path in cfg["protectedRoots"]
                    if path not in cfg["privateRoots"]))
    for raw in [cfg["cwd"], *cfg["protectedRoots"]]:
        root = Path(raw)
        for parent in (root, *root.parents):
            require(not os.access(parent, os.W_OK))
        if not os.access(root, os.R_OK | os.X_OK):
            require(raw != cfg["cwd"])
            continue
        pending = [root]
        while pending:
            item = pending.pop()
            count += 1
            require(count <= PATH_LIMIT and time.monotonic() < deadline and not os.access(item, os.W_OK))
            if item.is_symlink():
                # The model must never follow a writable alias inside the
                # protected repository or Git administration boundary.
                require(not os.access(item.resolve(), os.W_OK))
            elif item.is_dir() and os.access(item, os.R_OK | os.X_OK):
                with os.scandir(item) as children:
                    for child in children:
                        require(len(pending) + count < PATH_LIMIT)
                        pending.append(Path(child.path))


def command(cfg):
    common = [cfg["cli"], "--no-daemon", "--ask-for-approval", "never"]
    controls = ["-c", "features.multi_agent=false", "-c", "model_reasoning_effort=\"" + cfg["reasoning"] + "\""]
    if cfg["role"] == "implementation":
        return common + controls + ["app-server", "--listen", "stdio://"]
    return common + ["exec", "--sandbox", "read-only", "--model", cfg["model"]] + controls + [
        "--json", "--output-schema", cfg["schema"], "-"]


def stop_child(child, cleanup):
    # An unreaped leader anchors the process group. Once wait/poll has reaped
    # it, group identity cannot be established by the PGID alone.
    if child.poll() is None:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=cleanup / 2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait(timeout=cleanup / 2)
    return child.returncode


def group_empty(pgid):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False


def serve(cfg):
    env = {"HOME": cfg["home"], "CODEX_HOME": cfg["codexHome"], "PATH": "/usr/bin:/bin", "LC_ALL": "C",
           "GIT_TERMINAL_PROMPT": "0", "GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1"}
    child, cleanup, deadline = None, 1, 0
    pending, input_bytes = bytearray(), bytearray()
    counts = {"stdout": 0, "stderr": 0}
    requests = starts = sent = 0
    closing = False
    expiry = time.monotonic() + (cfg["expiresAt"] - time.time() * 1000) / 1000
    with selectors.DefaultSelector() as poll:
        poll.register(sys.stdin.fileno(), selectors.EVENT_READ, "host")
        write({"type": "ready", "uid": os.getuid(), "pid": os.getpid()})
        try:
            while time.monotonic() < expiry:
                if child is not None and time.monotonic() >= deadline:
                    raise Refused("ROLE_RUNNER_DEADLINE")
                if child is not None and child.poll() is not None and not any(
                        key.data in counts for key in poll.get_map().values()):
                    require(group_empty(child.pid))
                    # A stopped child can leave undispatched stdin bytes.
                    # They belong to this invocation, never the next one.
                    if not child.stdin.closed and child.stdin.fileno() in poll.get_map():
                        poll.unregister(child.stdin)
                    input_bytes.clear()
                    write({"type": "exit", "pid": child.pid, "code": child.returncode})
                    if not child.stdin.closed:
                        child.stdin.close()
                    child = None
                for key, _ in poll.select(0.05):
                    if key.data in counts:
                        chunk = os.read(key.fd, 16384)
                        if not chunk:
                            poll.unregister(key.fd)
                            key.fileobj.close()
                            continue
                        counts[key.data] += len(chunk)
                        require(counts[key.data] <= (OUTPUT_LIMIT if key.data == "stdout" else ERROR_LIMIT))
                        write({"type": key.data, "bytes": base64.b64encode(chunk).decode("ascii")})
                        continue
                    if key.data == "input":
                        size = os.write(key.fd, input_bytes[:16384])
                        del input_bytes[:size]
                        if not input_bytes:
                            poll.unregister(key.fd)
                            if closing:
                                child.stdin.close()
                        continue
                    chunk = os.read(key.fd, 16384)
                    if not chunk:
                        return
                    pending.extend(chunk)
                    require(len(pending) <= FRAME_LIMIT)
                    while b"\n" in pending:
                        raw, _, rest = pending.partition(b"\n")
                        pending = bytearray(rest)
                        requests += 1
                        require(requests <= SESSION_REQUEST_LIMIT)
                        message = json.loads(raw, object_pairs_hook=unique)
                        require(isinstance(message, dict))
                        kind = message.get("type")
                        if kind == "quit":
                            require(record(raw, "type") and child is None)
                            return
                        if kind == "start":
                            require(record(raw, "type wallMs cleanupMs") and child is None and starts < cfg["maxStarts"] and
                                    type(message["wallMs"]) is int and 0 < message["wallMs"] <= 3600000 and
                                    type(message["cleanupMs"]) is int and 0 < message["cleanupMs"] <= 10000)
                            pin(cfg["cli"], cfg["cliDigest"], executable=True)
                            pin(str(Path(cfg["codexHome"]) / "config.toml"), cfg["configDigest"])
                            verify_provider_session(cfg)
                            if cfg["role"] == "review":
                                pin(cfg["schema"], cfg["schemaDigest"])
                            cwd = absolute(cfg["cwd"])
                            require(cwd.is_dir() and cwd.stat().st_uid != cfg["uid"] and not os.access(cwd, os.W_OK))
                            verify_read_only(cfg)
                            starts += 1
                            cleanup = message["cleanupMs"] / 1000
                            deadline = min(expiry, time.monotonic() + message["wallMs"] / 1000)
                            child = subprocess.Popen(command(cfg), cwd=cfg["cwd"], env=env, start_new_session=True,
                                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                                     close_fds=True)
                            counts = dict.fromkeys(counts, 0)
                            sent, closing = 0, False
                            os.set_blocking(child.stdin.fileno(), False)
                            poll.register(child.stdout, selectors.EVENT_READ, "stdout")
                            poll.register(child.stderr, selectors.EVENT_READ, "stderr")
                            write({"type": "started", "pid": child.pid})
                        elif kind == "write":
                            require(record(raw, "type bytes") and child is not None and not closing)
                            data = base64.b64decode(message["bytes"], validate=True)
                            sent += len(data)
                            require(0 < len(data) <= 256 * 1024 and sent <= OUTPUT_LIMIT)
                            if not input_bytes:
                                poll.register(child.stdin, selectors.EVENT_WRITE, "input")
                            input_bytes.extend(data)
                        elif kind == "end":
                            require(record(raw, "type") and child is not None and not closing)
                            closing = True
                            if not input_bytes:
                                child.stdin.close()
                        elif kind == "stop":
                            require(record(raw, "type") and child is not None)
                            stop_child(child, cleanup)
                        else:
                            raise Refused("ROLE_RUNNER_REFUSED")
        finally:
            if child is not None:
                stop_child(child, cleanup)
                require(group_empty(child.pid))


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 1 and sys.version_info >= (3, 9) and os.getuid() != 0 and os.getuid() == os.geteuid())
        def interrupted(_number, _frame):
            raise Refused("ROLE_RUNNER_INTERRUPTED")
        for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(name, interrupted)
        os.set_blocking(sys.stdout.fileno(), False)
        # Avoid buffered read-ahead across the switch to the selector.
        first = sys.stdin.buffer.raw.readline(FRAME_LIMIT + 1)
        serve(configure(first))
    except (OSError, ValueError, subprocess.SubprocessError):
        # Never forward settings, provider output or credentials in errors.
        sys.exit(1)
