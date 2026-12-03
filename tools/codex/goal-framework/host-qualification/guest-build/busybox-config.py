"""Resolve and witness the pinned, already admitted and patched BusyBox config."""
import argparse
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

from audit import BUSYBOX_SEED, bounded_bytes, busybox_values, check_applet_table
from audit import check_busybox, check_busybox_resolution, check_busybox_transition
from audit import overlay_busybox, read_busybox_config, require

PROCESS_TIMEOUT = 60
FILE_LIMIT = 2 * 1024 * 1024
DEFAULT_INPUT = b"\n" * 4096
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


def run_host(stage, tree, command, input_bytes=b""):
    # BusyBox's make must see neither an inherited seed nor inherited flags,
    # config paths or cross-compiler settings.
    env = {name: os.environ[name] for name in ("PATH", "HOME", "TMPDIR") if name in os.environ}
    env.update(LC_ALL="C", KCONFIG_NOTIMESTAMP="1")
    print(f"{stage}: host tool {command[0] if not Path(command[0]).is_absolute() else 'applet_tables'}",
          flush=True)
    with tempfile.TemporaryFile() as log:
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
        log.seek(0)
        output = log.read(FILE_LIMIT)
    if (process.returncode or len(output) >= FILE_LIMIT
            or any(problem in output.lower() for problem in (
                b"end of file", b"console input/output is redirected", b"aborted!"))):
        tail = output[-512:].decode("ascii", errors="backslashreplace")
        raise ValueError(f"{stage}: host tool or prompt failure (status {process.returncode}, "
                         f"output tail {json.dumps(tail)})")


def witness_applets(stage, tree, config, evidence):
    # Generate the config headers and use BusyBox's own host table producer.
    # The normal guest build still independently generates and audits its table.
    run_host(f"{stage} headers", tree, ["make", "HOSTCC=cc", "silentoldconfig"])
    headers_config = read_busybox_config(tree / ".config")
    check_busybox_transition(config, headers_config)
    with tempfile.TemporaryDirectory(prefix="gf06-busybox-table.") as scratch:
        producer = Path(scratch) / "applet_tables"
        table = Path(scratch) / "applet_tables.h"
        count = Path(scratch) / "NUM_APPLETS.h"
        run_host(f"{stage} table compiler", tree,
                 ["cc", "-Iinclude", "applets/applet_tables.c", "-o", str(producer)])
        run_host(f"{stage} table producer", tree, [str(producer), str(table), str(count)])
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
    run_host("baseline", tree, ["make", "HOSTCC=cc", "allnoconfig"])
    baseline = read_busybox_config(config)
    report_config("baseline", baseline)
    merged = overlay_busybox(baseline, read_busybox_config(BUSYBOX_SEED))
    report_config("overlay", merged)
    config.write_bytes(merged.encode("ascii"))
    run_host("resolution", tree, ["make", "HOSTCC=cc", "oldconfig"], DEFAULT_INPUT)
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=("resolve", "post-fixup"))
    parser.add_argument("tree", type=Path)
    parser.add_argument("resolved_config", type=Path)
    parser.add_argument("evidence", type=Path, nargs="?")
    args = parser.parse_args()
    action = resolve if args.stage == "resolve" else post_fixup
    try:
        action(args.tree.resolve(strict=True), args.resolved_config.absolute(), args.evidence)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"BusyBox {args.stage} refused: {error}", file=sys.stderr)
        sys.exit(124 if args.evidence is not None and isinstance(error, HostTimeout) else 1)
