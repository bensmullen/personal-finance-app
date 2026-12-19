"""Credential-free provider responses cross-checked with real disposable Git."""

import importlib.util
import io
import json
import sys
import time
import urllib.error
from pathlib import Path


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mediator = load("mediator", sys.argv[1])
policy = load("policy", sys.argv[2])
config = json.loads(Path(sys.argv[3]).read_text())
root = Path(config["root"])
policy.HOST_GIT_EXECUTABLE = config["git"]
policy.ADMISSION_DEADLINE = time.monotonic() + 15
config.update(base=policy.git_value(["rev-parse", "origin/main"], root), repositoryId=1234)
branch = config["branch"]
main = "refs/heads/main"
feature = "refs/heads/" + branch
api = "https://api.github.com/repos/" + policy.APPROVED_REPOSITORY
refs = policy.prepared_remote_refs(root, branch)
assert refs[main] == config["base"]


def ref_record(ref, sha):
    return {"ref": ref, "url": api + "/git/" + ref,
            "object": {"type": "commit", "sha": sha, "url": api + "/git/commits/" + sha}}


class Response(io.BytesIO):
    status = 200

    def __init__(self, raw, url):
        super().__init__(raw)
        self.url = url

    def geturl(self):
        return self.url


class Provider:
    def __init__(self, fault=None):
        self.fault = fault
        self.requests = []

    def open(self, request, timeout):
        assert request.get_method() == "GET" and request.get_header("Authorization") == "Bearer fixture-observer"
        assert 0 < timeout <= 8
        url = request.full_url
        self.requests.append(url)
        assert url in {api, api + "/git/ref/heads/main", api + "/git/ref/heads/" + branch}
        if self.fault == "denied":
            raise urllib.error.HTTPError(url, 401, "Denied", {}, io.BytesIO(b"{}"))
        if self.fault == "redirect":
            raise urllib.error.HTTPError(url, 302, "Redirect", {}, io.BytesIO(b"{}"))
        if url == api:
            result = {"id": 1234, "full_name": policy.APPROVED_REPOSITORY, "url": api}
            if self.fault == "repository":
                result["id"] = 4321
        else:
            ref = main if url.endswith("/heads/main") else feature
            if ref not in refs or self.fault == "missing-feature" and ref == feature:
                if self.fault == "null-success":
                    return Response(b"null", url)
                if self.fault == "unexpected-feature":
                    return Response(json.dumps(ref_record(ref, config["base"])).encode(), url)
                raise urllib.error.HTTPError(url, 404, "Missing", {}, io.BytesIO(b"{}"))
            result = ref_record(ref, refs[ref])
            if self.fault == "sha" or self.fault == "main-sha" and ref == main:
                result["object"]["sha"] = "f" * 40
            if self.fault == "tag":
                result["object"]["type"] = "tag"
            if self.fault == "wrong-ref":
                result["ref"] = "refs/heads/foreign"
            if self.fault == "wrong-url":
                result["url"] = api + "/git/refs/heads/foreign"
        raw = json.dumps(result).encode()
        if self.fault == "oversized":
            raw = b" " * (mediator.LIMIT + 1)
        return Response(raw, url)


def observe(fault=None, expected=None):
    provider = Provider(fault)

    def fixed_opener(proxy, redirect):
        assert proxy.proxies == {} and isinstance(redirect, mediator.NoRedirect)
        return provider

    def fixture_credential(_config, name):
        assert name == "observerCredential"
        return "fixture-observer"

    mediator.urllib.request.build_opener = fixed_opener
    mediator.credential = fixture_credential
    if expected is None:
        result = mediator.initial_ref_evidence(policy, root, config)
    else:
        result = mediator.authenticated_ref_evidence(policy, root, config, expected)
    assert provider.requests == [api, api + "/git/ref/heads/main", api + "/git/ref/heads/" + branch]
    return result


def refused(fault=None, expected=None):
    try:
        observe(fault, expected)
    except mediator.Hold:
        return
    raise AssertionError("Ref observation accepted: " + str(fault))


proof = observe()
assert proof["main"] == refs[main] and proof["feature"] == refs.get(feature)
for fault in ("repository", "sha", "main-sha", "tag", "wrong-ref", "wrong-url", "denied", "redirect", "oversized"):
    refused(fault)
if feature not in refs:
    assert proof["feature"] is None
    refused("null-success")
    refused("unexpected-feature")
    refused(expected={config["base"]})
    config["prior"] = "a" * 64
    refused()
    config["prior"] = None
else:
    refused("missing-feature")
    refused(expected={None})
    config["preflightRefs"] = dict(proof, feature=None)
    refused()
    del config["preflightRefs"]

    # A compact receipt stores only the scoped observations. It can be
    # validated after the initial session has drained, and the retained bytes
    # increase linearly with additional protocol calls.
    before = dict(proof, feature=None)
    push = {"tool": "push", "refsBefore": before, "refsAfter": proof}
    finish = {"tool": "finish", "refsBefore": proof, "refsAfter": proof}
    patch = {"tool": "patch", "refsBefore": before, "refsAfter": before}
    history = {"refRepositoryId": config["repositoryId"], "remoteFeature": proof["feature"],
               "preflightRefs": before, "initialRefs": before, "closedRefs": proof,
               "calls": [patch, push, finish]}
    mediator.verify_published_ref_history(history, config, proof["feature"], config["base"], True)
    short = len(mediator.canonical(history))
    long = dict(history, calls=[patch] * 30 + [push, finish])
    mediator.verify_published_ref_history(long, config, proof["feature"], config["base"], True)
    assert len(mediator.canonical(long)) - short < 30 * 400
    for changed in (dict(history, closedRefs=before), dict(history, calls=[patch, finish]),
                    dict(history, calls=[patch, dict(push, refsAfter=before), finish]),
                    dict(history, refRepositoryId=4321)):
        try:
            mediator.verify_published_ref_history(changed, config, proof["feature"], config["base"], True)
        except mediator.Hold:
            continue
        raise AssertionError("Incorrect archived reference history accepted")

# A ref move between the API observation and post-read must fail even if
# the API returned precisely the original Git snapshot.
actual_refs = policy.prepared_remote_refs
calls = 0


def drifting_refs(path, target):
    global calls
    observed = actual_refs(path, target)
    calls += 1
    if calls == 2:
        return dict(observed, **{main: "f" * 40})
    return observed


policy.prepared_remote_refs = drifting_refs
refused()
assert calls == 2
