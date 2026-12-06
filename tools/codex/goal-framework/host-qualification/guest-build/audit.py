"""Construct and audit a closed x86-64 guest filesystem without guest execution."""
import json
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile

from source import KEY_SHA, PINS, RELEASE, RELEASE_COMMIT, RELEASE_SHA, RELEASE_URL, SIGN_SHA
from source import check_download_plan, check_host_admissions
from source import SIGNER, digest, require

LIMIT = 256 * 1024 * 1024
MOUNTS = {"dev", "proc", "scratch", "canary"}
DIRECTORIES = MOUNTS | {"bin", "lib64", "usr", "usr/bin", "usr/lib", "usr/lib/python3.12",
                        "usr/lib/python3.12/collections", "usr/lib/python3.12/encodings",
                        "usr/lib/python3.12/lib-dynload", "usr/lib/python3.12/re"}
PYTHON_ROOT = "usr/lib/python3.12"
SOABI = r"cpython-312(?:-x86_64-linux-gnu)?"
PYTHON_FILES = {
    "_collections_abc.py", "_sitebuiltins.py", "_weakrefset.py", "abc.py", "codecs.py",
    "collections/__init__.py", "collections/abc.py", "copyreg.py", "encodings/__init__.py", "encodings/aliases.py",
    "encodings/ascii.py", "encodings/latin_1.py", "encodings/utf_8.py", "enum.py", "functools.py",
    "genericpath.py", "io.py", "keyword.py", "operator.py", "os.py", "posixpath.py",
    "re/__init__.py", "re/_casefix.py", "re/_compiler.py", "re/_constants.py", "re/_parser.py",
    "reprlib.py", "selectors.py", "socket.py", "stat.py", "struct.py", "tty.py", "types.py",
    "warnings.py", "weakref.py",
}
EXTENSIONS = {"_socket", "_struct", "array", "fcntl", "math", "select", "termios"}
LIBRARIES = {"ld-linux-x86-64.so.2", "libc.so.6", "libdl.so.2", "libgcc_s.so.1", "libm.so.6",
             "libpthread.so.0", "libpython3.12.so.1.0", "librt.so.1", "libutil.so.1"}
ENTRY_POINTS = {"init", "bin/busybox", "usr/bin/python3"}
APPLET_TABLE = b"ash\0mount\0poweroff\0sh\0"
BUSYBOX_SEED = Path(__file__).with_name("busybox.config")
CONFIG_LIMIT = 512 * 1024
BUSYBOX_SYMBOL = r"CONFIG_[A-Za-z0-9_]{1,96}"
BUSYBOX_UNSET = re.compile(rf"# ({BUSYBOX_SYMBOL}) is not set")
BUSYBOX_SETTING = re.compile(
    rf'({BUSYBOX_SYMBOL})=(y|m|n|-?[0-9]+|0x[0-9a-fA-F]+|"(?:[^"\\\x00-\x1f\x7f]|\\[\\"])*")')
BUSYBOX_EXCERPT_LIMIT = 160
BUSYBOX_CHOICES = {
    "SH_IS_": ("ASH", "HUSH", "NONE"),
    "BASH_IS_": ("ASH", "HUSH", "NONE"),
    "INSTALL_APPLET_": ("SYMLINKS", "HARDLINKS", "SCRIPT_WRAPPERS", "DONT"),
}
LOADER = "ld-linux-x86-64.so.2"
LOADER_PATH = f"lib64/{LOADER}"
EXECUTABLES = ENTRY_POINTS | {LOADER_PATH}
INTERPRETERS = {f"/lib/{LOADER}", f"/{LOADER_PATH}"}
LIBC = "libc.so.6"
ELF_REPORT_LIMIT = 4 * 1024 * 1024
GNU_ISA_1_NEEDED = 0xc0008002
FORBIDDEN_DYNAMIC = {15: "RPATH", 29: "RUNPATH", 0x6ffffefb: "DEPAUDIT", 0x6ffffefc: "AUDIT",
                     0x7ffffffd: "AUXILIARY", 0x7fffffff: "FILTER"}


def bounded_bytes(path, limit=LIMIT):
    require(path.is_file() and 0 < path.stat().st_size <= limit, f"invalid size for {path.name}")
    return path.read_bytes()


def configurations(out):
    locations = {
        "buildroot": out / ".config",
        "linux": out / "build/linux-6.12.117/.config",
        "busybox": out / "build/busybox-1.37.0/.config",
    }
    return {name: bounded_bytes(path, 512 * 1024).decode("utf-8") for name, path in locations.items()}


def config_has(config, *lines):
    missing = set(lines) - set(config.splitlines())
    require(not missing, f"required final config values missing: {', '.join(sorted(missing))}")


def config_off(config, *keys):
    for key in keys:
        # Some disabled symbols are invisible once their dependencies are disabled.
        require(not re.search(rf"^{key}=(?!n$).+", config, re.MULTILINE),
                f"unexpected enabled config symbol {key}")


