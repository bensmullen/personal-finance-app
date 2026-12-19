#!/usr/bin/env python3
"""Trusted-host mutation policy for the offline fixture and native pilot.

The host owns policy, provider credentials, transport and deadline. Native
admission requires a separate protected, independently signed record.
"""

import hashlib
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import unicodedata
from pathlib import Path


LIMIT = 256 * 1024
IDENTITY = re.compile(r"[A-Za-z0-9_.-]{1,128}")
RESOURCE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}")
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[a-f0-9]{64}")
CALL_LIMIT = 32
REVIEWER_TRUST_ROOT = Path('/private/etc/pfm-goal-framework/reviewer.pem')
DELEGATED_HOST_FILES = {"tools/codex/goal-framework/" + name for name in {
    "local-pilot.mjs", "supervised-pilot.mjs", "adapters/local-pilot-host.mjs", "adapters/local-role-runner.py",
    "adapters/codex-app-server.mjs", "adapters/codex-exec.mjs", "authorization.mjs", "contracts.mjs", "resources.mjs",
    "review-dispatch.mjs", "review-intake.mjs", "review-evidence.mjs", "scope-coordinator.mjs", "snapshot-builder.mjs",
    "scheduler.mjs", "decision-routing.mjs", "workspace.mjs", "manual-kickoff.py", "mutation-mediator.py",
    "cli-entrypoint.mjs", "context.mjs", "events.mjs", "orchestrator.mjs", "schemas/v1.mjs", "scope-discovery.mjs",
}} | {
    "tools/ci/goal-framework-evidence.mjs", "tools/ci/test-shard-config.mjs",
    "tools/ci/plan-test-shards.mjs", "tools/ci/collect-test-durations.mjs",
    ".codex/hooks/pfm-policy.py", ".codex/hooks/pfm-hook-entry.py", ".codex/config.toml", "tools/codex/bootstrap-pr.sh",
}
OPERATION_KEYS = {
    "patch": {"patch"}, "stage": {"paths"}, "commit": {"message"},
    "push": set(), "create_draft_pr": {"title", "body"}, "finish": set(),
}


class Hold(ValueError):
    pass


def require(condition, reason="MEDIATOR_REFUSED"):
    if not condition:
        raise Hold(reason)


def keys(value, fields):
    return isinstance(value, dict) and value.keys() == fields


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def pairs(entries):
    result = dict(entries)
    require(len(result) == len(entries), "MEDIATOR_INVALID_INPUT")
    return result


def read_record(raw):
    require(len(raw) <= LIMIT, "MEDIATOR_INPUT_LIMIT")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs)


def regular(path, limit=LIMIT):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit)
        data = handle.read(limit + 1)
        require(len(data) == info.st_size)
        return data


def external_path(raw, root):
    path = Path(raw)
    require(path.is_absolute() and path.resolve() == path and path != root and root not in path.parents)
    return path


def trusted_reviewer_key(raw, expected):
    # The task config may pin the independently provisioned key's digest but
    # cannot select a different signer or modify the trust root.
    require(Path(raw) == REVIEWER_TRUST_ROOT and REVIEWER_TRUST_ROOT.resolve() == REVIEWER_TRUST_ROOT,
            "MEDIATOR_REVIEWER_TRUST_ROOT")
    for path in (REVIEWER_TRUST_ROOT, *REVIEWER_TRUST_ROOT.parents):
        info = path.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and not stat.S_ISLNK(info.st_mode),
                "MEDIATOR_REVIEWER_TRUST_ROOT")
    key = regular(REVIEWER_TRUST_ROOT, 4096)
    require(digest(key) == expected, "MEDIATOR_REVIEWER_TRUST_ROOT")
    return key


def verify_git_binary(path, expected, limit=32 * 1024 ** 2):
    checksum = hashlib.sha256()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit and
                info.st_mode & stat.S_IXUSR and not info.st_mode & 0o022 and info.st_uid in {0, os.getuid()},
                "MEDIATOR_GIT_UNVERIFIED")
        remaining = info.st_size
        while remaining:
            chunk = handle.read(min(65536, remaining))
            require(chunk, "MEDIATOR_GIT_UNVERIFIED")
            remaining -= len(chunk)
            checksum.update(chunk)
        after = path.stat()
        require((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns) ==
                (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) and
                checksum.hexdigest() == expected, "MEDIATOR_GIT_UNVERIFIED")


def load_policy(file, expected):
    # Execute exactly the checked bytes, without resolving an import or writing
    # bytecode inside either checkout.
    source = regular(file)
    require(digest(source) == expected, "MEDIATOR_POLICY_UNVERIFIED")
    spec = importlib.util.spec_from_file_location("pfm_trusted_policy", file)
    policy = importlib.util.module_from_spec(spec)
    exec(compile(source, str(file), "exec"), policy.__dict__)
    return policy


def wire_text(value, length, multiline=False):
    return (isinstance(value, str) and 0 < len(value.encode()) <= length and value.strip() and
            not value.startswith("-") and not re.search(r"[\x00-\x08\x0b-\x1f\x7f]", value) and
            (multiline or "\n" not in value))


def patch_plan(policy, root, state, patch):
    require(wire_text(patch, 64 * 1024, multiline=True))
    names = policy.patch_paths(patch)
    require(0 < len(names) <= 32 and len(set(names)) == len(names))
    for name in names:
        require(len(name.encode()) <= 512 and not name.startswith("./") and
                unicodedata.normalize("NFC", name) == name and
                policy.scoped_git_paths([name], root, state))
        # Require exact component spellings even on a case-folding checkout.
        current = root
        for part in Path(name).parts:
            if current.is_dir():
                folded = [item.name for item in current.iterdir()
                          if unicodedata.normalize("NFC", item.name).casefold() == part.casefold()]
                require(folded in ([], [part]))
            current = current / part
        ignored = policy.run_git(["check-ignore", "--no-index", "--", name], root)
        require(ignored.returncode == 1 and not ignored.stdout)
    require(len({name.casefold() for name in names}) == len(names))
    require(not any(other.startswith(name + "/") for name in names for other in names))

    rows = patch.strip().split("\n")[1:-1]
    plan = {}
    while rows:
        header = re.fullmatch(r"\*\*\* (Update File|Add File|Delete File): (.+)", rows.pop(0))
        require(header)
        kind, name = header.groups()
        file = root / name
        body = []
        while rows and not re.match(r"\*\*\* (?:Update File|Add File|Delete File): ", rows[0]):
            body.append(rows.pop(0))
        if kind == "Add File":
            require(not file.exists() and all(row.startswith("+") for row in body))
            plan[name] = ("\n".join(row[1:] for row in body) + ("\n" if body else "")).encode(), 0o644
            continue
        data = regular(file)
        mode = stat.S_IMODE(file.stat().st_mode)
        require(mode in {0o644, 0o755})
        if kind == "Delete File":
            require(not body)
            plan[name] = None, mode
            continue
        destination = name
        if body and body[0].startswith("*** Move to: "):
            destination = body.pop(0).removeprefix("*** Move to: ")
            require(not (root / destination).exists())
            plan[name] = None, mode
        require(body or destination != name, "MEDIATOR_NO_OP")
        changed = apply_hunks(data, body) if body else data
        require(changed != data or destination != name, "MEDIATOR_NO_OP")
        plan[destination] = changed, mode
    require(set(plan) == set(names))
    if state["DEPENDENCY_POLICY"] == "locked" and "package.json" in plan:
        after, _ = plan["package.json"]
        before = policy.commit_dependency_declarations(root, state["BASE_HEAD"])
        require((policy.dependency_declarations(after) if after is not None else None) == before)
    return plan


def apply_hunks(data, body):
    original = data.decode("utf-8").split("\n")
    rows = original[:-1] if original[-1] == "" else original
    output = []
    cursor = 0
    while body:
        header = body.pop(0)
        require(header == "@@" or header.startswith("@@ "))
        if header != "@@":
            require(header[3:] in rows[cursor:])
            anchor = rows.index(header[3:], cursor) + 1
            output.extend(rows[cursor:anchor])
            cursor = anchor
        before, after = [], []
        while body and body[0][:1] in {" ", "+", "-"}:
            row = body.pop(0)
            if row[0] != "+":
                before.append(row[1:])
            if row[0] != "-":
                after.append(row[1:])
        require(before or after)
        at_end = bool(body and body[0] == "*** End of File")
        if at_end:
            body.pop(0)
        matches_at = [pos for pos in range(cursor, len(rows) - len(before) + 1)
                      if rows[pos:pos + len(before)] == before and
                      (not at_end or pos + len(before) == len(rows))]
        if not before and not at_end:
            matches_at = [cursor]
        require(len(matches_at) == 1, "MEDIATOR_PATCH_CONTEXT_UNVERIFIED")
        at = matches_at[0]
        output.extend(rows[cursor:at])
        output.extend(after)
        cursor = at + len(before)
    output.extend(rows[cursor:])
    return ("\n".join(output) + ("\n" if output else "")).encode()


