"""Pinned release authentication and Buildroot download admission."""
from graphlib import CycleError, TopologicalSorter
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit

RECIPE = Path(__file__).resolve().parent
RELEASE = "buildroot-2025.02.20.tar.xz"
RELEASE_URL = f"https://buildroot.org/downloads/{RELEASE}"
RELEASE_SHA = "fa79fa606387b3d485a6cfd30eb2302b2cc30775ffb668f2a1269ff4c9674b6b"
RELEASE_COMMIT = "2f9129e7909bff6d78ae8cfda3d0e73503dfcac6"
SIGN_SHA = "21499ab457225f390bda4c0eaaab9e1634a8e55a163f2be9c94633ef2bccbc89"
KEY_SHA = "40108422ae134eee1c10005050149247e76443549dff450274caa920c6e55976"
SIGNER = "18C7DF2819C1733D822D599EA500D6EE9CB0E540"
PINS = {
    "linux-6.12.117.tar.xz": (
        "linux/linux.hash", "74e99aa5e60e242e0a165fed8cb2ea0d054bf7a401f01861d403d75733456613",
    ),
    "x86-64--glibc--stable-2024.05-1.tar.xz": (
        "toolchain/toolchain-external/toolchain-external-bootlin/toolchain-external-bootlin.hash",
        "932823ca9a3e067e7e2a29810a666d20c9cc5bb550de947f6879e38ace1aa955",
    ),
    "Python-3.12.16.tar.xz": (
        "package/python3/python3.hash", "b5796915dc45ff745cfb4e990a7e7c93d6f546328a102ce31448d69ebc37575c",
    ),
    "busybox-1.37.0.tar.bz2": (
        "package/busybox/busybox.hash", "3311dff32e746499f4df0d5df04d7eb396382d7e108bb9250e7b519b837043a4",
    ),
}
SOURCE_URLS = {
    "linux-6.12.117.tar.xz": "https://www.kernel.org/pub/linux/kernel/v6.x/linux-6.12.117.tar.xz",
    "x86-64--glibc--stable-2024.05-1.tar.xz": (
        "https://toolchains.bootlin.com/downloads/releases/toolchains/x86-64/tarballs/"
        "x86-64--glibc--stable-2024.05-1.tar.xz"
    ),
    "Python-3.12.16.tar.xz": "https://python.org/ftp/python/3.12.16/Python-3.12.16.tar.xz",
    "busybox-1.37.0.tar.bz2": "https://www.busybox.net/downloads/busybox-1.37.0.tar.bz2",
}
# From the pinned Buildroot package definitions. Digest values come from
# the authenticated release, including SHA512 for elfutils and bzip2.
HOST_ARCHIVES = {
    "host-elfutils": ("0.193", "elfutils-0.193.tar.bz2", "https://sourceware.org/elfutils/ftp/0.193", "sha512"),
    "host-pkgconf": ("2.3.0", "pkgconf-2.3.0.tar.xz", "https://distfiles.ariadne.space/pkgconf", "sha256"),
    "host-libzlib": ("1.4", "zlib-1.4.tar.xz", "https://www.zlib.net", "sha256"),
    "host-bzip2": ("1.0.8", "bzip2-1.0.8.tar.gz", "https://sourceware.org/pub/bzip2", "sha512"),
    "host-xz": ("5.6.4", "xz-5.6.4.tar.bz2", "https://github.com/tukaani-project/xz/releases/download/v5.6.4",
                "sha256"),
    "host-zstd": ("1.5.7", "zstd-1.5.7.tar.gz", "https://github.com/facebook/zstd/releases/download/v1.5.7",
                  "sha256"),
    "host-automake": ("1.16.5", "automake-1.16.5.tar.xz", "https://ftpmirror.gnu.org/automake", "sha256"),
    "host-autoconf": ("2.72", "autoconf-2.72.tar.xz", "https://ftpmirror.gnu.org/autoconf", "sha256"),
    "host-libtool": ("2.4.6", "libtool-2.4.6.tar.xz", "https://ftpmirror.gnu.org/libtool", "sha256"),
    "host-m4": ("1.4.21", "m4-1.4.21.tar.xz", "https://ftpmirror.gnu.org/m4", "sha256"),
}
HOST_EDGES = {
    "linux": {"host-elfutils", "host-pkgconf"},
    "host-elfutils": {"host-pkgconf", "host-zlib", "host-bzip2", "host-xz", "host-zstd",
                     "host-automake", "host-autoconf", "host-libtool"},
    "host-automake": {"host-autoconf"},
    "host-autoconf": {"host-m4", "host-libtool"},
    "host-libtool": {"host-m4"},
}
MAX_SOURCE = 256 * 1024 * 1024
BACKENDS_REFUSED = ("bzr", "cp", "curl", "cvs", "file", "git", "hg", "scp", "sftp", "svn")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path, algorithm="sha256"):
    with path.open("rb") as source:
        return hashlib.file_digest(source, algorithm).hexdigest()