def check_buildroot_config(root):
    config_has(root, "BR2_x86_64=y", "BR2_x86_x86_64=y", "BR2_TOOLCHAIN_EXTERNAL=y",
               "BR2_TOOLCHAIN_EXTERNAL_BOOTLIN_X86_64_GLIBC_STABLE=y",
               "BR2_TOOLCHAIN_USES_GLIBC=y", "BR2_TOOLCHAIN_GCC_AT_LEAST_13=y",
               "BR2_INIT_NONE=y", "BR2_SYSTEM_BIN_SH_NONE=y",
               "BR2_DOWNLOAD_FORCE_CHECK_HASHES=y", "BR2_SHARED_LIBS=y",
               'BR2_KERNEL_MIRROR="https://www.kernel.org/pub"', 'BR2_BACKUP_SITE=""',
               'BR2_PACKAGE_BUSYBOX_CONFIG="busybox.config"',
               "BR2_LINUX_KERNEL_BZIMAGE=y", "BR2_LINUX_KERNEL_NEEDS_HOST_LIBELF=y",
               "BR2_PACKAGE_PYTHON3=y", "BR2_PACKAGE_BUSYBOX=y",
               'BR2_LINUX_KERNEL_CUSTOM_VERSION_VALUE="6.12.117"', "BR2_PACKAGE_PYTHON3_PY_ONLY=y")
    config_off(root, "BR2_TOOLCHAIN_BUILDROOT", "BR2_PACKAGE_DROPBEAR", "BR2_PACKAGE_OPENSSH",
               "BR2_PACKAGE_DHCPCD", "BR2_PACKAGE_DHCP", "BR2_TARGET_ROOTFS_TAR", "BR2_PACKAGE_ELFUTILS")


def busybox_values(config):
    values = {}
    require(len(config) <= CONFIG_LIMIT and config.isascii(), "invalid BusyBox configuration size or encoding")
    for number, line in enumerate(config.split("\n"), 1):
        unset = BUSYBOX_UNSET.fullmatch(line)
        setting = BUSYBOX_SETTING.fullmatch(line)
        if unset:
            symbol, value = unset[1], "n"
        elif setting:
            symbol, value = setting.groups()
        else:
            if line and not (line.startswith("#") and "CONFIG_" not in line
                             and all(" " <= char <= "~" for char in line)):
                excerpt = ascii(line[:BUSYBOX_EXCERPT_LIMIT])
                if len(line) > BUSYBOX_EXCERPT_LIMIT:
                    excerpt += "..."
                raise ValueError(f"malformed BusyBox record on line {number}: {excerpt}")
            continue
        require(symbol not in values, f"duplicate BusyBox symbol {symbol} on line {number}")
        values[symbol] = value
    require(values, "empty BusyBox configuration")
    for prefix, choices in BUSYBOX_CHOICES.items():
        selected = [prefix + choice for choice in choices if values.get("CONFIG_" + prefix + choice) == "y"]
        require(len(selected) <= 1, "conflicting BusyBox choices: " + ", ".join(selected))
    return values


def read_busybox_config(path):
    return bounded_bytes(path, CONFIG_LIMIT).decode("ascii")


def overlay_busybox(baseline, seed):
    values = busybox_values(baseline) | busybox_values(seed)
    merged = "".join(f"# {symbol} is not set\n" if value == "n" else f"{symbol}={value}\n"
                     for symbol, value in values.items())
    busybox_values(merged)
    return merged


def check_busybox(config):
    values = busybox_values(config)
    expected = busybox_values(read_busybox_config(BUSYBOX_SEED))
    differences = sorted(symbol for symbol, value in expected.items() if values.get(symbol, "n") != value)
    require(not differences, "required BusyBox values differ: " + ", ".join(differences[:16]))


def check_busybox_transition(before, after, allowed=None):
    prior, final = busybox_values(before), busybox_values(after)
    # A disabled option may disappear when its dependencies are invisible.
    differences = sorted(symbol for symbol in prior.keys() | final.keys()
                         if final.get(symbol, "n") != prior.get(symbol, "n")
                         and (allowed is None or symbol not in allowed or symbol not in final
                              or final[symbol] != allowed[symbol]))
    require(not differences, "unexpected BusyBox value changes: " + ", ".join(differences[:16]))


def check_busybox_resolution(resolved, fixed):
    check_busybox(resolved)
    check_busybox(fixed)
    # The pinned package may enable SHA-crypt for the system password choice.
    check_busybox_transition(resolved, fixed, {"CONFIG_USE_BB_CRYPT_SHA": "y"})


def check_kernel_config(kernel):
    config_has(kernel, *(f"CONFIG_{name}=y" for name in (
        "64BIT", "X86_64", "GENERIC_CPU", "BINFMT_ELF", "BINFMT_SCRIPT", "BLK_DEV_INITRD", "DEVTMPFS", "PROC_FS",
        "TMPFS", "FUSE_FS", "VIRTIO_FS", "PCI", "ACPI", "VIRTIO", "VIRTIO_PCI", "VIRTIO_MMIO",
        "VIRTIO_CONSOLE", "TTY", "NULL_TTY", "NET", "INET")), 'CONFIG_INITRAMFS_SOURCE=""')
    require(not re.search(r"^CONFIG_[A-Z0-9_]+=m$", kernel, re.MULTILINE), "loadable kernel module")
    config_off(kernel, "CONFIG_MODULES", "CONFIG_IPV6", "CONFIG_IP_PNP", "CONFIG_VIRTIO_NET",
               "CONFIG_ETHERNET", "CONFIG_WLAN")


