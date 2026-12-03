"""Offline witnesses. No source download, build, VM or guest execution."""
from io import BytesIO
from pathlib import Path
import stat
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

recipe = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(recipe))

import audit
import source

PROBE = (recipe.parent / "guest-probe.sh").read_bytes()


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
                set() if path.name == "libc.so.6" else {"libc.so.6"})):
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
                    "wrong binary dispatch": lambda files: files.update(
                        {"bin/busybox": (stat.S_IFREG | 0o755, b"no applet table")}),
                }
                for description, change in candidates.items():
                    with self.subTest(description=description), self.assertRaises(ValueError):
                        audit.audit_archive(complete_guest(change), PROBE, Path(work))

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


if __name__ == "__main__":
    unittest.main()
