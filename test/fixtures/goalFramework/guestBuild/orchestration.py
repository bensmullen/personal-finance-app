#!/usr/bin/python3 -S
"""Exercise build.sh with synthetic Make, download, and host producer inputs."""
import os
from pathlib import Path
import sys
import time

FIXTURES = Path(__file__).resolve().parent
RECIPE = None
SOURCE_BYTES = b"bounded synthetic BusyBox archive\n"
BUSYBOX = "busybox-1.37.0.tar.bz2"
MIXED_CASE_SYMBOL = "CONFIG_INCLUDE_SUSv2"
MIXED_CASE_RECORD = f"# {MIXED_CASE_SYMBOL} is not set".encode("ascii")
SHA_CRYPT_RECORD = b"CONFIG_USE_BB_CRYPT_SHA=y\n"
PATCHES = {"0002-second.patch": b"second in filename, first applied\n",
           "0001-first.patch": b"first in filename, second applied\n"}
IDENTITY = ["a" * 40, "b" * 40, "123456", "1", "ubuntu24", "20261203.1"]
LOADER = "ld-linux-x86-64.so.2"
# Reviewed CPython 3.12.16 probe import and startup closure. Keep independent
# of the production allowlist so an omission cannot shrink both sides.
PYTHON_FILES = frozenset("""
    _collections_abc.py _sitebuiltins.py _weakrefset.py abc.py codecs.py
    collections/__init__.py collections/abc.py copyreg.py encodings/__init__.py
    encodings/aliases.py encodings/ascii.py encodings/latin_1.py encodings/utf_8.py
    enum.py functools.py genericpath.py io.py keyword.py operator.py os.py posixpath.py
    re/__init__.py re/_casefix.py re/_compiler.py re/_constants.py re/_parser.py
    reprlib.py selectors.py socket.py stat.py struct.py tty.py types.py warnings.py weakref.py
""".split())
PYTHON_EXTENSIONS = frozenset({"_socket", "_struct", "array", "fcntl", "math", "select", "termios"})
PUBLISH_CASES = {"publish-good", "publish-missing-license"}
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
CONFIG_REFUSALS = {
    "malformed-symbol": ("resolve BusyBox host configuration",
                         "malformed BusyBox record on line 13: '# CONFIG_INCLUDE_SUS-v2 is not set'"),
    "mixed-transition": ("witness post-fixup BusyBox configuration",
                         f"unexpected BusyBox value changes: {MIXED_CASE_SYMBOL}"),
}
SUPERVISOR_CASES = {
    "supervisor-startup-cancel": (124, "cancelled"),
    "supervisor-leader-success": (137, "recipe left live children"),
    "supervisor-leader-refusal": (137, "recipe left live children"),
    "supervisor-leader-cancel": (137, "cancelled"),
    "supervisor-cooperative-leftover": (1, "recipe left live children"),
    "supervisor-published-cancel": (124, "cancelled"),
    "supervisor-promoted-cancel": (124, "cancelled"),
    "supervisor-incomplete-success": (1, "refused"),
    "supervisor-output-collision": (1, "refused"),
    "supervisor-drain-live": (137, "recipe left live children"),
    "supervisor-drain-exited": (137, "recipe left residual children"),
    "supervisor-drain-empty": (0, None),
    "supervisor-drain-cancel": (124, "cancelled"),
    "supervisor-drain-deadline": (124, "deadline"),
}
PUBLICATION_CASES = {"supervisor-published-cancel", "supervisor-promoted-cancel",
                     "supervisor-incomplete-success", "supervisor-output-collision"}
DRAIN_RESULTS = {
    "supervisor-drain-live": "live",
    "supervisor-drain-exited": "exited",
    "supervisor-drain-empty": "empty",
    "supervisor-drain-cancel": "live",
    "supervisor-drain-deadline": "live",
}
DRAIN_STOP_CASES = {"supervisor-drain-cancel", "supervisor-drain-deadline"}
FORBIDDEN = {"source", "guest-dependencies", "busybox-configure", "audit.py toolchain-runtime",
             "host-elfutils", "audit.py host-elf",
             "linux-configure", "audit.py kernel-config", "all", "audit.py final"}
PLAN_REFUSALS = {
    "host-flag": "BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF=y",
    "host-edge": "missing required host dependency edge for linux",
    "host-autoreconf-edge": "missing required host dependency edge for host-elfutils",
    "host-provider": "unexpected host-zlib provider",
    "host-package": "unknown dependency for host-elfutils",
    "host-type": "invalid host package host-elfutils",
    "host-cycle": "cyclic host dependency graph",
    "host-archive": "unexpected archive or URI for host-elfutils",
    "host-hash": "no strong source pin",
    "host-hash-substitution": "missing authenticated host hash",
    "host-uri": "unexpected archive or URI for host-elfutils",
    "target-elfutils": "target elfutils is forbidden",
}
PREFLIGHT_REFUSALS = {
    "host-header-missing": "missing private host ELF file include/gelf.h",
    "host-header-escaped": "unsafe private host ELF file include/libelf.h",
    "host-pkgconf-missing": "missing private host ELF file bin/pkgconf",
    "host-pkgconf-escaped": "unsafe private host ELF file bin/pkgconf",
    "host-pkgconf-failure": "host ELF pkg-config --modversion failed",
    "host-pc-escaped": "unsafe private host ELF file lib/pkgconfig/libelf.pc",
    "host-pc-wrong-root": "pkg-config selected mismatched libelf metadata",
    "host-flags-wrong-root": "pkg-config returned nonprivate or unexpected libelf flags",
    "host-lib-missing": "missing private host ELF file lib/libelf.so",
    "host-lib-escaped": "unsafe private host ELF file lib/libelf.so",
    "host-lib-staging": "unsafe private host ELF file lib/libelf.so",
    "host-link-failed": "host ELF compile/link failed",
}