def check_configs(configs):
    check_buildroot_config(configs["buildroot"])
    check_kernel_config(configs["linux"])
    check_busybox(configs["busybox"])


def host_command(label, command, env, scratch):
    def bound_files():
        resource.setrlimit(resource.RLIMIT_FSIZE, (128 * 1024, 128 * 1024))

    with tempfile.TemporaryFile(dir=scratch) as output, tempfile.TemporaryFile(dir=scratch) as errors:
        with subprocess.Popen(command, cwd=scratch, env=env, stdin=subprocess.DEVNULL,
                              stdout=output, stderr=errors, start_new_session=True,
                              preexec_fn=bound_files) as process:
            try:
                status = process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                raise ValueError(f"host ELF {label} timed out") from None
        errors.seek(0)
        require(status == 0, f"host ELF {label} failed: {ascii(errors.read(512).decode('utf-8', 'replace'))}")
        output.seek(0)
        report = output.read(16385)
        require(len(report) <= 16384, f"host ELF {label} output exceeds allowance")
        return report.decode("ascii").strip()


def check_host_elf(work):
    host = work.resolve(strict=True) / "output/host"
    require(host.is_dir() and host.resolve(strict=True) == host, "unsafe private host ELF tree")

    def private_file(relative):
        path = host / relative
        require(path.is_file(), f"missing private host ELF file {relative}")
        resolved = path.resolve(strict=True)
        require(resolved.parent == path.parent, f"unsafe private host ELF file {relative}")
        return resolved

    private_file("include/libelf.h")
    private_file("include/gelf.h")
    pc = private_file("lib/pkgconfig/libelf.pc")
    library = private_file("lib/libelf.so")
    with library.open("rb") as contents:
        require(contents.read(4) == b"\x7fELF", "private libelf.so is not ELF")
    pkgconfig = private_file("bin/pkg-config")
    private_file("bin/pkgconf")
    include = host / "include"
    lib = host / "lib"
    # Match pinned Buildroot HOST_MAKE_ENV and Linux HOSTCC search flags.
    # The wrapper otherwise defaults to the target staging directories.
    host_path = os.environ["PATH"]
    compiler = shutil.which("gcc", path=host_path)
    require(compiler is not None, "missing Buildroot host compiler gcc")
    env = {
        "PATH": f"{host}/bin:{host}/sbin:{host_path}", "LANG": "C.UTF-8", "GIT_DIR": ".",
        "PKG_CONFIG": str(host / "bin/pkg-config"), "PKG_CONFIG_SYSROOT_DIR": "/",
        "PKG_CONFIG_ALLOW_SYSTEM_CFLAGS": "1", "PKG_CONFIG_ALLOW_SYSTEM_LIBS": "1",
        "PKG_CONFIG_LIBDIR": f"{lib}/pkgconfig:{host}/share/pkgconfig",
    }
    # The pinned wrapper locates pkgconf relative to its invocation path.
    require(pkgconfig == host / "bin/pkg-config", "misbound private host pkg-config wrapper")
    with tempfile.TemporaryDirectory(prefix="host-elf-", dir=work) as directory:
        scratch = Path(directory)
        env["TMPDIR"] = directory

        def pkg(option):
            return host_command(f"pkg-config {option}", [pkgconfig, option, "libelf"], env, scratch)

        require(pkg("--modversion") == "0.193", "unexpected private libelf version")
        require(pkg("--path") == str(pc), "pkg-config selected mismatched libelf metadata")
        cflags, libs = pkg("--cflags").split(), pkg("--libs").split()
        require(cflags == [f"-I{include}"] and libs == [f"-L{lib}", "-lelf"],
                "pkg-config returned nonprivate or unexpected libelf flags")
        witness = scratch / "link.c"
        witness.write_text(
            "#include <libelf.h>\n#include <gelf.h>\n"
            "int main(void) {\n"
            "    GElf_Ehdr header;\n"
            "    return elf_version(EV_CURRENT) == EV_NONE || gelf_getehdr((Elf *)0, &header) == 0;\n"
            "}\n", encoding="ascii")
        trace = host_command("compile/link", [compiler, "-O2", "-isystem", include,
                             f"-L{lib}", f"-Wl,-rpath,{lib}", *cflags, witness,
                             *libs, "-Wl,-t", "-o", scratch / "link"], env, scratch)
        selected = [Path(line) for line in trace.splitlines() if re.search(r"/libelf\.(?:so|a)\b", line)]
        require(selected and all(path.is_absolute() and path.is_file()
                                 and path.resolve(strict=True) == library for path in selected),
                "linker did not select the private libelf.so")
    print("GF-06 host ELF ready: libelf 0.193, private headers and pkg-config, private libelf.so linked")


def check_kernel(kernel):
    require(len(kernel) >= 0x238 and kernel[0x202:0x206] == b"HdrS"
            and kernel[0x236] & 1, "expected x86-64 Linux bzImage")