def apply_plan(policy, root, plan):
    for name, (data, mode) in plan.items():
        policy.admission_remaining()
        require(policy.direct_worktree_path(root, name))
        file = root / name
        if data is None:
            file.unlink()
        else:
            file.parent.mkdir(parents=True, exist_ok=True)
            flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CREAT
            with os.fdopen(os.open(file, flags, mode), "wb") as handle:
                info = os.fstat(handle.fileno())
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
                os.fchmod(handle.fileno(), mode)
                handle.truncate(0)
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())


def checked_git(policy, root, args):
    result = policy.run_git(args, root)
    require(result.returncode == 0, "MEDIATOR_GIT_UNVERIFIED")
    return result.stdout


def push_arguments(config):
    # The disposable file-origin fixture exercises the same per-command
    # configuration without invoking a credential helper or using a token.
    gh = config["gh"] if config["profile"] == "native-local" else "/usr/local/bin/gh"
    require(gh in {"/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh"}, "MEDIATOR_GH_UNVERIFIED")
    return ["-c", "credential.helper=", "-c",
            "credential.https://github.com.helper=!" + gh + " auth git-credential",
            "push", "-u", "origin", config["branch"]]


def no_persistent_credentials(policy, root):
    return not any(key.lower().startswith("credential.") for key in
                   checked_git(policy, root, ["config", "--no-includes", "--name-only", "--list"]).splitlines())