def check_bytes(path, size, sha256):
    require(path.is_file() and path.stat().st_size == size and digest(path) == sha256,
            f"size or digest mismatch for {path.name}")


def signed_checksum(cleartext, basename, approved_sha):
    records = []
    for line in cleartext.splitlines():
        if re.match(rb"^\s*SHA256\b", line, re.IGNORECASE):
            record = re.fullmatch(rb"SHA256: ([0-9a-f]{64})  ([A-Za-z0-9._-]+)", line)
            require(record is not None, "malformed signed SHA256 record")
            records.append(record.groups())
    require(records == [(approved_sha.encode("ascii"), basename.encode("ascii"))],
            "signed SHA256 record does not uniquely match the reviewed archive")


def verify_signature(key, signed, signer=SIGNER):
    armored = signed.read_bytes()
    start = b"-----BEGIN PGP SIGNED MESSAGE-----\n"
    sig_start = b"-----BEGIN PGP SIGNATURE-----\n"
    sig_end = b"-----END PGP SIGNATURE-----\n"
    require(0 < len(armored) <= 4096 and armored.startswith(start + b"Hash: SHA512\n\n")
            and armored.endswith(sig_end)
            and all(armored.count(marker) == 1 for marker in (start, sig_start, sig_end)),
            "expected one SHA512 clear-signed envelope")
    with tempfile.TemporaryDirectory(prefix="gf06-gpg-") as home:
        command = ["gpg", "--no-options", "--homedir", home, "--batch", "--no-tty",
                   "--no-auto-key-import", "--no-auto-key-retrieve", "--auto-key-locate", "local"]

        def gpg(*args):
            result = subprocess.run([*command, *args], capture_output=True, timeout=15)
            require(result.returncode == 0, "GPG rejected the release key or signed message")
            return result.stdout

        # Only these packet categories are expected in the independently pinned key.
        packets = re.findall(rb"^:([^:\n]+):", gpg("--list-packets", str(key)), re.MULTILINE)
        require(packets.count(b"public key packet") == 1 and set(packets) <= {
            b"public key packet", b"public sub key packet", b"user ID packet", b"signature packet",
        }, "unexpected key packet")
        shown = gpg("--with-colons", "--fingerprint", "--show-keys", str(key)).decode("ascii")
        keys = [row.split(":") for row in shown.splitlines()]
        primary = [row[9] for row in keys if row[0] == "fpr"]
        require(sum(row[0] == "pub" for row in keys) == 1 and primary and primary[0] == signer,
                "unexpected primary key fingerprint")
        gpg("--import", str(key))
        cleartext = Path(home) / "verified-checksums"
        statuses = gpg("--status-fd=1", "--max-output", "4096",
                       "--output", str(cleartext), "--decrypt", str(signed))
        rows = [line.decode("ascii").split()[1:] for line in statuses.splitlines()
                if line.startswith(b"[GNUPG:] ")]
        tags = [row[0] for row in rows]
        rejected = {"BADSIG", "ERRSIG", "EXPSIG", "EXPKEYSIG", "REVKEYSIG", "NO_PUBKEY",
                    "NODATA", "BADARMOR", "FAILURE", "ERROR", "KEYEXPIRED", "SIGEXPIRED"}
        valid = [row[1:] for row in rows if row[0] == "VALIDSIG"]
        require(not rejected.intersection(tags) and tags.count("NEWSIG") == 1
                and tags.count("GOODSIG") == 1 and len(valid) == 1,
                "expected one current valid release signature")
        require(valid[0] == [signer, "2026-11-17", "1794939740", "0", "4", "0",
                             "1", "10", "01", signer],
                "unexpected signing key, time or OpenPGP algorithms")
        return cleartext.read_bytes()