def readelf_report(path, symbol):
    def bound_output():
        resource.setrlimit(resource.RLIMIT_FSIZE, (ELF_REPORT_LIMIT, ELF_REPORT_LIMIT))

    command = ["readelf", "-Wh"]
    if symbol:
        command.append("--dyn-syms")
    with tempfile.TemporaryFile() as output:
        result = subprocess.run([*command, "--", path.absolute()], stdin=subprocess.DEVNULL,
                                stdout=output, stderr=subprocess.DEVNULL, timeout=10,
                                env={**os.environ, "LC_ALL": "C"}, preexec_fn=bound_output)
        require(result.returncode == 0, f"bounded readelf refused object (status {result.returncode})")
        output.seek(0)
        report = output.read(ELF_REPORT_LIMIT)
        require(len(report) < ELF_REPORT_LIMIT, "readelf output exceeds allowance")
        return report.decode("ascii", "replace")


def required_isa(read, ranges):
    values = set()
    seen = set()
    for offset, size, alignment in sorted(ranges):
        require(size <= 64 * 1024, "ELF note range exceeds allowance")
        notes = read(offset, size)
        pos = 0
        while pos < len(notes):
            require(len(notes) - pos >= 12, "truncated ELF note header")
            namesz, descsz, kind = struct.unpack_from("<III", notes, pos)
            start = pos + 12
            desc = (start + namesz + alignment - 1) & -alignment
            pos = (desc + descsz + alignment - 1) & -alignment
            require(pos <= len(notes), "truncated ELF note")
            if kind != 5 or notes[start:start + namesz] != b"GNU\0":
                continue
            if offset + desc in seen:
                continue
            seen.add(offset + desc)
            end = desc + descsz
            require(descsz >= 8 and descsz % 8 == 0, "malformed GNU property descriptor")
            while desc < end:
                key, length = struct.unpack_from("<II", notes, desc)
                data = desc + 8
                desc = (data + length + 7) & -8
                require(desc <= end, "truncated GNU property record")
                if key == GNU_ISA_1_NEEDED:
                    require(length == 4, "malformed GNU ISA NEEDED record")
                    value, = struct.unpack_from("<I", notes, data)
                    if len(values) < 2:
                        values.add(value)
    return sorted(values)


def dynamic_string(read, loads, table, size, index):
    require(index < size, "invalid ELF dynamic string index")
    matches = [offset + table - address for offset, address, length in loads
               if address <= table and table + size <= address + length]
    require(len(set(matches)) == 1, "unmapped or ambiguous ELF dynamic string table")
    value, terminator, _ = read(matches[0] + index, min(129, size - index)).partition(b"\0")
    require(terminator and re.fullmatch(rb"[a-zA-Z0-9_.+-]{1,128}", value),
            "invalid ELF dynamic name")
    return value.decode("ascii")


