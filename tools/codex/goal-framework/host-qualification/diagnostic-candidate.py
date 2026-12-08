"""Derive the GF-06 boot diagnostic candidate offline. Requires POSIX Python 3.10+."""
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import sys
from contextlib import contextmanager
from zipfile import BadZipFile, ZipFile

RECIPE = Path(__file__).resolve().parent / "guest-build"
sys.path.insert(0, str(RECIPE))
try:
    from audit import LIMIT, classify, newc_record, parse_newc
    from source import require
finally:
    sys.path.pop(0)

ORIGINAL = {
    "zip": "f7dc389f8e19c05e7472a143e2b9b3249b8f36bb976a3bbd91d5e8f35e7f1267",
    "kernel": "e2347fe151e95dbf84e1555bcd17e03b16fe345a3fdca40eb1f3801b14583d84",
    "initramfs": "bb902a43591167528b321615c39c7a4957876ff2cd289e0d3fd43ced5eaa71bb",
    "manifest.json": "8f1e69222835cee077c64e8960097a7461e2833ab1cba2dd9f09701f047d28a9",
    "guest-probe.sh": "6dd42d48b243d0184a7e3a8edfeea10443f12a17667932a25422e67c00c92766",
}
MEMBERS = {"kernel": LIMIT, "initramfs": LIMIT, "manifest.json": 2 * 1024 * 1024}
PROBE_LIMIT = 16 * 1024
CERTIFYING_FRAME = b"PFM_HOST_ISOLATION_GUEST_V1"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def evidence(data):
    return {"bytes": len(data), "sha256": sha(data)}


def stage(name, indent=b""):
    return indent + b'os.write(2, b"PFM_BOOT_DIAGNOSTIC ' + name + b'\\n")\n'


# All changes are anchored in the pinned original, including the end of each
# checked phase. Trace messages before operations describe entry, never success.
FRAME = b'''frame = "\\n".join([
    "PFM_HOST_ISOLATION_GUEST_V1 " + run[0],
    "direct write EROFS", "direct rename EROFS", "direct delete EROFS",
    "descendant write EROFS", "descendant rename EROFS", "descendant delete EROFS",
    "scratch write-read-delete tmpfs", "interfaces lo-down", "routes ipv4-empty ipv6-disabled",
    "udp 198.51.100.1:9 ENETUNREACH",
    "END " + run[0], "",
]).encode("ascii")
'''
EDITS = (
    (b"exec </dev/null >/dev/null 2>&1\n", b"exec </dev/null >/dev/hvc0 2>&1\nset -x\n"),
    (b"import tty\n", b"import tty\n" + stage(b"imports-ok")),
    (b'with open("/proc/cmdline", encoding="ascii") as source:\n',
     stage(b"nonce-enter") + b'with open("/proc/cmdline", encoding="ascii") as source:\n'),
    (b"\ncheck_share()\nchild = os.fork()\n",
     b"\n" + stage(b"direct-enter") + b"check_share()\n" + stage(b"direct-ok")
     + stage(b"descendant-enter") + b"child = os.fork()\n"),
    (b'with open("/proc/self/mountinfo", encoding="ascii") as source:\n',
     stage(b"descendant-ok") + stage(b"scratch-enter")
     + b'with open("/proc/self/mountinfo", encoding="ascii") as source:\n'),
    (b'checked(socket.if_nameindex() == [(1, "lo")])\n',
     stage(b"scratch-ok") + stage(b"interfaces-enter") + b'checked(socket.if_nameindex() == [(1, "lo")])\n'),
    (b"# RTM_GETROUTE dump across IPv4 tables.",
     stage(b"interfaces-ok") + stage(b"netlink-enter") + b"# RTM_GETROUTE dump across IPv4 tables."),
    (b"expect_errno(errno.EAFNOSUPPORT, lambda: socket.socket(socket.AF_INET6, socket.SOCK_DGRAM).close())\n",
     stage(b"netlink-ok") + stage(b"ipv6-enter")
     + b"expect_errno(errno.EAFNOSUPPORT, lambda: socket.socket(socket.AF_INET6, socket.SOCK_DGRAM).close())\n"
     + stage(b"ipv6-ok")),
    (b"    result = fcntl.ioctl(sock, 0x8913,",
     stage(b"loopback-enter", b"    ") + b"    result = fcntl.ioctl(sock, 0x8913,"),
    (b"    sock.setblocking(False)\n",
     stage(b"loopback-ok", b"    ") + stage(b"udp-enter", b"    ") + b"    sock.setblocking(False)\n"),
    (FRAME, stage(b"udp-ok") + stage(b"serial-enter")
     + b'frame = ("PFM_BOOT_DIAGNOSTIC_COMPLETE_V1 " + run[0] + "\\n").encode("ascii")\n'),
    (b"    tty.setraw(serial.fileno())\n",
     stage(b"tty-enter", b"    ") + b"    tty.setraw(serial.fileno())\n" + stage(b"tty-ok", b"    ")),
    (b"PY\nexec /bin/busybox poweroff -f\n",
     stage(b"serial-ok") + stage(b"poweroff-next") + b"PY\nexec /bin/busybox poweroff -f\n"),
)