def snapshot(policy, root, state):
    config = checked_git(policy, root, ["config", "--null", "--list", "--no-includes"])
    _, index = policy.index_inventory(root)
    status = policy.worktree_status(root)
    require(status.returncode == 0 and len(status.stdout.encode()) <= LIMIT // 8)
    paths = policy.changed_paths(root, state["BASE_HEAD"])
    content = {}
    for name in sorted(paths):
        require(policy.scoped_git_paths([name], root, state, observed=True))
        file = root / name
        content[name] = [digest(regular(file, policy.GIT_STREAM_MAX_BYTES)),
                         stat.S_IMODE(file.stat().st_mode)] if file.exists() else None
    return {"head": policy.git_value(["rev-parse", "HEAD"], root), "index": index,
            "config": digest(config.encode()), "status": status.stdout,
            "content": digest(canonical(content))}


def write_state(policy, root, identity, state):
    policy.save_state(root, identity, state, durable=True)
    require(policy.acknowledge_receipt(root, identity, state), "MEDIATOR_RECEIPT_READBACK_UNVERIFIED")


def verify_delegated_scope(scope, values, paths):
    if scope is not None:
        require(values.get("DEPENDENCY_POLICY") == scope["dependencyPolicy"] and
                values.get("TASK_KIND") == scope["taskKind"] and paths == scope["paths"],
                "MEDIATOR_DELEGATION_SCOPE_CHANGED")


def preparation_inputs(policy, root, config, scope=None):
    pointer = root / ".codex/runtime/latest-task.json"
    owner = policy.prior_state(root, include_closed=True)
    if owner is None:
        require(config["prior"] is None and not pointer.exists() and not pointer.is_symlink() and
                not list(pointer.parent.glob("*.json")) and not list(pointer.parent.glob("*.tmp")),
                "MEDIATOR_RECEIPT_CONFLICT")
    else:
        require(not owner["ACTIVE"] and not owner.get("PREPARED") and
                owner.get("TARGET_BRANCH") == config["branch"] and owner.get("CLOSED_HEAD") == config["head"] and
                (owner.get("TASK_ISSUE") or {}).get("number") == config["issue"] and
                owner["TASK_ISSUE"]["sha256"] != config["issueDigest"] and
                read_record(regular(pointer))["sha256"] == config["prior"], "MEDIATOR_RECEIPT_CONFLICT")
    body, metadata = policy.read_task_issue(f"PFM_TASK_ISSUE: {config['issue']}")
    errors, values, paths = policy.validate_task(body)
    require(body.splitlines()[0] == "PFM_TASK_V3" and not errors and values["TARGET_BRANCH"] == config["branch"] and
            metadata["sha256"] == config["issueDigest"], "MEDIATOR_ISSUE_UNVERIFIED")
    verify_delegated_scope(scope, values, paths)
    return owner, body, metadata, values, paths


def preparation(policy, root, config, identity, transport, scope=None):
    require(not policy.state_path(root, identity).exists() and not policy.state_path(root, identity).is_symlink(),
            "MEDIATOR_RECEIPT_CONFLICT")
    owner, body, metadata, values, paths = preparation_inputs(policy, root, config, scope)
    require(owner is None or owner["SESSION_ID"] != identity["session_id"], "MEDIATOR_RECEIPT_CONFLICT")
    state = policy.task_receipt(body, {"issue": metadata}, values, paths, root, config["head"],
                                identity["session_id"], identity["turn_id"])
    state["MEDIATOR"] = {"transport": transport, "host": digest(canonical(config)), "calls": [],
                         "phase": "prepare", "pending": None}
    if config["profile"] == "native-local":
        state["MEDIATOR"]["nativeAdmission"] = config["admissionDigest"]
        state["MEDIATOR"]["repairCapability"] = (config.get("repairCapability") or {}).get("digest")
        state["MEDIATOR"]["refRepositoryId"] = config["repositoryId"]
        state["MEDIATOR"]["preflightRefs"] = config["preflightRefs"]
    if (owner or {}).get("STOP_DISPOSITION") == "published":
        previous = (owner.get("MEDIATOR") or {}).get("prContent")
        require(matches(DIGEST, previous), "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
        state["MEDIATOR"]["prContent"] = previous
        check_pr(policy, Path(config["draftReceipt"]), config, state)
    else:
        draft = Path(config["draftReceipt"])
        require(not draft.exists() and not draft.is_symlink(), "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
    error = policy.prepared_checkpoint_error(root, state, capture_index=True)
    require(not error, "MEDIATOR_CHECKPOINT_UNVERIFIED")
    if config["profile"] == "native-local":
        state["MEDIATOR"]["initialRefs"] = initial_ref_evidence(policy, root, config)
        state["MEDIATOR"]["remoteFeature"] = state["MEDIATOR"]["initialRefs"]["feature"]
    state["MEDIATOR"]["expected"] = snapshot(policy, root, state)
    require(not policy.prepared_local_error(root, state), "MEDIATOR_CHECKPOINT_UNVERIFIED")
    write_state(policy, root, identity, state)
    return {"status": "prepared", "authorization": state["AUTHORIZATION_ID"]}


def verify_repair_pointer(root, repair):
    if repair is not None:
        require(digest(regular(root / ".codex/runtime/latest-task.json", 2048)) == repair["prior"]["pointer"],
                "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")


def native_preflight(policy, root, config, enforcement, scope=None, repair=None):
    # Read the exact live issue and prior closed checkpoint without creating
    # a hypothetical thread, turn or task receipt. The actual prepare call
    # must repeat these checks once the real protocol identities exist.
    require(config["transport"] is None and config["roleChild"] is None, "MEDIATOR_CALL_IDENTITY")
    with policy.policy_lock(root) as acquired:
        require(acquired, "MEDIATOR_LOCK_BUSY")
        native_process_check(config, enforcement, "preflight", policy.admission_remaining())
        verify_repair_pointer(root, repair)
        owner, _, _, _, _ = preparation_inputs(policy, root, config, scope)
        state = {"TARGET_BRANCH": config["branch"], "BASE_HEAD": config["head"]}
        require(not policy.prepared_checkpoint_error(root, state), "MEDIATOR_CHECKPOINT_UNVERIFIED")
        refs = initial_ref_evidence(policy, root, config)
        if (owner or {}).get("STOP_DISPOSITION") == "published":
            check_pr(policy, Path(config["draftReceipt"]), config, owner)
        else:
            require(not Path(config["draftReceipt"]).exists(), "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
    return {"status": "preflight-verified", "admission": config["admissionDigest"], "head": config["head"], "refs": refs}


def check_pr(policy, file, config, state):
    record = read_record(private_file(str(file), Path(config["root"])) if config["profile"] == "native-local" else regular(file))
    if config["profile"] == "native-local":
        require(keys(record, {"number", "repository", "base", "head", "draft", "content"}) and
                type(record["number"]) is int and record["number"] > 0 and record == {
                    "number": record["number"], "repository": policy.APPROVED_REPOSITORY, "base": "main",
                    "head": config["branch"], "draft": True, "content": state["MEDIATOR"]["prContent"]},
                "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
        pull = github(policy, config, "/pulls/" + str(record["number"]))
        head = policy.git_value(["rev-parse", "HEAD"], Path(config["root"]))
        verify_pull(policy, config, pull, record["number"], head)
        return record
    require(keys(record, {"number", "repository", "base", "head", "draft", "content"}) and
            type(record["number"]) is int and record["draft"] is True and
            record == {"number": config.get("draftNumber", 1), "repository": policy.APPROVED_REPOSITORY, "base": "main",
                       "head": config["branch"], "draft": True, "content": state["MEDIATOR"]["prContent"]},
            "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
    return record


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def private_file(raw, root, limit=LIMIT):
    file = external_path(raw, root)
    info = file.stat()
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077 and
            file.parent.stat().st_uid == os.getuid() and not file.parent.stat().st_mode & 0o077,
            "MEDIATOR_HOST_FILE_UNVERIFIED")
    require(all(parent.stat().st_uid in {0, os.getuid()} and not parent.stat().st_mode & 0o022
                for parent in file.parents), "MEDIATOR_HOST_FILE_UNVERIFIED")
    return regular(file, limit)


def credential(config, name):
    raw = private_file(config[name], Path(config["root"]), 1024).decode("ascii")
    require(re.fullmatch(r"[\x21-\x7e]{1,1024}", raw), "MEDIATOR_CREDENTIAL_UNVERIFIED")
    return raw


def github(policy, config, route, data=None, allow_absent=False):
    # Only fixed repository operations and the two exact ref reads are
    # exposed here. No endpoint, credential, or header originates in a model.
    feature_route = "/git/ref/heads/" + urllib.parse.quote(config["branch"], safe="/")
    require(not allow_absent or data is None and route == feature_route,
            "MEDIATOR_PROVIDER_ROUTE_REFUSED")
    require((data is None and (re.fullmatch(r"/pulls/[1-9][0-9]*", route) or
                              re.fullmatch(r"/actions/runs/[1-9][0-9]*/attempts/1", route) or
                              route in {"", "/git/ref/heads/main", feature_route})) or
            (data is not None and route == "/pulls"), "MEDIATOR_PROVIDER_ROUTE_REFUSED")
    token = credential(config, "observerCredential" if data is None else "publicationCredential")
    request = urllib.request.Request("https://api.github.com/repos/" + policy.APPROVED_REPOSITORY + route,
                                     data=canonical(data) if data is not None else None,
                                     method="POST" if data is not None else "GET", headers={
                                         "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
                                         "Content-Type": "application/json", "User-Agent": "pfm-goal-framework",
                                         "X-GitHub-Api-Version": "2022-11-28"})
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with opener.open(request, timeout=min(8, policy.admission_remaining())) as response:
            require(response.geturl() == request.full_url and
                    response.status == (201 if data is not None else 200), "MEDIATOR_PROVIDER_ACK_UNKNOWN")
            raw = response.read(LIMIT + 1)
        policy.admission_remaining()
        record = read_record(raw)
        require(isinstance(record, dict), "MEDIATOR_PROVIDER_ACK_UNKNOWN")
        return record
    except urllib.error.HTTPError as error:
        with error:
            if allow_absent and error.code == 404 and error.geturl() == request.full_url:
                require(len(error.read(LIMIT + 1)) <= LIMIT, "MEDIATOR_INPUT_LIMIT")
                policy.admission_remaining()
                return None
        raise Hold("MEDIATOR_PROVIDER_ACK_UNKNOWN")
    except (OSError, ValueError, urllib.error.URLError):
        raise Hold("MEDIATOR_PROVIDER_ACK_UNKNOWN")


def authenticated_ref_evidence(policy, root, config, expected_features):
    """Cross-check a fresh observer snapshot against unchanged Git policy.

    Call inside the writer lock. The caller supplies the permitted *remote*
    checkpoint (the local commit ahead of a push is not yet remote evidence).
    """
    feature = "refs/heads/" + config["branch"]
    main = "refs/heads/main"
    api = "https://api.github.com/repos/" + policy.APPROVED_REPOSITORY
    before = policy.prepared_remote_refs(root, config["branch"])
    require(isinstance(before, dict) and set(before) <= {main, feature} and
            before.get(main) == config["base"] and before.get(feature) in expected_features,
            "MEDIATOR_REMOTE_REF_UNVERIFIED")
    repository = github(policy, config, "")
    require(isinstance(repository, dict) and repository.get("id") == config["repositoryId"] and
            type(repository["id"]) is int and repository.get("full_name") == policy.APPROVED_REPOSITORY and
            repository.get("url") == api, "MEDIATOR_REMOTE_REF_UNVERIFIED")
    for ref in (main, feature):
        escaped = urllib.parse.quote(ref[len("refs/"):], safe="/")
        expected = before.get(ref)
        record = github(policy, config, "/git/ref/" + escaped, allow_absent=expected is None)
        if expected is None:
            require(record is None, "MEDIATOR_REMOTE_REF_UNVERIFIED")
            continue
        require(isinstance(record, dict) and record.get("ref") == ref and
                record.get("url") == api + "/git/refs/" + escaped and
                isinstance(record.get("object"), dict) and record["object"].get("type") == "commit" and
                record["object"].get("sha") == expected and matches(SHA, expected) and
                record["object"].get("url") == api + "/git/commits/" + expected,
                "MEDIATOR_REMOTE_REF_UNVERIFIED")
    require(policy.prepared_remote_refs(root, config["branch"]) == before, "MEDIATOR_REMOTE_REF_UNVERIFIED")
    policy.admission_remaining()
    return {"main": before[main], "feature": before.get(feature), "observedAt": time.time_ns() // 1_000_000}


def initial_ref_evidence(policy, root, config):
    permitted = {config["head"]}
    if config["prior"] is None and config["head"] == config["base"]:
        permitted.add(None)
    if "preflightRefs" in config:
        proof = config["preflightRefs"]
        require(keys(proof, {"main", "feature", "observedAt"}) and proof["main"] == config["base"] and
                proof["feature"] in permitted and type(proof["observedAt"]) is int and
                0 < proof["observedAt"] <= time.time_ns() // 1_000_000,
                "MEDIATOR_REMOTE_REF_UNVERIFIED")
        permitted = {proof["feature"]}
    return authenticated_ref_evidence(policy, root, config, permitted)


def verify_pull(policy, config, pull, number, head):
    require(type(number) is int and number > 0 and pull.get("number") == number and
            pull.get("state") == "open" and pull.get("draft") is True and
            pull.get("head", {}).get("ref") == config["branch"] and pull["head"].get("sha") == head and
            pull.get("base", {}).get("ref") == "main" and pull["base"].get("sha") == config["base"] and
            all(pull[side].get("repo", {}).get("full_name") == policy.APPROVED_REPOSITORY and
                pull[side]["repo"].get("id") == config["repositoryId"] for side in ("head", "base")),
            "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")


def publish_draft(policy, root, config, args, argument_digest):
    branch = config["branch"]
    if config["profile"] == "offline-fixture":
        number = config.get("draftNumber", 1)
    else:
        head = policy.git_value(["rev-parse", "HEAD"], root)
        pull = github(policy, config, "/pulls", {"head": branch, "base": "main", "draft": True,
                                                 "title": args["title"], "body": args["body"]})
        number = pull.get("number")
        verify_pull(policy, config, pull, number, head)
        require(pull.get("title") == args["title"] and pull.get("body") == args["body"],
                "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
        verify_pull(policy, config, github(policy, config, "/pulls/" + str(number)), number, head)
    return {"number": number, "repository": policy.APPROVED_REPOSITORY, "base": "main", "head": branch,
            "draft": True, "content": argument_digest}


def operation(policy, root, config, identity, state, request, enforcement=None):
    ledger = state["MEDIATOR"]
    name, args = request["tool"], request["arguments"]
    require(name in OPERATION_KEYS and keys(args, OPERATION_KEYS[name]), "MEDIATOR_OPERATION_INVALID")
    calls = ledger["calls"]
    call = request["callId"]
    rpc = request["rpcId"]
    require(matches(IDENTITY, call) and (matches(IDENTITY, rpc) or type(rpc) is int and abs(rpc) < 2 ** 53) and
            type(request["order"]) is int and request["order"] == len(calls) + 1 <= CALL_LIMIT and
            all(row["callId"] != call and row["rpcId"] != rpc for row in calls), "MEDIATOR_CALL_IDENTITY")
    argument_digest = digest(canonical({"tool": name, "arguments": args}))
    require(argument_digest == request["argumentDigest"], "MEDIATOR_CALL_IDENTITY")
    phase = ledger["phase"]
    permitted = {"prepare": {"patch"}, "patch": {"patch", "stage"}, "stage": {"commit"},
                 "commit": {"push"}, "push": {"create_draft_pr"}, "create_draft_pr": {"finish"}}
    require(name in permitted.get(phase, set()), "MEDIATOR_CALL_ORDER")
    branch = config["branch"]
    pr_file = Path(config["draftReceipt"])
    plan = None
    argv = None
    if name == "patch":
        plan = patch_plan(policy, root, state, args["patch"])
    elif name == "stage":
        paths = args["paths"]
        changes = policy.changed_paths(root, state["BASE_HEAD"])
        require(isinstance(paths, list) and 0 < len(paths) <= 64 and
                all(isinstance(path, str) and not path.startswith("./") for path in paths) and
                len(set(paths)) == len(paths) and set(paths) == set(changes) and
                policy.scoped_git_paths(paths, root, state))
        argv = ["--literal-pathspecs", "add", "--", *paths]
    elif name == "commit":
        message = args["message"]
        require(wire_text(message, 1024, multiline=True) and not message.lstrip().upper().startswith("WIP:") and
                "PFM-Checkpoint: true" not in message and
                bool(policy.git_paths(["diff", "--cached", "--name-only", "-z"], root)))
        argv = ["commit", "-m", message]
    elif name == "push":
        require(not policy.actionable_preflight_failure(root, state))
        require(policy.safe_push(f"git push -u origin {branch}", root, branch)[0])
        require(no_persistent_credentials(policy, root), "MEDIATOR_NATIVE_ORIGIN_UNVERIFIED")
        argv = push_arguments(config)
    elif name == "create_draft_pr":
        require(wire_text(args["title"], 256) and wire_text(args["body"], 8192, multiline=True))
        require(policy.safe_pr_create_args(["gh", "pr", "create", "--draft", "--repo", policy.APPROVED_REPOSITORY,
                                          "--base", "main", "--head", branch, "--title", args["title"],
                                          "--body", args["body"]], root, branch)[0])
        if "prContent" in ledger:
            check_pr(policy, pr_file, config, state)
        else:
            require(not pr_file.exists() and not pr_file.is_symlink(), "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
    else:
        check_pr(policy, pr_file, config, state)

    # All pre-effect checks and durable readback run inside the shared lock.
    if state["PREPARED"]:
        error = (policy.live_task_issue_error(state) or policy.prepared_checkpoint_error(root, state) or
                 policy.prepared_local_error(root, state))
    else:
        error = policy.routine_publication_error(root, identity, state, require_published=name in {"create_draft_pr", "finish"})
    require(not error and snapshot(policy, root, state) == ledger["expected"] and
            policy.current_grant(root, identity, state), "MEDIATOR_PRE_EFFECT_UNVERIFIED")
    if enforcement is not None:
        native_process_check(config, enforcement, "call", policy.admission_remaining())
    record = {"callId": call, "rpcId": rpc, "argumentDigest": argument_digest, "tool": name}
    if config["profile"] == "native-local":
        record["refsBefore"] = authenticated_ref_evidence(policy, root, config, {ledger["remoteFeature"]})
    ledger["pending"] = record
    if state["PREPARED"]:
        state.update(ACTIVE=True, PREPARED=False, ADMISSION_TOOL_USE_ID=call)
    write_state(policy, root, identity, state)
    policy.admission_remaining()
    require(snapshot(policy, root, state) == ledger["expected"] and policy.current_grant(root, identity, state),
            "MEDIATOR_PRE_EFFECT_UNVERIFIED")
    if enforcement is not None:
        native_process_check(config, enforcement, "call", policy.admission_remaining())
    if plan is not None:
        apply_plan(policy, root, plan)
    elif argv is not None:
        if name == "push" and config["profile"] == "native-local":
            # The existing shared policy keeps its observer credential. Only
            # this exact pre-admitted push gets the limited publication token.
            observer = os.environ["GH_TOKEN"]
            try:
                os.environ["GH_TOKEN"] = credential(config, "publicationCredential")
                checked_git(policy, root, argv)
            finally:
                os.environ["GH_TOKEN"] = observer
        else:
            checked_git(policy, root, argv)
    elif name == "create_draft_pr" and "prContent" not in ledger:
        ledger["prContent"] = argument_digest
        provider_record = publish_draft(policy, root, config, args, argument_digest)
        with os.fdopen(os.open(pr_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as handle:
            handle.write(canonical(provider_record))
            handle.flush()
            os.fsync(handle.fileno())
        check_pr(policy, pr_file, config, state)

    require(not policy.local_publication_error(root, state), "MEDIATOR_POST_EFFECT_UNVERIFIED")
    if name == "push":
        require(not policy.publication_tracking_error(root, state, exact=True), "MEDIATOR_REMOTE_UNVERIFIED")
    after = snapshot(policy, root, state)
    if config["profile"] == "native-local":
        expected_remote = after["head"] if name == "push" else ledger["remoteFeature"]
        record["refsAfter"] = authenticated_ref_evidence(policy, root, config, {expected_remote})
        require(not policy.live_task_issue_error(state), "MEDIATOR_POST_EFFECT_UNVERIFIED")
        ledger["remoteFeature"] = expected_remote
    before = ledger["expected"]
    allowed_changes = {"patch": {"status", "content"}, "stage": {"index", "status"},
                       "commit": {"head", "status"}, "push": {"config"}}
    require({key for key in after if after[key] != before[key]} <= allowed_changes.get(name, set()),
            "MEDIATOR_POST_EFFECT_UNVERIFIED")
    if name == "commit":
        require(policy.git_value(["rev-parse", "HEAD^"], root) == before["head"] and not after["status"],
                "MEDIATOR_COMMIT_UNVERIFIED")
    ledger.update(expected=after, phase=name, pending=None)
    calls.append(record)
    write_state(policy, root, identity, state)
    return {"status": "applied", "authorization": state["AUTHORIZATION_ID"], "callId": call}


def close(policy, root, config, identity, state, terminal):
    ledger = state["MEDIATOR"]
    require(snapshot(policy, root, state) == ledger["expected"], "MEDIATOR_CHECKPOINT_UNVERIFIED")
    if state["PREPARED"]:
        require(not policy.live_task_issue_error(state) and not policy.prepared_checkpoint_error(root, state),
                "MEDIATOR_CHECKPOINT_UNVERIFIED")
        disposition = "blocked"
    else:
        require(terminal == "completed" and ledger["phase"] == "finish" and
                ledger["calls"][0]["callId"] == state["ADMISSION_TOOL_USE_ID"] and
                not policy.completion_problems(root, state), "MEDIATOR_CHECKPOINT_UNVERIFIED")
        check_pr(policy, Path(config["draftReceipt"]), config, state)
        disposition = "published"
    require(policy.current_grant(root, identity, state) and
            snapshot(policy, root, state) == ledger["expected"], "MEDIATOR_CHECKPOINT_UNVERIFIED")
    if config["profile"] == "native-local":
        ledger["closedRefs"] = authenticated_ref_evidence(policy, root, config, {ledger["remoteFeature"]})
        require(not policy.live_task_issue_error(state), "MEDIATOR_CHECKPOINT_UNVERIFIED")
        if disposition == "published":
            verify_published_ref_history(ledger, config, ledger["expected"]["head"], config["head"], config["prior"] is None)
    state.update(CLOSED_HEAD=ledger["expected"]["head"], STOP_DISPOSITION=disposition, ACTIVE=False, PREPARED=False)
    write_state(policy, root, identity, state)
    return {"status": disposition, "authorization": state["AUTHORIZATION_ID"], "head": state["CLOSED_HEAD"]}


def dispatch(policy, root, config, request, enforcement=None, scope=None, repair=None):
    method = request["method"]
    fields = {"method", "sessionId", "threadId", "turnId"}
    additions = {"prepare": set(), "call": {"authorization", "rpcId", "callId", "order", "tool", "arguments", "argumentDigest"},
                 "close": {"authorization", "terminal"}}
    require(method in additions and keys(request, fields | additions[method]))
    transport = {key: request[key] for key in ("sessionId", "threadId", "turnId")}
    require(all(matches(IDENTITY, value) for value in transport.values()))
    identity = {"session_id": request["sessionId"], "turn_id": request["turnId"]}
    require(not policy.git_environment_error() and policy.repo_root(root) == root)
    with policy.policy_lock(root) as acquired:
        require(acquired, "MEDIATOR_LOCK_BUSY")
        if enforcement is not None:
            native_process_check(config, enforcement, method, policy.admission_remaining())
        if method == "prepare":
            verify_repair_pointer(root, repair)
            return preparation(policy, root, config, identity, transport, scope)
        state = policy.load_state(root, identity)
        ledger = (state or {}).get("MEDIATOR")
        require(ledger and ledger["transport"] == transport and ledger["host"] == digest(canonical(config)) and
                request["authorization"] == state["AUTHORIZATION_ID"] and policy.current_grant(root, identity, state),
                "MEDIATOR_RECEIPT_CONFLICT")
        verify_delegated_scope(scope, state, state["ALLOWED_PATHS"])
        require(ledger["pending"] is None, "MEDIATOR_EFFECT_UNCERTAIN")
        require(not policy.git_publication_config_error(root) and not policy.git_operation_error(root) and
                policy.current_branch(root) == config["branch"] and snapshot(policy, root, state) == ledger["expected"],
                "MEDIATOR_CHECKPOINT_UNVERIFIED")
        if method == "call":
            return operation(policy, root, config, identity, state, request, enforcement)
        require(request["terminal"] in {"completed", "interrupted", "failed"})
        return close(policy, root, config, identity, state, request["terminal"])


def main(host_file, milliseconds):
    require(0 < milliseconds <= 14000, "MEDIATOR_DEADLINE")
    deadline = time.monotonic() + milliseconds / 1000
    config = read_record(regular(Path(host_file)))
    config_fields = {"profile", "root", "git", "gitDigest", "policy", "policyDigest", "issue", "issueFile", "issueDigest",
                     "branch", "head", "prior", "remote", "draftReceipt"}
    composed = keys(config, config_fields | {"draftNumber", "canonicalOrigin", "fixtureAdmission", "fixtureSignature",
                                             "fixturePublicKey", "fixtureRepair"})
    require((keys(config, config_fields) or composed) and
            config["profile"] == "offline-fixture" and type(config["issue"]) is int and config["issue"] > 0 and
            all(matches(DIGEST, config[key]) for key in ("issueDigest", "policyDigest", "gitDigest")) and
            matches(SHA, config["head"]) and (config["prior"] is None or matches(DIGEST, config["prior"])) and
            (not composed or type(config["draftNumber"]) is int and config["draftNumber"] > 0 and config["canonicalOrigin"] is True))
    root = Path(config["root"])
    require(root.is_absolute() and root.resolve() == root and root.is_dir())
    host_path = external_path(host_file, root)
    git = external_path(config["git"], root)
    policy_file = external_path(config["policy"], root)
    issue_file = external_path(config["issueFile"], root)
    remote = external_path(config["remote"], root)
    draft = external_path(config["draftReceipt"], root)
    # Limit the fixture entry to one disposable directory holding the host,
    # linked target, source and bare origin. In particular the .git pointers
    # cannot attach a nominal fixture target to a real checkout.
    home = host_path.parent
    sandbox = home.parent
    source = sandbox / "source"
    admin = source / ".git"
    require(home == sandbox / "host" and root == sandbox / "target" and remote == sandbox / "remote.git" and
            sandbox.name.startswith("pfm-mediator-") and sandbox.stat().st_uid == os.getuid() and
            stat.S_IMODE(sandbox.stat().st_mode) == 0o700 and
            home == policy_file.parent == issue_file.parent == draft.parent and
            admin.resolve() == admin and admin.is_dir() and os.environ.get("HOME") == str(home),
            "MEDIATOR_OFFLINE_ROOT_UNVERIFIED")
    # A fixture can use only a local bare origin and no provider credentials.
    # No worker-controlled environment reaches Git or the policy.
    require(set(os.environ) <= {"PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "GIT_ALLOW_PROTOCOL", "GIT_CONFIG_NOSYSTEM",
                                "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT"},
            "MEDIATOR_HOST_ENVIRONMENT_UNVERIFIED")
    require(os.environ.get("GIT_ALLOW_PROTOCOL") == "file" and
            os.environ.get("GIT_CONFIG_NOSYSTEM") == "1" and os.environ.get("GIT_CONFIG_GLOBAL") == "/dev/null" and
            os.environ.get("GIT_TERMINAL_PROMPT") == "0" and remote.is_dir())
    verify_git_binary(git, config["gitDigest"])
    policy = load_policy(policy_file, config["policyDigest"])
    policy.ADMISSION_DEADLINE = deadline
    policy.HOST_GIT_EXECUTABLE = str(git)
    common = policy.git_value(["rev-parse", "--git-common-dir"], root)
    git_dir = policy.git_value(["rev-parse", "--git-dir"], root)
    origin = f"https://github.com/{policy.APPROVED_REPOSITORY}.git" if composed else str(remote)
    if composed:
        # The composed kickoff fixture preserves its canonical repository URL.
        # Its pinned Git executable must resolve network operations to this
        # exact disposable bare origin under the file-only protocol boundary.
        rewrite = f"url.{remote.as_uri()}.insteadOf={origin}"
        quoted = "'" + rewrite.replace("'", "'\\''") + "'"
        wrapper = ('#!/bin/sh\nfor arg in "$@"; do\n case "$arg" in\n'
                   f'  ls-remote|fetch|push|get-url) exec /usr/bin/git -c {quoted} "$@" ;;\n'
                   ' esac\ndone\nexec /usr/bin/git "$@"\n').encode()
        require(git == home / "git" and regular(git, 4096) == wrapper and
                policy.git_value(["remote", "get-url", "origin"], root) in {str(remote), remote.as_uri()},
                "MEDIATOR_OFFLINE_ORIGIN_UNVERIFIED")
    require(common and git_dir and (root / common).resolve() == admin and
            (root / git_dir).resolve().parent == admin / "worktrees" and
            not policy.git_publication_config_error(root) and
            policy.config_values(root, "remote.origin.url") == [origin] and
            not policy.config_values(root, "remote.origin.pushurl") and
            no_persistent_credentials(policy, root) and
            policy.git_value(["rev-parse", "--is-bare-repository"], remote) == "true" and
            not policy.git_publication_config_error(remote, inspection_only=True) and
            not (remote / "hooks").is_symlink() and
            all(file.name.endswith(".sample") for file in (remote / "hooks").iterdir()),
            "MEDIATOR_OFFLINE_ORIGIN_UNVERIFIED")
    os.environ["PFM_POLICY_TEST_ORIGIN"] = f"https://github.com/{policy.APPROVED_REPOSITORY}.git"
    os.environ["PFM_POLICY_TEST_ISSUE_BODY_FILE"] = str(issue_file)
    if composed:
        verify_composed_fixture_admission(config, root, home, policy, issue_file, deadline)
    return dispatch(policy, root, config, read_record(sys.stdin.buffer.read(LIMIT + 1)))


def verify_composed_fixture_admission(config, root, home, policy, issue_file, deadline):
    """Synthetic signing authority is deliberately confined to the disposable
    file-origin fixture. The native entry still requires its root-owned key.
    """
    def pinned(name, limit):
        pin = config[name]
        require(keys(pin, {"path", "digest"}) and matches(DIGEST, pin["digest"]), "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
        path = external_path(pin["path"], root)
        require(path.parent == home, "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
        require(path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o077 and
                home.stat().st_uid == os.getuid() and not home.stat().st_mode & 0o077,
                "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
        data = regular(path, limit)
        require(digest(data) == pin["digest"], "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
        return path, data

    _, original_bytes = pinned("fixtureAdmission", 16 * 1024)
    signature, _ = pinned("fixtureSignature", 4096)
    key, _ = pinned("fixturePublicKey", 4096)
    proof = subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-verify", str(key), "-signature", str(signature)],
                           input=original_bytes, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=max(0.001, min(2, deadline - time.monotonic())))
    require(proof.returncode == 0, "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
    original = read_record(original_bytes)
    require(keys(original, {"schema", "repository", "issue", "body", "branch", "base", "root", "paths", "taskKind", "dependencyPolicy", "maxRepairs"}) and
            original["schema"] == "GF_OFFLINE_COMPOSED_ADMISSION_V1" and original["repository"] == policy.APPROVED_REPOSITORY and
            original["issue"] == config["issue"] and original["branch"] == config["branch"] and original["root"] == str(root) and
            original["maxRepairs"] == 1 and matches(DIGEST, original["body"]) and matches(SHA, original["base"]),
            "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
    body = regular(issue_file, 256 * 1024)
    errors, values, paths = policy.validate_task(body.decode("utf-8"))
    require(not errors and digest(body) == config["issueDigest"] and paths == original["paths"] and
            values["TARGET_BRANCH"] == original["branch"] and values["TASK_KIND"] == original["taskKind"] and
            values["DEPENDENCY_POLICY"] == original["dependencyPolicy"], "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
    if config["prior"] is None:
        require(config["fixtureRepair"] is None and config["head"] == original["base"] and config["issueDigest"] == original["body"],
                "MEDIATOR_FIXTURE_ADMISSION_UNVERIFIED")
        return
    _, repair_bytes = pinned("fixtureRepair", 16 * 1024)
    repair = read_record(repair_bytes)
    require(keys(repair, {"schema", "original", "ordinal", "prior", "receiptPath", "head", "body", "review"}) and
            repair["schema"] == "GF_OFFLINE_COMPOSED_REPAIR_V1" and repair["original"] == config["fixtureAdmission"]["digest"] and
            repair["ordinal"] == 1 and repair["prior"] == config["prior"] and repair["head"] == config["head"] and
            repair["body"] == config["issueDigest"] and matches(DIGEST, repair["review"]) and
            re.fullmatch(r"[A-Za-z0-9_.-]+\.json", repair["receiptPath"]) and repair["receiptPath"] != "latest-task.json",
            "MEDIATOR_FIXTURE_REPAIR_UNVERIFIED")
    prior_bytes = regular(root / ".codex/runtime" / repair["receiptPath"], 512 * 1024)
    prior = read_record(prior_bytes)
    require(digest(prior_bytes) == config["prior"] and prior.get("ACTIVE") is False and prior.get("PREPARED") is False and
            prior.get("STOP_DISPOSITION") == "published" and prior.get("CLOSED_HEAD") == repair["head"] and
            prior.get("TASK_ISSUE", {}).get("sha256") == original["body"] and prior.get("TARGET_BRANCH") == original["branch"] and
            prior.get("MEDIATOR", {}).get("phase") == "finish" and prior["MEDIATOR"].get("pending") is None,
            "MEDIATOR_FIXTURE_REPAIR_UNVERIFIED")


def native_initial_delegation(admission, config, root):
    scope = admission["delegation"]
    require(keys(scope, {"inputDigest", "activationBinding", "controlRoot", "implementationUid", "reviewUid", "revision", "goal", "lineage", "paths",
                         "dependencyPolicy", "taskKind", "maxRepairs", "maxWorkerTurns", "hostFiles"}) and
            matches(DIGEST, scope["inputDigest"]) and matches(DIGEST, scope["activationBinding"]) and
            all(type(scope[name]) is int and scope[name] >= 501 and scope[name] != os.getuid() for name in ("implementationUid", "reviewUid")) and
            scope["implementationUid"] != scope["reviewUid"] and
            type(scope["revision"]) is int and scope["revision"] > 0 and
            type(scope["maxRepairs"]) is int and scope["maxRepairs"] == 1 and
            type(scope["maxWorkerTurns"]) is int and scope["maxWorkerTurns"] == 2 and
            isinstance(scope["paths"], list) and len(scope["paths"]) > 0 and
            all(isinstance(path, str) for path in scope["paths"]) and len(set(scope["paths"])) == len(scope["paths"]) and
            scope["dependencyPolicy"] in {"locked", "manifest_edit"} and scope["taskKind"] in {"framework", "product", "repair"},
            "MEDIATOR_DELEGATION_UNVERIFIED")
    require(keys(scope["hostFiles"], DELEGATED_HOST_FILES), "MEDIATOR_DELEGATION_HOST_UNVERIFIED")
    source = external_path(config["source"], root)
    for name, expected in scope["hostFiles"].items():
        path = external_path(str(source / name), root)
        require(matches(DIGEST, expected) and digest(regular(path, 512 * 1024)) == expected and
                all(parent.stat().st_uid in {0, os.getuid()} and not parent.stat().st_mode & 0o022 for parent in (path, *path.parents)),
                "MEDIATOR_DELEGATION_HOST_UNVERIFIED")
    entry_name = "tools/codex/goal-framework/mutation-mediator.py"
    require(Path(__file__).resolve() == source / entry_name and
            config["policy"] == str(source / ".codex/hooks/pfm-policy.py") and
            config["policyDigest"] == scope["hostFiles"][".codex/hooks/pfm-policy.py"],
            "MEDIATOR_DELEGATION_HOST_UNVERIFIED")
    control = external_path(scope["controlRoot"], root)
    require(control != Path(config["source"]) and Path(config["source"]) not in control.parents and
            control.is_dir() and control.stat().st_uid == os.getuid() and not control.stat().st_mode & 0o077 and
            Path(config["pilotInput"]).parent == control, "MEDIATOR_DELEGATION_UNVERIFIED")
    raw = private_file(config["pilotInput"], root, 1024 ** 2)
    require(digest(raw) == scope["inputDigest"], "MEDIATOR_DELEGATION_UNVERIFIED")
    pilot = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs)
    task = pilot["task"]
    implementation = pilot["runtimes"]["implementation"]
    require(task["mode"] == "new" and task["receipt"] == "absent" and task["head"] == task["base"] and
            task["body"]["digest"] == admission["body"] and task["revision"] == scope["revision"] and
            task["goal"] == scope["goal"] and task["lineage"] == scope["lineage"] and
            all(task[name] == config[name] for name in ("issue", "branch", "base")) and
            implementation["cwd"] == config["root"] and implementation["source"] == config["source"],
            "MEDIATOR_DELEGATION_UNVERIFIED")
    return scope, pilot


def pinned_private_record(pin, root):
    require(keys(pin, {"path", "digest"}) and matches(DIGEST, pin["digest"]), "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    raw = private_file(pin["path"], root, 128 * 1024)
    require(digest(raw) == pin["digest"], "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    record = read_record(raw)
    require(canonical(record) == raw, "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    return record


def evidence_ref(value):
    return keys(value, {"id", "digest"}) and isinstance(value["id"], str) and 0 < len(value["id"]) <= 256 and matches(DIGEST, value["digest"])


def verify_published_ref_history(ledger, config, head, start_head, unpublished):
    """A derived repair must consume a receipt with a complete ref history."""
    require(ledger.get("refRepositoryId") == config["repositoryId"] and ledger.get("remoteFeature") == head,
            "MEDIATOR_REMOTE_REF_UNVERIFIED")
    latest = ledger.get("preflightRefs")
    permitted = {start_head, None} if unpublished and start_head == config["base"] else {start_head}
    require(keys(latest, {"main", "feature", "observedAt"}) and latest["main"] == config["base"] and
            latest["feature"] in permitted and type(latest["observedAt"]) is int and latest["observedAt"] > 0 and
            isinstance(ledger.get("calls"), list) and 1 <= len(ledger["calls"]) <= CALL_LIMIT,
            "MEDIATOR_REMOTE_REF_UNVERIFIED")

    def advance(proof, feature):
        nonlocal latest
        require(keys(proof, {"main", "feature", "observedAt"}) and proof["main"] == config["base"] and
                proof["feature"] == feature and type(proof["observedAt"]) is int and
                latest["observedAt"] <= proof["observedAt"] <= time.time_ns() // 1_000_000,
                "MEDIATOR_REMOTE_REF_UNVERIFIED")
        latest = proof

    feature = latest["feature"]
    advance(ledger.get("initialRefs"), feature)
    pushes = 0
    for call in ledger["calls"]:
        advance(call.get("refsBefore"), feature)
        if call["tool"] == "push":
            pushes += 1
            feature = head
        advance(call.get("refsAfter"), feature)
    require(pushes == 1, "MEDIATOR_REMOTE_REF_UNVERIFIED")
    advance(ledger.get("closedRefs"), head)


def verify_native_repair(admission, config, root, scope, pilot):
    require(all(Path(config[name]["path"]).parent == Path(scope["controlRoot"]) for name in
                ("repairCapability", "repairReviewer", "repairBody")), "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    repair = pinned_private_record(config["repairCapability"], root)
    review = pinned_private_record(config["repairReviewer"], root)
    require(keys(repair, {"schema", "original", "repositoryId", "issue", "originalBody", "revision", "branch", "base", "root", "source",
                          "scope", "inputDigest", "lineage", "goal", "ordinal", "expiresAt", "review", "prior", "ci", "disposition",
                          "slotRelease", "amendment"}) and repair["schema"] == "GF_LOCAL_REPAIR_ADMISSION_V1" and
            repair["original"] == config["admissionDigest"] and repair["originalBody"] == admission["body"] and
            all(repair[name] == config[name] for name in ("repositoryId", "issue", "branch", "base", "root", "source")) and
            repair["revision"] == scope["revision"] + 1 and repair["scope"] == digest(canonical(scope)) and
            all(repair[name] == scope[name] for name in ("inputDigest", "lineage", "goal")) and
            type(repair["ordinal"]) is int and repair["ordinal"] == 1 and repair["expiresAt"] == admission["expiresAt"] and
            keys(repair["amendment"], {"id", "body"}) and repair["amendment"]["body"] == config["issueDigest"] != admission["body"] and
            evidence_ref(repair["disposition"]) and evidence_ref(repair["slotRelease"]), "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    require(Path(config["repairCapability"]["path"]).name == "repair-" + config["admissionDigest"] + ".json",
            "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    prior = repair["prior"]
    require(keys(prior, {"pointer", "path", "receipt", "head", "firstWrite", "reservationId", "intent", "session", "turn"}) and matches(DIGEST, prior["pointer"]) and
            matches(DIGEST, prior["receipt"]) and prior["receipt"] == config["prior"] and prior["head"] == config["head"] and
            re.fullmatch(r"[A-Za-z0-9_.-]+\.json", prior["path"]) and prior["path"] != "latest-task.json" and
            all(matches(IDENTITY, prior[name]) for name in ("firstWrite", "session", "turn")) and
            matches(RESOURCE_ID, prior["reservationId"]) and evidence_ref(prior["intent"]),
            "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")
    directory = root / ".codex/runtime"
    require(directory.resolve() == directory and directory.stat().st_uid == os.getuid(), "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")
    raw = regular(directory / prior["path"], 512 * 1024)
    require(digest(raw) == prior["receipt"], "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")
    receipt = json.loads(raw.decode(), object_pairs_hook=pairs)
    ledger = receipt["MEDIATOR"]
    require(receipt["ACTIVE"] is False and receipt["PREPARED"] is False and receipt["STOP_DISPOSITION"] == "published" and
            receipt["WORKTREE"] == str(root) and receipt["TARGET_BRANCH"] == config["branch"] and receipt["BASE_HEAD"] == config["base"] and
            receipt["CLOSED_HEAD"] == prior["head"] and receipt["TASK_ISSUE"]["number"] == config["issue"] and
            receipt["TASK_ISSUE"]["sha256"] == admission["body"] and receipt["ADMISSION_TOOL_USE_ID"] == prior["firstWrite"] and
            ledger["nativeAdmission"] == config["admissionDigest"] and ledger["repairCapability"] is None and
            ledger["transport"]["sessionId"] == prior["session"] and ledger["transport"]["turnId"] == prior["turn"] and
            ledger["phase"] == "finish" and ledger["pending"] is None and ledger["calls"][0]["callId"] == prior["firstWrite"] and
            ledger["calls"][-1]["tool"] == "finish", "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")
    verify_published_ref_history(ledger, config, prior["head"], config["base"], True)
    verify_delegated_scope(scope, receipt, receipt["ALLOWED_PATHS"])
    ci = repair["ci"]
    subject = review["subject"]
    require(keys(ci, {"pr", "head", "run", "attempt", "workflowId", "observation", "companion", "artifact", "publisher"}) and
            all(type(ci[name]) is int and ci[name] > 0 for name in ("pr", "run", "attempt", "workflowId")) and ci["attempt"] == 1 and
            ci["workflowId"] == pilot["workflows"]["ordinary"] and ci["head"] == prior["head"] and
            evidence_ref(ci["observation"]) and evidence_ref(ci["companion"]) and evidence_ref(ci["artifact"]) and
            ci["companion"]["id"] == ci["artifact"]["id"] + ":review-evidence.json" and
            keys(ci["publisher"], {"run", "attempt", "preparation"}) and type(ci["publisher"]["run"]) is int and
            ci["publisher"]["run"] > 0 and ci["publisher"]["attempt"] == 1 and ci["publisher"]["preparation"] == config["base"] and
            all(ci[name] == review["evidence"][name] for name in ("companion", "artifact", "publisher")) and
            all(ci[name] == subject[name] for name in ("pr", "head", "run", "attempt", "workflowId", "observation")) and
            all(subject[name] == config[name] for name in ("repositoryId", "issue", "branch", "base")) and
            subject["body"] == admission["body"] and subject["revision"] == scope["revision"] and subject["goal"] == scope["goal"] and
            subject["parser"] == pilot["task"]["parser"] and
            keys(repair["review"], {"id", "digest", "principal"}) and repair["review"]["digest"] == config["repairReviewer"]["digest"] and
            repair["review"]["id"] == "local-independent-review-1" and
            Path(config["repairReviewer"]["path"]).name == repair["review"]["id"] + "-" + repair["review"]["digest"] + ".json" and
            review["schema"] == "GF_LOCAL_REVIEW_DISPOSITION_V1" and review["activation"] == scope["activationBinding"] and
            review["principal"] == repair["review"]["principal"] == pilot["runtimes"]["review"]["principal"] and review["generation"] == 1 and
            review["disposition"]["status"] == "REPAIR_REVIEWED" and review["disposition"]["contractAndSiblings"] and
            review["proposal"]["criteria"] and review["terminal"]["outcome"] == "completed" and review["terminal"]["turn"] == review["turn"] and
            all(matches(RESOURCE_ID, review[name]) for name in ("reservationId", "thread", "turn")) and
            evidence_ref(review["intent"]) and evidence_ref(review["terminal"]["evidence"]) and matches(DIGEST, review["outcome"]) and
            matches(DIGEST, review["prompt"]) and matches(DIGEST, review["stdout"]),
            "MEDIATOR_REPAIR_REVIEW_UNVERIFIED")
    require(keys(config["repairBody"], {"path", "digest"}) and config["repairBody"]["digest"] == repair["amendment"]["body"],
            "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    body = private_file(config["repairBody"]["path"], root, 256 * 1024)
    require(digest(body) == config["repairBody"]["digest"], "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
    return repair, receipt, review, body.decode("utf-8")


def native_main(host_file, milliseconds, config_digest):
    """Native entry receives only a private supervisor-owned pinned record.

    No fixture environment, local origin, synthetic issue, or synthetic PR is
    accepted at this entry. The foreground host must independently acquire
    the qualification/admission evidence before creating the configuration.
    """
    require(0 < milliseconds <= 14000 and matches(DIGEST, config_digest), "MEDIATOR_DEADLINE")
    deadline = time.monotonic() + milliseconds / 1000
    raw = regular(Path(host_file))
    require(digest(raw) == config_digest, "MEDIATOR_HOST_CONFIG_UNVERIFIED")
    config = read_record(raw)
    config_fields = {"profile", "root", "source", "git", "gitDigest", "policy", "policyDigest", "gh", "ghDigest",
                          "issue", "issueDigest", "branch", "head", "base", "prior", "draftReceipt", "repositoryId",
                          "observerCredential", "publicationCredential", "admission", "admissionDigest",
                          "admissionSignature", "reviewerKey", "reviewerKeyDigest", "enforcementFile", "transport",
                          "roleRunner", "roleChild"}
    if config.get("transport") is not None:
        config_fields.add("preflightRefs")
    is_repair = keys(config, config_fields | {"pilotInput", "repairCapability", "repairReviewer", "repairBody"})
    require((keys(config, config_fields) or keys(config, config_fields | {"pilotInput"}) or is_repair) and
            config["profile"] == "native-local" and type(config["issue"]) is int and config["issue"] > 0 and
            type(config["repositoryId"]) is int and config["repositoryId"] > 0 and
            all(matches(DIGEST, config[name]) for name in ("gitDigest", "policyDigest", "ghDigest", "issueDigest", "admissionDigest",
                                                           "reviewerKeyDigest")) and
            all(matches(SHA, config[name]) for name in ("head", "base")) and
            (config["prior"] is None or matches(DIGEST, config["prior"])), "MEDIATOR_HOST_CONFIG_UNVERIFIED")
    root = Path(config["root"])
    require(root.is_absolute() and root.resolve() == root and root.is_dir() and root.stat().st_uid == os.getuid() and
            os.getuid() != 0 and sys.platform == "darwin", "MEDIATOR_NATIVE_ROOT_UNVERIFIED")
    require(private_file(host_file, root) == raw, "MEDIATOR_HOST_CONFIG_UNVERIFIED")
    require(set(os.environ) <= {"PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "GIT_ALLOW_PROTOCOL", "GIT_CONFIG_NOSYSTEM",
                                "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT"} and
            os.environ.get("GIT_ALLOW_PROTOCOL") == "https" and os.environ.get("GIT_CONFIG_NOSYSTEM") == "1" and
            os.environ.get("GIT_CONFIG_GLOBAL") == "/dev/null" and os.environ.get("GIT_TERMINAL_PROMPT") == "0" and
            os.environ.get("HOME") == str(Path(host_file).parent), "MEDIATOR_HOST_ENVIRONMENT_UNVERIFIED")
    admission_raw = private_file(config["admission"], root)
    require(digest(admission_raw) == config["admissionDigest"], "MEDIATOR_ADMISSION_UNVERIFIED")
    trusted_reviewer_key(config["reviewerKey"], config["reviewerKeyDigest"])
    require(len(private_file(config["admissionSignature"], root, 4096)) > 0, "MEDIATOR_ADMISSION_UNVERIFIED")
    # The independently provisioned review key signs the exact scope and
    # enforcement evidence. A hash alone is not admission authority.
    signature = subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-verify", config["reviewerKey"],
                                "-signature", config["admissionSignature"]], input=admission_raw,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               timeout=max(0.001, min(2, deadline - time.monotonic())))
    require(signature.returncode == 0, "MEDIATOR_ADMISSION_UNVERIFIED")
    admission = read_record(admission_raw)
    admission_fields = {"schema", "repositoryId", "issue", "body", "branch", "base", "root", "expiresAt", "mode",
                        "enforcement", "qualificationApproval", "publicationWitness"}
    require(keys(admission, admission_fields | {"delegation"}) and
            admission["schema"] == "GF_LOCAL_NATIVE_ADMISSION_V3" and admission["repositoryId"] == config["repositoryId"] and
            admission["issue"] == config["issue"] and (is_repair or admission["body"] == config["issueDigest"]) and
            all(admission[name] == config[name] for name in ("branch", "base", "root")) and
            type(admission["expiresAt"]) is int and time.time() * 1000 + milliseconds < admission["expiresAt"] and
            matches(DIGEST, admission["enforcement"]), "MEDIATOR_ADMISSION_UNVERIFIED")
    require("pilotInput" in config and
            (is_repair or config["prior"] is None and config["head"] == config["base"]),
            "MEDIATOR_DELEGATION_UNVERIFIED")
    scope, pilot = native_initial_delegation(admission, config, root)
    repair, prior_receipt, review, repair_body = verify_native_repair(admission, config, root, scope, pilot) if is_repair else (None, None, None, None)
    require(admission["mode"] == "bounded-qualification" and matches(DIGEST, admission["qualificationApproval"]) and
            admission["publicationWitness"] is None,
            "MEDIATOR_NATIVE_PUBLICATION_UNSUPPORTED")
    raw_enforcement = private_file(config["enforcementFile"], root)
    require(digest(raw_enforcement) == admission["enforcement"], "MEDIATOR_ADMISSION_UNVERIFIED")
    enforcement = read_record(raw_enforcement)
    require(keys(enforcement, {"schema", "mode", "root", "source", "base", "branch", "roleUid", "runnerExecutable", "childExecutable",
                               "entryDigest", "policyDigest", "gitDigest", "ghDigest",
                               "directWrite", "missingPolicy", "refusedPolicy", "timedOutPolicy", "credentialIsolation",
                               "processDrainage", "observerCredentialDigest", "publicationCredentialDigest"}) and
            enforcement["schema"] == "GF_NATIVE_WRITER_ENFORCEMENT_V1" and
            enforcement["mode"] == "observed-native" and
            all(enforcement[name] == config[name] for name in ("root", "source", "base", "branch", "policyDigest", "gitDigest", "ghDigest")) and
            digest(regular(Path(__file__).resolve())) == enforcement["entryDigest"] and
            type(enforcement["roleUid"]) is int and enforcement["roleUid"] >= 501 and
            enforcement["roleUid"] != os.getuid() and
            all(enforcement[name] == "blocked-before-effect" for name in ("directWrite", "missingPolicy", "refusedPolicy",
                                                                          "timedOutPolicy")) and
            enforcement["credentialIsolation"] == "observed" and enforcement["processDrainage"] == "observed",
            "MEDIATOR_ADMISSION_UNVERIFIED")
    require(scope is None or scope["implementationUid"] == enforcement["roleUid"], "MEDIATOR_DELEGATION_UNVERIFIED")
    git = external_path(config["git"], root)
    gh = Path(config["gh"])
    require(str(gh) in {"/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh"}, "MEDIATOR_GH_UNVERIFIED")
    verify_git_binary(git, config["gitDigest"])
    verify_git_binary(external_path(str(gh.resolve()), root), config["ghDigest"], limit=128 * 1024 ** 2)
    policy = load_policy(external_path(config["policy"], root), config["policyDigest"])
    policy.ADMISSION_DEADLINE = deadline
    policy.HOST_GIT_EXECUTABLE = str(git)
    observer = credential(config, "observerCredential")
    publisher = credential(config, "publicationCredential")
    require(observer != publisher and digest(observer.encode()) == enforcement["observerCredentialDigest"] and
            digest(publisher.encode()) == enforcement["publicationCredentialDigest"], "MEDIATOR_CREDENTIAL_UNVERIFIED")
    os.environ["GH_TOKEN"] = observer
    source = external_path(config["source"], root)
    admin = source / ".git"
    common = policy.git_value(["rev-parse", "--git-common-dir"], root)
    git_dir = policy.git_value(["rev-parse", "--git-dir"], root)
    require(admin.resolve() == admin and admin.is_dir() and admin.stat().st_uid == os.getuid() and
            common and git_dir and (root / common).resolve() == admin and
            (root / git_dir).resolve().parent == admin / "worktrees" and
            not policy.git_publication_config_error(root) and
            policy.config_values(root, "remote.origin.url") == ["https://github.com/" + policy.APPROVED_REPOSITORY + ".git"] and
            not policy.config_values(root, "remote.origin.pushurl") and
            no_persistent_credentials(policy, root),
            "MEDIATOR_NATIVE_ORIGIN_UNVERIFIED")
    draft = external_path(config["draftReceipt"], root)
    require(draft.parent == Path(host_file).parent and not draft.is_symlink(), "MEDIATOR_PR_ASSOCIATION_UNVERIFIED")
    request = read_record(sys.stdin.buffer.read(LIMIT + 1))
    if repair:
        errors, values, paths = policy.validate_task(repair_body)
        require(repair_body.splitlines()[0] == "PFM_TASK_V3" and not errors and values["TARGET_BRANCH"] == config["branch"],
                "MEDIATOR_REPAIR_ADMISSION_UNVERIFIED")
        verify_delegated_scope(scope, values, paths)
        reviewer_runner = review["processes"]["roleRunner"]
        reviewer_child = review["processes"]["roleChild"]
        require(reviewer_runner["uid"] == scope["reviewUid"] and type(reviewer_runner["uid"]) is int and reviewer_runner["uid"] >= 501 and
                reviewer_runner["uid"] not in {os.getuid(), enforcement["roleUid"]} and
                reviewer_child["uid"] == reviewer_runner["uid"] and reviewer_child["parent"] == reviewer_runner["pid"] and
                reviewer_child["group"] == reviewer_child["pid"] and reviewer_child["session"] != reviewer_runner["session"] and
                reviewer_child["executable"] == pilot["runtimes"]["review"]["cli"]["path"], "MEDIATOR_REPAIR_REVIEW_UNVERIFIED")
        native_process_check({"roleRunner": reviewer_runner, "roleChild": None},
                             {"roleUid": reviewer_runner["uid"], "runnerExecutable": enforcement["runnerExecutable"]},
                             "preflight", policy.admission_remaining())
        ci = repair["ci"]
        run = github(policy, config, "/actions/runs/" + str(ci["run"]) + "/attempts/1")
        require(run["id"] == ci["run"] and run["run_attempt"] == ci["attempt"] and run["workflow_id"] == ci["workflowId"] and
                run["head_sha"] == ci["head"] and run["head_branch"] == config["branch"] and run["event"] == "pull_request" and
                run["status"] == "completed" and run["conclusion"] == "failure" and
                run["repository"]["id"] == run["head_repository"]["id"] == config["repositoryId"], "MEDIATOR_REPAIR_CI_UNVERIFIED")
        publisher = github(policy, config, "/actions/runs/" + str(ci["publisher"]["run"]) + "/attempts/1")
        require(publisher["id"] == ci["publisher"]["run"] and publisher["run_attempt"] == 1 and
                publisher["workflow_id"] == pilot["workflows"]["publisher"] and publisher["event"] == "workflow_run" and
                publisher["head_sha"] == config["base"] and publisher["head_branch"] == "main" and
                publisher["display_title"] == "Ordinary CI source " + str(ci["run"]) + "/1" and
                publisher["status"] == "completed" and publisher["conclusion"] in {"success", "failure"} and
                publisher["repository"]["id"] == publisher["head_repository"]["id"] == config["repositoryId"],
                "MEDIATOR_REPAIR_CI_UNVERIFIED")
        if request in ({"method": "preflight"}, {"method": "prospective-repair"}) or request.get("method") == "prepare":
            # Prior pointer is consumed by the fresh receipt. All later calls
            # still verify the immutable archived closed receipt above.
            require(digest(regular(root / ".codex/runtime/latest-task.json", 2048)) == repair["prior"]["pointer"] and
                    policy.prior_state(root, include_closed=True) == prior_receipt, "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")
            require(check_pr(policy, draft, config, prior_receipt)["number"] == ci["pr"], "MEDIATOR_REPAIR_CI_UNVERIFIED")
        if request == {"method": "prospective-repair"}:
            prospective = dict(config, issueDigest=admission["body"], prior=None)
            require(config["transport"] is None and config["roleChild"] is None, "MEDIATOR_CALL_IDENTITY")
            with policy.policy_lock(root) as acquired:
                require(acquired, "MEDIATOR_LOCK_BUSY")
                native_process_check(config, enforcement, "preflight", policy.admission_remaining())
                require(policy.prior_state(root, include_closed=True) == prior_receipt and
                        digest(regular(root / ".codex/runtime/latest-task.json", 2048)) == repair["prior"]["pointer"],
                        "MEDIATOR_REPAIR_RECEIPT_UNVERIFIED")
                body, metadata = policy.read_task_issue(f"PFM_TASK_ISSUE: {config['issue']}")
                errors, values, paths = policy.validate_task(body)
                require(not errors and metadata["sha256"] == prospective["issueDigest"] and values["TARGET_BRANCH"] == config["branch"],
                        "MEDIATOR_ISSUE_UNVERIFIED")
                verify_delegated_scope(scope, values, paths)
                state = {"TARGET_BRANCH": config["branch"], "BASE_HEAD": config["head"]}
                require(not policy.prepared_checkpoint_error(root, state), "MEDIATOR_CHECKPOINT_UNVERIFIED")
                refs = initial_ref_evidence(policy, root, config)
            return {"status": "prospective-repair-verified", "capability": config["repairCapability"]["digest"],
                    "head": config["head"], "refs": refs}
    if request == {"method": "preflight"}:
        return native_preflight(policy, root, config, enforcement, scope, repair)
    require(keys(config["transport"], {"sessionId", "threadId", "turnId"}) and
            all(request.get(key) == value for key, value in config["transport"].items()), "MEDIATOR_CALL_IDENTITY")
    return dispatch(policy, root, config, request, enforcement, scope, repair)


def native_process_check(config, enforcement, method, remaining):
    """Independently observe the role process, never signal from this view."""
    result = subprocess.run(["/bin/ps", "-axww", "-o", "uid=,pid=,ppid=,pgid=,sess=,comm="],
                            capture_output=True, timeout=min(2, remaining), check=True)
    require(len(result.stdout) <= 1024 ** 2, "MEDIATOR_ROLE_CENSUS_UNVERIFIED")
    observed = []
    for line in result.stdout.decode().splitlines():
        uid, pid, parent, group, session, executable = line.split(None, 5)
        if int(uid) == enforcement["roleUid"]:
            observed.append({"uid": int(uid), "pid": int(pid), "parent": int(parent), "group": int(group),
                             "session": session, "executable": executable})
    runner, child = config["roleRunner"], config["roleChild"]
    if method == "preflight":
        require(child is None and observed == [runner] and runner["executable"] == enforcement["runnerExecutable"],
                "MEDIATOR_ROLE_CENSUS_UNVERIFIED")
        return
    require(runner in observed and runner["executable"] == enforcement["runnerExecutable"] and
            child["uid"] == runner["uid"] and child["parent"] == runner["pid"] and child["group"] == child["pid"] and
            child["session"] != runner["session"] and child["executable"] == enforcement["childExecutable"],
            "MEDIATOR_ROLE_CENSUS_UNVERIFIED")
    if method == "close":
        require(observed == [runner], "MEDIATOR_ROLE_CENSUS_UNVERIFIED")
    else:
        require(child in observed and len(observed) == 2, "MEDIATOR_ROLE_CENSUS_UNVERIFIED")


if __name__ == "__main__":
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "--offline-fixture":
            result = main(sys.argv[2], int(sys.argv[3]))
        elif len(sys.argv) == 5 and sys.argv[1] == "--native-local":
            result = native_main(sys.argv[2], int(sys.argv[3]), sys.argv[4])
        else:
            raise Hold("MEDIATOR_HOST_CONFIG_UNVERIFIED")
        print(json.dumps(result, separators=(",", ":")))
    except Hold as error:
        print(json.dumps({"status": "held", "reason": str(error)}, separators=(",", ":")))
    except (TimeoutError,):
        print('{"status":"held","reason":"MEDIATOR_DEADLINE"}')
    except Exception:
        print('{"status":"held","reason":"MEDIATOR_POLICY_FAILED"}')