def elf_fields(path, size, facts):
    with path.open("rb") as stream:
        def read(offset, length):
            require(offset + length <= size, "ELF field outside file")
            stream.seek(offset)
            data = stream.read(length)
            require(len(data) == length, "truncated ELF field")
            return data

        ident, kind, machine, version, _, phoff, shoff, _, ehsize, phsize, phnum, shsize, shnum, _ = (
            struct.unpack("<16sHHIQQQIHHHHHH", read(0, 64)))
        facts.update(elfClass=ident[4], data=ident[5], machine=machine, type=kind)
        require(ident[:7] == b"\x7fELF\x02\x01\x01" and machine == 62,
                "unsupported ELF class, data or machine")
        require(version == 1 and ehsize == 64
                and (phnum == 0 and phoff == 0 or phoff >= ehsize and phsize == 56 and 0 < phnum <= 256)
                and (shnum == 0 and shoff == 0 or shoff >= ehsize and shsize == 64 and 0 < shnum <= 1024),
                "unsupported ELF header table")
        loads, interpreters, dynamic, notes = [], [], [], set()
        for number in range(phnum):
            tag, _, offset, address, _, length, _, alignment = struct.unpack(
                "<IIQQQQQQ", read(phoff + number * phsize, phsize))
            if tag == 1:
                loads.append((offset, address, length))
            elif tag == 2:
                dynamic.append((offset, length))
            elif tag == 3:
                interpreters.append((offset, length))
            elif tag in {4, 0x6474e553}:  # PT_NOTE and PT_GNU_PROPERTY
                if tag == 0x6474e553:
                    require(alignment == 8 and length >= 16, "malformed PT_GNU_PROPERTY range")
                    namesz, _, kind_id, owner = struct.unpack("<III4s", read(offset, 16))
                    require((namesz, kind_id, owner) == (4, 5, b"GNU\0"),
                            "malformed PT_GNU_PROPERTY note")
                notes.add((offset, length, 8 if alignment == 8 else 4))
        for number in range(shnum):
            _, tag, _, _, offset, length, _, _, alignment, _ = struct.unpack(
                "<IIQQQQIIQQ", read(shoff + number * shsize, shsize))
            if tag == 7:
                notes.add((offset, length, 8 if alignment == 8 else 4))
            elif tag == 6:
                require((offset, length) in dynamic, "ELF dynamic section differs from program header")
        require(len(notes) <= 32, "too many ELF note ranges")
        facts["requiredIsa"] = required_isa(read, notes)
        require(len(facts["requiredIsa"]) <= 1, "conflicting GNU ISA NEEDED records")
        require(not facts["requiredIsa"] or facts["requiredIsa"] == [1],
                "unsupported GNU ISA NEEDED mask")

        facts["interpreterCount"] = len(interpreters)
        require(len(interpreters) <= 1, "unexpected ELF interpreter count")
        interpreter = None
        if interpreters:
            offset, length = interpreters[0]
            require(1 < length <= 128, "unreadable ELF interpreter")
            raw = read(offset, length)
            require(raw.endswith(b"\0") and b"\0" not in raw[:-1], "unreadable ELF interpreter")
            interpreter = raw[:-1].decode("ascii", "replace")
            facts["interpreter"] = interpreter

        require(len(dynamic) <= 1, "multiple ELF dynamic segments")
        records = {}
        if dynamic:
            offset, length = dynamic[0]
            require(0 < length <= 64 * 1024 and length % 16 == 0, "invalid ELF dynamic segment size")
            for tag, value in struct.iter_unpack("<QQ", read(offset, length)):
                if tag == 0:
                    break
                records.setdefault(tag, []).append(value)
            else:
                raise ValueError("unterminated ELF dynamic segment")
        facts["pathTags"] = sorted(FORBIDDEN_DYNAMIC[tag] for tag in records.keys() & FORBIDDEN_DYNAMIC.keys())
        names = records.get(1, []) + records.get(14, [])
        require(len(names) <= 32 and len(records.get(14, [])) <= 1, "invalid ELF dynamic name count")
        needed, soname = set(), None
        if names:
            require(len(records.get(5, [])) == len(records.get(10, [])) == 1,
                    "invalid ELF dynamic string table fields")
            table, = records[5]
            length, = records[10]
            decoded = [dynamic_string(read, loads, table, length, index) for index in names]
            needed = set(decoded[:len(records.get(1, []))])
            if 14 in records:
                soname = decoded[-1]
        facts.update(neededCount=len(needed), needed=sorted(needed)[:8], soname=soname)
        return kind, interpreter, needed, soname


def elf(path, *, logical=None, executable=False, library=None, symbol=None, prefinal=False):
    logical = logical or library or path.name
    facts = {}
    try:
        size = path.stat().st_size
        facts["bytes"] = size
        require(path.is_file() and 0 < size <= LIMIT, "invalid ELF input size")
        kind, interpreter, needed, soname = elf_fields(path, size, facts)
        require(kind == 3 or executable and kind == 2, "unsupported ELF type for role")
        forbidden = set(facts["pathTags"]) - ({"RPATH", "RUNPATH"} if prefinal else set())
        require(not forbidden, "forbidden ELF dynamic tag")
        # /lib is exactly the archive alias for /lib64.
        if executable:
            require(interpreter in INTERPRETERS and needed, "missing pinned dynamic interpreter or dependencies")
        else:
            require(interpreter is None or library == LIBC and interpreter in INTERPRETERS,
                    "unexpected interpreter for ELF role")
        require(needed <= LIBRARIES, "unexpected dynamic dependency")
        require(library is None or library in LIBRARIES and soname == library,
                "unexpected SONAME for ELF library role")
        report = readelf_report(path, symbol)
        require(re.search(r"^  Class:[ \t]+ELF64$", report, re.MULTILINE),
                "readelf header differs from ELF class")
        if symbol:
            require(re.search(rf"^ *\d+:[^\n]*\sFUNC\s+GLOBAL\s+\S+\s+\d+\s+{re.escape(symbol)}$",
                              report, re.MULTILINE), "module entry point missing")
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        if path.is_file() and 0 < facts.get("bytes", 0) <= LIMIT:
            try:
                facts["sha256"] = digest(path)
            except OSError:
                facts["sha256"] = None
        reason = str(error) if isinstance(error, ValueError) else type(error).__name__
        raise ValueError(f"{reason} for {ascii(logical[:160])}: {json.dumps(facts, sort_keys=True)}") from None
    if prefinal:
        facts["sha256"] = digest(path)
        facts["finalPathCheckPending"] = bool(facts["pathTags"])
        print(f"GF-06 toolchain runtime {logical}: {json.dumps(facts, sort_keys=True)}")
    return needed | ({LOADER} if interpreter else set())


def newc_record(stream, name, mode, data, index):
    name_bytes = name.encode("ascii") + b"\0"
    fields = (index, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(name_bytes), 0)
    stream.write(b"070701" + "".join(f"{value:08x}" for value in fields).encode("ascii"))
    stream.write(name_bytes)
    stream.write(b"\0" * (-stream.tell() % 4))
    stream.write(data)
    stream.write(b"\0" * (-stream.tell() % 4))