def authenticate(archive, key, signed):
    check_bytes(archive, 6340964, RELEASE_SHA)
    check_bytes(key, 4093, KEY_SHA)
    check_bytes(signed, 1255, SIGN_SHA)
    signed_checksum(verify_signature(key, signed), RELEASE, RELEASE_SHA)


def https_url(url):
    parsed = urlsplit(url)
    require(url.startswith("https://") and parsed.hostname and parsed.username is None
            and parsed.password is None and parsed.port in {None, 443}
            and not parsed.fragment and not re.search(r"[\s\\\x00-\x1f\x7f]", url),
            "expected a public HTTPS source")
    return parsed


def fetch(url, output, limit=MAX_SOURCE):
    https_url(url)
    response = subprocess.run(
        ["curl", "--disable", "--globoff", "--fail", "--silent", "--show-error", "--location",
         "--max-redirs", "4", "--proto", "=https", "--proto-redir", "=https",
         "--retry", "0", "--connect-timeout", "15", "--max-time", "240",
         "--max-filesize", str(limit), "--write-out", "%{http_code}", "--output", str(output), "--url", url],
        check=True, stdout=subprocess.PIPE, timeout=245)
    require(response.stdout == b"200", "HTTPS source did not return a complete response")
    require(0 < output.stat().st_size <= limit, "download exceeds its size allowance")


def release(work):
    archive = work / RELEASE
    signed = work / f"{RELEASE}.sign"
    fetch(RELEASE_URL, archive, 6340964)
    fetch(f"{RELEASE_URL}.sign", signed, 1255)
    check_bytes(RECIPE / f"fixtures/{RELEASE}.sign", 1255, SIGN_SHA)
    authenticate(archive, RECIPE / "fixtures/buildroot-release-key.asc", signed)


def hash_rows(path, basename):
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if parts and not parts[0].startswith("#") and parts[-1] == basename:
            require(len(parts) == 3, f"invalid hash metadata in {path.name}")
            yield parts[:2]


def check_release_metadata(root):
    for basename, (relative, approved) in PINS.items():
        recorded = [value for algorithm, value in hash_rows(root / relative, basename)
                    if algorithm == "sha256"]
        require(recorded == [approved], f"reviewed SHA256 is missing or ambiguous for {basename}")


def source_basename(basename):
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,254}", basename), "invalid source basename")


def source_hashes(basename, paths, root):
    strong = {}
    metadata = {}
    for path in paths:
        require(path.resolve().is_relative_to(root), "hash metadata outside the authenticated release")
        if path.is_file():
            for algorithm, value in hash_rows(path, basename):
                if algorithm in {"sha256", "sha384", "sha512"}:
                    require(re.fullmatch(rf"[a-f0-9]{{{int(algorithm[3:]) // 4}}}", value),
                            f"invalid {algorithm} pin for {basename}")
                    prior = strong.setdefault(algorithm, value)
                    require(value == prior, f"conflicting {algorithm} pins for {basename}")
                    metadata[str(path.resolve().relative_to(root))] = digest(path)
    require(strong, f"no strong source pin in release metadata for {basename}")
    if basename in PINS:
        require(strong.get("sha256") == PINS[basename][1], f"reviewed SHA256 mismatch for {basename}")
    return strong, metadata


def source_url(url, basename):
    parsed = https_url(url)
    require(Path(unquote(parsed.path)).name == basename, f"URL basename mismatch for {basename}")
    if basename in SOURCE_URLS:
        require(url == SOURCE_URLS[basename], f"reviewed URL mismatch for {basename}")


