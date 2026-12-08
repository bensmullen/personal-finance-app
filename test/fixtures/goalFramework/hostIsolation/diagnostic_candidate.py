"""Offline tests. The archive contains inert payloads and is never extracted or run."""
import ast
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import unittest
from zipfile import ZipFile

source_path, selection = sys.argv[1:]
spec = importlib.util.spec_from_file_location("diagnostic_candidate", source_path)
candidate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(candidate)
PROBE = Path(source_path).with_name("guest-probe.sh").read_bytes()

DIRS = (". bin canary dev lib64 proc scratch usr usr/bin usr/lib usr/lib/python3.12 "
        "usr/lib/python3.12/collections usr/lib/python3.12/encodings usr/lib/python3.12/lib-dynload "
        "usr/lib/python3.12/re").split()
MODULES = ("_collections_abc _sitebuiltins _weakrefset abc codecs collections/__init__ collections/abc "
           "copyreg encodings/__init__ encodings/aliases encodings/ascii encodings/latin_1 encodings/utf_8 enum "
           "functools genericpath io keyword operator os posixpath re/__init__ re/_casefix re/_compiler "
           "re/_constants re/_parser reprlib selectors socket stat struct tty types warnings weakref").split()
BINARY = ("bin/busybox", "lib64/ld-linux-x86-64.so.2", "usr/bin/python3")
PACKAGE = "usr/lib/python3.12"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def evidence(data):
    return {"bytes": len(data), "sha256": sha(data)}


def records():
    output = {path: (0o40755, b"") for path in DIRS}
    output.update({path: (0o100755, path.encode()) for path in BINARY})
    output.update({f"{PACKAGE}/{module}.py": (0o100644, module.encode()) for module in MODULES})
    for name in "_socket _struct array fcntl math select termios".split():
        output[f"{PACKAGE}/lib-dynload/{name}.cpython-312-x86_64-linux-gnu.so"] = (0o100644, name.encode())
    output["init"] = (0o100755, PROBE)
    output["lib"] = (0o120777, b"lib64")
    output["lib64/libc.so.6"] = (0o100644, b"inert libc fixture")
    return sorted(output.items()) + [("TRAILER!!!", (0, b""))]


def make_archive(entries):
    # Independently encode the fixture, including nonzero mtime on /init to
    # catch reconstruction that drops original metadata.
    stream = bytearray()
    for i, (name, (mode, data)) in enumerate(entries, 1):
        encoded_name = name.encode("ascii") + b"\0"
        trailer = name == "TRAILER!!!"
        fields = (0 if trailer else i, mode, 0, 0, 1, 1234 if name == "init" else 0,
                  len(data), 0, 0, 0, 0, len(encoded_name), 0)
        stream.extend(b"070701" + b"".join(b"%08x" % n for n in fields) + encoded_name)
        stream.extend(b"\0" * (-len(stream) % 4) + data)
        stream.extend(b"\0" * (-len(stream) % 4))
    return bytes(stream) + bytes(32)


def census(blob):
    # Independent framing of raw records for comparison with the manifest.
    stream = io.BytesIO(blob)
    result = []
    while True:
        start = stream.tell()
        header = stream.read(110)
        width = int(header[-16:-8], 16)
        name = stream.read(width)[:-1].decode("ascii")
        stream.read(-stream.tell() % 4)
        prefix = blob[start:stream.tell()]
        data = stream.read(int(header[54:62], 16))
        stream.read(-stream.tell() % 4)
        result.append((name, prefix[:54] + prefix[62:], data, blob[start:stream.tell()]))
        if name == "TRAILER!!!":
            return result, stream.read()


ORIGINAL_ARCHIVE = make_archive(records())


def zipped(files):
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        for name, data in files:
            archive.writestr(name, data)
    return stream.getvalue()


def original():
    files = {"kernel": b"inert kernel\0", "initramfs": ORIGINAL_ARCHIVE}
    files["manifest.json"] = json.dumps({
        "status": "candidate-only-offline-audited", "commit": "fixture commit", "tree": "fixture tree",
        "probe": evidence(PROBE), "artifacts": {name: evidence(data) for name, data in files.items()},
    }).encode("ascii")
    bundle = zipped(files.items())
    pins = {name: sha(data) for name, data in files.items()}
    pins.update(zip=sha(bundle), **{"guest-probe.sh": sha(PROBE)})
    return bundle, pins, files