def parse_newc(archive, probe):
    require(0 < len(archive) <= LIMIT, "invalid archive size")
    entries = {}
    offset = 0
    while offset + 110 <= len(archive):
        header = archive[offset:offset + 110]
        require(re.fullmatch(rb"070701[0-9a-fA-F]{104}", header), "invalid newc header")
        _, mode, uid, gid, nlink, _, size, _, _, _, _, name_size, checksum = (
            int(header[i:i + 8], 16) for i in range(6, 110, 8))
        name_end = offset + 110 + name_size
        payload = (name_end + 3) & ~3
        end = (payload + size + 3) & ~3
        require(2 <= name_size <= 512 and end <= len(archive) and archive[name_end - 1] == 0,
                "invalid newc bounds")
        name = archive[offset + 110:name_end - 1].decode("ascii")
        data = archive[payload:payload + size]
        require(not any(archive[name_end:payload]) and not any(archive[payload + size:end])
                and uid == gid == checksum == 0, "unexpected newc metadata or padding")
        if name == "TRAILER!!!":
            require(mode == size == 0 and len(archive) - end <= 4096 and not any(archive[end:]),
                    "invalid newc trailer or concatenated archive")
            require(entries.get("init") == (stat.S_IFREG | 0o755, probe), "invalid probe bytes or mode")
            return entries
        if name.startswith("./"):
            name = name[2:]
        require(name == "." or all(re.fullmatch(r"[!-~]+", item) and item not in {".", ".."}
                                   for item in name.split("/")), "unsafe newc path")
        require(len(entries) < 16_384 and name not in entries and nlink == 1 and mode <= 0o177777,
                "duplicate entry, hard link or archive entry limit")
        permissions = stat.S_IMODE(mode)
        kind = stat.S_IFMT(mode)
        require((kind == stat.S_IFDIR and permissions == 0o755 and not data)
                or (kind == stat.S_IFREG and permissions in {0o644, 0o755})
                or (kind == stat.S_IFLNK and name == "lib" and permissions == 0o777 and data == b"lib64"),
                "unexpected newc entry type, mode or link target")
        entries[name] = (mode, data)
        offset = end
    raise ValueError("missing newc trailer")


def classify(entries):
    expected_files = ENTRY_POINTS | {f"{PYTHON_ROOT}/{name}" for name in PYTHON_FILES}
    directories, files, extensions, libraries = set(), set(), {}, {}
    for name, (mode, _) in entries.items():
        if stat.S_ISDIR(mode):
            directories.add(name)
            continue
        if stat.S_ISLNK(mode):
            continue
        require(stat.S_IMODE(mode) == (0o755 if name in EXECUTABLES else 0o644),
                f"unexpected executable mode at {name}")
        extension = re.fullmatch(
            rf"{re.escape(PYTHON_ROOT)}/lib-dynload/(\w+)\.{SOABI}\.so", name)
        if extension and extension[1] in EXTENSIONS:
            require(extension[1] not in extensions, f"duplicate Python module {extension[1]}")
            extensions[extension[1]] = name
        elif name.startswith("lib64/") and Path(name).name in LIBRARIES and name.count("/") == 1:
            libraries[Path(name).name] = name
        else:
            files.add(name)
    require(directories == DIRECTORIES | {"."} and files == expected_files
            and set(extensions) == EXTENSIONS and libraries.get(LOADER) == LOADER_PATH
            and entries.get("lib") == (stat.S_IFLNK | 0o777, b"lib64"),
            "archive differs from the closed guest inventory")
    return extensions, libraries


def guest_file(target, name):
    try:
        file = (target / name).resolve(strict=True)
    except FileNotFoundError:
        raise ValueError(f"missing staged source for {name}") from None
    require(file.is_relative_to(target) and file.is_file(), f"unsafe staged source for {name}")
    return file


def private_target(out):
    target = out.resolve(strict=True) / "target"
    require(target.is_dir() and target.resolve(strict=True) == target, "unsafe private target tree")
    return target


def find_library(target, name):
    candidates = {}
    for folder in ("lib", "lib64", "usr/lib", "usr/lib64"):
        path = target / folder / name
        if path.exists() or path.is_symlink():
            candidates[guest_file(target, f"{folder}/{name}")] = path
    require(len(candidates) == 1, f"missing or ambiguous target library {name}")
    return next(iter(candidates.values()))


def check_toolchain_runtime(out):
    target = private_target(out)
    for name in (LOADER, LIBC):
        elf(find_library(target, name), library=name, prefinal=True)


def check_applet_table(table):
    generated = re.search(r"\bapplet_names\b[^=]*=\s*((?:\"[^\"]*\"\s*)+);", table)
    require(generated is not None, "missing generated BusyBox applet table")
    names = "".join(re.findall(r'"([^"]*)"', generated[1])).replace(r"\0", "\0")
    if not names.endswith("\0"):
        names += "\0"
    require(names.encode("ascii") == APPLET_TABLE, "unexpected generated BusyBox applet table")


def verify_applets(binary, table):
    check_applet_table(table)
    require(APPLET_TABLE in binary, "unexpected compiled BusyBox applet table")


