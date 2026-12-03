"""Validate and publish the bounded, host-only GF-06 configuration witness."""
import hashlib
import json
from pathlib import Path
import re
import stat
import sys
import tarfile

from audit import APPLET_TABLE, BUSYBOX_SEED, CONFIG_LIMIT, busybox_values
from audit import check_applet_table, check_busybox_resolution, check_busybox_transition, overlay_busybox
from source import KEY_SHA, MAX_SOURCE, PINS, RELEASE, RELEASE_COMMIT, RELEASE_SHA, SIGNER, SIGN_SHA
from source import SOURCE_URLS, digest, require, source_hashes

BUSYBOX_ARCHIVE = "busybox-1.37.0.tar.bz2"
BUSYBOX_DIR = "output/build/busybox-1.37.0"
FINAL_DEPENDENCIES = tuple(f"BUSYBOX_FINAL_{phase}_DEPENDENCIES" for phase in ("DOWNLOAD", "EXTRACT", "PATCH"))
KCONFIG_DEPENDENCIES = "BUSYBOX_KCONFIG_DEPENDENCIES"
STAMPS = (".stamp_dotconfig", ".stamp_kconfig_fixup_done")
BUILDROOT_BLOBS = {
    "package/pkg-generic.mk": "e6116df39724d4910ac9e44a4982dd2e125fe590",
    "package/pkg-kconfig.mk": "8000de16c49e3782d00cb44225b185f327ea646d",
    "package/busybox/busybox.mk": "35dc3a52ba1c18ab74b15bf314f07d3223e227a5",
}
CONFIGS = ("baseline", "overlay", "resolved", "post-fixup")
HEADERS = ("applet_tables.h", "NUM_APPLETS.h")
WITNESS_FILES = {f"{stage}.config": CONFIG_LIMIT for stage in CONFIGS} | {
    f"{stage}-{header}": 64 * 1024 for stage in ("resolved", "post-fixup") for header in HEADERS
}
PHASES = (
    "authenticate release", "extract authenticated release", "check reviewed package metadata",
    "install private download guards", "resolve build configuration", "check final Buildroot configuration",
    "check effective download binding", "check persisted download binding", "check Buildroot host prerequisites",
    "record source and license declarations", "check package download plan", "resolve BusyBox Kconfig target",
    "verify BusyBox Kconfig target", "admit pinned BusyBox archive", "verify BusyBox admission",
    "prepare admitted BusyBox source", "verify applied BusyBox patches", "resolve BusyBox host configuration",
    "check fresh BusyBox Kconfig stamps", "apply BusyBox Kconfig fixups",
    "check BusyBox Kconfig stamps and build effects", "witness post-fixup BusyBox configuration",
)


def regular(path, limit, *, empty=False):
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            and (empty or info.st_size > 0) and info.st_size <= limit,
            f"unsafe or oversized {path.name}")
    return info


def read(path, limit):
    regular(path, limit)
    return path.read_bytes()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def release_files(work, paths):
    """Compare extracted files with the separately authenticated archive."""
    archive_path = work / RELEASE
    regular(archive_path, 8 * 1024 * 1024)
    require(digest(archive_path) == RELEASE_SHA, "Buildroot archive digest mismatch")
    root_name = RELEASE.removesuffix(".tar.xz")
    result = {}
    with tarfile.open(archive_path, "r:xz") as archive:
        members = {f"{root_name}/{name}": name for name in paths}
        for entry in archive:
            name = members.get(entry.name)
            if name is None:
                continue
            limit = 512 * 1024
            require(name not in result and entry.isfile() and 0 < entry.size <= limit,
                    f"invalid authenticated archive member {name}")
            data = archive.extractfile(entry).read(limit + 1)
            require(data == read(work / root_name / name, limit), f"release bytes differ for {name}")
            result[name] = data
    require(result.keys() == set(paths), "missing authenticated release members")
    return result


