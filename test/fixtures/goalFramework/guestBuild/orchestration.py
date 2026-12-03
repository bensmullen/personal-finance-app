#!/usr/bin/python3
"""Exercise build.sh with synthetic Make, download, and host producer inputs."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

FIXTURES = Path(__file__).resolve().parent
RECIPE = None
SOURCE_BYTES = b"bounded synthetic BusyBox archive\n"
BUSYBOX = "busybox-1.37.0.tar.bz2"
PATCHES = {"0002-second.patch": b"second in filename, first applied\n",
           "0001-first.patch": b"first in filename, second applied\n"}
IDENTITY = ["a" * 40, "b" * 40, "123456", "1", "ubuntu24", "20261203.1"]
TARGET_STAGE = "verify BusyBox Kconfig target"
REFUSALS = {
    **dict.fromkeys(("wrong-dir", "dependencies", "download-dependencies", "extract-dependencies",
                     "patch-dependencies", "missing-dependency-record", "duplicate-dependency-record",
                     "malformed-dependency-record", "unexpected-dependency-record", "infrastructure"),
                    TARGET_STAGE),
    "source-bytes": "verify BusyBox admission",
    "no-admission": "verify BusyBox admission",
    "patch-bytes": "verify applied BusyBox patches",
    "stale-stamp": "check fresh BusyBox Kconfig stamps",
    "missing-stamp": "check BusyBox Kconfig stamps and build effects",
    "build-stamp": "check BusyBox Kconfig stamps and build effects",
    "target-output": "check BusyBox Kconfig stamps and build effects",
    "extra-applet": "resolve BusyBox host configuration",
    "transition": "witness post-fixup BusyBox configuration",
    "failed-fixup": "apply BusyBox Kconfig fixups",
    "prompt-fixup": "apply BusyBox Kconfig fixups",
    **dict.fromkeys(("substituted-evidence", "extra-evidence", "missing-evidence",
                     "symlink-evidence", "wrong-count"), "validate and publish configuration evidence"),
}
HOST_TIMEOUTS = {
    "host-timeout": (124, "host tool timed out"),
    "host-outer-timeout": (124, None),
    "host-startup-cancel": (124, "host tool cancelled"),
    "host-kill-escalation": (137, None),
}
FORBIDDEN = {"source", "guest-dependencies", "busybox-configure", "all", "audit.py final"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fixture_root():
    return Path(os.environ["GF06_FIXTURE"])


def mode():
    return os.environ["GF06_FIXTURE_CASE"]


def trace(entry):
    with (fixture_root() / "calls").open("a", encoding="ascii") as output:
        print(entry, file=output)


def source_module(recipe):
    sys.path.insert(0, str(recipe))
    import source
    source.PINS[BUSYBOX] = (source.PINS[BUSYBOX][0], sha(SOURCE_BYTES))
    return source


def make_stage(operation):
    root = Path(os.environ["GF06_BUILDROOT"])
    work = root.parent
    out = work / "output"
    tree = out / "build/busybox-1.37.0"
    if operation == "busybox-patch" and (tree / ".stamp_patched").exists():
        return
    archive = work / "dl/busybox" / BUSYBOX
    if operation == "busybox-source" and archive.is_file():
        return
    trace(operation)
    if operation == "defconfig":
        (out / "build/buildroot-config").mkdir(parents=True)
        (out / ".config").write_text((root / "guest.defconfig").read_text()
                                   + "BR2_TOOLCHAIN_USES_GLIBC=y\nBR2_TOOLCHAIN_GCC_AT_LEAST_13=y\n")
    elif operation == "show-info":
        print((fixture_root() / "packages.json").read_text())
    elif operation in ("source", "busybox-source"):
        src = source_module(Path(os.environ["GF06_RECIPE"]))
        archive.parent.mkdir()
        archive.write_bytes(SOURCE_BYTES)
        (work / "fetched" / sha(SOURCE_BYTES)).write_text(src.SOURCE_URLS[BUSYBOX])
        src.check_download(archive, BUSYBOX, [root / src.PINS[BUSYBOX][0]], root,
                           work / "fetched", work / "admitted", "")
        if mode() == "source-bytes":
            archive.write_bytes(b"substituted")
        if mode() == "no-admission":
            (work / "admitted" / BUSYBOX).unlink()
    elif operation == "busybox-patch":
        assert (work / "admitted" / BUSYBOX).is_file()
        tree.mkdir()
        with (tree / ".applied_patches_list").open("w") as applied:
            for name, expected in PATCHES.items():
                relative = Path("package/busybox") / name
                assert (root / relative).read_bytes() == expected
                print(root / relative, file=applied)
        if mode() == "patch-bytes":
            (root / "package/busybox" / next(iter(PATCHES))).write_bytes(b"changed patch")
        (tree / ".stamp_patched").touch()
        for name in ("allno", "resolved"):
            shutil.copyfile(FIXTURES / f"busybox-{name}.config", tree / f"{name}.fixture")
        (tree / "mode").write_text(mode())
        if mode() in HOST_TIMEOUTS:
            (tree / "fixture-status").write_text(str(fixture_root() / "host-pids"))
        if mode() == "stale-stamp":
            (tree / ".stamp_dotconfig").touch()
    elif operation == "dotconfig":
        assert sys.stdin.buffer.read() == b""
        (tree / ".config").write_bytes((root / "busybox.config").read_bytes())
        (tree / ".stamp_dotconfig").touch()
    elif operation == "fixup":
        assert (tree / ".stamp_dotconfig").is_file()
        if mode() == "timeout":
            time.sleep(30)
        if mode() == "failed-fixup":
            sys.exit("fixture Kconfig failure")
        if mode() == "prompt-fixup":
            print("Error in reading or end of file.")
        with (tree / ".config").open("a") as config:
            config.write("CONFIG_USE_BB_CRYPT_SHA=y\n")
            if mode() == "transition":
                config.write("CONFIG_HTTPD=y\n")
        if mode() != "missing-stamp":
            (tree / ".stamp_kconfig_fixup_done").touch()
        if mode() == "build-stamp":
            (tree / ".stamp_built").touch()
        if mode() == "target-output":
            (out / "target").mkdir()
            (out / "target/busybox").write_text("fixture target program")
        if mode() == "substituted-evidence":
            with (work / "witness/resolved-applet_tables.h").open("a") as table:
                table.write("\n/* substituted valid-looking table */\n")
        if mode() == "extra-evidence":
            (work / "witness/extra.txt").write_text("fixture")
        if mode() == "missing-evidence":
            (work / "witness/resolved-NUM_APPLETS.h").unlink()
        if mode() == "symlink-evidence":
            original = work / "witness/resolved-NUM_APPLETS.h"
            original.rename(work / "outside-count")
            original.symlink_to(work / "outside-count")
    elif operation == "all":
        assert (tree / ".stamp_kconfig_fixup_done").is_file()
        assert (tree / "calls").read_text().count("applet_tables\n") == 2
        (tree / ".stamp_built").touch()


def python_fixture(args):
    script = Path(args[0])
    if script.name == "busybox-config.py" and mode() in HOST_TIMEOUTS:
        host_fixture(script, args[1:])
        return
    if script.name not in ("source.py", "config-evidence.py", "audit.py"):
        os.execv("/usr/bin/python3", ["python3", *args])
    action = args[1]
    src = source_module(script.parent)
    fixture = fixture_root()
    if script.name == "source.py":
        trace(f"source.py {action}")
        if action == "release":
            shutil.copyfile(fixture / src.RELEASE, Path(args[2]) / src.RELEASE)
        else:
            src.main(action, *args[2:])
            if action == "metadata" and mode() == "infrastructure":
                (Path(args[2]) / "package/pkg-kconfig.mk").write_text("# substituted")
        return
    if script.name == "audit.py":
        if action == "configure":
            trace("audit.py configure")
            from audit import bounded_bytes, check_buildroot_config
            check_buildroot_config(bounded_bytes(Path(args[2])).decode())
        else:
            trace("audit.py final")
            work, out, probe, *identity = args[1:]
            assert Path(probe).is_file() and identity == IDENTITY
            assert (Path(out) / "build/busybox-1.37.0/.stamp_built").is_file()
            if mode() == "final-audit":
                sys.exit("fixture final candidate audit refused")
            publish = Path(work) / "publish"
            publish.mkdir()
            (publish / "manifest.json").write_text('{"synthetic":true}')
        return
    spec = importlib.util.spec_from_file_location("configuration_evidence", script)
    witness = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(witness)
    # Substitute only the fixture trust roots. Run the actual evidence validators.
    witness.RELEASE_SHA = sha((fixture / src.RELEASE).read_bytes())
    witness.BUILDROOT_BLOBS = json.loads((fixture / "blobs.json").read_text())
    trace(f"config-evidence.py {action}")
    witness.main(action, *args[2:])


def host_fixture(script, args):
    sys.path.insert(0, str(script.parent))
    spec = importlib.util.spec_from_file_location("busybox_config", script)
    config = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(config)
    if mode() == "host-timeout":
        config.PROCESS_TIMEOUT = 1.5
    elif mode() in {"host-startup-cancel", "host-kill-escalation"}:
        original = subprocess.Popen

        def launch(command, **kwargs):
            process = original(command, **kwargs)
            if Path(command[0]).name == "applet_tables":
                deadline = time.monotonic() + 1
                status = fixture_root() / "host-pids"
                while not status.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                assert status.is_file(), "synthetic producer failed to start"
                if mode() == "host-startup-cancel":
                    os.kill(os.getpid(), signal.SIGTERM)
                else:
                    # Stall the caller during startup, even through TERM.
                    # The outer group KILL must reach the producer and child.
                    time.sleep(30)
            return process

        config.subprocess.Popen = launch
    config.main(args)


def prepare(root, recipe):
    src = source_module(recipe)
    release = root / src.RELEASE.removesuffix(".tar.xz")
    release.mkdir()
    files = {name: b"# synthetic Buildroot input\n" for name in (
        "package/pkg-generic.mk", "package/pkg-kconfig.mk", "package/busybox/busybox.mk",
        "support/scripts/apply-patches.sh", "support/download/check-hash",
    )}
    files["Makefile"] = (FIXTURES / "config-target.mk").read_bytes()
    files.update({f"package/busybox/{name}": data for name, data in PATCHES.items()})
    packages = {"libffi": {}, "host-kmod": {}}
    names = ("linux", "toolchain-external-bootlin", "python3", "busybox")
    for package, (basename, (metadata, pin)) in zip(names, src.PINS.items(), strict=True):
        files[metadata] = f"sha256 {pin} {basename}\n".encode()
        url = src.SOURCE_URLS[basename]
        packages[package] = {"hashes": [metadata], "downloads": [
            {"source": basename, "uris": ["https+" + url.rsplit("/", 1)[0]]},
        ]}
    packages["host-python3"] = packages["python3"]
    (root / "packages.json").write_text(json.dumps(packages))
    blobs = {name: hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
             for name, data in files.items() if name.startswith("package/") and name.endswith(".mk")}
    (root / "blobs.json").write_text(json.dumps(blobs))
    for name, data in files.items():
        target = release / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    with tarfile.open(root / src.RELEASE, "w:xz") as archive:
        archive.add(release, arcname=release.name)
    bin_dir = root / "bin"
    host_dir = bin_dir / "host"
    host_dir.mkdir(parents=True)
    for program in ("python3", "make"):
        stub = bin_dir / program
        shutil.copyfile(FIXTURES / "orchestration.py", stub)
        stub.chmod(0o700)
    for program in (bin_dir / "cc", host_dir / "make"):
        shutil.copyfile(FIXTURES / "busybox-producer.py", program)
        program.chmod(0o700)
    return bin_dir


class OrchestrationTests(unittest.TestCase):
    def test_selected_scenario(self):
        if SCENARIO in ("config-only-good", "config-only-explicit-empty"):
            self.check_config_only_product(SCENARIO)
        elif SCENARIO in ("full-good", "final-audit"):
            self.check_full_mode(SCENARIO)
        elif SCENARIO in REFUSALS:
            self.check_refusal(SCENARIO, REFUSALS[SCENARIO])
        elif SCENARIO == "timeout" or SCENARIO in HOST_TIMEOUTS:
            self.check_timeout(SCENARIO)
        elif SCENARIO == "invalid-mode":
            self.check_invalid(requested_mode="--other")
        elif SCENARIO == "extra-argument":
            self.check_invalid(extra=("--other",))
        else:
            self.fail(f"unknown orchestration scenario {SCENARIO!r}")

    def run_recipe(self, case="good", config_only=True, *, extra=(), requested_mode=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            bin_dir = prepare(root, RECIPE)
            destination = root / "output"
            env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONDONTWRITEBYTECODE": "1",
                   "GF06_FIXTURE": str(root), "GF06_FIXTURE_CASE": case, "GF06_RECIPE": str(RECIPE),
                   "GF06_DRIVER": str(FIXTURES / "orchestration.py")}
            mode_flags = [requested_mode or "--config-only"] if config_only else []
            command = ["/usr/bin/timeout", "--kill-after=1s", "5s", "/bin/bash", RECIPE / "build.sh",
                       *mode_flags, destination, *IDENTITY, *extra]
            run = subprocess.run(command, env=env, text=True, capture_output=True, timeout=7)
            calls = (root / "calls").read_text().splitlines() if (root / "calls").exists() else []
            files = {path.name: path.read_bytes() for path in destination.iterdir()} if destination.exists() else {}
            progress = destination.with_suffix(".stage")
            stage = progress.read_text().strip() if progress.exists() else None
            if case in HOST_TIMEOUTS:
                self.check_host_processes_stopped(root, case)
            return run, files, calls, stage

    def check_host_processes_stopped(self, root, case):
        recorded = (root / "host-pids").read_text().splitlines()
        self.assertEqual(len(recorded), 2)
        for record in recorded:
            pid, start = record.split()
            deadline = time.monotonic() + 0.3
            while True:
                try:
                    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
                except FileNotFoundError:
                    break
                if fields[19] != start:
                    break
                # After a group KILL, an orphan may await the system reaper.
                if case == "host-kill-escalation" and fields[0] == "Z":
                    break
                if time.monotonic() >= deadline:
                    self.fail(f"host process {pid} still present in state {fields[0]}")
                time.sleep(0.01)

    def check_config_only_product(self, case):
        run, files, calls, _ = self.run_recipe(case)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertEqual(calls, [
            "source.py release", "source.py metadata", "source.py install", "defconfig", "audit.py configure",
            "dependencies", "show-info", "source.py plan", "config-evidence.py target", "busybox-source",
            "config-evidence.py admission", "busybox-patch", "config-evidence.py patches", "config-evidence.py fresh",
            "dotconfig", "fixup", "config-evidence.py fixed", "config-evidence.py publish",
        ])
        witness = json.loads(files.pop("config-witness.json"))
        self.assertEqual(witness["status"], "config-only-witness-complete")
        self.assertEqual([witness[key] for key in ("commit", "tree", "runId")], IDENTITY[:3])
        self.assertEqual(witness["attempt"], 1)
        self.assertEqual(witness["runner"], {"image": IDENTITY[4], "imageVersion": IDENTITY[5],
                                             "architecture": "x86_64"})
        self.assertEqual(witness["busyboxAdmission"]["sha256"], sha(SOURCE_BYTES))
        self.assertEqual(witness["appliedPatches"], [
            {"path": f"package/busybox/{name}", "sha256": sha(data), "bytes": len(data)}
            for name, data in PATCHES.items()
        ])
        self.assertEqual(witness["target"]["dependencies"], {
            **{f"BUSYBOX_FINAL_{edge}_DEPENDENCIES": {"expansion": "", "printed": True}
               for edge in ("DOWNLOAD", "EXTRACT", "PATCH")},
            "BUSYBOX_KCONFIG_DEPENDENCIES": {"expansion": "", "printed": case == "config-only-explicit-empty"},
        })
        self.assertEqual(witness["stamps"], {".stamp_dotconfig": 0, ".stamp_kconfig_fixup_done": 0})
        self.assertTrue(witness["guestBuildEffectsAbsent"])
        stages = {item["stage"]: item for item in witness["stages"]}
        self.assertEqual(stages["apply BusyBox Kconfig fixups"]["argv"], [
            "make", "O=$WORK/output", "BR2_DL_DIR=$WORK/dl", "BR2_WGET=$WORK/wget",
            "$WORK/output/build/busybox-1.37.0/.stamp_kconfig_fixup_done",
        ])
        self.assertTrue(all(item["exit"] == 0 for item in witness["stages"]))
        self.assertEqual(witness["configValues"]["resolved"]["CONFIG_ASH"], "y")
        self.assertEqual(witness["configValues"]["post-fixup"]["CONFIG_USE_BB_CRYPT_SHA"], "y")
        self.assertEqual(set(files), {f"{stage}.config" for stage in ("baseline", "overlay", "resolved", "post-fixup")}
                         | {f"{stage}-{name}.h" for stage in ("resolved", "post-fixup")
                            for name in ("applet_tables", "NUM_APPLETS")})
        self.assertEqual(witness["files"], {name: {"sha256": sha(data), "bytes": len(data)}
                                            for name, data in files.items()})
        for stage in ("resolved", "post-fixup"):
            self.assertEqual(witness["applets"][stage], ["ash", "mount", "poweroff", "sh"])
            self.assertEqual(files[f"{stage}-NUM_APPLETS.h"], b"#define NUM_APPLETS 4\n")

    def check_full_mode(self, case):
        run, files, calls, stage = self.run_recipe(case, config_only=False)
        self.assertEqual(calls, [
            "source.py release", "source.py metadata", "source.py install", "defconfig",
            "audit.py configure", "dependencies", "show-info", "source.py plan", "source", "busybox-patch",
            "guest-dependencies", "dotconfig", "fixup", "busybox-configure", "all", "audit.py final",
        ])
        self.assertIsNone(stage)
        if case == "full-good":
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertEqual(files, {"manifest.json": b'{"synthetic":true}'})
        else:
            self.assertNotIn(run.returncode, (0, 124, 137))
            self.assertIn("fixture final candidate audit refused", run.stdout)
            self.assertFalse(files)

    def check_timeout(self, case):
        run, files, calls, stage = self.run_recipe(case)
        self.assertFalse(files)
        self.assertFalse(FORBIDDEN.intersection(calls))
        if case == "timeout":
            self.assertEqual(run.returncode, 124, run.stdout + run.stderr)
            self.assertIn("fixup", calls)
            self.assertEqual(stage, "apply BusyBox Kconfig fixups")
        else:
            status, diagnostic = HOST_TIMEOUTS[case]
            # The checked-in workflow reads the status from Bash.
            shell_status = 128 - run.returncode if run.returncode < 0 else run.returncode
            self.assertEqual(shell_status, status, run.stdout + run.stderr)
            self.assertEqual(stage, "resolve BusyBox host configuration")
            self.assertNotIn("fixup", calls)
            self.assertNotIn("config-evidence.py publish", calls)
            if diagnostic:
                self.assertIn(diagnostic, run.stdout)

    def check_invalid(self, **kwargs):
        run, files, calls, stage = self.run_recipe(**kwargs)
        self.assertNotIn(run.returncode, (0, 124, 137))
        self.assertFalse(files or calls or stage)

    def check_refusal(self, case, expected_stage):
        run, files, calls, stage = self.run_recipe(case)
        self.assertNotIn(run.returncode, (0, 124, 137), run.stdout + run.stderr)
        self.assertEqual(stage, expected_stage, run.stdout + run.stderr)
        self.assertFalse(files)
        forbidden = FORBIDDEN
        if expected_stage == TARGET_STAGE:
            forbidden = forbidden | {"busybox-source", "busybox-patch", "dotconfig", "fixup"}
        self.assertFalse(forbidden.intersection(calls))


if __name__ == "__main__":
    tool = Path(sys.argv[0]).name
    if tool == "make":
        if sys.argv[1:] and sys.argv[1] == "HOSTCC=cc":
            host_make = Path(sys.argv[0]).parent / "host/make"
            os.execv(host_make, [str(host_make), *sys.argv[1:]])
        os.execv("/usr/bin/make", ["make", *sys.argv[1:]])
    elif tool == "python3":
        python_fixture(sys.argv[1:])
    elif sys.argv[1] == "stage":
        make_stage(sys.argv[2])
    else:
        if len(sys.argv) != 3:
            sys.exit("expected a recipe directory and one orchestration scenario")
        RECIPE = Path(sys.argv[1]).resolve(strict=True)
        SCENARIO = sys.argv[2]
        unittest.main(argv=[sys.argv[0], "OrchestrationTests.test_selected_scenario"])