class Derivation(unittest.TestCase):
    def test_determinism_pins_and_raw_census(self):
        bundle, pins, files = original()
        sources = candidate.transformation_sources()
        derived = candidate.derive(bundle, PROBE, pins, sources)
        self.assertEqual(derived, candidate.derive(bundle, PROBE, pins, sources))
        self.assertEqual(derived["kernel"], files["kernel"])
        self.assertEqual(sha(bundle), pins["zip"])
        self.assertEqual(sha(PROBE), "6dd42d48b243d0184a7e3a8edfeea10443f12a17667932a25422e67c00c92766")
        self.assertEqual(candidate.ORIGINAL["guest-probe.sh"], sha(PROBE))
        manifest = json.loads(derived.pop("diagnostic-manifest.json"))
        self.assertEqual((manifest["status"], manifest["authority"]), ("diagnostic-only", "none"))
        self.assertEqual(manifest["original"]["sha256"], pins)
        self.assertEqual(manifest["derived"], {name: evidence(data) for name, data in derived.items()})
        self.assertEqual(manifest["transformation_sources"], sources)
        before, original_tail = census(files["initramfs"])
        after, derived_tail = census(derived["initramfs"])
        self.assertEqual([row[0] for row in after], [name for name, _ in records()])
        self.assertEqual(original_tail, derived_tail)
        unchanged = []
        for i, (left, right) in enumerate(zip(before, after)):
            if left[0] == "init":
                self.assertEqual(right[0:3], ("init", left[1], derived["guest-probe.sh"]))
                self.assertNotEqual(left[2], right[2])
                self.assertEqual(manifest["newc_invariance"]["init_index"], i)
                self.assertEqual(manifest["newc_invariance"]["init_metadata_sha256_without_size"], sha(left[1]))
            else:
                self.assertEqual(left, right)
                unchanged.append({"name": left[0], **evidence(left[3])})
        self.assertEqual(manifest["newc_invariance"]["ordered_unchanged_records"], unchanged)
        self.assertEqual(manifest["newc_invariance"]["unchanged_tail"], evidence(original_tail))
        entries = candidate.parse_newc(derived["initramfs"], derived["guest-probe.sh"])
        self.assertEqual(set(entries), {name for name, _ in records()} - {"TRAILER!!!"})
        candidate.classify(entries)

    def test_transformation_preserves_all_original_assertions(self):
        probe = candidate.transform_probe(PROBE)
        self.assertNotIn(b"PFM_HOST_ISOLATION_GUEST_V1", probe)
        marker = b'frame = ("PFM_BOOT_DIAGNOSTIC_COMPLETE_V1 " + run[0] + "\\n").encode("ascii")'
        self.assertEqual(probe.count(marker), 1)
        self.assertEqual(re.findall(rb'os\.write\(2, b"PFM_BOOT_DIAGNOSTIC ([a-z0-9-]+)\\n"\)', probe), b"""
            imports-ok nonce-enter direct-enter direct-ok descendant-enter descendant-ok scratch-enter scratch-ok
            interfaces-enter interfaces-ok netlink-enter netlink-ok ipv6-enter ipv6-ok loopback-enter loopback-ok
            udp-enter udp-ok serial-enter tty-enter tty-ok serial-ok poweroff-next
        """.split())
        original_frame = re.search(rb'(?ms)^frame = .*?^\]\)\.encode\("ascii"\)$', PROBE)[0]
        restored = re.sub(rb'(?m)^ *os\.write\(2, b"PFM_BOOT_DIAGNOSTIC [a-z0-9-]+\\n"\)\n', b"", probe)
        restored = restored.replace(marker, original_frame).replace(
            b"exec </dev/null >/dev/hvc0 2>&1\nset -x\n", b"exec </dev/null >/dev/null 2>&1\n")
        self.assertEqual(restored, PROBE)
        # Parse the transformed heredoc as data. Never execute it.
        ast.parse(probe.split(b"<<'PY'\n", 1)[1].split(b"\nPY\n", 1)[0])