def target(work):
    paths = (*BUILDROOT_BLOBS, "Makefile", "support/scripts/apply-patches.sh")
    files = release_files(work, paths)
    infrastructure = {}
    for name, data in files.items():
        blob = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        require(name not in BUILDROOT_BLOBS or blob == BUILDROOT_BLOBS[name],
                f"unreviewed Buildroot infrastructure {name}")
        infrastructure[name] = {"gitBlob": blob, "sha256": sha256(data)}
    expected = {"BUSYBOX_DIR": str(work / BUSYBOX_DIR),
                **dict.fromkeys((*FINAL_DEPENDENCIES, KCONFIG_DEPENDENCIES), "")}
    records = read(work / "busybox-vars", 4096).decode("ascii").split("\n")
    require(records.pop() == "", "unterminated BusyBox printvars record")
    values = {}
    for record in records:
        name, separator, value = record.partition("=")
        require(separator and name in expected and name not in values and value == expected[name],
                "unexpected BusyBox directory or invalid or nonempty dependency record")
        values[name] = value
    # The pinned printvars omits undefined variables. The package rules
    # define the final source/patch dependencies; Kconfig's input is optional.
    require(all(name in values for name in ("BUSYBOX_DIR", *FINAL_DEPENDENCIES)),
            "missing required BusyBox printvars record")
    dependencies = {name: {"expansion": "", "printed": name in values}
                    for name in (*FINAL_DEPENDENCIES, KCONFIG_DEPENDENCIES)}
    return {"directory": BUSYBOX_DIR, "dependencies": dependencies, "infrastructure": infrastructure}


def admission(work):
    archive = work / "dl/busybox" / BUSYBOX_ARCHIVE
    info = regular(archive, MAX_SOURCE)
    for directory, expected in ((archive.parent.parent, {"busybox"}), (archive.parent, {BUSYBOX_ARCHIVE})):
        require({item.name for item in directory.iterdir() if not item.name.startswith(".")} == expected,
                "unexpected config-only download cache contents")
    sha = digest(archive)
    metadata, pin = PINS[BUSYBOX_ARCHIVE]
    require(sha == pin, "BusyBox archive digest mismatch")
    admitted = work / "admitted"
    require(admitted.resolve() == admitted and {path.name for path in admitted.iterdir()} == {BUSYBOX_ARCHIVE},
            "expected only the BusyBox admission record")
    record = json.loads(read(admitted / BUSYBOX_ARCHIVE, 4096))
    require(isinstance(record, dict) and isinstance(record.get("hashMetadata"), dict)
            and metadata in record["hashMetadata"] and set(record["hashMetadata"]) == {metadata},
            "unexpected BusyBox admission metadata")
    root = work / RELEASE.removesuffix(".tar.xz")
    release_files(work, [metadata])
    hashes, metadata_digests = source_hashes(BUSYBOX_ARCHIVE, [root / metadata], root)
    url = SOURCE_URLS[BUSYBOX_ARCHIVE]
    require(read(work / "fetched" / sha, 1024).decode("ascii") == url, "missing matching BusyBox HTTPS receipt")
    require(record == {"name": BUSYBOX_ARCHIVE, "size": info.st_size, "sha256": sha,
                       "url": url, "releaseHashes": hashes, "hashMetadata": metadata_digests},
            "BusyBox admission record differs from actual pinned archive")
    require(all(digest(archive, algorithm) == value for algorithm, value in hashes.items() if algorithm != "sha256"),
            "BusyBox archive differs from authenticated metadata")
    return record


def patches(work):
    tree = work / BUSYBOX_DIR
    regular(tree / ".stamp_patched", 4096, empty=True)
    root = work / RELEASE.removesuffix(".tar.xz")
    log = read(tree / ".applied_patches_list", 32 * 1024).decode("ascii").splitlines()
    ordered = []
    require(0 < len(log) <= 128, "missing or oversized applied patch sequence")
    for name in log:
        path = Path(name)
        if path.is_absolute():
            require(path.is_relative_to(root), "patch application recorded outside the authenticated release")
            path = path.relative_to(root)
        relative = path.as_posix()
        require(re.fullmatch(r"package/busybox/(?:[A-Za-z0-9_+.-]+/)*[A-Za-z0-9_+.-]+", relative)
                and ".." not in path.parts and relative not in ordered, "unexpected applied BusyBox patch path")
        ordered.append(relative)
    files = release_files(work, ordered)
    return [{"path": name, "bytes": len(files[name]), "sha256": sha256(files[name])} for name in ordered]


