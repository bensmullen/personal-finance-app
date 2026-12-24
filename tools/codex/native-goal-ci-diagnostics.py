"""Decode one exact unit diagnostic ZIP in memory. No extraction or network."""

import hashlib
import io
import json
import re
import stat
import struct
import zipfile
import zlib


MIB = 1024 * 1024
MAX_ZIP = 16 * MIB
MAX_INFLATED = 24 * MIB
MEMBERS = {
    "report.json": 8 * MIB,
    "execution.json": 16 * 1024,
    "assignment.json": 4 * MIB,
    "selected.json": MIB,
    "progress.jsonl": 2 * MIB,
    # The hosted producer uploads its whole diagnostics directory. These
    # known auxiliary files are checked structurally and never decompressed.
    "runner.log": 8 * MIB,
    "durations.json": 2 * MIB,
}
REQUIRED = {"report.json", "execution.json", "assignment.json", "selected.json"}
HOSTED_ROOT = "/home/runner/work/personal-finance-app/personal-finance-app/"
MAX_FAILURE_BYTES = 16 * 1024


def require(condition, code):
    if not condition:
        raise ValueError(code)


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "CI_UNIT_JSON_DUPLICATE_KEY")
    return result


def read_documents(raw):
    # The trusted uploader emits a small, single-disk ZIP without a comment.
    # Bound the directory before ZipFile creates an object for every entry.
    require(len(raw) >= 22, "CI_UNIT_ZIP_TRUNCATED")
    signature, disk, directory_disk, count, total, length, offset, comment = struct.unpack("<4s4H2LH", raw[-22:])
    require(signature == b"PK\x05\x06" and disk == directory_disk == comment == 0 and
            count == total <= len(MEMBERS) and offset + length == len(raw) - 22,
            "CI_UNIT_ZIP_DIRECTORY_UNVERIFIED")
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        infos = archive.infolist()
        names = {item.filename for item in infos}
        require(len(names) == len(infos) == count and REQUIRED <= names <= MEMBERS.keys(),
                "CI_UNIT_ZIP_MEMBERS_UNVERIFIED")
        for item in infos:
            mode = stat.S_IFMT(item.external_attr >> 16)
            require(item.orig_filename == item.filename and mode in {0, stat.S_IFREG} and
                    not item.external_attr & 0x10 and not item.flag_bits & 1 and
                    item.compress_type in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED} and
                    0 <= item.file_size <= MEMBERS[item.filename], "CI_UNIT_ZIP_MEMBER_UNSAFE")
        require(sum(item.file_size for item in infos) <= MAX_INFLATED, "CI_UNIT_ZIP_INFLATED_LIMIT")
        documents = {}
        for name in sorted(REQUIRED):
            info = archive.getinfo(name)
            with archive.open(info) as member:
                data = member.read(info.file_size + 1)
            require(len(data) == info.file_size, "CI_UNIT_ZIP_TRUNCATED")
            documents[name] = json.loads(data.decode("utf8"), object_pairs_hook=unique_object)
        return documents


def ids(rows):
    require(isinstance(rows, list) and 0 < len(rows) <= 10000, "CI_UNIT_ASSIGNMENT_UNVERIFIED")
    result = []
    for row in rows:
        path = row["id"]
        require(set(row) == {"id"} and isinstance(path, str) and len(path) <= 512 and
                re.fullmatch(r"[A-Za-z0-9_./ -]+", path) and
                all(part not in {"", ".", ".."} for part in path.split("/")),
                "CI_UNIT_ASSIGNMENT_UNVERIFIED")
        result.append(path)
    require(len(result) == len(set(result)), "CI_UNIT_ASSIGNMENT_UNVERIFIED")
    return result