def check_download(file, basename, paths, root, receipts, admitted, exemptions):
    source_basename(basename)
    require(basename not in re.split(r"[\s:]+", exemptions), f"hash exemption for {basename}")
    require(file.is_file() and 0 < file.stat().st_size <= MAX_SOURCE, "invalid source file size")
    strong, metadata = source_hashes(basename, paths, root)
    for algorithm, value in strong.items():
        require(digest(file, algorithm) == value, f"{algorithm} mismatch for {basename}")
    sha256 = digest(file)
    receipt = receipts / sha256
    require(receipt.is_file(), f"no bounded HTTPS receipt for {basename}")
    url = receipt.read_text(encoding="ascii")
    source_url(url, basename)
    record = {"name": basename, "sha256": sha256, "size": file.stat().st_size,
              "url": url, "releaseHashes": strong, "hashMetadata": metadata}
    (admitted / basename).write_text(json.dumps(record, sort_keys=True), encoding="ascii")


def without_quiet(args):
    return args[1:] if args and args[0] == "-q" else args


def buildroot_wget(args, receipts):
    # The pinned wget backend calls WGET with ${quiet} -O output URL.
    args = without_quiet(args)
    require(len(args) == 3 and args[0] == "-O" and args[1] and not args[1].startswith("-"),
            "unexpected Buildroot HTTPS backend arguments")
    output = Path(args[1])
    url = args[2]
    basename = Path(unquote(urlsplit(url).path)).name
    source_basename(basename)
    source_url(url, basename)
    fetch(url, output)
    (receipts / digest(output)).write_text(url, encoding="ascii")


def buildroot_check(args, root, receipts, admitted, exemptions):
    operands = without_quiet(args)
    require(len(operands) >= 3 and all(arg and not arg.startswith("-") for arg in operands),
            "expected optional -q followed by file, basename and hash metadata paths")
    file, basename, *hashes = operands
    source_basename(basename)
    native = subprocess.run([root / "support/download/gf06-native-check-hash", *args], timeout=120)
    if native.returncode:
        return 128 - native.returncode if native.returncode < 0 else native.returncode
    check_download(Path(file), basename, list(map(Path, hashes)), root, receipts, admitted, exemptions)
    return 0


def install_wrappers(root, wget):
    backends = root / "support/download"
    check = backends / "check-hash"
    check.rename(backends / "gf06-native-check-hash")
    for path, action in ((check, "check"), (wget, "wget")):
        command = f"exec /usr/bin/python3 {shlex.quote(str(RECIPE / 'source.py'))} {action}"
        path.write_text(f'#!/bin/sh\n{command} "$@"\n', encoding="utf-8")
        path.chmod(0o700)
    for backend in BACKENDS_REFUSED:
        path = backends / backend
        path.write_text('#!/bin/sh\necho "GF-06 source backend refused" >&2\nexit 1\n', encoding="ascii")
        path.chmod(0o700)


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate Buildroot package metadata key")
    return result


def names_list(value):
    return isinstance(value, list) and all(isinstance(item, str) and item for item in value)


def host_closure(packages):
    require("elfutils" not in packages, "target elfutils is forbidden")
    require(packages["linux"].get("type") == "target" and packages["linux"].get("virtual") is False,
            "invalid linux package record")
    # Buildroot adds the selected provider in pkg-virtual.mk and host-skeleton in pkg-generic.mk.
    host_zlib = packages.get("host-zlib", {})
    require(host_zlib.get("type") == "host" and host_zlib.get("virtual") is True
            and host_zlib.get("downloads", []) == []
            and set(host_zlib["dependencies"]) == {"host-libzlib", "host-skeleton"},
            "unexpected host-zlib provider or virtual package record")
    host_skeleton = packages["host-skeleton"]
    require(host_skeleton.get("type") == "host" and host_skeleton.get("virtual") is False
            and host_skeleton.get("downloads", []) == [] and host_skeleton["dependencies"] == [],
            "invalid host-skeleton package record")
    for name, edges in HOST_EDGES.items():
        require(name in packages and edges <= set(packages[name]["dependencies"]),
                f"missing required host dependency edge for {name}")
    graph = {}
    pending = HOST_EDGES["linux"].copy()
    while pending:
        name = min(pending)
        pending.remove(name)
        info = packages.get(name)
        require(info is not None and name.startswith("host-") and info.get("type") == "host"
                and type(info.get("virtual")) is bool, f"missing or invalid host package {name}")
        graph[name] = info["dependencies"]
        pending.update(set(graph[name]) - graph.keys())
    try:
        tuple(TopologicalSorter(graph).static_order())
    except CycleError:
        raise ValueError("cyclic host dependency graph") from None
    return graph.keys()