def build_effects(work):
    output = work / "output"
    tree = work / BUSYBOX_DIR
    for path in (output, output / "build", tree):
        require(path.resolve() == path and path.is_dir(), "expected a private Buildroot directory")
    allowed_build_dirs = {"buildroot-config", tree.name}
    require(all(not path.is_symlink() and (not path.is_dir() or path.name in allowed_build_dirs)
                for path in (output / "build").iterdir()), "unexpected package or host build directory")
    allowed_stamps = {".stamp_downloaded", ".stamp_extracted", ".stamp_patched", *STAMPS}
    require(all(path.parent == tree and path.name in allowed_stamps
                for path in (output / "build").rglob(".stamp_*")), "unexpected Buildroot package stamp")
    forbidden = ("busybox", "busybox_unstripped", "busybox_unstripped.map", "busybox_unstripped.out",
                 "busybox_unstripped.o",
                 "busybox.links", "libbusybox.so", "_install")
    require(all(not (tree / name).exists() and not (tree / name).is_symlink() for name in forbidden),
            "unexpected BusyBox target binary or install output")
    for name in ("images", "staging", "target", "host"):
        directory = output / name
        require(not directory.is_symlink() and (not directory.exists() or directory.is_dir()),
                "unexpected Buildroot output path")
        for item in directory.rglob("*"):
            if item == output / "target/THIS_IS_NOT_YOUR_ROOT_FILESYSTEM":
                paths = ["support/misc/target-dir-warning.txt"]
                require(read(item, 4096) == release_files(work, paths)[paths[0]], "unexpected target file")
            else:
                require(not item.is_symlink() and item.is_dir(), "unexpected guest or host install output")
    require(not (work / "publish").exists() and not (work / "publish").is_symlink(),
            "unexpected guest candidate staging")


def fresh(work):
    build_effects(work)
    require(all(not (work / BUSYBOX_DIR / name).exists() and not (work / BUSYBOX_DIR / name).is_symlink()
                for name in STAMPS), "Kconfig stamp existed before the guarded target ran")


def fixed(work):
    build_effects(work)
    result = {}
    for name in STAMPS:
        path = work / BUSYBOX_DIR / name
        result[name] = regular(path, 4096, empty=True).st_size
    read(work / BUSYBOX_DIR / ".config", CONFIG_LIMIT)
    return result


def captured(work):
    evidence = work / "witness"
    require(evidence.resolve() == evidence and {path.name for path in evidence.iterdir()} == WITNESS_FILES.keys(),
            "missing or unexpected configuration evidence files")
    files = {}
    records = {}
    for name, limit in WITNESS_FILES.items():
        path = evidence / name
        require(not regular(path, limit).st_mode & 0o111, f"executable configuration evidence {name}")
        data = path.read_bytes()
        require(re.fullmatch(rb"[\x09\x0a\x20-\x7e]+", data), f"non-text configuration evidence {name}")
        files[name] = data
        records[name] = {"bytes": len(data), "sha256": sha256(data)}
    expected = sorted(f"{item['sha256']} {name}" for name, item in records.items())
    require(sorted(read(work / "witness-digests", 4096).decode("ascii").splitlines()) == expected,
            "configuration evidence differs from captured producer bytes")
    return files, records


def stages(work, staging):
    entries = []
    for line in read(work / "stages", 32 * 1024).decode("ascii").splitlines():
        phase, *argv, status = line.split("\0")
        require(argv and status == "0", "missing successful stage invocation")
        entries.append({"stage": phase, "argv": [
            argument.replace(str(work), "$WORK").replace(str(Path(__file__).resolve().parent), "$RECIPE")
            for argument in argv
        ], "exit": 0})
    require(tuple(entry["stage"] for entry in entries) == PHASES, "incomplete configuration stage sequence")
    guarded_make = ["make", "O=$WORK/output", "BR2_DL_DIR=$WORK/dl", "BR2_WGET=$WORK/wget"]
    variables = " ".join(("BUSYBOX_DIR", *FINAL_DEPENDENCIES, KCONFIG_DEPENDENCIES))
    require(entries[PHASES.index("resolve BusyBox Kconfig target")]["argv"]
            == ["record_busybox_vars", "$WORK/busybox-vars", *guarded_make, "-s", f"VARS={variables}", "printvars"],
            "unexpected BusyBox dependency query")
    require(entries[PHASES.index("apply BusyBox Kconfig fixups")]["argv"]
            == [*guarded_make, f"$WORK/{BUSYBOX_DIR}/{STAMPS[1]}"],
            "unexpected Kconfig stamp invocation")
    entries.append({"stage": "validate and publish configuration evidence", "argv": [
        "python3", "$RECIPE/config-evidence.py", "publish", "$WORK", "$STAGING", "$DESTINATION",
        "$REVIEWED_COMMIT", "$REVIEWED_TREE", "$RUN_ID", "$RUN_ATTEMPT", "$IMAGE", "$IMAGE_VERSION",
    ], "exit": 0})
    require(staging.is_dir() and staging.resolve() == staging and not any(staging.iterdir()),
            "expected empty private evidence staging directory")
    return entries


