"""Linux supervisor for the fixed GF-06 configuration-only recipe."""
import ctypes
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import sys
import tempfile
import time

RECIPE = Path(__file__).with_name("build.sh").resolve()
RECIPE_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
RECIPE_SECONDS = 450
GRACE_SECONDS = 5
POLL_SECONDS = 0.01
CHILDREN = Path("/proc/thread-self/children")
STOP_SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
WITNESS_FILES = {"config-witness.json", "baseline.config", "overlay.config",
                 "resolved.config", "post-fixup.config"} | {
    f"{stage}-{name}.h" for stage in ("resolved", "post-fixup")
    for name in ("applet_tables", "NUM_APPLETS")
}


def checked_call(result):
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def initialize():
    if sys.platform != "linux" or os.uname().machine != "x86_64":
        raise ValueError("expected Linux x86_64")
    # Confirm both process observation primitives before starting the recipe.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    try:
        os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    except ChildProcessError:
        pass
    else:
        raise ValueError("expected a dedicated supervisor with no other children")
    if children():
        raise ValueError("unexpected existing supervisor children")
    libc = ctypes.CDLL(None, use_errno=True)
    rename = libc.renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    checked_call(libc.prctl(36, 1, 0, 0, 0))  # PR_SET_CHILD_SUBREAPER
    return rename


def children():
    return [int(pid) for pid in CHILDREN.read_text().split()]


def validate(argv):
    if len(argv) != 8 or argv[0] != "--config-only":
        raise ValueError("expected --config-only and seven operands")
    destination, commit, tree, run, attempt, image, version = argv[1:]
    if (not all(re.fullmatch(r"[0-9a-f]{40}", value) for value in (commit, tree))
            or not re.fullmatch(r"[1-9][0-9]{0,19}", run) or attempt != "1" or image != "ubuntu24"
            or not re.fullmatch(r"[0-9][0-9.]{1,31}", version)):
        raise ValueError("invalid config-only run identity")
    path = Path(destination)
    if (not path.is_absolute() or path != path.resolve() or not path.parent.is_dir()
            or any(os.path.lexists(item) for item in (path, stage_file(path)))):
        raise ValueError("expected unused absolute evidence and stage destinations")
    return path


def stage_file(destination):
    return destination.with_name(destination.name + ".stage")


def start(staged, identity, deadline, interrupted):
    # The child cannot exec until the parent creates and verifies its group.
    # A closed gate without a release byte prevents execution on startup error.
    read_gate, write_gate = os.pipe2(os.O_CLOEXEC)
    try:
        leader = os.fork()
    except OSError:
        os.close(read_gate)
        os.close(write_gate)
        raise
    if leader == 0:
        try:
            os.close(write_gate)
            for sig in STOP_SIGNALS:
                signal.signal(sig, signal.SIG_DFL)
            if os.read(read_gate, 1) != b"1" or os.getpgrp() != os.getpid():
                os._exit(1)
            os.execve("/bin/bash", ["/bin/bash", str(RECIPE), "--config-only", str(staged),
                                    *identity], RECIPE_ENV)
        finally:
            os._exit(1)
    os.close(read_gate)
    owns_group = False
    failed = False
    try:
        os.setpgid(leader, leader)
        owns_group = os.getpgid(leader) == leader
        if not owns_group:
            raise ValueError("could not verify the private recipe process group")
        if interrupted() is None and time.monotonic() < deadline:
            os.write(write_gate, b"1")
    except (OSError, ValueError) as error:
        failed = True
        print(f"GF-06 supervisor startup refused: {error}", file=sys.stderr, flush=True)
    finally:
        os.close(write_gate)
    return leader, owns_group, failed


def send(target, sig, *, group=False):
    try:
        (os.killpg if group else os.kill)(target, sig)
        return True
    except ProcessLookupError:
        return False
    except OSError as error:
        print(f"GF-06 supervisor signal failed: {error}", file=sys.stderr, flush=True)
        return False