def check_download_plan(root, package_file):
    require(0 < package_file.stat().st_size <= 512 * 1024, "invalid Buildroot package metadata size")
    packages = json.loads(package_file.read_bytes(), object_pairs_hook=unique_object)
    require(isinstance(packages, dict) and len(packages) <= 256
            and {"busybox", "linux", "python3", "host-python3", "libffi", "host-kmod"} <= packages.keys(),
            "incomplete guest package graph")
    for name, info in packages.items():
        require(re.fullmatch(r"[a-z0-9][a-z0-9_.+-]{0,127}", name) and isinstance(info, dict)
                and names_list(info.get("dependencies")), "malformed Buildroot dependency record")
        dependencies = info["dependencies"]
        require(len(dependencies) == len(set(dependencies)) and set(dependencies) <= packages.keys(),
                f"duplicate or unknown dependency for {name}")
    host_packages = host_closure(packages)
    for name, (version, basename, site, _) in HOST_ARCHIVES.items():
        info = packages[name]
        require(info.get("virtual") is False and info.get("version") == version,
                f"invalid version or virtual host package {name}")
        downloads = info.get("downloads")
        require(isinstance(downloads, list) and len(downloads) == 1
                and isinstance(downloads[0], dict) and downloads[0].get("source") == basename
                and downloads[0].get("uris") == [f"https+{site}"], f"unexpected archive or URI for {name}")

    planned = set()
    host_sources = {}
    for name, info in packages.items():
        downloads = info.get("downloads", [])
        require(isinstance(downloads, list) and (not downloads or info.get("virtual") is False),
                f"invalid download list for {name}")
        for download in downloads:
            require(isinstance(download, dict) and isinstance(download.get("source"), str)
                    and names_list(info.get("hashes")) and names_list(download.get("uris")),
                    f"malformed download metadata for {name}")
            basename = download["source"]
            source_basename(basename)
            paths = [root / path for path in info["hashes"]]
            strong, metadata = source_hashes(basename, paths, root)
            uris = download["uris"]
            require(len(uris) == 1 and uris[0].startswith("https+https://"),
                    f"unexpected Buildroot download backend or fallback for {basename}")
            url = f"{uris[0].removeprefix('https+')}/{basename}"
            source_url(url, basename)
            planned.add(basename)
            if name in HOST_ARCHIVES:
                raw_name = name.removeprefix("host-")
                require(f"package/{raw_name}/{raw_name}.hash" in metadata
                        and HOST_ARCHIVES[name][3] in strong, f"missing authenticated host hash for {name}")
            if name in host_packages:
                evidence = {"url": url, "releaseHashes": strong, "hashMetadata": metadata}
                prior = host_sources.setdefault(basename, evidence)
                require(prior == evidence, f"conflicting host source plan for {basename}")
    require(PINS.keys() <= planned, "reviewed sources missing from Buildroot package graph")
    return packages, host_sources


def check_host_admissions(host_sources, records):
    by_name = {record["name"]: record for record in records}
    require(len(by_name) == len(records), "duplicate source admission")
    for basename, expected in sorted(host_sources.items()):
        record = by_name.get(basename, {})
        require(all(record.get(key) == value for key, value in expected.items()),
                f"host source admission differs from the plan for {basename}")


def main(action, *args):
    if action == "release":
        release(Path(args[0]))
    elif action == "metadata":
        check_release_metadata(Path(args[0]))
    elif action == "install":
        install_wrappers(*map(Path, args))
    elif action == "plan":
        check_download_plan(*map(Path, args))
    elif action == "wget":
        buildroot_wget(args, Path(os.environ["GF06_FETCHED"]))
    elif action == "check":
        return buildroot_check(args, Path(os.environ["GF06_BUILDROOT"]), Path(os.environ["GF06_FETCHED"]),
                               Path(os.environ["GF06_ADMITTED"]), os.environ.get("BR_NO_CHECK_HASH_FOR", ""))
    else:
        raise ValueError("unknown source admission operation")


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"source admission refused: {error}")
