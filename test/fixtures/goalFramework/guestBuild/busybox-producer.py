#!/usr/bin/python3 -S
"""Synthetic executables with the host producer command line and file handoffs."""
import os
from pathlib import Path
import sys

tool = Path(sys.argv[0]).name
args = sys.argv[1:]
mode = Path("mode").read_text()
config = Path(".config")

assert os.environ["KCONFIG_NOTIMESTAMP"] == "1"
assert not {"KCONFIG_ALLCONFIG", "KCONFIG_CONFIG", "MAKEFLAGS"} & os.environ.keys()
step = args[-1] if tool == "make" else tool
with Path("calls").open("a") as calls:
    print(step, file=calls)

if tool == "make":
    assert args == ["HOSTCC=cc", step]
    answers = sys.stdin.buffer.read()
    if step == "allnoconfig":
        assert not config.exists() and not answers
        baseline = Path("allno.fixture").read_bytes()
        if mode == "malformed-symbol":
            baseline = baseline.replace(b"CONFIG_INCLUDE_SUSv2", b"CONFIG_INCLUDE_SUS-v2")
        config.write_bytes(baseline)
    elif step == "oldconfig":
        assert answers == b"\n" * 4096
        lines = config.read_text().splitlines()
        for record in (
            "# CONFIG_INCLUDE_SUSv2 is not set",
            "CONFIG_ASH=y",
            "CONFIG_LFS=y",
            "CONFIG_BUSYBOX=y",
            "CONFIG_MOUNT=y",
            "CONFIG_POWEROFF=y",
            "CONFIG_FEATURE_MOUNT_FLAGS=y",
            "CONFIG_SH_IS_ASH=y",
            "# CONFIG_SH_IS_NONE is not set",
            "CONFIG_INSTALL_APPLET_DONT=y",
            "# CONFIG_INSTALL_APPLET_SYMLINKS is not set",
            "# CONFIG_HUSH is not set",
            'CONFIG_PREFIX="./_install"',
        ):
            assert record in lines, record
        assert "CONFIG_SH_IS_NONE=y" not in lines
        assert "CONFIG_INSTALL_APPLET_SYMLINKS=y" not in lines
        resolved = Path("resolved.fixture").read_text()
        if mode == "normalization-loss":
            resolved = resolved.replace("CONFIG_FEATURE_MOUNT_FLAGS=y\n", "")
        if mode == "normalization-addition":
            resolved += "CONFIG_HTTPD=y\n"
        if mode == "prompt":
            print("Error in reading or end of file.")
        config.write_text(resolved)
    else:
        assert step == "silentoldconfig" and not answers
        Path("headers.config").write_bytes(config.read_bytes())
        if mode == "header-loss":
            config.write_text(config.read_text().replace("CONFIG_ASH=y\n", ""))
elif tool == "cc":
    import shutil

    assert len(args) == 4
    assert args[:3] == ["-Iinclude", "applets/applet_tables.c", "-o"]
    assert Path("headers.config").read_bytes() == config.read_bytes()
    shutil.copyfile(sys.argv[0], args[3])
    Path(args[3]).chmod(0o700)
else:
    assert tool == "applet_tables" and len(args) == 2
    if mode in {"host-timeout", "host-outer-timeout", "host-startup-cancel", "host-kill-escalation"}:
        import signal
        import subprocess
        import time

        status = Path(Path("fixture-status").read_text())

        def record_term(_sig, _frame):
            status.with_suffix(".producer-term").touch()

        signal.signal(signal.SIGTERM, record_term)
        child = subprocess.Popen([sys.executable, "-S", "-c", """
from pathlib import Path
import signal, sys, time
status = Path(sys.argv[1])
signal.signal(signal.SIGTERM, lambda *_: status.with_suffix(".grandchild-term").touch())
status.with_suffix(".grandchild-ready").touch()
time.sleep(30)
""", str(status)], stdin=subprocess.DEVNULL)
        deadline = time.monotonic() + 1
        while not status.with_suffix(".grandchild-ready").exists():
            assert time.monotonic() < deadline, "synthetic producer's child failed to start"
            time.sleep(0.01)
        identities = {}
        for pid in (os.getpid(), child.pid):
            fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
            identities[pid] = (fields[19], fields[2])
        pending = status.with_suffix(".pending")
        pending.write_text("".join(f"{pid} {start} {group}\n" for pid, (start, group) in identities.items()))
        pending.rename(status)
        time.sleep(30)
        sys.exit("fixture host process was not stopped")
    table, count = map(Path, args)
    assert not table.exists() and not count.exists()
    mount = r"httpd\0mount" if mode == "extra-applet" else "mount"
    table.write_text(rf'const char applet_names[] ALIGN1 = "ash\0" "{mount}\0" "poweroff\0" "sh";')
    count.write_text("#define NUM_APPLETS 5\n" if mode == "wrong-count" else "#define NUM_APPLETS 4\n")