def observe_adopted(leader, adopted):
    # /proc is discovery only. Keep checking known children even if it fails
    # or omits a PID, and use waitpid to establish ownership before signalling.
    candidates = set(adopted)
    error = None
    try:
        candidates.update(children())
    except (OSError, ValueError) as problem:
        error = problem
    candidates.discard(leader)
    for pid in candidates:
        try:
            reaped, _ = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            adopted.pop(pid, None)
        except OSError as problem:
            error = error or problem
        else:
            if reaped:
                adopted.pop(pid, None)
            else:
                adopted.setdefault(pid, False)
    if error is not None:
        raise error


def in_group(pid, group):
    try:
        return os.getpgid(pid) == group
    except OSError:
        # The caller can fall back to the still-owned child PID.
        return False


def supervision(leader, owns_group, failed, deadline, interrupted):
    stop_at = None
    force = False
    termination_sent = False
    group_termed = False
    reason = "startup refusal" if failed else None
    leader_reaped = False
    status = None
    exited = None
    adopted = {}  # Owned, unreaped direct child PID -> TERM delivered.

    def observation_failed(error):
        nonlocal failed, reason
        if not failed:
            print(f"GF-06 supervisor observation failed: {error}", file=sys.stderr, flush=True)
        failed = True
        reason = reason or "observation refusal"

    while True:
        empty = False
        residual = None
        if not leader_reaped:
            # Keep the unreaped leader as the PGID anchor, including after exit.
            try:
                if exited is None:
                    exited = os.waitid(os.P_PID, leader, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except ChildProcessError as error:
                leader_reaped = True
                observation_failed(error)
            except OSError as error:
                observation_failed(error)
        if not leader_reaped:
            try:
                observe_adopted(leader, adopted)
            except (OSError, ValueError) as error:
                observation_failed(error)
            if exited is not None and not adopted:
                try:
                    _, status = os.waitpid(leader, 0)
                except ChildProcessError as error:
                    # The anchor is unavailable. Refuse, but drain any remaining children.
                    leader_reaped = True
                    observation_failed(error)
                except OSError as error:
                    observation_failed(error)
                else:
                    leader_reaped = True
        if leader_reaped:
            try:
                reaped, _ = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                empty = True
            except OSError as error:
                observation_failed(error)
            else:
                adopted.pop(reaped, None)
                residual = "recipe left residual children" if reaped else "recipe left live children"
            if not empty:
                try:
                    observe_adopted(None, adopted)
                except (OSError, ValueError) as error:
                    observation_failed(error)
        now = time.monotonic()
        if stop_at is None:
            cancel = interrupted()
            if cancel is not None or now >= deadline:
                reason = "cancelled" if cancel is not None and cancel <= deadline else "deadline"
                stop_at = min(cancel, deadline) if cancel is not None else deadline
            elif failed:
                stop_at = now
            elif residual or (exited is not None and adopted):
                reason, stop_at = residual or "recipe left live children", now
        if empty:
            break
        if stop_at is not None:
            remaining_grace = stop_at + GRACE_SECONDS - now
            if remaining_grace <= 0:
                print("GF-06 supervisor: cleanup unverified", file=sys.stderr, flush=True)
                return 137 if force else 1
            if not termination_sent:
                print(f"GF-06 supervisor: {reason}; sending TERM", file=sys.stderr, flush=True)
                if not leader_reaped:
                    group_termed = send(leader, signal.SIGTERM, group=owns_group) and owns_group
                termination_sent = True
            for pid, term_sent in adopted.items():
                if not term_sent and (leader_reaped or not group_termed or not in_group(pid, leader)):
                    adopted[pid] = send(pid, signal.SIGTERM)
            # Reserve part of the same grace period for KILL delivery and reaping.
            if now >= stop_at + GRACE_SECONDS / 2:
                killed = False
                if not leader_reaped and (exited is None or adopted):
                    killed = send(leader, signal.SIGKILL, group=owns_group)
                group_killed = killed and owns_group
                for pid in adopted:
                    if not group_killed or not in_group(pid, leader):
                        killed = send(pid, signal.SIGKILL) or killed
                if killed and not force:
                    print("GF-06 supervisor: forced KILL", file=sys.stderr, flush=True)
                    force = True
            time.sleep(min(POLL_SECONDS, max(0, stop_at + GRACE_SECONDS - time.monotonic())))
        else:
            time.sleep(POLL_SECONDS)

    if force:
        return 137
    if reason in ("cancelled", "deadline") or interrupted() is not None:
        print(f"GF-06 supervisor: {reason or 'cancelled'}; recipe tree reaped", file=sys.stderr, flush=True)
        return 124
    if failed or reason is not None:
        return 1
    code = os.waitstatus_to_exitcode(status)
    return code if code in (0, 124) else 1


def record_stage(staged, destination):
    source = stage_file(staged)
    if not source.exists() or not stat.S_ISREG(source.lstat().st_mode):
        return
    with source.open("rb") as progress:
        line = progress.read(81)
    if re.fullmatch(rb"[A-Za-z0-9 -]{1,80}\n", line):
        with stage_file(destination).open("xb") as progress:
            progress.write(line)


def promote(rename, staged, destination, identity, interrupted):
    if not stat.S_ISDIR(staged.lstat().st_mode):
        raise ValueError("expected a private witness directory")
    if ({item.name for item in staged.iterdir()} != WITNESS_FILES
            or not all(stat.S_ISREG((staged / name).lstat().st_mode) for name in WITNESS_FILES)):
        raise ValueError("expected the full regular-file witness allowlist")
    with (staged / "config-witness.json").open("rb") as source:
        data = source.read(128 * 1024 + 1)
    if len(data) > 128 * 1024:
        raise ValueError("oversized configuration witness")
    witness = json.loads(data)
    if (not isinstance(witness, dict) or witness.get("status") != "config-only-witness-complete"
            or [witness.get(key) for key in ("commit", "tree", "runId")] != identity[:3]
            or witness.get("attempt") != 1
            or witness.get("runner") != {"image": identity[4], "imageVersion": identity[5],
                                         "architecture": "x86_64"}):
        raise ValueError("missing complete witness for this run")
    if interrupted() is not None:
        return None
    # Linux RENAME_NOREPLACE keeps any concurrently created destination intact.
    owned = staged.stat()
    move(rename, staged, destination)
    return owned


def move(rename, source, destination):
    checked_call(rename(-100, os.fsencode(source), -100, os.fsencode(destination), 1))


def main(argv):
    cancellation = None

    def stop(_sig, _frame):
        nonlocal cancellation
        if cancellation is None:
            cancellation = time.monotonic()

    def interrupted():
        return cancellation

    for sig in STOP_SIGNALS:
        signal.signal(sig, stop)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, STOP_SIGNALS)
    owned = None
    status = 1
    try:
        destination = validate(argv)
        rename = initialize()
        if interrupted() is not None:
            return 124
        with tempfile.TemporaryDirectory(prefix=".gf06-config-", dir=destination.parent) as private:
            staged = Path(private) / destination.name
            probe, target = Path(private) / "rename-probe", Path(private) / "rename-target"
            probe.mkdir()
            move(rename, probe, target)
            target.rmdir()
            deadline = time.monotonic() + RECIPE_SECONDS
            leader, owns_group, failed = start(staged, argv[2:], deadline, interrupted)
            status = supervision(leader, owns_group, failed, deadline, interrupted)
            try:
                record_stage(staged, destination)
            except OSError as error:
                print(f"GF-06 supervisor stage record refused: {error}", file=sys.stderr, flush=True)
                return status or 1
            if status == 0:
                owned = promote(rename, staged, destination, argv[2:], interrupted)
    except (AttributeError, OSError, ValueError) as error:
        print(f"GF-06 supervisor refused: {error}", file=sys.stderr, flush=True)
        status = status or 1
    if interrupted() is not None and status == 0:
        status = 124
        print("GF-06 supervisor: cancelled before witness completion", file=sys.stderr, flush=True)
    if owned is not None and status:
        try:
            if not os.path.samestat(owned, destination.lstat()):
                raise ValueError("published witness identity changed")
            shutil.rmtree(destination)
        except (OSError, ValueError) as error:
            print(f"GF-06 supervisor witness withdrawal unverified: {error}", file=sys.stderr, flush=True)
            return 1
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