def host_package_graph():
    import hashlib

    specifications = {
        "elfutils": ("0.193", "elfutils-0.193.tar.bz2", "https://sourceware.org/elfutils/ftp/0.193",
                     ("pkgconf", "zlib", "bzip2", "xz", "zstd", "automake", "autoconf", "libtool")),
        "pkgconf": ("2.3.0", "pkgconf-2.3.0.tar.xz", "https://distfiles.ariadne.space/pkgconf", ()),
        "libzlib": ("1.4", "zlib-1.4.tar.xz", "https://www.zlib.net", ()),
        "bzip2": ("1.0.8", "bzip2-1.0.8.tar.gz", "https://sourceware.org/pub/bzip2", ()),
        "xz": ("5.6.4", "xz-5.6.4.tar.bz2",
               "https://github.com/tukaani-project/xz/releases/download/v5.6.4", ()),
        "zstd": ("1.5.7", "zstd-1.5.7.tar.gz",
                 "https://github.com/facebook/zstd/releases/download/v1.5.7", ()),
        "automake": ("1.16.5", "automake-1.16.5.tar.xz", "https://ftpmirror.gnu.org/automake", ("autoconf",)),
        "autoconf": ("2.72", "autoconf-2.72.tar.xz", "https://ftpmirror.gnu.org/autoconf", ("m4", "libtool")),
        "libtool": ("2.4.6", "libtool-2.4.6.tar.xz", "https://ftpmirror.gnu.org/libtool", ("m4",)),
        "m4": ("1.4.21", "m4-1.4.21.tar.xz", "https://ftpmirror.gnu.org/m4", ()),
    }
    records = {
        "host-zlib": {"type": "host", "virtual": True, "dependencies": ["host-libzlib"], "downloads": []},
        "host-skeleton": {"type": "host", "virtual": False, "dependencies": [], "downloads": []},
    }
    hashes = {}
    for name, (version, archive, site, dependencies) in specifications.items():
        metadata = f"package/{name}/{name}.hash"
        algorithm = "sha512" if name in {"bzip2", "elfutils"} else "sha256"
        digest = hashlib.new(algorithm, source_bytes(archive)).hexdigest()
        hashes[metadata] = f"{algorithm} {digest} {archive}\n".encode("ascii")
        records[f"host-{name}"] = {
            "name": name, "type": "host", "version": version, "virtual": False,
            "dependencies": [f"host-{dependency}" for dependency in dependencies],
            "downloads": [{"source": archive, "uris": [f"https+{site}"]}], "hashes": [metadata],
        }
    return records, hashes


def finalize_package_dependencies(packages):
    # pkg-generic.mk adds host-skeleton even for virtual packages. show-info
    # reports the sorted FINAL_ALL_DEPENDENCIES, distinct from the phase-specific lists.
    for name, record in packages.items():
        if name != "host-skeleton":
            record["dependencies"] = sorted({*record["dependencies"], "host-skeleton"})


def source_bytes(name):
    return SOURCE_BYTES if name == BUSYBOX else f"bounded synthetic source {name}\n".encode("ascii")


def stage_host_elf(work, case="good"):
    import shutil
    import subprocess

    host = work / "output/host"
    for directory in ("bin", "include", "lib/pkgconfig", "share/pkgconfig"):
        (host / directory).mkdir(parents=True)
    (host / "include/libelf.h").write_text(
        "#pragma once\n#define EV_CURRENT 1\n#define EV_NONE 0\ntypedef struct Elf Elf;\n"
        "unsigned int elf_version(unsigned int);\n")
    (host / "include/gelf.h").write_text(
        "#include <libelf.h>\ntypedef struct { int field; } GElf_Ehdr;\n"
        "GElf_Ehdr *gelf_getehdr(Elf *, GElf_Ehdr *);\n")
    (host / "lib/pkgconfig/libelf.pc").write_text(
        f"prefix={host}\nName: libelf\nDescription: synthetic link fixture\nVersion: 0.193\n"
        "Cflags: -I${prefix}/include\nLibs: -L${prefix}/lib -lelf\n")
    library = host / "lib/libelf.so.1"
    unit = work / "libelf-fixture.c"
    unit.write_text("#include <gelf.h>\nunsigned int elf_version(unsigned int version) { return version; }\n"
                    + ("" if case == "host-link-failed" else
                       "GElf_Ehdr *gelf_getehdr(Elf *elf, GElf_Ehdr *header) { return elf ? header : 0; }\n"))
    subprocess.run(["/usr/bin/gcc", "-shared", "-fPIC", "-Wl,-soname,libelf.so.1",
                    "-I", host / "include", unit, "-o", library], check=True, timeout=2)
    (host / "lib/libelf.so").symlink_to(library.name)
    wrapper = host / "bin/pkg-config"
    wrapper.write_text('#!/bin/sh\nexec "${0%/*}/pkgconf" "$@"\n')
    pkgconf = host / "bin/pkgconf"
    pc_root = work if case == "host-pc-wrong-root" else host / "lib/pkgconfig"
    flags_root = work if case == "host-flags-wrong-root" else host
    pkgconf.write_text(
        "#!/bin/sh\nset -eu\n"
        'host=$(cd -- "${0%/*}/.." && pwd -P)\n'
        + 'test "$PKG_CONFIG_SYSROOT_DIR" = /\n'
        + 'test "$PKG_CONFIG_LIBDIR" = "$host/lib/pkgconfig:$host/share/pkgconfig"\n'
        + 'test "$PKG_CONFIG_ALLOW_SYSTEM_CFLAGS:$PKG_CONFIG_ALLOW_SYSTEM_LIBS" = 1:1\n'
        + 'test "${PKG_CONFIG_PATH-unset}" = unset\n'
        + 'test "${PATH%%:*}" = "$host/bin"\ntest "$2" = libelf\n'
        + 'test "$PKG_CONFIG" = "$host/bin/pkg-config"\n'
        + ("exit 7\n" if case == "host-pkgconf-failure" else "")
        + 'case "$1" in\n'
        + f' --modversion) echo 0.193;;\n --path) echo "{pc_root}/libelf.pc";;\n'
        + f' --cflags) echo "-I{flags_root}/include";;\n --libs) echo "-L{host}/lib -lelf";;\n'
        + ' *) exit 1;;\nesac\n')
    for program in (wrapper, pkgconf):
        program.chmod(0o700)
    if case in ("host-header-missing", "host-pkgconf-missing", "host-lib-missing"):
        missing = {"host-header-missing": "include/gelf.h", "host-pkgconf-missing": "bin/pkgconf",
                   "host-lib-missing": "lib/libelf.so"}
        (host / missing[case]).unlink()
    escaped = {"host-header-escaped": "include/libelf.h", "host-pkgconf-escaped": "bin/pkgconf",
               "host-pc-escaped": "lib/pkgconfig/libelf.pc", "host-lib-escaped": "lib/libelf.so",
               "host-lib-staging": "lib/libelf.so"}
    if case in escaped:
        path = host / escaped[case]
        outside = (host / "synthetic-triplet/sysroot/usr/lib" if case == "host-lib-staging" else work) / path.name
        outside.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, outside)
        path.unlink()
        path.symlink_to(outside)