def stage(out, probe, dest):
    target = private_target(out)
    files = {name: guest_file(target, name) for name in ENTRY_POINTS - {"init"}}
    files["init"] = probe
    files.update({f"{PYTHON_ROOT}/{name}": guest_file(target, f"{PYTHON_ROOT}/{name}")
                  for name in sorted(PYTHON_FILES)})
    dependencies = set()
    for name in sorted(EXTENSIONS):
        directory = target / PYTHON_ROOT / "lib-dynload"
        matches = [path for path in directory.glob(f"{name}.cpython-312*.so")
                   if re.fullmatch(rf"{name}\.{SOABI}\.so", path.name)]
        require(len(matches) == 1, f"missing expected Python 3.12 module {name}")
        relative = str(matches[0].relative_to(target))
        files[relative] = guest_file(target, relative)
        dependencies |= elf(files[relative], logical=relative, symbol=f"PyInit_{name}")
    for name in sorted(ENTRY_POINTS - {"init"}):
        dependencies |= elf(files[name], logical=name, executable=True)
    libraries = set()
    while dependencies - libraries:
        name = min(dependencies - libraries)
        source = find_library(target, name)
        dependencies |= elf(source, library=name)
        files[f"lib64/{name}"] = source
        libraries.add(name)
    table_path = out / "build/busybox-1.37.0/include/applet_tables.h"
    busybox = bounded_bytes(files["bin/busybox"])
    require(b"BusyBox v1.37.0" in busybox, "target BusyBox version missing")
    verify_applets(busybox, bounded_bytes(table_path, 64 * 1024).decode("ascii"))
    python = bounded_bytes(files["lib64/libpython3.12.so.1.0"])
    require(b"PYTHONSAFEPATH\0" in python and b"PyInit_errno\0" in python
            and b"PyInit_posix\0" in python and b"3.12.16" in python,
            "Python version, -P or built-in modules missing")
    glibc = bounded_bytes(files["lib64/libc.so.6"])
    require(re.search(rb"GNU C Library[^\0\n]{0,240}release version 2\.39\b", glibc),
            "target glibc does not identify as 2.39")
    with dest.open("xb") as archive:
        dirs = {name: (stat.S_IFDIR | 0o755, b"") for name in sorted(DIRECTORIES | {"."})}
        for index, name in enumerate(sorted(dirs.keys() | files.keys() | {"lib"}), 1):
            if name in dirs:
                mode, data = dirs[name]
            elif name == "lib":
                mode, data = stat.S_IFLNK | 0o777, b"lib64"
            else:
                mode = stat.S_IFREG | (0o755 if name in EXECUTABLES else 0o644)
                data = bounded_bytes(files[name])
            require(archive.tell() + len(data) + 1024 <= LIMIT, "archive exceeds allowance")
            newc_record(archive, name, mode, data, index)
        newc_record(archive, "TRAILER!!!", 0, b"", 0)
    return table_path