def transform_probe(probe):
    cursor = 0
    sections = []
    for original, replacement in EDITS:
        require(probe.count(original) == 1, "missing or duplicate diagnostic anchor")
        start = probe.index(original)
        require(start >= cursor, "out-of-order diagnostic anchor")
        sections.extend((probe[cursor:start], replacement))
        cursor = start + len(original)
    sections.append(probe[cursor:])
    derived = b"".join(sections)
    require(len(derived) <= PROBE_LIMIT and CERTIFYING_FRAME not in derived, "invalid diagnostic probe")
    return derived


def record_spans(archive):
    """Locate raw records after parse_newc has validated the archive."""
    offset = 0
    while True:
        name_end = offset + 110 + int(archive[offset + 94:offset + 102], 16)
        name = archive[offset + 110:name_end - 1].decode("ascii")
        payload = (name_end + 3) & ~3
        size = int(archive[offset + 54:offset + 62], 16)
        end = (payload + size + 3) & ~3
        yield name, offset, payload, end
        if name == "TRAILER!!!":
            return
        offset = end


def checked_archive(archive, probe):
    entries = parse_newc(archive, probe)
    classify(entries)
    spans = list(record_spans(archive))
    # The producer writes canonical names, sorted records and a fixed trailer.
    require([name for name, *_ in spans] == sorted(entries) + ["TRAILER!!!"], "noncanonical newc census")
    trailer = io.BytesIO()
    newc_record(trailer, "TRAILER!!!", 0, b"", 0)
    _, offset, _, end = spans[-1]
    require(archive[offset:end] == trailer.getvalue(), "noncanonical newc trailer")
    return entries, spans


def replace_init(archive, original_probe, derived_probe):
    original_entries, original_spans = checked_archive(archive, original_probe)
    _, offset, payload, end = next(record for record in original_spans if record[0] == "init")
    size_start = offset + 54
    size_end = size_start + 8
    derived = b"".join((memoryview(archive)[:size_start], f"{len(derived_probe):08x}".encode("ascii"),
                        archive[size_end:payload], derived_probe, b"\0" * (-len(derived_probe) % 4),
                        memoryview(archive)[end:]))
    derived_entries, derived_spans = checked_archive(derived, derived_probe)
    require(list(original_entries) == list(derived_entries), "derived newc order changed")

    original_raw, derived_raw = memoryview(archive), memoryview(derived)
    unchanged = []
    for (name, start, data, stop), (_, new_start, new_data, new_stop) in zip(original_spans, derived_spans):
        if name == "init":
            require(original_raw[start:start + 54] == derived_raw[new_start:new_start + 54]
                    and original_raw[start + 62:data] == derived_raw[new_start + 62:new_data],
                    "init metadata changed")
        else:
            raw = original_raw[start:stop]
            require(raw == derived_raw[new_start:new_stop]
                    and original_entries.get(name) == derived_entries.get(name), "non-init record changed")
            unchanged.append({"name": name, **evidence(raw)})
    tail = original_raw[original_spans[-1][3]:]
    require(tail == derived_raw[derived_spans[-1][3]:], "newc tail changed")
    return derived, {
        "ordered_unchanged_records": unchanged,
        "init_index": list(original_entries).index("init"),
        "init_metadata_sha256_without_size": sha(archive[offset:size_start] + archive[size_end:payload]),
        "unchanged_tail": evidence(tail),
    }


def pinned(data, expected):
    require(sha(data) == expected, "original candidate pin mismatch")
    return data