def elf_fixture(*, interpreter=None, libraries=(), symbol=None, soname=None, properties=b"", tags=(), elf_type=3,
                interpreter_count=1, payload=b""):
    """Create small ELF metadata for readelf. It contains no executable code."""
    import struct

    interpreter = interpreter.encode("ascii") + b"\0" if interpreter else b""
    header_size, ph_size, sh_size = 64, 56, 64
    ph_count = 2 + (interpreter_count if interpreter else 0) + bool(properties)
    image = bytearray(header_size + ph_size * ph_count)
    strings = b"\0"
    names = {}
    for name in (*libraries, *(name for name in (symbol, soname) if name), *(value for _, value in tags)):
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
    if soname:
        dynamic += struct.pack("<QQ", 14, names[soname])
    dynamic += b"".join(struct.pack("<QQ", tag, names[value]) for tag, value in tags)
    dynamic += struct.pack("<QQQQQQ", 5, str_location[0], 10, len(strings), 0, 0)
    dyn_location = append(dynamic)
    symbols = b"\0" * 24
    if symbol:
        symbols += struct.pack("<IBBHQQ", names[symbol], 0x12, 0, 1, 0, 0)
    sym_location = append(symbols)
    section_names = b"\0.dynstr\0.dynamic\0.dynsym\0.shstrtab\0.note.gnu.property\0"
    note_location = append(struct.pack("<III", 4, len(properties), 5) + b"GNU\0" + properties) if properties else None
    name_location = append(section_names)
    image.extend(payload)
    sections = [b"\0" * sh_size,
                section(1, 3, str_location),
                section(9, 6, dyn_location, link=1, align=8, entsize=16),
                section(18, 11, sym_location, link=1, info=1, align=8, entsize=24),
                section(26, 3, name_location)]
    if note_location:
        sections.append(section(36, 7, note_location, align=8))
    sh_offset, _ = append(b"".join(sections))
    ident = b"\x7fELF\x02\x01\x01" + b"\0" * 9
    image[:header_size] = struct.pack("<16sHHIQQQIHHHHHH", ident, elf_type, 62, 1, 0, header_size,
                                     sh_offset, 0, header_size, ph_size, ph_count, sh_size, len(sections), 4)
    programs = [program(1, 4, (0, len(image)), 4096), program(2, 4, dyn_location, 8)]
    if interpreter:
        programs[1:1] = [program(3, 4, interp_location, 1)] * interpreter_count
    if note_location:
        programs.append(program(0x6474e553, 4, note_location, 8))
    image[header_size:header_size + ph_size * ph_count] = b"".join(programs)
    return bytes(image)


def isa_property(kind, bits):
    import struct

    return struct.pack("<III4x", kind, 4, bits)


def materialize_toolchain(out, *, required=1, pending=False):
    baseline = isa_property(0xc0008002, required) + isa_property(0xc0010002, 15)
    libraries = out / "target/lib64"
    libraries.mkdir(parents=True, exist_ok=True)
    (libraries / "loader-real.so").write_bytes(elf_fixture(
        soname=LOADER, properties=baseline, tags=((29, "build-path"),) if pending else ()))
    (libraries / "libc-real.so").write_bytes(elf_fixture(
        soname="libc.so.6", interpreter=f"/lib64/{LOADER}", libraries=(LOADER,),
        payload=b"GNU C Library stable release version 2.39."))
    for alias, source in ((LOADER, "loader-real.so"), ("libc.so.6", "libc-real.so")):
        path = libraries / alias
        if not path.is_symlink():
            path.symlink_to(source)


def materialize_guest(out):
    materialize_toolchain(out)
    python_root = "usr/lib/python3.12"
    files = {
        "bin/busybox": elf_fixture(interpreter=f"/lib/{LOADER}", libraries=("libc.so.6",),
                                   payload=b"BusyBox v1.37.0\0ash\0mount\0poweroff\0sh\0"),
        "usr/bin/python3": elf_fixture(interpreter=f"/lib64/{LOADER}", libraries=("libpython3.12.so.1.0",)),
        "usr/lib/libpython3.12.so.1.0": elf_fixture(
            soname="libpython3.12.so.1.0", libraries=("libc.so.6",),
            payload=b"PYTHONSAFEPATH\0PyInit_errno\0PyInit_posix\0" + b"3.12.16"),
    }
    files.update({f"{python_root}/{name}": b"# module fixture\n" for name in PYTHON_FILES})
    files.update({
        f"{python_root}/lib-dynload/{name}.cpython-312-x86_64-linux-gnu.so": elf_fixture(symbol=f"PyInit_{name}")
        for name in PYTHON_EXTENSIONS
    })
    for name, data in files.items():
        path = out / "target" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    table = out / "build/busybox-1.37.0/include/applet_tables.h"
    table.parent.mkdir(parents=True, exist_ok=True)
    table.write_text(r'const char applet_names[] ALIGN1 = "ash\0" "mount\0" "poweroff\0" "sh\0";', encoding="ascii")


def materialize_publish_inputs(out, root, case):
    materialize_guest(out)
    kernel = bytearray(0x238)
    kernel[0x202:0x206] = b"HdrS"
    kernel[0x236] = 1
    (out / "images").mkdir()
    (out / "images/bzImage").write_bytes(kernel)
    for path in (root / "COPYING", out / "build/linux-6.12.117/COPYING",
                 out / "build/busybox-1.37.0/LICENSE", out / "build/python3-3.12.16/LICENSE"):
        path.parent.mkdir(parents=True, exist_ok=True)
        if case != "publish-missing-license" or path.parent.name != "python3-3.12.16":
            path.write_bytes(b"synthetic source license evidence\n")
    compiler = out / "host/bin/x86_64-buildroot-linux-gnu-gcc"
    compiler.write_text('#!/bin/sh\ncase "$1" in\n-dumpfullversion) echo 13.3.0 ;;\n'
                        '-dumpmachine) echo x86_64-buildroot-linux-gnu ;;\n*) exit 1 ;;\nesac\n')
    compiler.chmod(0o700)


def sha(data):
    import hashlib

    return hashlib.sha256(data).hexdigest()


def fixture_root():
    return Path(os.environ["GF06_FIXTURE"])


def mode():
    return os.environ["GF06_FIXTURE_CASE"]


def trace(entry):
    with (fixture_root() / "calls").open("a", encoding="ascii") as output:
        print(f"{time.monotonic_ns()} {entry}", file=output)


def read_trace(root):
    path = root / "calls"
    return [line.split(" ", 1) for line in path.read_text().splitlines()] if path.exists() else []


def deadline_context(root, case, started, stdout, outcome):
    phases = [line[6:] for line in stdout.splitlines() if line.startswith("GF-06 ")]
    recent = [f"+{(int(stamp) - started) // 1_000_000}ms {entry}" for stamp, entry in read_trace(root)[-8:]]
    elapsed = (time.monotonic_ns() - started) // 1_000_000
    return (f"fixture {case}: {outcome} after {elapsed}ms; last recipe phase: "
            f"{phases[-1][:120] if phases else 'none'}; recent fixture stage starts: "
            f"{', '.join(recent) or 'none'}\n")


