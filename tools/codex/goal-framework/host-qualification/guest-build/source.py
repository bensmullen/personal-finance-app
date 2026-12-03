"""Pinned release authentication and Buildroot download admission."""
import hashlib
import json
import os
from pathlib import Path
import re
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
}
MAX_SOURCE = 256 * 1024 * 1024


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


def fetch(url, output, limit=MAX_SOURCE):
    parsed = urlsplit(url)
    require(parsed.scheme == "https" and parsed.hostname and not parsed.username
            and not parsed.password and not parsed.fragment, "expected a public HTTPS source")
    subprocess.run(["curl", "--disable", "--globoff", "--fail", "--silent", "--show-error", "--location",
                    "--max-redirs", "4", "--proto", "=https", "--proto-redir", "=https",
                    "--retry", "0", "--connect-timeout", "15", "--max-time", "240",
                    "--max-filesize", str(limit), "--output", str(output), "--url", url],
                   check=True, timeout=245)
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


def check_download(file, basename, paths, root, receipts, admitted, exemptions):
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,254}", basename), "invalid source basename")
    require(basename not in re.split(r"[\s:]+", exemptions), f"hash exemption for {basename}")
    require(file.is_file() and 0 < file.stat().st_size <= MAX_SOURCE, "invalid source file size")
    strong = {}
    metadata = {}
    for path in paths:
        require(path.resolve().is_relative_to(root), "hash metadata outside the authenticated release")
        if path.is_file():
            for algorithm, value in hash_rows(path, basename):
                if algorithm in {"sha256", "sha384", "sha512"}:
                    prior = strong.setdefault(algorithm, value)
                    require(value == prior, f"conflicting {algorithm} pins for {basename}")
                    metadata[str(path.resolve().relative_to(root))] = digest(path)
    require(strong, f"no strong source pin in release metadata for {basename}")
    for algorithm, value in strong.items():
        require(re.fullmatch(r"[a-f0-9]+", value) and digest(file, algorithm) == value,
                f"{algorithm} mismatch for {basename}")
    sha256 = digest(file)
    receipt = receipts / sha256
    require(receipt.is_file(), f"no bounded HTTPS receipt for {basename}")
    url = receipt.read_text(encoding="ascii")
    if basename in PINS:
        require(sha256 == PINS[basename][1], f"reviewed SHA256 mismatch for {basename}")
    if basename in SOURCE_URLS:
        require(url == SOURCE_URLS[basename], f"reviewed URL mismatch for {basename}")
    record = {"name": basename, "sha256": sha256, "size": file.stat().st_size,
              "url": url, "releaseHashes": strong, "hashMetadata": metadata}
    (admitted / basename).write_text(json.dumps(record, sort_keys=True), encoding="ascii")


def buildroot_wget(args, receipts):
    # Buildroot's wget backend supplies an output, possibly -q, and one URL.
    args = [arg for arg in args if arg not in {"-q", "--quiet", "--"}]
    require(len(args) == 3 and args[0] == "-O", "unexpected Buildroot HTTPS backend arguments")
    output = Path(args[1])
    url = args[2]
    basename = Path(unquote(urlsplit(url).path)).name
    require(basename not in SOURCE_URLS or url == SOURCE_URLS[basename],
            f"unexpected URL for reviewed source {basename}")
    fetch(url, output)
    (receipts / digest(output)).write_text(url, encoding="ascii")


def main(action, *args):
    if action == "release":
        release(Path(args[0]))
    elif action == "metadata":
        check_release_metadata(Path(args[0]))
    elif action == "wget":
        buildroot_wget(args, Path(os.environ["GF06_FETCHED"]))
    elif action == "check":
        check_download(Path(args[0]), args[1], list(map(Path, args[2:])),
                       Path(os.environ["GF06_BUILDROOT"]), Path(os.environ["GF06_FETCHED"]),
                       Path(os.environ["GF06_ADMITTED"]), os.environ.get("BR_NO_CHECK_HASH_FOR", ""))
    else:
        raise ValueError("unknown source admission operation")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"source admission refused: {error}")
