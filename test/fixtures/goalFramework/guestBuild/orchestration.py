#!/usr/bin/python3
"""Exercise build.sh with synthetic Make, download, and host producer inputs."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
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
    src = source_module(Path(os.environ["GF06_RECIPE"]))
    if operation == "busybox-patch" and (tree / ".stamp_patched").exists():
        return
    trace(operation)
    if operation == "defconfig":
        (out / "build/buildroot-config").mkdir(parents=True)
        (out / ".config").write_text((root / "guest.defconfig").read_text()
                                   + "BR2_TOOLCHAIN_USES_GLIBC=y\nBR2_TOOLCHAIN_GCC_AT_LEAST_13=y\n")
    elif operation == "show-info":
        print((fixture_root() / "packages.json").read_text())
    elif operation in ("source", "busybox-source"):
        archive = work / "dl/busybox" / BUSYBOX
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
            return run, files, calls, stage

    def test_config_only_product(self):
        run, files, calls, _ = self.run_recipe()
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
        self.assertEqual(witness["target"]["dependencies"], [])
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

    def test_full_mode_and_candidate_gate(self):
        for case in ("good", "final-audit"):
            with self.subTest(case=case):
                run, files, calls, stage = self.run_recipe(case, config_only=False)
                self.assertEqual(calls, [
                    "source.py release", "source.py metadata", "source.py install", "defconfig",
                    "audit.py configure", "dependencies", "show-info", "source.py plan", "source", "busybox-patch",
                    "guest-dependencies", "dotconfig", "fixup", "busybox-configure", "all", "audit.py final",
                ])
                self.assertIsNone(stage)
                if case == "good":
                    self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
                    self.assertEqual(files, {"manifest.json": b'{"synthetic":true}'})
                else:
                    self.assertNotEqual(run.returncode, 0)
                    self.assertIn("fixture final candidate audit refused", run.stdout)
                    self.assertFalse(files)

    def test_target_and_source_refusals(self):
        self.check_refusals({
            "wrong-dir": "verify BusyBox Kconfig target",
            "dependencies": "verify BusyBox Kconfig target",
            "infrastructure": "verify BusyBox Kconfig target",
            "source-bytes": "verify BusyBox admission",
            "no-admission": "verify BusyBox admission",
            "patch-bytes": "verify applied BusyBox patches",
        })

    def test_fixup_refusals(self):
        self.check_refusals({
            "stale-stamp": "check fresh BusyBox Kconfig stamps",
            "missing-stamp": "check BusyBox Kconfig stamps and build effects",
            "build-stamp": "check BusyBox Kconfig stamps and build effects",
            "target-output": "check BusyBox Kconfig stamps and build effects",
            "extra-applet": "resolve BusyBox host configuration",
            "transition": "witness post-fixup BusyBox configuration",
            "failed-fixup": "apply BusyBox Kconfig fixups",
            "prompt-fixup": "apply BusyBox Kconfig fixups",
        })

    def test_evidence_refusals(self):
        self.check_refusals(dict.fromkeys(
            ("substituted-evidence", "extra-evidence", "missing-evidence", "symlink-evidence", "wrong-count"),
            "validate and publish configuration evidence",
        ))

    def test_timeout_and_invalid_modes(self):
        run, files, calls, stage = self.run_recipe("timeout")
        self.assertEqual(run.returncode, 124, run.stdout + run.stderr)
        self.assertIn("fixup", calls)
        self.assertEqual(stage, "apply BusyBox Kconfig fixups")
        self.assertFalse(files)
        for kwargs in ({"requested_mode": "--other"}, {"extra": ("--other",)}):
            run, files, calls, stage = self.run_recipe(**kwargs)
            self.assertNotEqual(run.returncode, 0)
            self.assertFalse(files or calls or stage)

    def check_refusals(self, cases):
        for case, expected_stage in cases.items():
            with self.subTest(case=case):
                run, files, calls, stage = self.run_recipe(case)
                self.assertNotEqual(run.returncode, 0, run.stdout + run.stderr)
                self.assertNotEqual(run.returncode, 124, run.stdout + run.stderr)
                self.assertEqual(stage, expected_stage, run.stdout + run.stderr)
                self.assertFalse(files)
                self.assertFalse({"source", "guest-dependencies", "busybox-configure", "all", "audit.py final"}
                                 .intersection(calls))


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
        RECIPE = Path(sys.argv.pop(1)).resolve()
        unittest.main()