def proc_fields(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
    except FileNotFoundError:
        return None


def write_identity(path):
    pid = os.getpid()
    fields = proc_fields(pid)
    pending = path.with_suffix(".pending")
    pending.write_text(f"{pid} {fields[19]} {fields[2]}\n")
    pending.rename(path)


def run_supervisor(argv):
    import importlib.util
    import signal

    recipe, *arguments = argv
    spec = importlib.util.spec_from_file_location("config_supervisor", Path(recipe) / "config-supervisor.py")
    supervisor = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervisor)
    supervisor.RECIPE_SECONDS = 5
    supervisor.GRACE_SECONDS = 1
    supervisor.RECIPE_ENV = dict(os.environ)
    if mode().startswith("supervisor-"):
        supervisor.RECIPE = fixture_root() / "build.sh"
    root = fixture_root()
    case = mode()
    setpgid = os.setpgid
    waitid = os.waitid
    waitpid = os.waitpid
    kill, killpg = os.kill, os.killpg
    promote = supervisor.promote
    children = supervisor.children
    leader = None
    leader_reaped = False
    drain_results = []
    cancelled = False

    def observed_setpgid(pid, group):
        nonlocal leader
        setpgid(pid, group)
        leader = pid
        (root / "recipe-group").write_text(f"{pid} {os.getpgrp()}\n")
        if case == "supervisor-startup-cancel":
            os.kill(os.getpid(), signal.SIGTERM)

    def observed_waitid(*args):
        nonlocal cancelled
        assert not (leader_reaped and args[:2] == (os.P_PID, leader))
        result = waitid(*args)
        if result and case in {"supervisor-leader-cancel", "supervisor-published-cancel"}:
            os.kill(os.getpid(), signal.SIGINT)
        if case == "supervisor-drain-cancel" and not cancelled and (root / "drain-ready").exists():
            assert result is None and args[:2] == (os.P_PID, leader)
            cancelled = True
            os.kill(os.getpid(), signal.SIGINT)
        return result

    def recorded_pid(name):
        return int((root / name).read_text().split()[0])

    def observed_children():
        listed = children()
        if drain_results:
            return listed
        for name in ("descendant-pid", "exited-pid"):
            if (root / name).is_file() and (pid := recorded_pid(name)) in listed:
                (root / f"omitted-{name}").touch()
                listed.remove(pid)
        return listed

    def record_wait(result):
        drain_results.append(result)
        with (root / "drain-waits").open("a") as output:
            print(result, file=output)

    def observed_waitpid(pid, flags):
        nonlocal leader_reaped
        try:
            reaped, status = waitpid(pid, flags)
        except ChildProcessError:
            if pid == -1:
                assert leader_reaped
                record_wait("empty")
            raise
        if reaped == leader:
            assert pid == leader
            leader_reaped = True
        if pid == -1:
            assert leader_reaped and flags == os.WNOHANG
            if not drain_results and reaped:
                assert reaped == recorded_pid("exited-pid") and os.waitstatus_to_exitcode(status) == 0
            record_wait("exited" if reaped else "live")
        if reaped and (root / "descendant-pid").is_file() and reaped == recorded_pid("descendant-pid"):
            (root / "descendant-status").write_text(str(os.waitstatus_to_exitcode(status)))
        return reaped, status

    def observed_kill(pid, sig):
        assert not (leader_reaped and pid == leader)
        return kill(pid, sig)

    def observed_killpg(group, sig):
        assert not (leader_reaped and group == leader)
        if case in DRAIN_STOP_CASES and sig == signal.SIGTERM:
            assert group == leader and (root / "drain-ready").exists()
            (root / "anchored-term").touch()
        return killpg(group, sig)

    def observed_promote(*args):
        result = promote(*args)
        assert result is not None
        (fixture_root() / "promotion-observed").touch()
        os.kill(os.getpid(), signal.SIGHUP)
        return result

    supervisor.os.setpgid = observed_setpgid
    supervisor.os.waitid = observed_waitid
    if case in DRAIN_RESULTS:
        supervisor.children = observed_children
        supervisor.os.waitpid = observed_waitpid
        supervisor.os.kill = observed_kill
        supervisor.os.killpg = observed_killpg
    if case == "supervisor-promoted-cancel":
        supervisor.promote = observed_promote
    sys.exit(supervisor.main(arguments))


def short_recipe(argv):
    import json
    import signal
    import subprocess

    config_only, destination, *identity = argv
    assert config_only == "--config-only" and identity == IDENTITY
    root = fixture_root()
    write_identity(root / "leader-pid")
    if mode() in PUBLICATION_CASES or mode() in DRAIN_RESULTS:
        # Simulate the recipe's publication into the supervisor's private path.
        output = Path(destination)
        output.mkdir()
        files = () if mode() == "supervisor-incomplete-success" else (
            "baseline.config", "overlay.config", "resolved.config", "post-fixup.config",
            "resolved-applet_tables.h", "resolved-NUM_APPLETS.h",
            "post-fixup-applet_tables.h", "post-fixup-NUM_APPLETS.h",
        )
        for name in files:
            (output / name).touch()
        (output / "config-witness.json").write_text(json.dumps({
            "status": "config-only-witness-complete",
            "commit": identity[0], "tree": identity[1], "runId": identity[2], "attempt": 1,
            "runner": {"image": identity[4], "imageVersion": identity[5], "architecture": "x86_64"},
        }))
        if mode() == "supervisor-output-collision":
            external = root / "output"
            external.mkdir()
            (external / "sentinel").write_bytes(b"unrelated\n")
        (root / "private-publication").touch()
        if mode() in PUBLICATION_CASES or mode() == "supervisor-drain-empty":
            return
    subprocess.Popen([sys.executable, "-SB", __file__, "resistant-descendant"])
    deadline = time.monotonic() + 1
    while not (root / "descendant-pid").is_file():
        assert time.monotonic() < deadline, "resistant descendant failed to start"
        time.sleep(0.01)
    if mode() == "supervisor-drain-exited":
        sibling = os.fork()
        if sibling == 0:
            write_identity(root / "exited-pid")
            os._exit(0)
        # Leave the real zombie for the supervisor to adopt and reap.
        os.waitid(os.P_PID, sibling, os.WEXITED | os.WNOWAIT)
    if mode() in DRAIN_STOP_CASES:
        (root / "drain-ready").touch()
        signal.pause()  # Default TERM ends the leader while the detached child survives.
    sys.exit(19 if mode() == "supervisor-leader-refusal" else 0)


def resistant_descendant():
    import signal

    root = fixture_root()

    def record_term(_sig, _frame):
        (root / "descendant-term").touch()
        if mode() == "supervisor-cooperative-leftover" or mode() in DRAIN_STOP_CASES:
            sys.exit(0)

    if mode() in DRAIN_STOP_CASES:
        os.setsid()
    signal.signal(signal.SIGTERM, record_term)
    write_identity(root / "descendant-pid")
    time.sleep(30)
    sys.exit("fixture descendant was not stopped")


def source_module(recipe):
    sys.path.insert(0, str(recipe))
    import source
    for basename, (metadata, _) in source.PINS.items():
        source.PINS[basename] = (metadata, sha(source_bytes(basename)))
    return source