def assertion_details(report, selected):
    require(report["success"] is False and type(report["numFailedTests"]) is int and
            0 < report["numFailedTests"] <= 80 and
            all(type(report.get(key, 0)) is int and report.get(key, 0) == 0
                for key in ("numRuntimeErrorTestSuites", "numUnhandledErrors")),
            "CI_UNIT_ASSERTION_EVIDENCE_MISSING")
    seen = set()
    failures = []
    total = 0
    for file in report["testResults"]:
        name = file["name"]
        require(isinstance(name, str) and name.startswith(HOSTED_ROOT), "CI_UNIT_REPORT_SOURCE_UNVERIFIED")
        path = name[len(HOSTED_ROOT):]
        require(path in selected and path not in seen, "CI_UNIT_REPORT_ASSIGNMENT_MISMATCH")
        seen.add(path)
        assertions = file["assertionResults"]
        require(isinstance(assertions, list) and assertions, "CI_UNIT_ASSERTIONS_INCOMPLETE")
        total += len(assertions)
        failed = False
        for assertion in assertions:
            status = assertion["status"]
            require(status in {"passed", "failed", "pending", "skipped", "todo"}, "CI_UNIT_ASSERTION_STATUS_UNKNOWN")
            if status == "failed":
                failed = True
                title, messages = assertion["fullName"], assertion["failureMessages"]
                require(isinstance(title, str) and 0 < len(title) <= 512 and
                        isinstance(messages, list) and 0 < len(messages) <= 8 and
                        all(isinstance(message, str) and message.strip() and len(message) <= 8192
                            for message in messages), "CI_UNIT_ASSERTIONS_INCOMPLETE")
                failures.append([path, title, messages])
        require(file["status"] == ("failed" if failed else "passed"), "CI_UNIT_FILE_STATUS_MISMATCH")
    require(seen == set(selected) and type(report["numTotalTests"]) is int and
            total == report["numTotalTests"] and len(failures) == report["numFailedTests"],
            "CI_UNIT_ASSERTIONS_INCOMPLETE")
    require(len(json.dumps(failures).encode()) <= MAX_FAILURE_BYTES, "CI_UNIT_ASSERTIONS_OVERSIZED")
    return sorted(failures)


def inspect_unit_zip(raw, artifact, integration, run, shard):
    require(0 < len(raw) == artifact["size"] <= MAX_ZIP and
            "sha256:" + hashlib.sha256(raw).hexdigest() == artifact["digest"], "CI_UNIT_ZIP_DIGEST_MISMATCH")
    try:
        documents = read_documents(raw)
        execution = documents["execution.json"]
        require(type(execution["schema"]) is int and execution["schema"] == 1 and execution["kind"] == "unit" and
                execution["sha"] == integration and execution["runId"] == str(run) and
                execution["runAttempt"] == "1" and execution["shard"] == {"index": shard, "count": 6} and
                all(type(execution["shard"][key]) is int for key in ("index", "count")) and
                execution["status"] == "failed" and type(execution["exit"]) is int and execution["exit"] == 1 and
                execution["signal"] is None and execution["context"] is None and execution["reportValid"] is False,
                "CI_UNIT_EXECUTION_UNVERIFIED")
        proof = documents["assignment.json"]
        require(type(proof["schema"]) is int and proof["schema"] == 1 and proof["kind"] == "unit" and
                proof["sha"] == integration and type(proof["count"]) is int and proof["count"] == 6 and
                isinstance(proof["shards"], list) and len(proof["shards"]) == 6, "CI_UNIT_ASSIGNMENT_UNVERIFIED")
        inventory = ids(proof["inventory"])
        shards = [ids(rows) for rows in proof["shards"]]
        require(sorted(path for paths in shards for path in paths) == sorted(inventory),
                "CI_UNIT_ASSIGNMENT_UNVERIFIED")
        selected = shards[shard - 1]
        require(documents["selected.json"] == selected, "CI_UNIT_SELECTED_SHARD_CHANGED")
        failures = assertion_details(documents["report.json"], selected)
        # Stack locations can move after an unrelated repair. Keep the file,
        # case and assertion text in the recurrence signature.
        stable = [[path, title, [re.sub(r"(?m)^\s+at [^\n]+$", "", message).replace(HOSTED_ROOT, "").strip()
                                 for message in messages]] for path, title, messages in failures]
        return digest([inventory, shards]), digest(sorted(stable)), failures
    except (zipfile.BadZipFile, zlib.error, OSError, EOFError, RuntimeError, KeyError, TypeError, IndexError) as error:
        raise ValueError("CI_UNIT_DIAGNOSTICS_MALFORMED") from error
