"""Offline witnesses. No source download, build, VM or guest execution."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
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


def elf_fixture(*, interpreter=None, libraries=(), symbol=None, payload=b""):
    """Create small ELF metadata for readelf. It contains no executable code."""
    interpreter = interpreter.encode("ascii") + b"\0" if interpreter else b""
    header_size, ph_size, sh_size = 64, 56, 64
    ph_count = 2 + bool(interpreter)
    image = bytearray(header_size + ph_size * ph_count)
    strings = b"\0"
    names = {}
    for name in (*libraries, *((symbol,) if symbol else ())):
        names[name] = len(strings)
        strings += name.encode("ascii") + b"\0"

    def append(data, align=8):
        image.extend(b"\0" * (-len(image) % align))
        offset = len(image)
        image.extend(data)
        return offset, len(data)

    def section(name, kind, location, *, link=0, info=0, align=1, entsize=0):
        return struct.pack("<IIQQQQIIQQ", name, kind, 2, location[0], *location, link, info, align, entsize)

    def program(kind, flags, location, align):
        offset, size = location
        return struct.pack("<IIQQQQQQ", kind, flags, offset, offset, offset, size, size, align)

    interp_location = append(interpreter)
    str_location = append(strings)
    dynamic = b"".join(struct.pack("<QQ", 1, names[name]) for name in libraries)
    dynamic += struct.pack("<QQQQQQ", 5, str_location[0], 10, len(strings), 0, 0)
    dyn_location = append(dynamic)
    symbols = b"\0" * 24
    if symbol:
        symbols += struct.pack("<IBBHQQ", names[symbol], 0x12, 0, 1, 0, 0)
    sym_location = append(symbols)
    section_names = b"\0.dynstr\0.dynamic\0.dynsym\0.shstrtab\0"
    name_location = append(section_names)
    image.extend(payload)
    sections = [b"\0" * sh_size,
                section(1, 3, str_location),
                section(9, 6, dyn_location, link=1, align=8, entsize=16),
                section(18, 11, sym_location, link=1, info=1, align=8, entsize=24),
                section(26, 3, name_location)]
    sh_offset, _ = append(b"".join(sections))
    ident = b"\x7fELF\x02\x01\x01" + b"\0" * 9
    image[:header_size] = struct.pack("<16sHHIQQQIHHHHHH", ident, 3, 62, 1, 0, header_size,
                                     sh_offset, 0, header_size, ph_size, ph_count, sh_size, len(sections), 4)
    programs = [program(1, 4, (0, len(image)), 4096), program(2, 4, dyn_location, 8)]
    if interpreter:
        programs.insert(1, program(3, 4, interp_location, 1))
    image[header_size:header_size + ph_size * ph_count] = b"".join(programs)
    return bytes(image)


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
            packages = {"libffi": {}, "host-kmod": {}}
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
                packages[package] = {"hashes": [relative], "downloads": [
                    {"source": basename, "uris": [f"https+{url.rsplit('/', 1)[0]}"]},
                ]}
            # Buildroot lists host-python3 separately even though it shares the tarball.
            packages["host-python3"] = packages["python3"]
            package_file = root / "packages.json"
            package_file.write_text(json.dumps(packages), encoding="ascii")
            source.check_download_plan(root, package_file)
            packages["busybox"]["downloads"][0]["uris"].append("ftp+ftp://fallback.invalid")
            package_file.write_text(json.dumps(packages), encoding="ascii")
            with self.assertRaisesRegex(ValueError, "fallback"):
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
            native.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$GF06_NATIVE_LOG"\n'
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
                'with open(os.environ["GF06_CURL_LOG"], "ab") as log:\n'
                '    log.write(b"download\\n")\n'
                'Path(args[args.index("--output") + 1]).write_bytes(b"source fixture")\n'
                'print("200", end="")\n', encoding="ascii")
            fake_curl.chmod(0o700)
            receipts, admitted, build_dir = (root / name for name in ("fetched", "admitted", "build"))
            for path in (receipts, admitted, build_dir):
                path.mkdir()
            wget = root / "bounded-wget"
            source.install_wrappers(root, wget)
            curl_log, native_log = root / "curl-log", root / "native-log"
            env = {**os.environ, "PATH": f"{fake_bin}:/usr/bin:/bin", "GF06_BUILDROOT": str(root),
                   "GF06_FETCHED": str(receipts), "GF06_ADMITTED": str(admitted),
                   "GF06_NATIVE_LOG": str(native_log), "GF06_CURL_LOG": str(curl_log)}
            name = "sample.tar.xz"
            pin = root / "sample.hash"
            cache = build_dir / "dl" / name
            admitted_file = admitted / name
            sha = hashlib.sha256(b"source fixture").hexdigest()
            good = f"sha256 {sha} {name}\n"
            pin.write_text(good, encoding="ascii")
            make = ["make", "--no-print-directory", "-f", FIXTURES / "download.mk",
                    f"BUILD_DIR={build_dir}", f"HASH_FILE={pin}", f"SOURCE_NAME={name}"]

            def run(*args, **overrides):
                return subprocess.run(args, cwd=root, env={**env, **overrides}, capture_output=True, timeout=5)

            def download(*flags, site="https+https://fixture.invalid", **overrides):
                return run(*make, f"BR2_WGET={wget}", *flags, f"SOURCE_SITE={site}", "source", **overrides)

            for quiet in ((), ("-s",)):
                native_log.write_bytes(b"")
                result = download(*quiet)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                self.assertTrue(admitted_file.is_file())
                self.assertEqual(cache.read_bytes(), b"source fixture")
                expected_log = curl_log.read_bytes()
                admitted_file.unlink()
                result = download(*quiet)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                self.assertEqual(curl_log.read_bytes(), expected_log)
                self.assertTrue(admitted_file.is_file())
                first_args = native_log.read_text().splitlines()
                if quiet:
                    self.assertEqual(first_args, ["-q", "-q"])
                else:
                    self.assertTrue(first_args[0].endswith("/output"))
                    self.assertEqual(first_args[1], str(cache))
                cache.unlink()
                admitted_file.unlink()
            self.assertEqual(curl_log.read_bytes(), b"download\n" * 2)

            (build_dir / ".config").write_text(f'BR2_WGET="{wget}"\n', encoding="ascii")
            result = run(*make, "-s", "WGET=unbounded-default-must-not-run",
                         "SOURCE_SITE=https+https://fixture.invalid", "configured-source")
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            self.assertTrue(admitted_file.is_file())
            cache.unlink()
            admitted_file.unlink()
            self.assertEqual(curl_log.read_bytes(), b"download\n" * 3)

            check = backend / "check-hash"
            for args in ((), ("-q", cache, name), ("-q", "-q", cache, name, pin),
                         ("--", cache, name, pin), (cache, name, "-q"), ("", name, pin)):
                with self.subTest(args=args):
                    self.assertNotEqual(run(check, *args).returncode, 0)
            for args in (("-q", "-q", "-O", cache, f"https://fixture.invalid/{name}"),
                         ("-O", cache, "--", f"https://fixture.invalid/{name}")):
                self.assertNotEqual(run(wget, *args).returncode, 0)
            for site in ("http+http://fixture.invalid", "ftp+ftp://fixture.invalid",
                         "ftps+ftps://fixture.invalid", "smb+smb://fixture.invalid"):
                self.assertNotEqual(download("-s", site=site).returncode, 0)
            self.assertEqual(curl_log.read_bytes(), b"download\n" * 3)

            pin.write_text(good.replace(sha, "0" * 64), encoding="ascii")
            self.assertNotEqual(download("-s").returncode, 0)
            self.assertFalse(cache.exists())
            self.assertFalse(admitted_file.exists())
            pin.write_text(good, encoding="ascii")
            self.assertNotEqual(download("-s", GF06_NATIVE_STATUS="4").returncode, 0)
            self.assertFalse(cache.exists())
            self.assertFalse(admitted_file.exists())
            cache.write_bytes(b"source fixture")
            for receipt in (None, f"http://fixture.invalid/{name}"):
                (receipts / sha).unlink(missing_ok=True)
                if receipt:
                    (receipts / sha).write_text(receipt, encoding="ascii")
                self.assertNotEqual(download("-s").returncode, 0)
                self.assertFalse(admitted_file.exists())
            (receipts / sha).write_text(f"https://fixture.invalid/{name}", encoding="ascii")
            for status in ("1", "2", "3", "4"):
                result = run(check, "-q", cache, name, pin, GF06_NATIVE_STATUS=status)
                self.assertEqual(result.returncode, int(status))
                self.assertFalse(admitted_file.exists())
            self.assertNotEqual(download("-s", GF06_NATIVE_STATUS="4").returncode, 0)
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
            table = work / "build/busybox-1.37.0/include/applet_tables.h"
            table.parent.mkdir(parents=True)
            table.write_text(r'const char applet_names[] ALIGN1 = "ash\0" "mount\0" "poweroff\0" "sh\0";',
                             encoding="ascii")
            probe = work / "probe"
            probe.write_bytes(PROBE)
            busybox = elf_fixture(interpreter=f"/lib/{audit.LOADER}", libraries=("libc.so.6",),
                                  payload=b"BusyBox v1.37.0\0" + audit.APPLET_TABLE)
            python = elf_fixture(interpreter=f"/{audit.LOADER_PATH}", libraries=("libpython3.12.so.1.0",))
            files = {
                "bin/busybox": busybox,
                "usr/bin/python3": python,
                "lib64/libc.so.6": elf_fixture(payload=b"GNU C Library stable release version 2.39."),
                "usr/lib/libpython3.12.so.1.0": elf_fixture(
                    payload=b"PYTHONSAFEPATH\0PyInit_errno\0PyInit_posix\0" + b"3.12.16"),
                audit.LOADER_PATH: elf_fixture(),
            }
            for name in audit.PYTHON_FILES:
                files[f"{audit.PYTHON_ROOT}/{name}"] = b"# module fixture\n"
            for name in audit.EXTENSIONS:
                files[f"{audit.PYTHON_ROOT}/lib-dynload/{name}.cpython-312-x86_64-linux-gnu.so"] = (
                    elf_fixture(symbol=f"PyInit_{name}"))
            for name, data in files.items():
                path = target / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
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
                "unexpected executable library": {"lib64/libc.so.6": (stat.S_IFREG | 0o755, files["lib64/libc.so.6"])},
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


class ConfigTests(unittest.TestCase):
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
        seed = (recipe / "busybox.config").read_text()
        audit.check_busybox_resolution(seed, seed + "CONFIG_USE_BB_CRYPT_SHA=y\n")
        for symbol in ("INSTALL", "SH_IS_HUSH", "FEATURE_CALL_TELINIT"):
            with self.subTest(symbol=symbol), self.assertRaises(ValueError):
                audit.check_busybox_resolution(seed, seed + f"CONFIG_{symbol}=y\n")


if __name__ == "__main__":
    unittest.main()
