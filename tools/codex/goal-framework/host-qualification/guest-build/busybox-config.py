"""Resolve and witness the pinned, already admitted and patched BusyBox config."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import resource
import signal
import stat
import subprocess
import sys
import tempfile
import time

from audit import BUSYBOX_SEED, bounded_bytes, busybox_values, check_applet_table
from audit import check_busybox, check_busybox_resolution, check_busybox_transition
from audit import overlay_busybox, read_busybox_config, require

PROCESS_TIMEOUT = 60
FILE_LIMIT = 2 * 1024 * 1024
DEFAULT_INPUT = b"\n" * 4096
HOST_CHILDREN = Path("/proc/thread-self/children")
RELEVANT = ("HAVE_DOT_CONFIG", "BUSYBOX", "BUSYBOX_EXEC_PATH", "LFS", "ASH", "SH_IS_ASH",
            "BASH_IS_NONE", "MOUNT", "FEATURE_MOUNT_FLAGS", "POWEROFF", "INSTALL_APPLET_DONT",
            "STATIC", "USE_BB_CRYPT_SHA")


class HostTimeout(ValueError):
    pass


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def report_config(stage, config):
    print(f"{stage}: config_sha256={sha256(config.encode('ascii'))}", flush=True)
    values = busybox_values(config)
    relevant = {name: values.get(f"CONFIG_{name}", "absent")[:80] for name in RELEVANT}
    print(f"{stage}: {json.dumps(relevant, sort_keys=True)}", flush=True)


def limit_files():
    resource.setrlimit(resource.RLIMIT_FSIZE, (FILE_LIMIT, FILE_LIMIT))


def capture(directory, name, data):
    if directory is None:
        return
    with (directory / name).open("xb") as output:
        output.write(data)
    with (directory.parent / "witness-digests").open("a", encoding="ascii") as ledger:
        print(sha256(data), name, file=ledger)


def capture_file(directory, name, path):
    if directory is not None:
        require(stat.S_ISREG(path.lstat().st_mode), f"expected regular {name}")
        capture(directory, name, bounded_bytes(path, 64 * 1024))


def reap_host_children(process):
    # The Linux subreaper adopts descendants as their parents exit. Revisit
    # its direct children until waitpid confirms the whole subtree is gone.
    deadline = time.monotonic() + 1
    found_children = False
    while True:
        for child in HOST_CHILDREN.read_text().split():
            found_children = True
            try:
                os.kill(int(child), signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return found_children
        if pid:
            found_children = True
            if process is not None and pid == process.pid:
                process.returncode = os.waitstatus_to_exitcode(status)
        if time.monotonic() >= deadline:
            raise HostTimeout("host subprocess cleanup timed out")
        if not pid:
            time.sleep(0.01)


def supervised_host(stage, command, tree, env, log, input_bytes):
    # Inherit the recipe's process group from the very first fork so the
    # outer supervisor can kill the entire group even during Popen or cleanup.
    # Record cancellation without unwinding Popen before it returns a handle.
    cancelled = False

    def stop(_signum, _frame):
        nonlocal cancelled
        cancelled = True

    signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    previous = {sig: signal.signal(sig, stop) for sig in signals}
    process = None
    deadline = time.monotonic() + PROCESS_TIMEOUT
    try:
        with tempfile.TemporaryFile() as answers:
            answers.write(input_bytes)
            answers.seek(0)
            if not cancelled:
                process = subprocess.Popen(command, cwd=tree, env=env, preexec_fn=limit_files,
                                           stdin=answers, stdout=log, stderr=subprocess.STDOUT)
            while not cancelled and (remaining := deadline - time.monotonic()) > 0:
                try:
                    process.wait(timeout=min(remaining, 0.1))
                    break
                except subprocess.TimeoutExpired:
                    continue
            else:
                raise HostTimeout(f"{stage}: host tool {'cancelled' if cancelled else 'timed out'}")
    finally:
        try:
            leftover = reap_host_children(process)
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    if cancelled:
        raise HostTimeout(f"{stage}: host tool cancelled")
    require(not leftover, f"{stage}: host tool left subprocesses running")
    return process.returncode


def full_host(stage, command, tree, env, log, input_bytes):
    with subprocess.Popen(command, cwd=tree, env=env, start_new_session=True,
                          preexec_fn=limit_files, stdin=subprocess.PIPE,
                          stdout=log, stderr=subprocess.STDOUT) as process:
        def stop(_signum, _frame):
            raise SystemExit(143)

        previous = signal.signal(signal.SIGTERM, stop)
        try:
            process.communicate(input_bytes, timeout=PROCESS_TIMEOUT)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            raise HostTimeout(f"{stage}: host tool timed out") from None
        except SystemExit:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
        finally:
            signal.signal(signal.SIGTERM, previous)
    return process.returncode


def run_host(stage, tree, command, input_bytes=b"", *, config_only=False):
    # BusyBox's make must see neither an inherited seed nor inherited flags,
    # config paths or cross-compiler settings.
    env = {name: os.environ[name] for name in ("PATH", "HOME", "TMPDIR") if name in os.environ}
    env.update(LC_ALL="C", KCONFIG_NOTIMESTAMP="1")
    print(f"{stage}: host tool {command[0] if not Path(command[0]).is_absolute() else 'applet_tables'}",
          flush=True)
    with tempfile.TemporaryFile() as log:
        invoke = supervised_host if config_only else full_host
        status = invoke(stage, command, tree, env, log, input_bytes)
        log.seek(0)
        output = log.read(FILE_LIMIT)
    if (status or len(output) >= FILE_LIMIT
            or any(problem in output.lower() for problem in (
                b"end of file", b"console input/output is redirected", b"aborted!"))):
        tail = output[-512:].decode("ascii", errors="backslashreplace")
        raise ValueError(f"{stage}: host tool or prompt failure (status {status}, "
                         f"output tail {json.dumps(tail)})")


def witness_applets(stage, tree, config, evidence):
    # Generate the config headers and use BusyBox's own host table producer.
    # The normal guest build still independently generates and audits its table.
    config_only = evidence is not None
    run_host(f"{stage} headers", tree, ["make", "HOSTCC=cc", "silentoldconfig"], config_only=config_only)
    headers_config = read_busybox_config(tree / ".config")
    check_busybox_transition(config, headers_config)
    with tempfile.TemporaryDirectory(prefix="gf06-busybox-table.") as scratch:
        producer = Path(scratch) / "applet_tables"
        table = Path(scratch) / "applet_tables.h"
        count = Path(scratch) / "NUM_APPLETS.h"
        run_host(f"{stage} table compiler", tree,
                 ["cc", "-Iinclude", "applets/applet_tables.c", "-o", str(producer)], config_only=config_only)
        run_host(f"{stage} table producer", tree, [str(producer), str(table), str(count)], config_only=config_only)
        data = bounded_bytes(table, 64 * 1024)
        print(f"{stage}: applet_table_sha256={sha256(data)}", flush=True)
        check_applet_table(data.decode("ascii"))
        capture_file(evidence, f"{stage}-applet_tables.h", table)
        capture_file(evidence, f"{stage}-NUM_APPLETS.h", count)
        print(f"{stage}: applets=ash,mount,poweroff,sh", flush=True)


def resolve(tree, destination, evidence=None):
    config = tree / ".config"
    require(not config.exists() and not config.is_symlink(), "expected a fresh patched BusyBox tree")
    require(not destination.exists() and not destination.is_symlink(), "expected a new resolved config path")
    config_only = evidence is not None
    run_host("baseline", tree, ["make", "HOSTCC=cc", "allnoconfig"], config_only=config_only)
    baseline = read_busybox_config(config)
    report_config("baseline", baseline)
    merged = overlay_busybox(baseline, read_busybox_config(BUSYBOX_SEED))
    report_config("overlay", merged)
    config.write_bytes(merged.encode("ascii"))
    run_host("resolution", tree, ["make", "HOSTCC=cc", "oldconfig"], DEFAULT_INPUT, config_only=config_only)
    resolved = read_busybox_config(config)
    report_config("resolved", resolved)
    check_busybox(resolved)
    check_busybox_transition(merged, resolved)
    witness_applets("resolved", tree, resolved, evidence)
    for stage, data in (("baseline", baseline), ("overlay", merged), ("resolved", resolved)):
        capture(evidence, f"{stage}.config", data.encode("ascii"))
    with destination.open("xb") as output:
        output.write(resolved.encode("ascii"))


def post_fixup(tree, resolved_path, evidence=None):
    fixed = read_busybox_config(tree / ".config")
    report_config("post-fixup", fixed)
    check_busybox_resolution(read_busybox_config(resolved_path), fixed)
    witness_applets("post-fixup", tree, fixed, evidence)
    capture(evidence, "post-fixup.config", fixed.encode("ascii"))


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=("resolve", "post-fixup"))
    parser.add_argument("tree", type=Path)
    parser.add_argument("resolved_config", type=Path)
    parser.add_argument("evidence", type=Path, nargs="?")
    args = parser.parse_args(argv)
    action = resolve if args.stage == "resolve" else post_fixup
    try:
        if args.evidence is not None:
            pr_set_child_subreaper = 36
            if ctypes.CDLL(None, use_errno=True).prctl(pr_set_child_subreaper, 1, 0, 0, 0):
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error))
            # Refuse before launching a tool if the host cannot enumerate children.
            HOST_CHILDREN.read_text()
        action(args.tree.resolve(strict=True), args.resolved_config.absolute(), args.evidence)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"BusyBox {args.stage} refused: {error}", file=sys.stderr)
        sys.exit(124 if args.evidence is not None and isinstance(error, HostTimeout) else 1)


if __name__ == "__main__":
    main(sys.argv[1:])
