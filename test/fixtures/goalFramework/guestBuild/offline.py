"""Offline witnesses. No source download, build, VM or guest execution."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

recipe = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(recipe))

import audit
import source
from orchestration import finalize_package_dependencies, host_package_graph, stage_host_elf
from orchestration import elf_fixture, LOADER, PYTHON_FILES, PYTHON_EXTENSIONS, materialize_guest
from orchestration import isa_property

PROBE = (recipe.parent / "guest-probe.sh").read_bytes()
FIXTURES = Path(__file__).resolve().parent


def archive(changes=(), *, probe=PROBE):
    """Produce minimal newc framing independent of the archive reader."""
    records = [("init", stat.S_IFREG | 0o755, probe), *changes, ("TRAILER!!!", 0, b"")]
    stream = BytesIO()
    for number, (name, mode, data) in enumerate(records, 1):
        name = name.encode("ascii") + b"\0"
        stream.write(b"070701")
        for field in (number, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(name), 0):
            stream.write(f"{field:08x}".encode("ascii"))
        stream.write(name + b"\0" * (-stream.tell() - len(name) & 3))
        stream.write(data + b"\0" * (-len(data) & 3))
    return stream.getvalue()


def complete_guest(changes=None):
    files = {name: (stat.S_IFDIR | 0o755, b"") for name in audit.DIRECTORIES | {"."}}
    files["lib"] = (stat.S_IFLNK | 0o777, b"lib64")
    files["bin/busybox"] = (stat.S_IFREG | 0o755, audit.APPLET_TABLE)
    files["usr/bin/python3"] = (stat.S_IFREG | 0o755, b"fixture")
    files["lib64/libc.so.6"] = (stat.S_IFREG | 0o644, b"fixture")
    files[audit.LOADER_PATH] = (stat.S_IFREG | 0o755, b"loader fixture")
    for name in audit.PYTHON_FILES:
        files[f"{audit.PYTHON_ROOT}/{name}"] = (stat.S_IFREG | 0o644, b"fixture")
    for extension in audit.EXTENSIONS:
        files[f"{audit.PYTHON_ROOT}/lib-dynload/{extension}.cpython-312-x86_64-linux-gnu.so"] = (
            stat.S_IFREG | 0o644, b"fixture")
    if changes:
        changes(files)
    return archive([(name, *entry) for name, entry in sorted(files.items())])


class ReleaseTests(unittest.TestCase):
    key = recipe / "fixtures/buildroot-release-key.asc"
    signed = recipe / f"fixtures/{source.RELEASE}.sign"

    def test_authentic_public_key_and_clear_signature(self):
        source.check_bytes(self.key, 4093, source.KEY_SHA)
        source.check_bytes(self.signed, 1255, source.SIGN_SHA)
        cleartext = source.verify_signature(self.key, self.signed)
        source.signed_checksum(cleartext, source.RELEASE, source.RELEASE_SHA)

    def test_wrong_signer_or_signature(self):
        with self.assertRaises(ValueError):
            source.verify_signature(self.key, self.signed, "F" * 40)
        signed = self.signed.read_bytes()
        with tempfile.TemporaryDirectory() as work:
            modified = Path(work) / "checksums.sign"
            for data in (signed.replace(source.RELEASE_SHA.encode(), b"0" * 64),
                         signed.split(b"-----BEGIN PGP SIGNATURE-----")[0],
                         signed.replace(b"iQIz", b"iQAz"), signed + signed):
                with self.subTest(size=len(data)):
                    modified.write_bytes(data)
                    with self.assertRaises(ValueError):
                        source.verify_signature(self.key, modified)

    def test_checksum_must_be_unique_and_exact(self):
        record = f"SHA256: {source.RELEASE_SHA}  {source.RELEASE}".encode()
        source.signed_checksum(record, source.RELEASE, source.RELEASE_SHA)
        for name, data in {
            "missing": b"SHA1: SHA1 is insufficient",
            "wrong digest": record.replace(source.RELEASE_SHA.encode(), b"0" * 64),
            "wrong basename": record + b".backup",
            "duplicate": record + b"\n" + record,
            "malformed": record.replace(b"  ", b" "),
        }.items():
            with self.subTest(name=name), self.assertRaises(ValueError):
                source.signed_checksum(data, source.RELEASE, source.RELEASE_SHA)

    def test_actual_download_has_reviewed_bytes(self):
        with tempfile.TemporaryDirectory() as work:
            archive_file = Path(work) / source.RELEASE
            archive_file.write_bytes(b"not the approved download")
            with self.assertRaisesRegex(ValueError, "size or digest mismatch"):
                source.authenticate(archive_file, self.key, self.signed)


class DownloadTests(unittest.TestCase):
    def test_every_source_needs_strong_release_metadata_and_https_provenance(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            pins, receipts, admitted = (root / name for name in ("pins", "fetched", "admitted"))
            receipts.mkdir()
            admitted.mkdir()
            data = root / "source.tar.xz"
            data.write_bytes(b"source fixture")
            sha = source.digest(data)
            (receipts / sha).write_text("https://fixture.invalid/source.tar.xz", encoding="ascii")
            good = f"sha256 {sha} {data.name}\n"
            pins.write_text(good, encoding="ascii")

            def check(exemptions="", files=(pins,)):
                source.check_download(data, data.name, files, root, receipts, admitted, exemptions)

            check()
            self.assertTrue((admitted / data.name).is_file())
            with self.assertRaisesRegex(ValueError, "hash exemption"):
                check(data.name)
            with self.assertRaisesRegex(ValueError, "outside"):
                check(files=(Path("/outside/metadata.hash"),))
            for value in ("", f"sha1 {'1' * 40} {data.name}\n", good.replace(sha, "0" * 64),
                          good + good.replace(sha, "0" * 64), good.replace(data.name, "different.tar.xz")):
                with self.subTest(line=value):
                    pins.write_text(value, encoding="ascii")
                    with self.assertRaises(ValueError):
                        check()
            pins.write_text(good, encoding="ascii")
            (receipts / sha).unlink()
            with self.assertRaisesRegex(ValueError, "no bounded HTTPS receipt"):
                check()

    def test_exact_urls_and_release_metadata_plan(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            packages, host_hashes = host_package_graph()
            for relative, data in host_hashes.items():
                metadata = root / relative
                metadata.parent.mkdir(parents=True, exist_ok=True)
                metadata.write_bytes(data)
            packages["libffi"] = {"type": "target", "virtual": False, "dependencies": []}
            packages["host-kmod"] = {"type": "host", "virtual": False, "dependencies": []}
            core = {
                "linux": "linux-6.12.117.tar.xz",
                "toolchain-external-bootlin": "x86-64--glibc--stable-2024.05-1.tar.xz",
                "python3": "Python-3.12.16.tar.xz",
                "busybox": "busybox-1.37.0.tar.bz2",
            }
            for package, basename in core.items():
                relative, sha = source.PINS[basename]
                metadata = root / relative
                metadata.parent.mkdir(parents=True, exist_ok=True)
                metadata.write_text(f"sha256 {sha} {basename}\n", encoding="ascii")
                url = source.SOURCE_URLS[basename]
                source.source_url(url, basename)
                with self.assertRaisesRegex(ValueError, "reviewed URL mismatch"):
                    source.source_url(f"https://alternate.invalid/{basename}", basename)
                packages[package] = {"type": "target", "virtual": False, "dependencies": [],
                                     "hashes": [relative], "downloads": [
                    {"source": basename, "uris": [f"https+{url.rsplit('/', 1)[0]}"]},
                ]}
            # Buildroot lists host-python3 separately even though it shares the tarball.
            packages["host-python3"] = {**packages["python3"], "type": "host"}
            packages["linux"]["dependencies"] = ["host-elfutils", "host-pkgconf", "host-kmod"]
            finalize_package_dependencies(packages)
            package_file = root / "packages.json"
            package_file.write_text(json.dumps(packages), encoding="ascii")
            _, planned = source.check_download_plan(root, package_file)
            self.assertEqual(len(planned), 10)
            self.assertEqual(set(planned["elfutils-0.193.tar.bz2"]["releaseHashes"]), {"sha512"})
            self.assertEqual(set(planned["bzip2-1.0.8.tar.gz"]["releaseHashes"]), {"sha512"})
            records = [{"name": name, **evidence} for name, evidence in planned.items()]
            source.check_host_admissions(planned, records)
            record = next(item for item in records if item["name"] == "bzip2-1.0.8.tar.gz")
            with self.assertRaisesRegex(ValueError, "host source admission differs from the plan for bzip2"):
                source.check_host_admissions(
                    planned, [item if item is not record else {**item, "releaseHashes": {}} for item in records])
            self.check_host_zlib_plan(root, package_file, packages, planned)
            packages["busybox"]["downloads"][0]["uris"].append("ftp+ftp://fallback.invalid")
            package_file.write_text(json.dumps(packages), encoding="ascii")
            with self.assertRaisesRegex(ValueError, "fallback"):
                source.check_download_plan(root, package_file)

    def check_host_zlib_plan(self, root, package_file, packages, planned):
        zlib, skeleton = "host-zlib", "host-skeleton"
        self.assertEqual(packages[zlib]["dependencies"], ["host-libzlib", skeleton])
        reversed_plan = {**packages, zlib: {**packages[zlib], "dependencies": [skeleton, "host-libzlib"]}}
        package_file.write_text(json.dumps(reversed_plan), encoding="ascii")
        self.assertEqual(source.check_download_plan(root, package_file)[1], planned)

        archive = {key: packages["host-libzlib"][key] for key in ("downloads", "hashes")}
        provider_error = "unexpected host-zlib provider"
        skeleton_error = "invalid host-skeleton package record"
        duplicate_error = "duplicate or unknown dependency for host-zlib"
        cases = (
            ("missing provider edge", zlib, {"dependencies": [skeleton]}, provider_error),
            ("missing skeleton edge", zlib, {"dependencies": ["host-libzlib"]}, provider_error),
            ("second provider", zlib, {"dependencies": ["host-bzip2", "host-libzlib", skeleton]}, provider_error),
            ("extra infrastructure", zlib, {"dependencies": ["host-kmod", "host-libzlib", skeleton]}, provider_error),
            ("nonvirtual zlib", zlib, {"virtual": False}, provider_error),
            ("target zlib", zlib, {"type": "target"}, provider_error),
            ("source-bearing zlib", zlib, archive, provider_error),
            ("virtual skeleton", skeleton, {"virtual": True}, skeleton_error),
            ("target skeleton", skeleton, {"type": "target"}, skeleton_error),
            ("source-bearing skeleton", skeleton, archive, skeleton_error),
            ("skeleton with dependencies", skeleton, {"dependencies": ["host-kmod"]}, skeleton_error),
            ("duplicate provider edge", zlib, {"dependencies": ["host-libzlib", "host-libzlib", skeleton]},
             duplicate_error),
        )
        for case, package, changes, diagnostic in cases:
            with self.subTest(plan=case):
                invalid = {**packages, package: {**packages[package], **changes}}
                package_file.write_text(json.dumps(invalid), encoding="ascii")
                with self.assertRaisesRegex(ValueError, diagnostic):
                    source.check_download_plan(root, package_file)
        with self.subTest(plan="missing skeleton record"):
            invalid = dict(packages)
            del invalid[skeleton]
            package_file.write_text(json.dumps(invalid), encoding="ascii")
            with self.assertRaisesRegex(ValueError, "unknown dependency"):
                source.check_download_plan(root, package_file)

    def test_generated_wrappers_via_recursive_make_and_buildroot_argv(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            backend = root / "support/download"
            backend.mkdir(parents=True)
            for source_name, output in (("wget-backend.sh", "wget"), ("download-wrapper.sh", "dl-wrapper")):
                shutil.copyfile(FIXTURES / source_name, backend / output)
                (backend / output).chmod(0o700)
            native = backend / "check-hash"
            native.write_text('#!/bin/sh\nprintf "%s\\n" "$@" "" >> "$GF06_NATIVE_LOG"\n'
                              'exit "${GF06_NATIVE_STATUS:-0}"\n', encoding="ascii")
            native.chmod(0o700)
            fake_bin = root / "bin"
            fake_bin.mkdir()
            fake_curl = fake_bin / "curl"
            fake_curl.write_text(
                '#!/usr/bin/python3\n'
                'import os, sys\n'
                'from pathlib import Path\n'
                'args = sys.argv[1:]\n'
                'assert args[0] == "--disable"\n'
                'for option in ("--proto", "--proto-redir"):\n'
                '    assert args[args.index(option) + 1] == "=https"\n'
                'assert args[-2:] == ["--url", "https://fixture.invalid/sample.tar.xz"]\n'
                'output = Path(args[args.index("--output") + 1])\n'
                'with open(os.environ["GF06_CURL_LOG"], "a", encoding="utf-8") as log:\n'
                '    print(output, file=log)\n'
                'output.write_bytes(b"source fixture")\n'
                'print("200", end="")\n', encoding="ascii")
            fake_curl.chmod(0o700)
            receipts, admitted, build_dir = (root / name for name in ("fetched", "admitted", "build"))
            for path in (receipts, admitted, build_dir):
                path.mkdir()
            wget = root / "bounded-wget"
            source.install_wrappers(root, wget)
            curl_log, native_log = root / "curl-log", root / "native-log"
            curl_log.touch()
            native_log.touch()
            env = {**os.environ, "PATH": f"{fake_bin}:/usr/bin:/bin", "GF06_BUILDROOT": str(root),
                   "GF06_FETCHED": str(receipts), "GF06_ADMITTED": str(admitted),
                   "GF06_NATIVE_LOG": str(native_log), "GF06_CURL_LOG": str(curl_log)}
            for variable in ("MAKEFLAGS", "MFLAGS", "GNUMAKEFLAGS", "MAKEOVERRIDES", "MAKELEVEL", "MAKEFILES",
                             "GF06_NATIVE_STATUS"):
                env.pop(variable, None)
            name = "sample.tar.xz"
            url = f"https://fixture.invalid/{name}"
            pin = root / "sample.hash"
            cache = build_dir / "dl" / name
            admitted_file = admitted / name
            sha = hashlib.sha256(b"source fixture").hexdigest()
            receipt_file = receipts / sha
            good = f"sha256 {sha} {name}\n"
            pin.write_text(good, encoding="ascii")
            make = ["make", "--no-print-directory", "-f", FIXTURES / "download.mk",
                    f"BUILD_DIR={build_dir}", f"HASH_FILE={pin}", f"SOURCE_NAME={name}"]

            def run(*args, **overrides):
                return subprocess.run(args, cwd=root, env={**env, **overrides}, capture_output=True, timeout=5)

            def download(*flags, site="https+https://fixture.invalid", **overrides):
                return run(*make, f"BR2_WGET={wget}", *flags, f"SOURCE_SITE={site}", "source", **overrides)

            def assert_native(*args):
                # The stub ends each invocation with a blank line.
                expected = [*map(str, args), ""] if args else []
                self.assertEqual(native_log.read_text().splitlines(), expected)
                native_log.write_bytes(b"")

            def assert_receipt(expected_url):
                self.assertEqual(list(receipts.iterdir()), [receipt_file] if expected_url else [])
                if expected_url:
                    self.assertEqual(receipt_file.read_text(encoding="ascii"), expected_url)

            def assert_fresh_download(*quiet):
                downloads = curl_log.read_text(encoding="utf-8").splitlines()
                self.assertEqual(len(downloads), 1, downloads)
                output = Path(downloads[0])
                self.assertEqual(output.name, "output")
                self.assertEqual(output.parent.parent, build_dir)
                self.assertTrue(output.parent.name.startswith(".sample."))
                self.assertFalse(output.parent.exists())
                curl_log.write_bytes(b"")
                assert_native(*quiet, output, name, pin)
                assert_receipt(url)

            for flags, quiet in (((), ()), (("-s",), ("-q",))):
                result = download(*flags)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                assert_fresh_download(*quiet)
                self.assertTrue(admitted_file.is_file())
                self.assertEqual(cache.read_bytes(), b"source fixture")
                admitted_file.unlink()
                for path in (cache, receipt_file):
                    os.utime(path, (1, 1))
                result = download(*flags)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                assert_native(*quiet, cache, name, pin)
                self.assertEqual(curl_log.read_bytes(), b"")
                assert_receipt(url)
                self.assertEqual(receipt_file.stat().st_mtime, 1)
                self.assertEqual(cache.stat().st_mtime, 1)
                self.assertEqual(cache.read_bytes(), b"source fixture")
                self.assertTrue(admitted_file.is_file())
                cache.unlink()
                receipt_file.unlink()
                admitted_file.unlink()

            (build_dir / ".config").write_text(f'BR2_WGET="{wget}"\n', encoding="ascii")
            result = run(*make, "-s", "WGET=unbounded-default-must-not-run",
                         "SOURCE_SITE=https+https://fixture.invalid", "configured-source")
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            assert_fresh_download("-q")
            self.assertTrue(admitted_file.is_file())
            self.assertEqual(cache.read_bytes(), b"source fixture")
            cache.unlink()
            receipt_file.unlink()
            admitted_file.unlink()

            check = backend / "check-hash"
            for args in ((), ("-q", cache, name), ("-q", "-q", cache, name, pin),
                         ("--", cache, name, pin), (cache, name, "-q"), ("", name, pin)):
                with self.subTest(args=args):
                    self.assertNotEqual(run(check, *args).returncode, 0)
            for args in (("-q", "-q", "-O", cache, url), ("-O", cache, "--", url)):
                self.assertNotEqual(run(wget, *args).returncode, 0)
            for scheme, message in (("http", b"expected a public HTTPS source"),
                                    ("ftp", b"source backend refused"),
                                    ("ftps", b"source backend refused"),
                                    ("smb", b"source backend refused")):
                site = f"{scheme}+{scheme}://fixture.invalid"
                with self.subTest(site=site):
                    result = download("-s", site=site)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(message, result.stderr)
            assert_native()
            self.assertEqual(curl_log.read_bytes(), b"")
            assert_receipt(None)
            self.assertFalse(cache.exists())
            self.assertFalse(admitted_file.exists())

            pin.write_text(good.replace(sha, "0" * 64), encoding="ascii")
            result = download("-s")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"sha256 mismatch", result.stderr)
            assert_fresh_download("-q")
            self.assertFalse(cache.exists())
            self.assertFalse(admitted_file.exists())
            receipt_file.unlink()
            pin.write_text(good, encoding="ascii")
            self.assertNotEqual(download("-s", GF06_NATIVE_STATUS="4").returncode, 0)
            assert_fresh_download("-q")
            self.assertFalse(cache.exists())
            self.assertFalse(admitted_file.exists())
            receipt_file.unlink()
            cache.write_bytes(b"source fixture")
            for receipt, message in ((None, b"no bounded HTTPS receipt"),
                                     (f"http://fixture.invalid/{name}", b"expected a public HTTPS source")):
                if receipt:
                    receipt_file.write_text(receipt, encoding="ascii")
                result = download("-s")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                assert_native("-q", cache, name, pin)
                assert_receipt(receipt)
                self.assertEqual(curl_log.read_bytes(), b"")
                self.assertEqual(cache.read_bytes(), b"source fixture")
                self.assertFalse(admitted_file.exists())
            receipt_file.write_text(url, encoding="ascii")
            for status in ("1", "2", "3", "4"):
                result = run(check, "-q", cache, name, pin, GF06_NATIVE_STATUS=status)
                self.assertEqual(result.returncode, int(status))
                assert_native("-q", cache, name, pin)
                self.assertFalse(admitted_file.exists())
            self.assertNotEqual(download("-s", GF06_NATIVE_STATUS="4").returncode, 0)
            assert_native("-q", cache, name, pin)
            assert_receipt(url)
            self.assertEqual(curl_log.read_bytes(), b"")
            self.assertEqual(cache.read_bytes(), b"source fixture")
            self.assertFalse(admitted_file.exists())

    def test_insecure_transport_refused_before_invoking_curl(self):
        with patch.object(source.subprocess, "run") as run:
            for url in ("http://example.invalid/source", "https://user:pass@example.invalid/source"):
                with self.assertRaises(ValueError):
                    source.fetch(url, Path("/unused"))
            run.assert_not_called()


class ArchiveTests(unittest.TestCase):
    def test_newc_aligns_and_accepts_canonical_names(self):
        entries = audit.parse_newc(archive([("./dev", stat.S_IFDIR | 0o755, b"")]) + b"\0" * 4096, PROBE)
        self.assertEqual(set(entries), {"init", "dev"})

    def test_malformed_and_unsafe_newc_refused(self):
        original = archive()
        cases = {
            "magic": b"070702" + original[6:],
            "truncated": original[:-1],
            "duplicate": archive([("./init", stat.S_IFREG | 0o755, PROBE)]),
            "traversal": archive([("bin/../escape", stat.S_IFREG | 0o755, b"x")]),
            "absolute": archive([("/init", stat.S_IFREG | 0o755, PROBE)]),
            "oversized name": archive([("a" * 512, stat.S_IFDIR | 0o755, b"")]),
            "oversized record": original[:54] + b"ffffffff" + original[62:],
            "oversized tail": original + b"\0" * 4097,
            "extra archive": original + original,
            "substituted init": archive(probe=b"substitute"),
            "hardlinked init": original[:38] + b"00000002" + original[46:],
            "escaping link": archive([("lib", stat.S_IFLNK | 0o777, b"../host")]),
        }
        for description, candidate in cases.items():
            with self.subTest(description=description), self.assertRaises(ValueError):
                audit.parse_newc(candidate, PROBE)
        with patch.object(audit, "LIMIT", len(original) - 1), self.assertRaisesRegex(ValueError, "size"):
            audit.parse_newc(original, PROBE)

    def test_closed_guest_inventory_and_elf_dependency_graph(self):
        with tempfile.TemporaryDirectory() as work:
            with patch.object(audit, "elf", side_effect=lambda path, **_: (
                set() if path.name in {"libc.so.6", audit.LOADER} else {"libc.so.6", audit.LOADER})):
                complete = audit.audit_archive(complete_guest(), PROBE, Path(work))
                self.assertIn("init", [record["path"] for record in complete])
                candidates = {
                    "extra executable": lambda files: files.update(
                        {"bin/sshd": (stat.S_IFREG | 0o755, b"forbidden")}),
                    "mountpoint data": lambda files: files.update(
                        {"canary/sentinel": (stat.S_IFREG | 0o644, b"forbidden")}),
                    "missing extension": lambda files: files.pop(
                        f"{audit.PYTHON_ROOT}/lib-dynload/termios.cpython-312-x86_64-linux-gnu.so"),
                    "missing library": lambda files: files.pop("lib64/libc.so.6"),
                    "missing loader": lambda files: files.pop(audit.LOADER_PATH),
                    "wrong binary dispatch": lambda files: files.update(
                        {"bin/busybox": (stat.S_IFREG | 0o755, b"no applet table")}),
                }
                for description, change in candidates.items():
                    with self.subTest(description=description), self.assertRaises(ValueError):
                        audit.audit_archive(complete_guest(change), PROBE, Path(work))

    def test_stage_and_archive_require_real_interpreter_paths_to_the_executable_loader(self):
        with tempfile.TemporaryDirectory() as work:
            work = Path(work)
            target = work / "target"
            materialize_guest(work)
            probe = work / "probe"
            probe.write_bytes(PROBE)
            candidate = work / "candidate"
            audit.stage(work, probe, candidate)
            ramdisk = candidate.read_bytes()
            records = {item["path"]: item for item in audit.audit_archive(ramdisk, PROBE, work / "inspect")}
            self.assertEqual(records[audit.LOADER_PATH]["mode"], "0755")
            self.assertEqual(records["lib64/libc.so.6"]["mode"], "0644")

            entries = audit.parse_newc(ramdisk, PROBE)
            entries.pop("init")
            loader = entries[audit.LOADER_PATH][1]
            invalid = {
                "non-executable interpreter": {audit.LOADER_PATH: (stat.S_IFREG | 0o644, loader)},
                "inconsistent alias": {"lib": (stat.S_IFLNK | 0o777, b"usr/lib")},
                "unexpected executable library": {"lib64/libc.so.6": (
                    stat.S_IFREG | 0o755, entries["lib64/libc.so.6"][1])},
                "misplaced interpreter": {audit.LOADER_PATH: None, f"usr/lib/{audit.LOADER}": (
                    stat.S_IFREG | 0o755, loader)},
                "missing interpreter": {audit.LOADER_PATH: None},
                "unexpected PT_INTERP": {"usr/bin/python3": (stat.S_IFREG | 0o755, elf_fixture(
                    interpreter=f"/usr/lib/{audit.LOADER}", libraries=("libpython3.12.so.1.0",)))},
            }
            for description, changes in invalid.items():
                modified = entries | changes
                records = [(name, *entry) for name, entry in sorted(modified.items()) if entry is not None]
                with self.subTest(description=description), self.assertRaises(ValueError):
                    audit.audit_archive(archive(records), PROBE, work / "inspect")
            (target / "usr/bin/python3").write_bytes(invalid["unexpected PT_INTERP"]["usr/bin/python3"][1])
            with self.assertRaisesRegex(ValueError, "dynamic interpreter"):
                audit.stage(work, probe, work / "bad-interpreter")

    def test_real_readelf_refuses_wrong_architecture_and_static_entrypoint(self):
        with tempfile.TemporaryDirectory() as work:
            file = Path(work) / "fixture.so"

            def elf_header(machine):
                ident = b"\x7fELF\x02\x01\x01" + b"\0" * 9
                return struct.pack("<16sHHIQQQIHHHHHH", ident, 3, machine, 1, 0, 0, 0, 0,
                                   64, 56, 0, 64, 0, 0)

            file.write_bytes(elf_header(62))
            self.assertEqual(audit.elf(file), set())
            with self.assertRaisesRegex(ValueError, "dynamic interpreter"):
                audit.elf(file, executable=True)
            file.write_bytes(elf_header(183))
            with self.assertRaisesRegex(ValueError, "unsupported ELF"):
                audit.elf(file)


class RuntimeTests(unittest.TestCase):
    def test_required_isa_is_distinct_from_optional_isa_and_report_text(self):
        needed, used = 0xc0008002, 0xc0010002
        baseline = isa_property(needed, 1)
        optional = isa_property(used, 15)
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "inert.so"
            path.write_bytes(elf_fixture(properties=baseline + optional, soname="RPATH"))
            for flags in ("-nd", "-Wnd"):
                report = subprocess.check_output(["readelf", flags, path], text=True, timeout=2)
                self.assertIn("x86-64-baseline", report)
                self.assertIn("x86-64-v4", report)
                self.assertIn("[RPATH]", report)
            self.assertEqual(audit.elf(path), set())
            for case, properties, error in (
                ("v2 required", isa_property(needed, 3) + optional, "unsupported GNU ISA NEEDED mask"),
                ("v3 required", isa_property(needed, 5), "unsupported GNU ISA NEEDED mask"),
                ("v4 required", isa_property(needed, 9), "unsupported GNU ISA NEEDED mask"),
                ("unknown required", isa_property(needed, 17), "unsupported GNU ISA NEEDED mask"),
                ("empty mask", isa_property(needed, 0), "unsupported GNU ISA NEEDED mask"),
                ("wrong length", struct.pack("<IIQ", needed, 8, 1), "malformed GNU ISA NEEDED record"),
                ("truncated record", struct.pack("<II", needed, 4), "truncated GNU property record"),
                ("conflict", baseline + optional + isa_property(needed, 2), "conflicting GNU ISA NEEDED"),
            ):
                with self.subTest(case=case):
                    path.write_bytes(elf_fixture(properties=properties))
                    with self.assertRaisesRegex(ValueError, error) as refusal:
                        audit.elf(path, logical="canonical.so")
                    self.assertIn("canonical.so", str(refusal.exception))
                    self.assertIn(hashlib.sha256(path.read_bytes()).hexdigest(), str(refusal.exception))
            path.write_bytes(elf_fixture(properties=optional))
            self.assertEqual(audit.elf(path), set())

    def test_actual_dynamic_tags_have_only_the_prefinal_path_exception(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "inert.so"
            for tag, name in ((15, "RPATH"), (29, "RUNPATH"), (0x6ffffefc, "AUDIT"),
                              (0x6ffffefb, "DEPAUDIT"), (0x7fffffff, "FILTER"), (0x7ffffffd, "AUXILIARY")):
                with self.subTest(tag=name):
                    path.write_bytes(elf_fixture(soname=LOADER, tags=((tag, "fixture"),)))
                    report = subprocess.check_output(["readelf", "-Wd", path], text=True, timeout=2)
                    self.assertIn(f"({name})", report)
                    with self.assertRaisesRegex(ValueError, rf"forbidden ELF dynamic tag.*{name}"):
                        audit.elf(path, library=LOADER)
                    if name in {"RPATH", "RUNPATH"}:
                        self.assertEqual(audit.elf(path, library=LOADER, prefinal=True), set())
                    else:
                        with self.assertRaisesRegex(ValueError, "forbidden ELF dynamic tag"):
                            audit.elf(path, library=LOADER, prefinal=True)

    def test_elf_header_entry_symbols_interpreter_and_library_roles(self):
        interp = f"/lib/{LOADER}"
        image = elf_fixture(interpreter=interp, libraries=("libc.so.6",), elf_type=2)
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "libc.so.6"
            path.write_bytes(image)
            self.assertEqual(audit.elf(path, executable=True), {"libc.so.6", LOADER})
            path.write_bytes(elf_fixture(symbol="PyInit_select"))
            self.assertEqual(audit.elf(path, symbol="PyInit_select"), set())
            cases = (
                (image[:4] + b"\1" + image[5:], {}, "class, data or machine"),
                (image[:5] + b"\2" + image[6:], {}, "class, data or machine"),
                (image, {"library": "libc.so.6"}, "type for role"),
                (elf_fixture(elf_type=1), {"executable": True}, "type for role"),
                (elf_fixture(interpreter=interp, libraries=("libc.so.6",), interpreter_count=2),
                 {"executable": True}, "interpreter count"),
                (elf_fixture(interpreter=interp, soname=LOADER), {"library": LOADER}, "interpreter for ELF role"),
                (elf_fixture(libraries=("libalien.so",)), {}, "unexpected dynamic dependency"),
                (elf_fixture(soname=LOADER), {"library": "libc.so.6"}, "unexpected SONAME"),
                (elf_fixture(symbol="PyInit_struc"), {"symbol": "PyInit__struct"}, "module entry point missing"),
            )
            for data, role, error in cases:
                with self.subTest(role=role, predicate=error), self.assertRaisesRegex(ValueError, error):
                    path.write_bytes(data)
                    audit.elf(path, **role)

    def test_probe_inventory_is_independent_of_production_allowlists(self):
        # CPython 3.12.16 Lib/socket.py -> Lib/selectors.py ->
        # Lib/collections/abc.py -> Lib/_collections_abc.py. Python/frozen.c
        # freezes _collections_abc, but has no frozen collections.abc.
        # The POSIX build has errno and posix built in, and the selected
        # modules below use separate extension objects.
        roots = {"errno", "fcntl", "os", "re", "socket", "struct", "tty"}
        imports = {
            "os": {"posix", "posixpath", "_collections_abc"},
            "re": {"re._compiler", "re._parser"},
            "re._compiler": {"_sre"},
            "socket": {"_socket", "selectors", "array"},
            "selectors": {"collections", "collections.abc", "math", "select", "abc"},
            "collections.abc": {"_collections_abc"},
            "struct": {"_struct"},
            "tty": {"termios"},
        }
        builtin = {"errno", "posix", "_sre"}
        frozen = {"abc", "os", "posixpath", "_collections_abc"}
        self.assertEqual(set(re.findall(r"^import (\w+)$", PROBE.decode("ascii"), re.MULTILINE)), roots)
        reachable = set(roots)
        pending = list(roots)
        while pending:
            children = imports.get(pending.pop(), set()) - reachable
            reachable.update(children)
            pending.extend(children)
        self.assertEqual(reachable & PYTHON_EXTENSIONS, PYTHON_EXTENSIONS)
        self.assertEqual(reachable & builtin, builtin)
        self.assertEqual(reachable & frozen, frozen)
        self.assertNotIn("collections.abc", frozen | builtin)
        for module in reachable - builtin - frozen - PYTHON_EXTENSIONS:
            relative = module.replace(".", "/")
            self.assertTrue({relative + ".py", relative + "/__init__.py"} & PYTHON_FILES, module)
        self.assertEqual(audit.PYTHON_FILES, PYTHON_FILES)
        self.assertEqual(audit.EXTENSIONS, PYTHON_EXTENSIONS)

    def test_stage_and_archive_refuse_missing_module_and_substituted_libraries(self):
        with tempfile.TemporaryDirectory() as work:
            work = Path(work)
            materialize_guest(work)
            probe = work / "probe"
            probe.write_bytes(PROBE)
            candidate = work / "candidate"
            audit.stage(work, probe, candidate)
            data = candidate.read_bytes()
            inspected = audit.audit_archive(data, PROBE, work / "inspect")
            self.assertIn("lib64/libc.so.6", {item["path"] for item in inspected})
            entries = audit.parse_newc(data, PROBE)
            del entries["init"]
            module = "usr/lib/python3.12/collections/abc.py"
            libc = "lib64/libc.so.6"
            for name, change, predicate in (
                (module, None, "closed guest inventory"),
                (libc, None, "archive dependency missing"),
                (libc, (stat.S_IFREG | 0o644, elf_fixture(soname=LOADER)), "unexpected SONAME"),
                (f"lib64/{LOADER}", (stat.S_IFREG | 0o755, elf_fixture(soname=LOADER, tags=((15, "fixture"),))),
                 "forbidden ELF dynamic tag"),
            ):
                changed = entries | {name: change}
                candidate_bytes = archive([(path, *entry) for path, entry in sorted(changed.items()) if entry])
                with self.subTest(name=name, predicate=predicate), self.assertRaisesRegex(ValueError, predicate):
                    audit.audit_archive(candidate_bytes, PROBE, work / "inspect")
            target = work / "target"
            (target / module).unlink()
            with self.assertRaisesRegex(ValueError, "collections/abc.py"):
                audit.stage(work, probe, work / "unpublished")
            (target / module).write_bytes(b"# restored fixture\n")
            loader = target / "lib64/loader-real.so"
            original_loader = loader.read_bytes()
            loader.write_bytes(elf_fixture(soname=LOADER, tags=((29, "fixture"),)))
            with self.assertRaisesRegex(ValueError, "forbidden ELF dynamic tag"):
                audit.stage(work, probe, work / "unpublished")
            loader.write_bytes(original_loader)
            alias = target / libc
            alias.unlink()
            with self.assertRaisesRegex(ValueError, "missing or ambiguous target library libc.so.6"):
                audit.stage(work, probe, work / "unpublished")
            alias.symlink_to("loader-real.so")
            with self.assertRaisesRegex(ValueError, "unexpected SONAME"):
                audit.stage(work, probe, work / "unpublished")
            alias.unlink()
            alias.symlink_to("libc-real.so")
            (target / "lib").symlink_to("lib64")
            audit.stage(work, probe, work / "duplicate-alias-same-object")
            duplicate = target / "usr/lib/libc.so.6"
            duplicate.write_bytes(alias.read_bytes())
            with self.assertRaisesRegex(ValueError, "missing or ambiguous target library"):
                audit.stage(work, probe, work / "unpublished")
            duplicate.unlink()
            external = work / "outside.so"
            external.write_bytes(alias.read_bytes())
            duplicate.symlink_to(external)
            with self.assertRaisesRegex(ValueError, "unsafe staged source for usr/lib/libc.so.6"):
                audit.stage(work, probe, work / "unpublished")
            self.assertFalse((work / "unpublished").exists())


class HostElfTests(unittest.TestCase):
    def test_real_host_link_selects_the_private_library_and_discards_the_witness(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            stage_host_elf(work)
            with patch.dict(os.environ, {"PKG_CONFIG_PATH": "/outside/pkgconfig"}):
                audit.check_host_elf(work)
            self.assertEqual(list(work.glob("host-elf-*")), [])

    def test_host_tree_cannot_resolve_outside_the_private_output(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory).resolve(strict=True)
            host = work / "output/host"
            host.mkdir(parents=True)
            other_host = host.rename(work / "other-host")
            host.symlink_to(other_host, target_is_directory=True)
            self.assertTrue(host.is_symlink())
            self.assertTrue(host.is_dir())
            self.assertEqual(host.resolve(strict=True), other_host)
            with self.assertRaisesRegex(ValueError, "unsafe private host ELF tree"):
                audit.check_host_elf(work)


class ConfigTests(unittest.TestCase):
    def test_overlay_replaces_choice_and_adds_the_missing_dependency(self):
        baseline = (FIXTURES / "busybox-allno.config").read_text()
        seed = audit.BUSYBOX_SEED.read_text()
        merged = audit.overlay_busybox(baseline, seed)
        values = audit.busybox_values(merged)
        self.assertEqual(values["CONFIG_SH_IS_NONE"], "n")
        self.assertEqual(values["CONFIG_SH_IS_ASH"], "y")
        self.assertEqual(values["CONFIG_FEATURE_MOUNT_FLAGS"], "y")
        self.assertEqual(values["CONFIG_INSTALL_APPLET_SYMLINKS"], "n")
        self.assertEqual(values["CONFIG_INSTALL_APPLET_DONT"], "y")
        self.assertEqual(values["CONFIG_PREFIX"], '"./_install"')
        self.assertEqual(values["CONFIG_HUSH"], "n")
        self.assertEqual(values["CONFIG_INCLUDE_SUSv2"], "n")
        audit.check_busybox_transition(merged, (FIXTURES / "busybox-resolved.config").read_text())
        with self.assertRaisesRegex(ValueError, "required BusyBox values differ"):
            audit.check_busybox(baseline)

    def test_overlay_refuses_ambiguous_or_malformed_inputs(self):
        good = "CONFIG_MOUNT=y\n"
        for invalid in (
            good + good,
            good + "# CONFIG_MOUNT is not set\n",
            "CONFIG_MOUNT =y\n",
            "# CONFIG_MOUNT isn't set\n",
            "CONFIG_PREFIX=\"unterminated\n",
            "CONFIG_SH_IS_ASH=y\nCONFIG_SH_IS_HUSH=y\n",
        ):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValueError):
                    audit.overlay_busybox(invalid, good)
                with self.assertRaises(ValueError):
                    audit.overlay_busybox(good, invalid)

    def test_mixed_case_symbols_roundtrip_without_aliases(self):
        mixed = "CONFIG_INCLUDE_SUSv2"
        uppercase = "CONFIG_INCLUDE_SUSV2"
        max_length = "CONFIG_" + "a1_" * 32
        disabled = f"# {mixed} is not set\n"
        quoted = r'"Mixed \"value\"\\path"'
        baseline = disabled + f"{uppercase}={quoted}\n{max_length}=0x0aF\n"
        self.assertEqual(audit.busybox_values(baseline), {mixed: "n", uppercase: quoted, max_length: "0x0aF"})
        self.assertEqual(audit.overlay_busybox(baseline, disabled), baseline)
        setting = f"{mixed}=-007\n"
        replaced = audit.overlay_busybox(baseline, setting)
        self.assertEqual(replaced, baseline.replace(disabled, setting))
        self.assertEqual(audit.busybox_values(replaced),
                         {mixed: "-007", uppercase: quoted, max_length: "0x0aF"})
        audit.check_busybox_transition(baseline, baseline.replace(disabled, ""))
        audit.check_busybox_transition(baseline, baseline.replace(disabled, f"{mixed}=n\n"))
        self.assertEqual(audit.busybox_values(f"{mixed}=y\n# {max_length} is not set\n"),
                         {mixed: "y", max_length: "n"})

    def test_busybox_parser_refuses_invalid_symbols_and_values(self):
        mixed = "CONFIG_INCLUDE_SUSv2"
        malformed = (
            "CONFIG_=y", "config_Include_SUSv2=y", "CONFIG_Include-SUSv2=y",
            "# CONFIG_Include.SUSv2 is not set", "CONFIG_Include\tSUSv2=y",
            "CONFIG_" + "a" * 97 + "=y", "# CONFIG_" + "a" * 97 + " is not set",
            f"## {mixed} is not set", f"{mixed}=y # annotation",
            f"{mixed}=Y", f"{mixed}=+1", f"{mixed}=1.5", f"{mixed}=0x",
            rf'{mixed}="bad\q"', f'{mixed}="bad\x7f"',
        )
        for record in malformed:
            with self.subTest(record=record), self.assertRaisesRegex(ValueError, "malformed BusyBox record"):
                audit.busybox_values(record + "\n")
        for config in ("CONFIG_é=y\n", "# CONFIG_é is not set\n"):
            with self.subTest(config=config), self.assertRaisesRegex(ValueError, "size or encoding"):
                audit.busybox_values(config)
        for records in (f"{mixed}=y\n{mixed}=n\n", f"{mixed}=y\n# {mixed} is not set\n"):
            with self.subTest(records=records), self.assertRaisesRegex(ValueError, f"duplicate BusyBox symbol {mixed}"):
                audit.busybox_values(records)
        for conflicting in ("CONFIG_SH_IS_ASH=y\nCONFIG_SH_IS_HUSH=y\n",
                            "CONFIG_BASH_IS_NONE=y\nCONFIG_BASH_IS_ASH=y\n",
                            "CONFIG_INSTALL_APPLET_SYMLINKS=y\nCONFIG_INSTALL_APPLET_DONT=y\n"):
            with self.subTest(conflicting=conflicting), self.assertRaisesRegex(ValueError, "conflicting BusyBox choices"):
                audit.busybox_values(f"# {mixed} is not set\n" + conflicting)

    def test_malformed_busybox_record_excerpt_is_bounded_and_escaped(self):
        prefix = "malformed BusyBox record on line 2: "
        for record, excerpt in (
            ("CONFIG_bad-name=y" + "Z" * 200 + "OMITTED",
             "'CONFIG_bad-name=y" + "Z" * 143 + "'..."),
            ("\r::error::bad\t\0\x1b\x7f", r"'\r::error::bad\t\x00\x1b\x7f'"),
            ("\0" * 200, "'" + r"\x00" * 160 + "'..."),
        ):
            with self.subTest(record=record):
                with self.assertRaises(ValueError) as refusal:
                    audit.busybox_values("CONFIG_MOUNT=y\n" + record + "\nCONFIG_OTHER=y\n")
                message = str(refusal.exception)
                self.assertEqual(message, prefix + excerpt)
                self.assertTrue(all(" " <= char <= "~" for char in message))

    def test_busybox_transition_refuses_mixed_case_changes(self):
        base = "CONFIG_PLATFORM_LINUX=y\n"
        mixed = "CONFIG_INCLUDE_SUSv2"
        disabled = f"# {mixed} is not set\n"
        enabled = f"{mixed}=y\n"
        valued = 'CONFIG_Editing_History=255\n'
        sha_symbol = "CONFIG_USE_BB_CRYPT_SHA"
        for before, after, changes in (
            ("", enabled, mixed),
            (disabled, enabled, mixed),
            (valued, valued.replace("255", "256"), "CONFIG_Editing_History"),
            (enabled, "", mixed),
            (enabled, f"{mixed.upper()}=y\n", f"CONFIG_INCLUDE_SUSV2, {mixed}"),
            (disabled, enabled + f"{sha_symbol}=y\n", mixed),
        ):
            with self.subTest(before=before, after=after):
                with self.assertRaises(ValueError) as refusal:
                    audit.check_busybox_transition(base + before, base + after, {sha_symbol: "y"})
                self.assertEqual(str(refusal.exception), f"unexpected BusyBox value changes: {changes}")

    def test_busybox_transition_requires_an_explicit_exact_allowance(self):
        enabled = "CONFIG_PLATFORM_LINUX=y\n"
        nonboolean = 'CONFIG_PREFIX="./_install"\n'
        disabled = "# CONFIG_HUSH is not set\n"
        base = enabled + nonboolean + disabled
        sha_symbol = "CONFIG_USE_BB_CRYPT_SHA"
        sha_enabled = f"{sha_symbol}=y\n"
        sha_disabled = f"# {sha_symbol} is not set\n"
        sha_wrong = f"{sha_symbol}=m\n"
        allowance = {sha_symbol: "y"}

        for allowed in (None, allowance):
            with self.subTest(allowed=allowed):
                audit.check_busybox_transition(base, base, allowed)
                audit.check_busybox_transition(base, enabled + nonboolean, allowed)

        audit.check_busybox_transition(base, base + sha_enabled, allowance)
        audit.check_busybox_transition(base + sha_disabled, base + sha_enabled, allowance)
        audit.check_busybox_transition(base + sha_enabled, base + sha_enabled, allowance)

        unauthorized = (
            ("remove enabled", nonboolean + disabled, "CONFIG_PLATFORM_LINUX"),
            ("remove nonboolean", enabled + disabled, "CONFIG_PREFIX"),
            ("add enabled", base + "CONFIG_HTTPD=y\n", "CONFIG_HTTPD"),
            ("add nonboolean", base + "CONFIG_FEATURE_EDITING_HISTORY=255\n", "CONFIG_FEATURE_EDITING_HISTORY"),
            ("disable enabled", base.replace(enabled, "# CONFIG_PLATFORM_LINUX is not set\n"),
             "CONFIG_PLATFORM_LINUX"),
            ("change nonboolean", base.replace(nonboolean, 'CONFIG_PREFIX="/usr"\n'), "CONFIG_PREFIX"),
            ("remove both", disabled, "CONFIG_PLATFORM_LINUX, CONFIG_PREFIX"),
        )
        cases = [(case, base, final, allowed, symbols)
                 for allowed in (None, allowance) for case, final, symbols in unauthorized]
        cases += [
            ("add SHA-crypt without allowance", base, base + sha_enabled, None, sha_symbol),
            ("add wrong SHA-crypt value", base, base + sha_wrong, allowance, sha_symbol),
            ("remove SHA-crypt", base + sha_enabled, base, allowance, sha_symbol),
            ("disable SHA-crypt", base + sha_enabled, base + sha_disabled, allowance, sha_symbol),
            ("change SHA-crypt to wrong value", base + sha_enabled, base + sha_wrong, allowance, sha_symbol),
            ("enable SHA-crypt and remove unrelated enabled", base, nonboolean + disabled + sha_enabled,
             allowance, "CONFIG_PLATFORM_LINUX"),
        ]
        for case, before, final, allowed, symbols in cases:
            with self.subTest(case=case, allowed=allowed):
                with self.assertRaises(ValueError) as refusal:
                    audit.check_busybox_transition(before, final, allowed)
                self.assertEqual(str(refusal.exception), f"unexpected BusyBox value changes: {symbols}")

    def test_host_config_helper_witnesses_producer_and_fixup_order(self):
        for mode, expected_error in {
            "good": None,
            "normalization-loss": "CONFIG_FEATURE_MOUNT_FLAGS",
            "normalization-addition": "CONFIG_HTTPD",
            "prompt": "host tool or prompt failure",
            "header-loss": "CONFIG_ASH",
            "extra-applet": "unexpected generated BusyBox applet table",
            "malformed-symbol": "malformed BusyBox record on line 13: '# CONFIG_INCLUDE_SUS-v2 is not set'",
        }.items():
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as work:
                tree = Path(work)
                bin_dir = tree / "bin"
                bin_dir.mkdir()
                for command in ("make", "cc"):
                    stub = bin_dir / command
                    shutil.copyfile(FIXTURES / "busybox-producer.py", stub)
                    stub.chmod(0o700)
                for name in ("allno", "resolved"):
                    shutil.copyfile(FIXTURES / f"busybox-{name}.config", tree / f"{name}.fixture")
                (tree / "mode").write_text(mode)
                env = {**os.environ, "PATH": f"{bin_dir}:/usr/bin:/bin",
                       "KCONFIG_ALLCONFIG": "bad-seed", "KCONFIG_CONFIG": "bad-config",
                       "MAKEFLAGS": "bad-flags"}
                destination = tree / "consumer-config"

                def run(stage):
                    return subprocess.run([sys.executable, "-B", recipe / "busybox-config.py",
                                           stage, tree, destination], env=env, capture_output=True,
                                          text=True, timeout=3)

                result = run("resolve")
                if expected_error:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(expected_error, result.stderr)
                    self.assertFalse(destination.exists())
                    continue
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(destination.read_bytes(), (tree / "resolved.fixture").read_bytes())
                for stage in ("baseline", "overlay", "resolved"):
                    self.assertIn(f"{stage}: config_sha256=", result.stdout)
                baseline = (tree / "allno.fixture").read_bytes()
                overlay = audit.overlay_busybox(baseline.decode("ascii"), audit.BUSYBOX_SEED.read_text()).encode("ascii")
                for stage, config in (("baseline", baseline), ("overlay", overlay),
                                      ("resolved", destination.read_bytes())):
                    self.assertEqual(config.splitlines().count(b"# CONFIG_INCLUDE_SUSv2 is not set"), 1)
                    self.assertIn(f"{stage}: config_sha256={hashlib.sha256(config).hexdigest()}\n", result.stdout)
                self.assertIn("resolved: applets=ash,mount,poweroff,sh", result.stdout)
                sequence = ["allnoconfig", "oldconfig", "silentoldconfig", "cc", "applet_tables"]
                self.assertEqual((tree / "calls").read_text().splitlines(), sequence)
                resolved = destination.read_bytes()
                fixed = destination.read_text() + "CONFIG_USE_BB_CRYPT_SHA=y\n"
                (tree / ".config").write_text(fixed)
                result = run("post-fixup")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("post-fixup: applets=ash,mount,poweroff,sh", result.stdout)
                self.assertEqual(fixed.encode("ascii"), resolved + b"CONFIG_USE_BB_CRYPT_SHA=y\n")
                fixed_digest = hashlib.sha256(fixed.encode("ascii")).hexdigest()
                self.assertIn(f"post-fixup: config_sha256={fixed_digest}\n", result.stdout)
                self.assertEqual((tree / "calls").read_text().splitlines(), sequence + sequence[2:])
                headers = (tree / "headers.config").read_bytes()
                self.assertEqual(headers, fixed.encode("ascii"))
                changed = fixed.replace("CONFIG_PLATFORM_LINUX=y\n", "")
                self.assertNotEqual(changed, fixed)
                (tree / ".config").write_text(changed)
                result = run("post-fixup")
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stderr.strip(), "BusyBox post-fixup refused: "
                                 "unexpected BusyBox value changes: CONFIG_PLATFORM_LINUX")
                self.assertEqual((tree / "calls").read_text().splitlines(), sequence + sequence[2:])
                self.assertEqual((tree / ".config").read_text(), changed)
                self.assertEqual(destination.read_bytes(), resolved)
                self.assertEqual((tree / "headers.config").read_bytes(), headers)

    def test_kernel_header_requires_64bit(self):
        kernel = bytearray(0x238)
        kernel[0x202:0x206] = b"HdrS"
        kernel[0x236] = 1
        audit.check_kernel(kernel)
        kernel[0x236] = 0
        with self.assertRaises(ValueError):
            audit.check_kernel(kernel)

    def test_final_configuration_disallows_loadable_modules_and_extra_network(self):
        configs = {
            "linux": (recipe / "kernel.config").read_text() + "CONFIG_VIRTIO=y\n",
            "busybox": (recipe / "busybox.config").read_text(),
            "buildroot": (recipe / "guest.defconfig").read_text() +
            "BR2_TOOLCHAIN_USES_GLIBC=y\nBR2_TOOLCHAIN_GCC_AT_LEAST_13=y\n",
        }
        audit.check_configs(configs)
        for buildroot in (
            configs["buildroot"].replace("BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF=y", ""),
            configs["buildroot"] + "BR2_PACKAGE_ELFUTILS=y\n",
        ):
            with self.subTest(buildroot=buildroot), self.assertRaises(ValueError):
                audit.check_configs({**configs, "buildroot": buildroot})
        for setting in ["CONFIG_IPV6=y", "CONFIG_MODULES=y", "CONFIG_VIRTIO_NET=y", "CONFIG_VIRTIO_FS=m"]:
            with self.subTest(setting=setting), self.assertRaises(ValueError):
                audit.check_configs({**configs, "linux": configs["linux"] + setting + "\n"})
        with self.assertRaises(ValueError):
            audit.check_configs({**configs, "linux": configs["linux"].replace("CONFIG_NULL_TTY=y", "")})

    def test_busybox_requires_generated_and_compiled_applets(self):
        table = 'const char applet_names[] ALIGN1 = "ash\0" "mount\0" "poweroff\0" "sh\0";'
        table = table.replace("\0", r"\0")
        audit.verify_applets(audit.APPLET_TABLE, table)
        with self.assertRaises(ValueError):
            audit.verify_applets(audit.APPLET_TABLE, table.replace("poweroff", "reboot"))
        with self.assertRaises(ValueError):
            audit.verify_applets(b"another binary", table)

    def test_resolved_busybox_preserves_the_closed_baseline_through_fixups(self):
        resolved = (FIXTURES / "busybox-resolved.config").read_text()
        audit.check_busybox_resolution(resolved, resolved + "CONFIG_USE_BB_CRYPT_SHA=y\n")
        for invalid in (resolved + "CONFIG_INSTALL=y\n",
                        resolved + "CONFIG_SH_IS_HUSH=y\n",
                        resolved + "CONFIG_FEATURE_CALL_TELINIT=y\n",
                        resolved.replace("CONFIG_LFS=y", "# CONFIG_LFS is not set"),
                        resolved.replace('CONFIG_PREFIX="./_install"', 'CONFIG_PREFIX="/usr"')):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                audit.check_busybox_resolution(resolved, invalid)


if __name__ == "__main__":
    unittest.main(defaultTest=["ReleaseTests", "DownloadTests", "ArchiveTests", "HostElfTests", "ConfigTests"])