def publish(work, staging, destination, commit, tree, run, attempt, image, version):
    require(all(re.fullmatch(r"[0-9a-f]{40}", value) for value in (commit, tree))
            and re.fullmatch(r"[1-9][0-9]{0,19}", run) and attempt == "1" and image == "ubuntu24"
            and re.fullmatch(r"[0-9][0-9.]{1,31}", version), "invalid config-only run identity")
    require(staging.parent == destination.parent and not destination.exists() and not destination.is_symlink(),
            "expected a new atomic evidence destination")
    stages_run = stages(work, staging)
    files, records = captured(work)
    configs = {stage: files[f"{stage}.config"].decode("ascii") for stage in CONFIGS}
    seed = read(BUSYBOX_SEED, CONFIG_LIMIT).decode("ascii")
    require(configs["overlay"] == overlay_busybox(configs["baseline"], seed), "unexpected seed overlay")
    require(files["resolved.config"] == read(work / RELEASE.removesuffix(".tar.xz") / "busybox.config", CONFIG_LIMIT),
            "Buildroot config input differs from the witnessed resolution")
    check_busybox_transition(configs["overlay"], configs["resolved"])
    check_busybox_resolution(configs["resolved"], configs["post-fixup"])
    check_busybox_transition(configs["post-fixup"],
                             read(work / BUSYBOX_DIR / ".config", CONFIG_LIMIT).decode("ascii"))
    names = APPLET_TABLE.decode("ascii").strip("\0").split("\0")
    for stage in ("resolved", "post-fixup"):
        check_applet_table(files[f"{stage}-applet_tables.h"].decode("ascii"))
        count = files[f"{stage}-NUM_APPLETS.h"].decode("ascii")
        definitions = re.findall(r"^[ \t]*#[ \t]*define[ \t]+NUM_APPLETS\b(.*)$", count, re.MULTILINE)
        require(len(definitions) == 1 and definitions[0].strip() == "4",
                "unexpected generated BusyBox applet count")
    symbols = busybox_values(seed).keys() | {"CONFIG_USE_BB_CRYPT_SHA"}
    values = {}
    for stage, config in configs.items():
        parsed = busybox_values(config)
        values[stage] = {key: parsed.get(key) for key in sorted(symbols)}
    applied_patches = patches(work)
    require(applied_patches == json.loads(read(work / "witness-patches", 32 * 1024)),
            "applied patch sequence changed after admission")
    manifest = {
        "schema": 1, "status": "config-only-witness-complete",
        "commit": commit, "tree": tree, "runId": run, "attempt": 1,
        "runner": {"image": image, "imageVersion": version, "architecture": "x86_64"},
        "buildroot": {"archive": RELEASE, "archiveSha256": RELEASE_SHA, "commit": RELEASE_COMMIT,
                      "signedMessageSha256": SIGN_SHA, "publicKeySha256": KEY_SHA, "signer": SIGNER,
                      "signatureHash": "SHA512", "signatureVerified": True},
        "busyboxAdmission": admission(work), "appliedPatches": applied_patches, "target": target(work),
        "stamps": fixed(work), "guestBuildEffectsAbsent": True, "stages": stages_run,
        "configValues": values, "applets": {"resolved": names, "post-fixup": names}, "files": records,
    }
    encoded = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("ascii")
    require(len(encoded) <= 128 * 1024, "oversized configuration witness manifest")
    for name, data in {**files, "config-witness.json": encoded}.items():
        with (staging / name).open("xb") as output:
            output.write(data)
    staging.rename(destination)


def main(action, work, *args):
    operations = {"target": target, "admission": admission, "patches": patches, "fresh": fresh, "fixed": fixed}
    work = Path(work)
    require(work.is_absolute() and work.resolve() == work, "expected private recipe scratch")
    if action == "publish":
        staging, destination, *identity = args
        publish(work, Path(staging), Path(destination), *identity)
    else:
        require(action in operations and not args, "unexpected configuration evidence operation")
        result = operations[action](work)
        if action == "patches":
            with (work / "witness-patches").open("x", encoding="ascii") as output:
                json.dump(result, output)


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError, tarfile.TarError) as error:
        sys.exit(f"configuration evidence refused: {error}")