def make_stage(operation):
    root = Path(os.environ["GF06_BUILDROOT"])
    work = root.parent
    out = work / "output"
    tree = out / "build/busybox-1.37.0"
    archive = work / "dl/busybox" / BUSYBOX
    trace(operation)
    if operation == "defconfig":
        (out / "build/buildroot-config").mkdir(parents=True)
        config = (root / "guest.defconfig").read_text()
        if mode() == "host-flag":
            config = config.replace("BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF=y\n", "")
        (out / ".config").write_text(config + "BR2_TOOLCHAIN_USES_GLIBC=y\nBR2_TOOLCHAIN_GCC_AT_LEAST_13=y\n")
    elif operation == "show-info":
        print((fixture_root() / "packages.json").read_text())
    elif operation in ("source", "busybox-source"):
        import json

        src = source_module(Path(os.environ["GF06_RECIPE"]))
        packages = json.loads((fixture_root() / "packages.json").read_text())
        selected = packages.items() if operation == "source" else [("busybox", packages["busybox"])]
        for name, record in selected:
            for download in record.get("downloads", []):
                basename = download["source"]
                if (work / "admitted" / basename).exists():
                    continue
                data = source_bytes(basename)
                file = work / "dl" / name.removeprefix("host-") / basename
                file.parent.mkdir(exist_ok=True)
                file.write_bytes(data)
                site = download["uris"][0].removeprefix("https+")
                (work / "fetched" / sha(data)).write_text(f"{site}/{basename}")
                src.check_download(file, basename, [root / path for path in record["hashes"]], root,
                                   work / "fetched", work / "admitted", "")
        if mode() == "source-bytes":
            archive.write_bytes(b"substituted")
        if mode() == "no-admission":
            (work / "admitted" / BUSYBOX).unlink()
    elif operation == "busybox-patch":
        import shutil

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
        config = tree / ".config"
        fixed = config.read_bytes() + SHA_CRYPT_RECORD
        if mode() == "transition":
            fixed += b"CONFIG_HTTPD=y\n"
        if mode() == "mixed-transition":
            fixed = fixed.replace(MIXED_CASE_RECORD + b"\n", f"{MIXED_CASE_SYMBOL}=y\n".encode("ascii"))
        config.write_bytes(fixed)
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
    elif operation == "busybox-configure":
        materialize_toolchain(out, required=3 if mode() == "toolchain-isa-refused" else 1,
                              pending=mode() in PUBLISH_CASES)
    elif operation == "host-elfutils":
        assert (tree / ".stamp_kconfig_fixup_done").is_file()
        assert (tree / "calls").read_text().count("applet_tables\n") == 2
        assert (work / "admitted/elfutils-0.193.tar.bz2").is_file()
        stage_host_elf(work, mode())
    elif operation == "linux-configure":
        assert (out / "host/lib/libelf.so").is_file()
        config = out / "build/linux-6.12.117/.config"
        config.parent.mkdir()
        value = (root / "kernel.config").read_text() + "CONFIG_VIRTIO=y\n"
        if mode() == "kernel-config-refused":
            value += "CONFIG_IPV6=y\n"
        config.write_text(value)
    elif operation == "all":
        assert (tree / ".stamp_kconfig_fixup_done").is_file()
        assert (tree / "calls").read_text().count("applet_tables\n") == 2
        (tree / ".stamp_built").touch()
        if mode() == "host-inventory":
            (work / "admitted/elfutils-0.193.tar.bz2").unlink()
            (work / "dl/elfutils/elfutils-0.193.tar.bz2").unlink()
        if mode() in PUBLISH_CASES:
            materialize_publish_inputs(out, root, mode())


def python_fixture(args):
    script = Path(args[0])
    if script.name == "busybox-config.py" and mode() in HOST_TIMEOUTS:
        host_fixture(script, args[1:])
        return
    if script.name not in ("source.py", "config-evidence.py", "audit.py"):
        os.execv("/usr/bin/python3", ["python3", "-S", *args])
    action = args[1]
    if script.name == "source.py":
        trace(f"source.py {action}")
        src = source_module(script.parent)
        if action == "release":
            import shutil

            if mode() == "config-only-good":
                # Cover public-key verification with the recipe's no-autostart
                # GPG wrapper using the existing offline signature.
                reviewed = script.parent / "fixtures"
                cleartext = src.verify_signature(reviewed / "buildroot-release-key.asc",
                                                 reviewed / f"{src.RELEASE}.sign")
                src.signed_checksum(cleartext, src.RELEASE, src.RELEASE_SHA)
            shutil.copyfile(fixture_root() / src.RELEASE, Path(args[2]) / src.RELEASE)
        else:
            src.main(action, *args[2:])
            if action == "metadata" and mode() == "infrastructure":
                (Path(args[2]) / "package/pkg-kconfig.mk").write_text("# substituted")
        return
    if script.name == "audit.py":
        if action in {"toolchain-runtime", "host-elf", "kernel-config"}:
            trace(f"audit.py {action}")
            os.execv("/usr/bin/python3", ["python3", "-S", *args])
        if action == "configure":
            trace("audit.py configure")
            sys.path.insert(0, str(script.parent))
            from audit import bounded_bytes, check_buildroot_config
            check_buildroot_config(bounded_bytes(Path(args[2])).decode())
        else:
            trace("audit.py final")
            work, out, probe, *identity = args[1:]
            assert Path(probe).is_file() and identity == IDENTITY
            assert (Path(out) / "build/busybox-1.37.0/.stamp_built").is_file()
            if mode() == "final-audit":
                sys.exit("fixture final candidate audit refused")
            src = source_module(script.parent)
            if mode() in PUBLISH_CASES:
                import subprocess
                from audit import publish
                try:
                    publish(Path(work), Path(out), Path(probe), *identity)
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    sys.exit(f"candidate audit refused: {error}")
                return
            import json
            from audit import check_busybox_resolution, check_configs, configurations, read_busybox_config
            from audit import source_inventory
            configs = configurations(Path(out))
            check_configs(configs)
            _, sources = source_inventory(Path(work))
            assert any(record["name"] == "elfutils-0.193.tar.bz2" for record in sources)
            resolved = Path(work) / src.RELEASE.removesuffix(".tar.xz") / "busybox.config"
            final_config = configs["busybox"]
            check_busybox_resolution(read_busybox_config(resolved), final_config)
            publish = Path(work) / "publish"
            publish.mkdir()
            (publish / "manifest.json").write_text(json.dumps({
                "synthetic": True, "configurations": {"busybox": final_config},
            }))
        return
    import importlib.util
    import json

    src = source_module(script.parent)
    fixture = fixture_root()
    spec = importlib.util.spec_from_file_location("configuration_evidence", script)
    witness = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(witness)
    # Substitute only the fixture trust roots. Run the actual evidence validators.
    witness.RELEASE_SHA = sha((fixture / src.RELEASE).read_bytes())
    witness.BUILDROOT_BLOBS = json.loads((fixture / "blobs.json").read_text())
    trace(f"config-evidence.py {action}")
    witness.main(action, *args[2:])


def host_fixture(script, args):
    import importlib.util
    import signal
    import subprocess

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