class Refusals(unittest.TestCase):
    def test_missing_duplicate_changed_and_reordered_anchors(self):
        imports = b"import tty\n"
        redirect = b"exec </dev/null >/dev/null 2>&1\n"
        for probe in (PROBE.replace(imports, b""), PROBE + imports, PROBE.replace(imports, b"import termios\n"),
                      imports + PROBE.replace(imports, b""), PROBE.replace(redirect, b"exec </dev/null\n")):
            with self.subTest(probe_sha=sha(probe)), self.assertRaises(ValueError):
                candidate.transform_probe(probe)

    def test_pins_and_zip_substitution(self):
        bundle, pins, files = original()
        for name, pin in pins.items():
            with self.subTest(pin=name), self.assertRaisesRegex(ValueError, "pin mismatch"):
                candidate.derive(bundle, PROBE, {**pins, name: ("0" if pin[0] != "0" else "1") + pin[1:]}, {})
        for replacement in (
            zipped([*files.items(), ("extra", b"unexpected")]),
            zipped([("elsewhere/kernel", files["kernel"]), *[(k, v) for k, v in files.items() if k != "kernel"]]),
            zipped([*files.items(), ("kernel", b"duplicate")]),
        ):
            with self.assertRaisesRegex(ValueError, "ZIP inventory"):
                candidate.derive(replacement, PROBE, {**pins, "zip": sha(replacement)}, {})
        with self.assertRaisesRegex(ValueError, "pin mismatch"):
            candidate.derive(bundle, PROBE + b"\n", pins, {})

    def test_archive_rejects_malformed_trailer_modes_names_and_probe(self):
        derived = candidate.transform_probe(PROBE)
        entries = records()
        for altered in (
            b"BROKEN" + ORIGINAL_ARCHIVE[6:],
            ORIGINAL_ARCHIVE + b"other archive",
            make_archive(entries[:-1]),
            make_archive([*entries[:-1], ("TRAILER!!!", (0o644, b""))]),
            make_archive([*entries[:-1], entries[0], entries[-1]]),
            make_archive([("./" + name if name == "init" else name, row) for name, row in entries]),
            make_archive([("../init" if name == "init" else name, row) for name, row in entries]),
            make_archive([(name, (0o100644, data) if name == "init" else (mode, data))
                          for name, (mode, data) in entries]),
            make_archive([(name, (mode, data + b"\n" if name == "init" else data))
                          for name, (mode, data) in entries]),
        ):
            with self.subTest(archive_sha=sha(altered)), self.assertRaises(ValueError):
                candidate.replace_init(altered, PROBE, derived)

    def test_private_inputs_and_exclusive_destination(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch).resolve()
            original_file = root / "original"
            original_file.write_bytes(PROBE)
            original_file.chmod(0o600)
            self.assertEqual(candidate.read_input(str(original_file), len(PROBE)), PROBE)
            with self.assertRaises(ValueError):
                candidate.read_input(str(original_file), len(PROBE) - 1)
            alias = root / "alias"
            alias.symlink_to(original_file)
            with self.assertRaises(ValueError):
                candidate.read_input(str(alias), len(PROBE))
            alias.unlink()
            alias.symlink_to(root, target_is_directory=True)
            with self.assertRaises(OSError):
                candidate.read_input(str(alias / "original"), len(PROBE))
            hard = root / "hard"
            os.link(original_file, hard)
            with self.assertRaises(ValueError):
                candidate.read_input(str(original_file), len(PROBE))
            hard.unlink()
            original_file.chmod(0o644)
            with self.assertRaises(ValueError):
                candidate.read_input(str(original_file), len(PROBE))
            output = root / "derived"
            candidate.write_candidate(str(output), {"kernel": b"inert"})
            with self.assertRaises(FileExistsError):
                candidate.write_candidate(str(output), {"kernel": b"substitution"})
            self.assertEqual((output / "kernel").read_bytes(), b"inert")
            self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((output / "kernel").stat().st_mode), 0o600)


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0], selection])