def derive(bundle, probe, pins, source_identity):
    # Production supplies fixed pins. Tests supply only inert in-memory fixture pins.
    pinned(bundle, pins["zip"])
    pinned(probe, pins["guest-probe.sh"])
    with ZipFile(io.BytesIO(bundle)) as archive:
        members = archive.infolist()
        require(len(members) == len(MEMBERS) and {member.filename for member in members} == set(MEMBERS),
                "unexpected ZIP inventory")
        inputs = {}
        for member in members:
            name = member.filename
            kind = stat.S_IFMT(member.external_attr >> 16)
            require(member.orig_filename == name and kind in {0, stat.S_IFREG}
                    and 0 < member.file_size <= MEMBERS[name], "invalid ZIP member")
            with archive.open(member) as stream:
                data = stream.read(member.file_size + 1)
            require(len(data) == member.file_size, "invalid ZIP member size")
            inputs[name] = pinned(data, pins[name])
    original_manifest = json.loads(inputs["manifest.json"])
    require(original_manifest["status"] == "candidate-only-offline-audited"
            and original_manifest["probe"] == evidence(probe)
            and original_manifest["artifacts"] == {
                name: evidence(inputs[name]) for name in ("kernel", "initramfs")
            }, "original manifest binding mismatch")
    diagnostic_probe = transform_probe(probe)
    diagnostic_archive, invariance = replace_init(inputs["initramfs"], probe, diagnostic_probe)
    outputs = {"kernel": inputs["kernel"], "initramfs": diagnostic_archive, "guest-probe.sh": diagnostic_probe}
    manifest = {
        "schema": "PFM_BOOT_DIAGNOSTIC_CANDIDATE_V1", "status": "diagnostic-only", "authority": "none",
        "original": {"candidate": 4, "run_id": "47720372063", "artifact_id": "16017876953",
                     "commit": original_manifest["commit"], "tree": original_manifest["tree"],
                     "sha256": dict(pins)},
        "derived": {name: evidence(data) for name, data in outputs.items()},
        "transformation_sources": source_identity,
        "newc_invariance": invariance,
    }
    outputs["diagnostic-manifest.json"] = (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode("ascii")
    return outputs


DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


@contextmanager
def private_parent(path):
    require(path.startswith("/") and not path.startswith("//") and path == str(Path(path)) and ".." not in Path(path).parts
            and len(Path(path).parts) > 1, "expected an absolute canonical path")
    parts = Path(path).parts
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        for part in parts[1:-1]:
            child = os.open(part, DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700, "parent must be private")
        yield fd, parts[-1]
    finally:
        os.close(fd)


def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def read_input(path, limit):
    with private_parent(path) as (parent, name):
        entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
        require(stat.S_ISREG(entry.st_mode) and entry.st_uid == os.geteuid()
                and entry.st_nlink == 1 and stat.S_IMODE(entry.st_mode) & 0o7077 == 0
                and 0 < entry.st_size <= limit, "input must be a bounded private regular file")
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            require(identity(entry) == identity(os.fstat(fd)), "input identity changed")
            data = stream.read(entry.st_size + 1)
            require(len(data) == entry.st_size and identity(entry) == identity(os.fstat(fd))
                    and identity(entry) == identity(os.stat(name, dir_fd=parent, follow_symlinks=False)),
                    "input identity changed")
        return data


def write_candidate(path, outputs):
    with private_parent(path) as (parent, name):
        os.mkdir(name, 0o700, dir_fd=parent)
        directory = os.open(name, DIRECTORY_FLAGS, dir_fd=parent)
        try:
            for member, data in outputs.items():
                fd = os.open(member, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                             0o600, dir_fd=directory)
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                    stream.flush()
                    os.fsync(fd)
            os.fsync(directory)
            os.fsync(parent)
        finally:
            os.close(directory)


def transformation_sources():
    sources = [Path(__file__), RECIPE / "audit.py", RECIPE / "source.py"]
    result = {}
    for path in sources:
        with path.open("rb") as stream:
            data = stream.read(256 * 1024 + 1)
        require(0 < len(data) <= 256 * 1024, "invalid transformation source size")
        result[path.name] = evidence(data)
    return result


if __name__ == "__main__":
    if sys.version_info < (3, 10) or len(sys.argv) != 4:
        sys.exit("usage (Python 3.10+): python3 -IB diagnostic-candidate.py ORIGINAL_ZIP PRIVATE_ORIGINAL_PROBE NEW_DIRECTORY")
    os.umask(0o077)
    try:
        bundle = read_input(sys.argv[1], LIMIT)
        probe = read_input(sys.argv[2], PROBE_LIMIT)
        write_candidate(sys.argv[3], derive(bundle, probe, ORIGINAL, transformation_sources()))
    except (OSError, ValueError, BadZipFile, KeyError, TypeError):
        sys.exit("diagnostic candidate refused")