def prepare(root, recipe, case):
    import hashlib
    import json
    import shutil
    import tarfile

    src = source_module(recipe)
    release = root / src.RELEASE.removesuffix(".tar.xz")
    release.mkdir()
    files = {name: b"# synthetic Buildroot input\n" for name in (
        "package/pkg-generic.mk", "package/pkg-kconfig.mk", "package/busybox/busybox.mk",
        "support/scripts/apply-patches.sh", "support/download/check-hash",
    )}
    files["Makefile"] = (FIXTURES / "config-target.mk").read_bytes()
    files.update({f"package/busybox/{name}": data for name, data in PATCHES.items()})
    packages, host_hashes = host_package_graph()
    files.update(host_hashes)
    packages["libffi"] = {"type": "target", "virtual": False, "dependencies": []}
    packages["host-kmod"] = {"type": "host", "virtual": False, "dependencies": []}
    names = ("linux", "toolchain-external-bootlin", "python3", "busybox")
    for package, (basename, (metadata, pin)) in zip(names, src.PINS.items(), strict=True):
        files[metadata] = f"sha256 {pin} {basename}\n".encode()
        url = src.SOURCE_URLS[basename]
        packages[package] = {"type": "target", "virtual": False, "dependencies": [],
                             "hashes": [metadata], "downloads": [
            {"source": basename, "uris": ["https+" + url.rsplit("/", 1)[0]]},
        ]}
    packages["host-python3"] = {**packages["python3"], "type": "host"}
    for name in ("busybox", "linux", "python3"):
        packages[name]["licenses"] = "Synthetic fixture license"
    packages["linux"]["dependencies"] = ["host-kmod", "host-elfutils", "host-pkgconf"]
    finalize_package_dependencies(packages)
    alter_host_plan(packages, files, case)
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
    # The recipe's many stdlib output filters need no fixture Python dispatch.
    launchers = {
        "python3": '#!/bin/sh\nif [ "$1" = -c ]; then exec /usr/bin/python3 -S "$@"; fi\n'
                   'exec /usr/bin/python3 -SB "$GF06_DRIVER" python-fixture "$@"\n',
        "make": '#!/bin/sh\nif [ "${1-}" = HOSTCC=cc ]; then exec "${0%/*}/host/make" "$@"; fi\n'
                'exec /usr/bin/make "$@"\n',
    }
    for program, launcher in launchers.items():
        stub = bin_dir / program
        stub.write_text(launcher)
        stub.chmod(0o700)
    for program in (bin_dir / "cc", host_dir / "make"):
        shutil.copyfile(FIXTURES / "busybox-producer.py", program)
        program.chmod(0o700)
    return bin_dir


def alter_host_plan(packages, files, case):
    elfutils = packages["host-elfutils"]
    metadata, = elfutils["hashes"]
    archive, = elfutils["downloads"]
    if case == "host-edge":
        packages["linux"]["dependencies"].remove("host-pkgconf")
    elif case == "host-autoreconf-edge":
        elfutils["dependencies"].remove("host-automake")
    elif case == "host-provider":
        packages["host-zlib"]["dependencies"] = ["host-bzip2", "host-skeleton"]
    elif case == "host-package":
        del packages["host-bzip2"]
    elif case == "host-type":
        elfutils["type"] = "target"
    elif case == "host-cycle":
        packages["host-m4"]["dependencies"].insert(0, "host-elfutils")
    elif case == "host-archive":
        elfutils["downloads"] = []
    elif case == "host-hash":
        files[metadata] = b""
    elif case == "host-hash-substitution":
        files["package/substitute/substitute.hash"] = files[metadata]
        elfutils["hashes"] = ["package/substitute/substitute.hash"]
    elif case == "host-uri":
        archive["uris"] = ["https+https://unreviewed.invalid/elfutils"]
    elif case == "target-elfutils":
        packages["elfutils"] = {**elfutils, "type": "target"}


if __name__ == "__main__":
    operation = sys.argv[1] if len(sys.argv) > 1 else ""
    if operation == "python-fixture":
        python_fixture(sys.argv[2:])
        sys.exit(0)
    if operation == "stage":
        make_stage(sys.argv[2])
        sys.exit(0)
    if operation == "supervise":
        run_supervisor(sys.argv[2:])
    if operation == "short-recipe":
        short_recipe(sys.argv[2:])
        sys.exit(0)
    if operation == "resistant-descendant":
        resistant_descendant()


# Test-runner imports stay off the recipe's per-stage and producer paths.
import json
import signal
import subprocess
import tempfile
import unittest