def inventory(entries, elf_paths):
    import hashlib

    result = []
    for name, (mode, data) in sorted(entries.items()):
        record = {"path": name, "mode": f"{stat.S_IMODE(mode):04o}"}
        if stat.S_ISDIR(mode):
            record["type"] = "directory"
        elif stat.S_ISLNK(mode):
            record.update(type="symlink", target=data.decode("ascii"))
        else:
            record.update(type="file", bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        if name in elf_paths:
            record["elf"] = True
        result.append(record)
    return result


def audit_archive(archive, probe, scratch):
    entries = parse_newc(archive, probe)
    extensions, libraries = classify(entries)
    binaries = ENTRY_POINTS - {"init"}
    paths = binaries | set(extensions.values()) | set(libraries.values())
    library_roles = {path: name for name, path in libraries.items()}
    depends = {}
    for name in sorted(paths):
        path = scratch / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(entries[name][1])
        ext = next((key for key, value in extensions.items() if value == name), None)
        library = library_roles.get(name)
        depends[name] = elf(path, logical=library or name, library=library,
                            executable=name in binaries, symbol=f"PyInit_{ext}" if ext else None)
    pending = set().union(*(depends[name] for name in binaries | set(extensions.values())))
    resolved = set()
    while pending - resolved:
        name = min(pending - resolved)
        require(name in libraries, f"archive dependency missing: {name}")
        pending |= depends[libraries[name]]
        resolved.add(name)
    require(resolved == libraries.keys(), "unreferenced library in the archive")
    require(APPLET_TABLE in entries["bin/busybox"][1], "archived applet table missing")
    return inventory(entries, paths)


def file_evidence(path):
    return {"bytes": path.stat().st_size, "sha256": digest(path)}


def source_inventory(work):
    paths = sorted((work / "admitted").iterdir())
    require(0 < len(paths) <= 256, "incomplete source admission inventory")
    records = [json.loads(bounded_bytes(path, 4096)) for path in paths]
    require(PINS.keys() <= {record["name"] for record in records},
            "incomplete source admission inventory")
    cached = {(path.name, digest(path)) for path in (work / "dl").glob("*/*")
              if path.is_file() and not path.name.startswith(".")}
    require(cached == {(item["name"], item["sha256"]) for item in records},
            "download inventory differs from admitted Buildroot source bytes")
    package_info, host_sources = check_download_plan(work / RELEASE.removesuffix(".tar.xz"), work / "packages.json")
    check_host_admissions(host_sources, records)
    return package_info, records


def publish(work, out, probe, commit, tree, run, attempt, image, image_version):
    from source import RECIPE

    configs = configurations(out)
    check_configs(configs)
    check_busybox_resolution(read_busybox_config(work / "buildroot-2025.02.20/busybox.config"),
                             configs["busybox"])
    package_info, records = source_inventory(work)
    publish_dir = work / "publish"
    publish_dir.mkdir()
    kernel = bounded_bytes(out / "images/bzImage")
    check_kernel(kernel)
    (publish_dir / "kernel").write_bytes(kernel)
    ramdisk = publish_dir / "initramfs"
    table = stage(out, probe, ramdisk)
    files = audit_archive(bounded_bytes(ramdisk), bounded_bytes(probe, 64 * 1024), work / "audit")
    require(all(package_info[name].get("licenses") for name in ("busybox", "linux", "python3")),
            "incomplete core license declarations")
    packages = {name: {key: value for key, value in info.items()
                      if key in {"version", "licenses", "license_files", "downloads", "type", "dl_dir"}}
                for name, info in package_info.items()}
    license_texts = {}
    for name, path in {
        "buildroot/COPYING": work / "buildroot-2025.02.20/COPYING",
        "linux/COPYING": out / "build/linux-6.12.117/COPYING",
        "busybox/LICENSE": out / "build/busybox-1.37.0/LICENSE",
        "python3/LICENSE": out / "build/python3-3.12.16/LICENSE",
    }.items():
        require(path.is_file() and 0 < path.stat().st_size <= 128 * 1024,
                f"core source license text missing or oversized: {name}")
        license_texts[name] = file_evidence(path)
    toolchains = sorted((out / "host/bin").glob("*-gcc"))
    require(toolchains, "external compiler wrapper absent")
    compiler = toolchains[0]
    compiler_version = subprocess.check_output([compiler, "-dumpfullversion"], text=True, timeout=10).strip()
    machine = subprocess.check_output([compiler, "-dumpmachine"], text=True, timeout=10).strip()
    require(compiler_version == "13.3.0" and re.fullmatch(r"x86_64(?:-[a-z0-9_-]+)?-linux-gnu", machine),
            "unexpected external compiler target or version")
    manifest = {
        "schema": 1,
        "status": "candidate-only-offline-audited",
        "commit": commit, "tree": tree, "runId": run, "attempt": int(attempt),
        "runner": {"image": image, "imageVersion": image_version, "osRelease": os.uname().release,
                   "architecture": "x86_64"},
        "actions": {"checkout": "11bd71901bbe5b1630ceea73d27597364c9af683",
                    "uploadArtifact": "ea165f8d65b6e75b540449e92b4886f43607fa02"},
        "buildroot": {"archive": RELEASE, "url": RELEASE_URL, "commit": RELEASE_COMMIT,
                      "archiveSha256": RELEASE_SHA, "signedMessageSha256": SIGN_SHA,
                      "publicKeySha256": KEY_SHA, "signer": SIGNER, "signatureHash": "SHA512"},
        "toolchain": {"release": "Bootlin x86-64 glibc stable 2024.05-1", "gcc": compiler_version,
                      "target": machine, "glibc": "2.39"},
        "configurations": configs, "packages": packages, "admittedSources": records,
        "coreLicenseTexts": license_texts,
        "inputs": {str(path.relative_to(RECIPE)): file_evidence(path) for path in sorted(RECIPE.rglob("*"))
                   if path.is_file() and "__pycache__" not in path.parts},
        "artifacts": {path.name: file_evidence(path) for path in sorted(publish_dir.iterdir())},
        "probe": file_evidence(probe), "busyboxAppletTable": file_evidence(table),
        "initramfsInventory": files,
        "validated": ["release-signature", "source-pins", "kernel-config-and-header", "newc-inventory",
                      "init-bytes", "busybox-applets", "python-modules", "dynamic-library-closure"],
        "runtimeValidation": "pending separate approvals and qualified native observation",
    }
    encoded = json.dumps(manifest, sort_keys=True, indent=2) + "\n"
    require(len(encoded) <= 2 * 1024 * 1024, "candidate evidence exceeds allowance")
    (publish_dir / "manifest.json").write_text(encoded, encoding="ascii")


if __name__ == "__main__":
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "configure":
            check_buildroot_config(bounded_bytes(Path(sys.argv[2]), 512 * 1024).decode("utf-8"))
        elif len(sys.argv) == 3 and sys.argv[1] == "host-elf":
            check_host_elf(Path(sys.argv[2]))
        elif len(sys.argv) == 3 and sys.argv[1] == "toolchain-runtime":
            check_toolchain_runtime(Path(sys.argv[2]))
        elif len(sys.argv) == 3 and sys.argv[1] == "kernel-config":
            check_kernel_config(bounded_bytes(Path(sys.argv[2]), CONFIG_LIMIT).decode("utf-8"))
        else:
            work, out, probe, *binding = sys.argv[1:]
            publish(Path(work), Path(out), Path(probe), *binding)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"candidate audit refused: {error}")