class OrchestrationTests(unittest.TestCase):
    def test_selected_scenario(self):
        if SCENARIO in ("config-only-good", "config-only-explicit-empty"):
            self.check_config_only_product(SCENARIO)
        elif SCENARIO in ("full-good", "final-audit"):
            self.check_full_mode(SCENARIO)
            case = "mixed-transition" if SCENARIO == "full-good" else "malformed-symbol"
            self.check_config_refusal(case, config_only=False)
        elif SCENARIO in PUBLISH_CASES:
            self.check_production_publication(SCENARIO)
        elif SCENARIO == "toolchain-isa-refused":
            self.check_toolchain_refusal()
        elif SCENARIO == "host-provider-config-only":
            self.check_host_refusal("host-provider", config_only=True)
        elif SCENARIO in PLAN_REFUSALS or SCENARIO in PREFLIGHT_REFUSALS or SCENARIO in {
            "kernel-config-refused", "host-inventory",
        }:
            self.check_host_refusal(SCENARIO)
        elif SCENARIO in REFUSALS:
            self.check_refusal(SCENARIO, REFUSALS[SCENARIO])
            if SCENARIO == "extra-applet":
                self.check_config_refusal("malformed-symbol", config_only=True)
            if SCENARIO == "transition":
                self.check_config_refusal("mixed-transition", config_only=True)
        elif SCENARIO == "timeout" or SCENARIO in HOST_TIMEOUTS:
            self.check_timeout(SCENARIO)
        elif SCENARIO == "invalid-mode":
            self.check_invalid(requested_mode="--other")
        elif SCENARIO == "extra-argument":
            self.check_invalid(extra=("--other",))
        elif SCENARIO in SUPERVISOR_CASES:
            self.check_supervisor(SCENARIO)
        else:
            self.fail(f"unknown orchestration scenario {SCENARIO!r}")

    def run_recipe(self, case="good", config_only=True, *, extra=(), requested_mode=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            bin_dir = prepare(root, RECIPE, case)
            destination = root / "output"
            env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONDONTWRITEBYTECODE": "1",
                   "GF06_FIXTURE": str(root), "GF06_FIXTURE_CASE": case, "GF06_RECIPE": str(RECIPE),
                   "GF06_DRIVER": str(FIXTURES / "orchestration.py")}
            mode_flags = [requested_mode or "--config-only"] if config_only else []
            if config_only:
                command = [sys.executable, "-SB", __file__, "supervise", RECIPE,
                           *mode_flags, destination, *IDENTITY, *extra]
            else:
                command = ["/usr/bin/timeout", "--kill-after=1s", "5s", "/bin/bash", RECIPE / "build.sh",
                           destination, *IDENTITY, *extra]
            if case in SUPERVISOR_CASES:
                stub = root / "build.sh"
                stub.write_text('#!/bin/bash\nexec /usr/bin/python3 -SB "$GF06_DRIVER" short-recipe "$@"\n')
            unrelated = subprocess.Popen(["/bin/sleep", "30"])
            unrelated_before = proc_fields(unrelated.pid)
            try:
                # Spool output so a leaked descendant cannot keep a pipe open
                # and delay the first post-return process observation.
                with (root / "stdout").open("w+") as out, (root / "stderr").open("w+") as err:
                    started = time.monotonic_ns()
                    try:
                        run = subprocess.run(command, env=env, stdout=out, stderr=err, timeout=7)
                    except subprocess.TimeoutExpired:
                        out.seek(0)
                        self.fail(deadline_context(root, case, started, out.read(), "7s fixture process ceiling"))
                    out.seek(0)
                    err.seek(0)
                    run.stdout, run.stderr = out.read(), err.read()
                    if not config_only and run.returncode in (124, 137):
                        run.stderr += deadline_context(root, case, started, run.stdout, f"exit {run.returncode}")
                if case in HOST_TIMEOUTS:
                    self.check_reaped(root, "host-pids", 2)
                if case == "host-kill-escalation":
                    for name in ("producer-term", "grandchild-term"):
                        self.assertTrue((root / f"host-pids.{name}").is_file(), name)
                if case in SUPERVISOR_CASES:
                    self.check_supervisor_processes(root, case)
                unrelated_after = proc_fields(unrelated.pid)
                self.assertIsNotNone(unrelated_after)
                self.assertNotEqual(unrelated_after[0], "Z")
                self.assertEqual(unrelated_after[19], unrelated_before[19])
            finally:
                # Emergency fixture cleanup follows the first identity check.
                for pid, start, _ in self.identities(root, "host-pids", "leader-pid", "descendant-pid", "exited-pid"):
                    try:
                        pidfd = os.pidfd_open(int(pid))
                        try:
                            fields = proc_fields(pid)
                            if fields is not None and fields[19] == start and fields[0] != "Z":
                                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
                        finally:
                            os.close(pidfd)
                    except ProcessLookupError:
                        pass
                unrelated.kill()
                unrelated.wait()
            calls = [entry for _, entry in read_trace(root)]
            if case in CONFIG_REFUSALS:
                self.assertFalse(destination.exists(), run.stdout + run.stderr)
            files = {path.name: path.read_bytes() for path in destination.iterdir()} if destination.exists() else {}
            progress = destination.with_suffix(".stage")
            stage = progress.read_text().strip() if progress.exists() else None
            if config_only:
                self.assertFalse(list(root.glob(".gf06-config-*")))
            return run, files, calls, stage

    def identities(self, root, *names):
        for name in names:
            path = root / name
            if path.is_file():
                yield from (record.split() for record in path.read_text().splitlines())

    def check_reaped(self, root, name, count, *, detached=False):
        records = list(self.identities(root, name))
        self.assertEqual(len(records), count)
        self.assertEqual(len({pid for pid, _, _ in records}), count)
        group, supervisor_group = (root / "recipe-group").read_text().split()
        self.assertNotEqual(group, supervisor_group)
        for pid, start, actual_group in records:
            self.assertEqual(actual_group, pid if detached else group)
            fields = proc_fields(pid)
            if fields is not None and fields[19] == start:
                state = "unreaped zombie" if fields[0] == "Z" else f"still live in state {fields[0]}"
                self.fail(f"owned process {pid}: {state}")

    def check_supervisor_processes(self, root, case):
        if case == "supervisor-startup-cancel":
            self.assertFalse((root / "leader-pid").exists(), "recipe ran after startup cancellation")
            return
        self.check_reaped(root, "leader-pid", 1)
        if case in DRAIN_RESULTS:
            if case != "supervisor-drain-empty":
                self.check_reaped(root, "descendant-pid", 1, detached=case in DRAIN_STOP_CASES)
            if case == "supervisor-drain-exited":
                self.check_reaped(root, "exited-pid", 1)
                self.assertTrue((root / "omitted-exited-pid").is_file())
            if case != "supervisor-drain-empty":
                self.assertTrue((root / "omitted-descendant-pid").is_file())
                self.assertTrue((root / "descendant-term").is_file(), "descendant did not observe TERM")
                expected = 0 if case in DRAIN_STOP_CASES else -signal.SIGKILL
                self.assertEqual(int((root / "descendant-status").read_text()), expected)
            if case in DRAIN_STOP_CASES:
                self.assertTrue((root / "anchored-term").is_file())
            waits = (root / "drain-waits").read_text().splitlines()
            self.assertEqual(waits[0], DRAIN_RESULTS[case])
            self.assertEqual(waits[-1], "empty")
            self.assertTrue((root / "private-publication").is_file())
        elif case in PUBLICATION_CASES:
            self.assertTrue((root / "private-publication").is_file())
            if case == "supervisor-promoted-cancel":
                self.assertTrue((root / "promotion-observed").is_file())
        else:
            self.check_reaped(root, "descendant-pid", 1)
            self.assertTrue((root / "descendant-term").is_file(), "descendant did not observe TERM")

    def check_supervisor(self, case):
        run, files, calls, stage = self.run_recipe(case)
        status, diagnostic = SUPERVISOR_CASES[case]
        self.assertEqual(run.returncode, status, run.stderr)
        if diagnostic:
            self.assertIn(diagnostic, run.stderr)
        self.assertNotIn("cleanup unverified", run.stderr)
        self.assertEqual("forced KILL" in run.stderr, status == 137)
        if status == 0:
            self.assertEqual(len(files), 9)
            self.assertEqual(json.loads(files["config-witness.json"])["status"], "config-only-witness-complete")
        else:
            self.assertEqual(files, {"sentinel": b"unrelated\n"} if case == "supervisor-output-collision" else {})
        self.assertFalse(calls or stage)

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
        self.assertEqual(files["baseline.config"], (FIXTURES / "busybox-allno.config").read_bytes())
        self.assertEqual(files["baseline.config"].splitlines()[12], MIXED_CASE_RECORD)
        self.assertEqual(files["resolved.config"], (FIXTURES / "busybox-resolved.config").read_bytes())
        self.assertEqual(files["post-fixup.config"], files["resolved.config"] + SHA_CRYPT_RECORD)
        for stage in ("baseline", "overlay", "resolved", "post-fixup"):
            self.assertEqual(files[f"{stage}.config"].splitlines().count(MIXED_CASE_RECORD), 1)
        for stage in ("resolved", "post-fixup"):
            self.assertEqual(witness["applets"][stage], ["ash", "mount", "poweroff", "sh"])
            self.assertEqual(files[f"{stage}-NUM_APPLETS.h"], b"#define NUM_APPLETS 4\n")

    def check_full_mode(self, case):
        run, files, calls, stage = self.run_recipe(case, config_only=False)
        self.assertEqual(calls, [
            "source.py release", "source.py metadata", "source.py install", "defconfig",
            "audit.py configure", "dependencies", "show-info", "source.py plan", "source", "busybox-patch",
            "guest-dependencies", "dotconfig", "fixup", "busybox-configure", "audit.py toolchain-runtime",
            "host-elfutils",
            "audit.py host-elf", "linux-configure", "audit.py kernel-config", "all", "show-info", "audit.py final",
        ], run.stdout + run.stderr)
        self.assertIsNone(stage)
        if case == "full-good":
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertEqual(set(files), {"manifest.json"})
            resolved = (FIXTURES / "busybox-resolved.config").read_bytes()
            fixed = resolved + SHA_CRYPT_RECORD
            self.assertEqual(fixed.splitlines().count(MIXED_CASE_RECORD), 1)
            manifest = json.loads(files["manifest.json"])
            self.assertEqual(manifest, {"synthetic": True, "configurations": {"busybox": fixed.decode("ascii")}})
            published_config = manifest["configurations"]["busybox"].encode("ascii")
            self.assertIn(f"resolved: config_sha256={sha(resolved)}\n", run.stdout)
            self.assertIn(f"post-fixup: config_sha256={sha(published_config)}\n", run.stdout)
            self.assertIn("host ELF ready: libelf 0.193", run.stdout)
        else:
            self.assertNotIn(run.returncode, (0, 124, 137))
            self.assertIn("fixture final candidate audit refused", run.stdout)
            self.assertFalse(files)

    def check_toolchain_refusal(self):
        run, files, calls, stage = self.run_recipe("toolchain-isa-refused", config_only=False)
        self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
        self.assertFalse(files or stage)
        self.assertEqual(calls[-2:], ["busybox-configure", "audit.py toolchain-runtime"])
        self.assertFalse({"host-elfutils", "linux-configure", "all", "audit.py final"} & set(calls))
        self.assertIn(f"unsupported GNU ISA NEEDED mask for '{LOADER}'", run.stdout)
        self.assertIn("sha256", run.stdout)

    def check_production_publication(self, case):
        run, files, calls, stage = self.run_recipe(case, config_only=False)
        self.assertIsNone(stage)
        self.assertEqual(calls[-3:], ["all", "show-info", "audit.py final"], run.stdout + run.stderr)
        self.assertLess(calls.index("audit.py toolchain-runtime"), calls.index("host-elfutils"))
        self.assertIn('"finalPathCheckPending": true', run.stdout)
        if case == "publish-missing-license":
            self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
            self.assertIn("core source license text missing or oversized: python3/LICENSE", run.stdout)
            self.assertFalse(files)
            return
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertEqual(set(files), {"kernel", "initramfs", "manifest.json"})
        manifest = json.loads(files["manifest.json"])
        self.assertEqual(manifest["status"], "candidate-only-offline-audited")
        self.assertEqual([manifest["commit"], manifest["tree"], manifest["runId"], manifest["attempt"],
                          manifest["runner"]["image"], manifest["runner"]["imageVersion"]],
                         [*IDENTITY[:3], int(IDENTITY[3]), *IDENTITY[4:]])
        self.assertEqual(manifest["toolchain"]["gcc"], "13.3.0")
        self.assertEqual(manifest["toolchain"]["target"], "x86_64-buildroot-linux-gnu")
        for name in ("kernel", "initramfs"):
            self.assertEqual(manifest["artifacts"][name], {"bytes": len(files[name]), "sha256": sha(files[name])})
        self.assertEqual(set(manifest["coreLicenseTexts"]),
                         {"buildroot/COPYING", "linux/COPYING", "busybox/LICENSE", "python3/LICENSE"})
        self.assertEqual(len(manifest["admittedSources"]), 14)
        inventory = {item["path"]: item for item in manifest["initramfsInventory"]}
        root = "usr/lib/python3.12/"
        self.assertEqual({path.removeprefix(root) for path in inventory if path.endswith(".py")}, PYTHON_FILES)
        self.assertEqual({path for path, item in inventory.items() if item.get("elf")}, {
            "bin/busybox", "usr/bin/python3", f"lib64/{LOADER}", "lib64/libc.so.6", "lib64/libpython3.12.so.1.0",
            *(f"{root}lib-dynload/{name}.cpython-312-x86_64-linux-gnu.so" for name in PYTHON_EXTENSIONS),
        })
        probe = (RECIPE.parent / "guest-probe.sh").read_bytes()
        self.assertEqual(inventory["init"]["sha256"], sha(probe))
        self.assertEqual(inventory["lib"]["target"], "lib64")

    def check_host_refusal(self, case, *, config_only=False):
        run, files, calls, stage = self.run_recipe(case, config_only=config_only)
        self.assertNotIn(run.returncode, (0, 124, 137), run.stdout + run.stderr)
        self.assertFalse(files)
        self.assertEqual(stage, "check package download plan" if config_only else None)
        if case in PLAN_REFUSALS:
            last = "audit.py configure" if case == "host-flag" else "source.py plan"
            diagnostic = PLAN_REFUSALS[case]
            self.assertFalse({"source", "busybox-source", "busybox-patch"} & set(calls))
        elif case in PREFLIGHT_REFUSALS:
            last, diagnostic = "audit.py host-elf", PREFLIGHT_REFUSALS[case]
            self.assertNotIn("linux-configure", calls)
        elif case == "kernel-config-refused":
            last, diagnostic = "audit.py kernel-config", "unexpected enabled config symbol CONFIG_IPV6"
        else:
            last = "audit.py final"
            diagnostic = "host source admission differs from the plan for elfutils-0.193.tar.bz2"
            self.assertIn("all", calls)
        self.assertEqual(calls[-1], last, calls)
        self.assertIn(diagnostic, run.stdout + run.stderr)
        if case != "host-inventory":
            self.assertFalse({"all", "audit.py final"} & set(calls))

    def check_config_refusal(self, case, *, config_only):
        with self.subTest(case=case, config_only=config_only):
            expected_stage, diagnostic = CONFIG_REFUSALS[case]
            run, files, calls, stage = self.run_recipe(case, config_only=config_only)
            self.assertNotIn(run.returncode, (0, 124, 137))
            self.assertIn(diagnostic, run.stdout if config_only else run.stderr)
            self.assertEqual(stage, expected_stage if config_only else None)
            self.assertFalse(files)
            self.assertFalse({"audit.py toolchain-runtime", "host-elfutils", "linux-configure", "all", "audit.py final",
                              "config-evidence.py publish"}.intersection(calls))
            self.assertEqual("fixup" in calls, case == "mixed-transition")

    def check_timeout(self, case):
        run, files, calls, stage = self.run_recipe(case)
        self.assertFalse(files)
        self.assertFalse(FORBIDDEN.intersection(calls))
        if case == "timeout":
            self.assertEqual(run.returncode, 124, run.stdout + run.stderr)
            self.assertIn("deadline", run.stderr)
            self.assertNotIn("forced KILL", run.stderr)
            self.assertIn("fixup", calls)
            self.assertEqual(stage, "apply BusyBox Kconfig fixups")
        else:
            status, diagnostic = HOST_TIMEOUTS[case]
            self.assertEqual(run.returncode, status, run.stdout + run.stderr)
            self.assertEqual("forced KILL" in run.stderr, status == 137)
            if case in ("host-outer-timeout", "host-kill-escalation"):
                self.assertIn("deadline; sending TERM", run.stderr)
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
    if len(sys.argv) != 3:
        sys.exit("expected a recipe directory and one orchestration scenario")
    RECIPE = Path(sys.argv[1]).resolve(strict=True)
    SCENARIO = sys.argv[2]
    unittest.main(argv=[sys.argv[0], "OrchestrationTests.test_selected_scenario"])
