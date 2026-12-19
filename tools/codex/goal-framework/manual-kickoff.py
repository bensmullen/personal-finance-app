#!/usr/bin/env python3
"""Human-operated, exact-input preparation for the existing manual V3 route."""

import argparse
import ast
import errno
import fcntl
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import signal
import stat
import subprocess
import sys
import time
from tempfile import TemporaryFile


REPOSITORY = 'bensmullen/personal-finance-app'
WEB = f'https://github.com/{REPOSITORY}'
API = f'https://api.github.com/repos/{REPOSITORY}'
ORIGINS = {WEB, WEB + '.git', f'git@github.com:{REPOSITORY}.git', f'ssh://git@github.com/{REPOSITORY}.git'}
POLICY = '.codex/hooks/pfm-policy.py'
ENTRY = '.codex/hooks/pfm-hook-entry.py'
BOOTSTRAP = 'tools/codex/bootstrap-pr.sh'
CONFIG = '.codex/config.toml'
KICKOFF = 'tools/codex/goal-framework/manual-kickoff.py'
CONTROL_FILES = (POLICY, ENTRY, BOOTSTRAP, CONFIG, KICKOFF)
MODEL = 'gpt-6.2-sol'
EFFORTS = ('low', 'medium', 'high')
TRANSPORTS = ('pointer', 'inline')
PROFILE = ('-c', 'approvals_reviewer="auto_review"', '--sandbox', 'workspace-write',
           '--ask-for-approval', 'on-request')
HASH = r'[a-f0-9]{64}'
SHA = r'[a-f0-9]{40}'
RESTART_SCHEMA = 'GF_MANUAL_CI_RESTART_V1'
RESTART_AGE = 60 * 60 * 1000
RESTART_KEY_FIELDS = 'repository issue branch head base pr run attempt saved receiptBytesDigest'.split()
WORKFLOW = '.github/workflows/test.yml'
FAILED = {'failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'}
GIT_CONFIG = (r'core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)'
              r'|user\.(name|email)|remote\.origin\.(url|fetch)|branch\..+\.(remote|merge)')


class Refused(ValueError):
    pass


class KickoffArguments(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, 'GF_KICKOFF_REFUSED INVALID_ARGUMENTS. See --help.\n')


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'DUPLICATE_JSON_FIELD')
    return result


def read_json(data):
    return json.loads(data, object_pairs_hook=unique)


def canonical(value):
    return json.dumps(value, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(',', ':')).encode('ascii')


def positive(value):
    return type(value) is int and 0 < value < 2**53


def exact(record, names):
    return isinstance(record, dict) and set(record) == set(names.split())


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def reference(value):
    return (exact(value, 'id digest') and matches(r'[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}', value['id'])
            and matches(HASH, value['digest']))


def fresh_restart(record):
    now = int(time.time() * 1000)
    require(all(positive(record[name]) for name in ('issuedAt', 'expiresAt', 'reviewedAt', 'capacityAt')) and
            max(record['reviewedAt'], record['capacityAt']) <= record['issuedAt'] <= now < record['expiresAt'] <=
            min(record['reviewedAt'], record['capacityAt']) + RESTART_AGE, 'RESTART_STALE')


def read_restart(request):
    if request.restart_descriptor is None and request.restart_sha256 is None:
        return None
    require(request.mode == 'resume' and request.transport == 'pointer' and request.restart_descriptor is not None and
            matches(HASH, request.restart_sha256) and matches(HASH, request.receipt), 'RESTART_PINS_REQUIRED')
    raw = file_bytes(request.restart_descriptor, 16 * 1024)
    require(sha256(raw) == request.restart_sha256, 'RESTART_FILE_PIN')
    record = read_json(raw)
    subject = ('repository issue goal branch head base pr repositoryId workflowId run attempt sourceConclusion failure closure '
               'original saved scopeDigest parser checkpoint lineage receiptBytesDigest')
    refs = 'companion amendment receipt workspace published savedReview capacity hostReview'
    require(exact(record, f'schema key {subject} {refs} reviewedAt capacityAt issuedAt expiresAt digest') and
            record['schema'] == RESTART_SCHEMA and raw in (canonical(record), canonical(record) + b'\n') and
            record['digest'] == sha256(canonical({k: v for k, v in record.items() if k != 'digest'})), 'RESTART_FORMAT')
    require(all(reference(record[name]) for name in (refs + ' failure closure parser checkpoint lineage').split()) and
            matches(HASH, record['failure']['id']) and matches(HASH, record['scopeDigest']) and
            exact(record['goal'], 'issue revision control') and all(positive(record['goal'][k]) for k in ('issue', 'revision')) and
            matches(HASH, record['goal']['control']) and all(positive(record[k]) for k in
            ('issue', 'pr', 'repositoryId', 'workflowId', 'run', 'attempt')) and
            record['sourceConclusion'] in FAILED | {'success', 'skipped', 'neutral'}, 'RESTART_FORMAT')
    for name in ('original', 'saved'):
        require(exact(record[name], 'revision body') and positive(record[name]['revision']) and
                matches(HASH, record[name]['body']), 'RESTART_FORMAT')
    stable_subject = {key: record[key] for key in RESTART_KEY_FIELDS}
    require(record['key'] == sha256(canonical(stable_subject)) and
            record['original']['revision'] + 1 == record['saved']['revision'] and
            record['original']['body'] != record['saved']['body'] == request.body_sha256 and
            (record['repository'], record['issue'], record['branch'], record['head'], record['base'], record['receiptBytesDigest']) ==
            (REPOSITORY, request.issue, request.branch, request.head, request.main, request.receipt), 'RESTART_SUBJECT')
    fresh_restart(record)
    return record


def exists(path):
    return os.path.lexists(path)


def check_path(path, *, present=True):
    require(re.fullmatch(r'/[a-zA-Z0-9_./ -]{1,499}', str(path)) and
            path.resolve(strict=present) == path and (present or path.parent.is_dir()), 'PATH_IDENTITY')


def file_bytes(path, limit):
    check_path(path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        before = os.fstat(file.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size <= limit, 'FILE_BOUND')
        data = file.read(limit + 1)
        identity = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        require(len(data) == before.st_size and identity(before) == identity(os.fstat(file.fileno())) ==
                identity(path.lstat()), 'FILE_CHANGED')
        return data


def run_bounded(argv, cwd, env, reason, *, data=None, limit=128 * 1024, seconds=20):
    # Only the pinned merged helper receives stdin. Send its bounded input via
    # an anonymous temporary file, while keeping both output pipes bounded.
    with TemporaryFile() as source:
        if data is not None:
            source.write(data)
            source.seek(0)
        child = subprocess.Popen(argv, cwd=cwd, env=env, stdin=source if data is not None else subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            with selectors.DefaultSelector() as streams:
                streams.register(child.stdout, selectors.EVENT_READ)
                streams.register(child.stderr, selectors.EVENT_READ)
                output = bytearray()
                used = 0
                deadline = time.monotonic() + seconds
                while streams.get_map():
                    remaining = deadline - time.monotonic()
                    require(remaining > 0, reason)
                    for item, _ in streams.select(remaining):
                        chunk = os.read(item.fd, 8192)
                        used += len(chunk)
                        require(used <= limit, reason)
                        if not chunk:
                            streams.unregister(item.fileobj)
                        elif item.fileobj is child.stdout:
                            output.extend(chunk)
            require(child.wait(timeout=max(0.01, deadline - time.monotonic())) == 0, reason)
            require(group_drained(child.pid), 'PREPARATION_CLEANUP_UNKNOWN')
            return bytes(output)
        except BaseException:
            # An unreaped child anchors the process group. Once it has been
            # reaped, do not signal a PGID that might belong to another process.
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    child.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    raise Refused('PREPARATION_CLEANUP_UNKNOWN')
            require(group_drained(child.pid), 'PREPARATION_CLEANUP_UNKNOWN')
            raise
        finally:
            child.stdout.close()
            child.stderr.close()


def group_drained(group):
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False


def launch_arguments(request, body=None):
    require(request.reasoning in EFFORTS and request.transport in TRANSPORTS, 'REQUEST_PROFILE')
    prompt = f'PFM_TASK_ISSUE: {request.issue}' if request.transport == 'pointer' else body
    require(isinstance(prompt, str), 'INLINE_BODY_REQUIRED')
    return [str(request.cli), '--no-daemon', '--model', MODEL, '-c',
            f'model_reasoning_effort="{request.reasoning}"', *PROFILE, prompt]


def launch_environment():
    return {key: value for key, value in os.environ.items() if not key.startswith(('PFM_', 'GIT_'))}


def check_argument_bound(args):
    env = launch_environment()
    argv = [os.fsencode(arg) for arg in args]
    maximum = os.sysconf('SC_ARG_MAX')
    # Linux also caps each individual argument at 32 pages. Reserve room for
    # platform overhead and use the exact environment passed to the CLI.
    per_argument = 32 * os.sysconf('SC_PAGESIZE') if sys.platform.startswith('linux') else maximum
    total = sum(len(arg) + 1 for arg in argv) + sum(len(os.fsencode(k)) + len(os.fsencode(v)) + 2 for k, v in env.items())
    require(argv[-1] == args[-1].encode('utf-8') and all(len(arg) + 1 <= per_argument for arg in argv) and
            total + 16 * (len(argv) + len(env) + 2) + 8192 <= maximum, 'ARGV_BOUND')


class Local:
    git = '/usr/bin/git'
    bash = '/bin/bash'

    def __init__(self):
        self.python = str(Path(sys.executable).resolve())
        # No environment-driven Git redirects, hooks, fixture overrides or shell startup scripts.
        self.env = {key: os.environ[key] for key in ('HOME', 'SSH_AUTH_SOCK') if key in os.environ}
        self.env.update(LC_ALL='C', PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
                        GIT_TERMINAL_PROMPT='0', GIT_OPTIONAL_LOCKS='0', GIT_NO_REPLACE_OBJECTS='1')

    def command(self, argv, cwd, reason, **options):
        return run_bounded(argv, cwd, self.env, reason, **options)

    def provider(self, request, route):
        env = dict(self.env, GH_PROMPT_DISABLED='1', GH_NO_UPDATE_NOTIFIER='1')
        for name in ('GH_TOKEN', 'GITHUB_TOKEN'):
            if name in os.environ:
                env[name] = os.environ[name]
        return read_json(run_bounded([str(request.gh), 'api', '--hostname', 'github.com', '-H',
                                      'Accept: application/vnd.github+json', f'/repos/{REPOSITORY}{route}'],
                                     request.source, env, 'ISSUE_READ_FAILED' if route.startswith('/issues/') else 'GITHUB_READ_FAILED',
                                     limit=1024 * 1024))

    def issue(self, request):
        return self.provider(request, f'/issues/{request.issue}')

    def helper(self, request, script, local, receipt, preflight):
        env = dict(self.env, PFM_OPERATOR_BOOTSTRAP='1', PFM_OPERATOR_GIT=self.git,
                   PFM_OPERATOR_PYTHON=self.python, PFM_RECOVERY_MAIN_SHA=request.main,
                   PFM_OPERATOR_EXPECTED_HEAD=request.head or '', PFM_OPERATOR_LOCAL_HEAD=local,
                   PFM_OPERATOR_RECEIPT=receipt, PFM_OPERATOR_PREFLIGHT='1' if preflight else '0')
        reason = 'PREFLIGHT_REFUSED' if preflight else 'BOOTSTRAP_REFUSED'
        return run_bounded([self.bash, '--noprofile', '--norc', '-s', '--', request.mode, request.branch,
                            str(request.target)], request.source, env, reason, data=script, limit=16 * 1024, seconds=45)

    def can_launch(self):
        return (all(os.isatty(fd) for fd in (0, 1, 2)) and all(os.tcgetpgrp(fd) == os.getpgrp() for fd in (0, 1, 2))
                and len({os.ttyname(fd) for fd in (0, 1, 2)}) == 1)

    def launch(self, target, args):
        # Inherit the actual foreground descriptors and normal interactive CLI
        # configuration. Do not pass fixture or supervisor transport overrides.
        require(self.can_launch(), 'FOREGROUND_REQUIRED')
        env = launch_environment()
        os.chdir(target)
        os.execve(args[0], args, env)


def git_read(host, root, *args, limit=128 * 1024):
    return host.command([host.git, '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c',
                         'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', str(root), *args],
                        root, 'GIT_READ_REFUSED', limit=limit)


def git_text(host, root, *args):
    return git_read(host, root, *args).decode().rstrip('\n')


def verify_config(host, root):
    keys = git_text(host, root, 'config', '--local', '--no-includes', '--name-only', '--list').splitlines()
    require(all(re.fullmatch(GIT_CONFIG, key) for key in keys), 'GIT_CONFIG_UNSAFE')


def issue_body(request, host):
    issue = host.issue(request)
    suffix = f'/issues/{request.issue}'
    require(isinstance(issue, dict) and type(issue.get('number')) is int and issue['number'] == request.issue and
            issue.get('url') == API + suffix and issue.get('html_url') == WEB + suffix and
            issue.get('state') == 'open' and issue.get('locked') is False and 'pull_request' not in issue and
            isinstance(issue.get('body'), str), 'ISSUE_IDENTITY')
    body = issue['body']
    encoded = body.encode('utf-8')
    require(0 < len(encoded) <= 96 * 1024 and sha256(encoded) == request.body_sha256 and
            '\0' not in body and re.search(r'\bPFM_TASK_ISSUE\s*:', body, re.I) is None, 'ISSUE_BODY_PIN')
    return body


def verify_restart_pull(request, host):
    record = request.restart
    if not record:
        return
    fresh_restart(record)
    repo_id = record['repositoryId']

    def same_repo(repo):
        return isinstance(repo, dict) and repo.get('id') == repo_id and repo.get('full_name') == REPOSITORY

    def same_pull(pull, *, live=False):
        head, base = pull['head'], pull['base']
        return (pull['number'] == record['pr'] and (not live or pull['state'] == 'open' and
                same_repo(head['repo']) and same_repo(base['repo'])) and
                head['repo']['id'] == base['repo']['id'] == repo_id and
                (head['sha'], head['ref'], base['sha'], base['ref']) == (request.head, request.branch, request.main, 'main'))

    def read(route):
        return host.provider(request, route)

    def complete_page(page, key):
        rows = page.get(key)
        require(isinstance(rows, list) and 0 < len(rows) <= 100 and type(page.get('total_count')) is int and
                len(rows) == page['total_count'], 'RESTART_PROVIDER_INVENTORY_UNKNOWN')
        return rows

    route = f"/pulls/{record['pr']}"
    require(same_pull(read(route), live=True), 'RESTART_PULL_CHANGED')
    workflow = read('/actions/workflows/test.yml')
    require(workflow['id'] == record['workflowId'] and workflow['path'] == WORKFLOW and
            workflow['name'] == 'test-and-deploy', 'RESTART_WORKFLOW_CHANGED')

    def same_workflow(run):
        return (positive(run['id']) and positive(run['run_number']) and positive(run['run_attempt']) and
                run['workflow_id'] == workflow['id'] and run['path'] == WORKFLOW and run['event'] == 'pull_request' and
                same_repo(run['repository']) and same_repo(run['head_repository']) and run['head_sha'] == request.head)

    def matches_attempt(run):
        return (same_workflow(run) and run['head_branch'] == request.branch and run['id'] == record['run'] and
                run['run_attempt'] == record['attempt'] and run['status'] == 'completed' and
                run['conclusion'] == record['sourceConclusion'])

    run_route = f"/actions/runs/{record['run']}"
    run = read(run_route)
    require(matches_attempt(run) and len(run['pull_requests']) == 1 and same_pull(run['pull_requests'][0]),
            'RESTART_RUN_CHANGED')
    if run['conclusion'] not in FAILED:
        jobs = complete_page(read(f"{run_route}/attempts/{record['attempt']}/jobs?per_page=100"), 'jobs')
        require(all(positive(job['id']) and job['run_id'] == record['run'] and job['run_attempt'] == record['attempt'] and
                    job['status'] == 'completed' and job['conclusion'] in FAILED | {'success', 'skipped', 'neutral'} for job in jobs) and
                len({job['id'] for job in jobs}) == len(jobs) and any(job['conclusion'] in FAILED for job in jobs),
                'RESTART_RUN_NOT_FAILED')
    runs = complete_page(read(f"/actions/workflows/{workflow['id']}/runs?event=pull_request"
                              f"&head_sha={request.head}&per_page=100"), 'workflow_runs')
    require(all(same_workflow(row) and isinstance(row['head_branch'], str) and row['head_branch'] for row in runs),
            'RESTART_PROVIDER_INVENTORY_UNKNOWN')
    candidates = [row for row in runs if row['head_branch'] == request.branch]
    require(candidates and len({row['run_number'] for row in candidates}) == len(candidates) and
            len({row['id'] for row in candidates}) == len(candidates), 'RESTART_PROVIDER_INVENTORY_UNKNOWN')
    latest = max(candidates, key=lambda row: row['run_number'])
    require(matches_attempt(latest) and latest['run_number'] == run['run_number'] and same_pull(read(route), live=True),
            'RESTART_LATEST_ATTEMPT_CHANGED')
    fresh_restart(record)


def hook_contract(source, body, branch):
    # Same isolated parser selection as verify-goal-framework-plan.py. Never
    # run the hook dispatcher, import a worktree module or mint a receipt.
    constants = {'APPROVED_BRANCH_PREFIXES', 'CONTROL_PATHS', 'REQUIRED_SCALARS', 'REQUIRED_SECTIONS'}
    functions = {'scalar', 'section', 'list_section', 'normalize', 'is_control_path', 'validate_task', 'task_identity'}
    nodes = [node for node in ast.parse(source).body if
             (isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id in constants
                                                   for target in node.targets)) or
             (isinstance(node, ast.FunctionDef) and node.name in functions)]
    namespace = {'re': re, 'fnmatch': fnmatch, 'hashlib': hashlib}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), '<merged-pfm-parser>', 'exec'), namespace)
    require(all(name in namespace for name in constants | functions), 'HOOK_PARSER_INTERFACE')
    require(body.splitlines()[0] == 'PFM_TASK_V3', 'ISSUE_CONTRACT_FORMAT')
    errors, values, paths = namespace['validate_task'](body)
    require(not errors and values['TARGET_BRANCH'] == branch, 'ISSUE_CONTRACT_REFUSED')
    require(len(paths) <= 128 and len(set(path.casefold() for path in paths)) == len(paths), 'ISSUE_SCOPE_REFUSED')
    for pattern in paths:
        subtree = pattern.endswith('/**')
        path = pattern[:-3] if subtree else pattern
        parts = path.split('/')
        folded = path.casefold()
        require(len(path) <= 240 and re.fullmatch(r'[a-zA-Z0-9_./-]+', path) and
                all(part.casefold() not in {'', '.', '..', '.git'} and not part.endswith('.') for part in parts) and
                (len(parts) >= 3 if subtree else '.' in parts[-1][1:]) and
                not any(folded == blocked or folded.startswith(blocked + '/') or blocked.startswith(folded + '/')
                        for blocked in ('.codex/runtime', '.codex/logs', '.pfm-preflight')), 'ISSUE_SCOPE_REFUSED')
    identity = namespace['task_identity'](body, None)
    require(re.fullmatch('contract:' + HASH, identity), 'HOOK_INLINE_IDENTITY')
    return paths, identity


def pin_receipt(target, branch, identity, requested, restart=None):
    runtime = target / '.codex/runtime'
    check_path(runtime, present=False)
    if not exists(runtime):
        require(requested == 'absent', 'RECEIPT_PIN_MISMATCH')
        return None
    require(runtime.is_dir(), 'RUNTIME_DIRECTORY')
    lock = runtime / 'policy.lock'
    if exists(lock):
        with os.fdopen(os.open(lock, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as file:
            info = os.fstat(file.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'POLICY_LOCK_INVALID')
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Refused('POLICY_LOCK_ACTIVE') from None
    pointer = runtime / 'latest-task.json'
    if requested == 'absent':
        with os.scandir(runtime) as entries:
            require(all(entry.name == 'policy.lock' for entry in entries), 'RECEIPT_NOT_ABSENT')
        return None
    raw = file_bytes(pointer, 1024)
    entry = read_json(raw)
    require(isinstance(entry, dict) and isinstance(entry.get('path'), str) and
            re.fullmatch(r'[a-zA-Z0-9_.-]{1,200}\.json', entry['path']) and entry['path'] != pointer.name and
            entry.get('sha256') == requested, 'RECEIPT_PIN_MISMATCH')
    size = 0
    base = None
    with os.scandir(runtime) as entries:
        for index, item in enumerate(entries):
            require(index < 256, 'RECEIPT_HISTORY_BOUND')
            if item.name in ('policy.lock', pointer.name):
                continue
            require(re.fullmatch(r'[a-zA-Z0-9_.-]{1,200}\.json', item.name), 'RECEIPT_HISTORY_IDENTITY')
            data = file_bytes(Path(item.path), 512 * 1024)
            size += len(data)
            require(size <= 4 * 1024 * 1024, 'RECEIPT_HISTORY_BOUND')
            state = read_json(data)
            require(isinstance(state, dict) and state.get('WORKTREE') == str(target) and state.get('TARGET_BRANCH') == branch and
                    state.get('ACTIVE') is False and state.get('PREPARED', False) is False and
                    state.get('TASK_IDENTITY') == identity and re.fullmatch(SHA, state.get('BASE_HEAD', '')),
                    'RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS')
            if item.name == entry['path']:
                require(sha256(data) == requested, 'RECEIPT_PIN_MISMATCH')
                if restart:
                    issue = state.get('TASK_ISSUE')
                    require(isinstance(issue, dict) and issue.get('number') == restart['issue'] and
                            issue.get('sha256') == restart['original']['body'], 'RESTART_RECEIPT_BODY_CHANGED')
                base = state['BASE_HEAD']
    require(base is not None and raw == file_bytes(pointer, 1024), 'RECEIPT_PIN_MISMATCH')
    return base


def verify_controls(host, root, revision, controls):
    for path, expected in controls.items():
        require(git_read(host, root, 'show', f'{revision}:{path}', limit=512 * 1024) == expected and
                file_bytes(root / path, 512 * 1024) == expected, 'CONTROL_VERSION_MISMATCH')


def verify_target(request, host, controls, paths, expected, identity):
    root = request.target
    check_path(root)
    verify_config(host, root)
    git_dir = Path(git_text(host, root, 'rev-parse', '--absolute-git-dir'))
    require(git_text(host, root, 'rev-parse', '--show-toplevel') == str(root) and
            git_text(host, root, 'symbolic-ref', 'HEAD') == f'refs/heads/{request.branch}' and
            git_text(host, root, 'rev-parse', 'HEAD') == expected and
            git_text(host, root, 'rev-parse', '--path-format=absolute', '--git-common-dir') == str(request.source / '.git') and
            git_dir != request.source / '.git', 'TARGET_IDENTITY')
    require(not any(exists(git_dir / name) for name in ('MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD',
                'REVERT_HEAD', 'sequencer', 'BISECT_LOG', 'AUTO_MERGE', 'index.lock')), 'TARGET_OPERATION_IN_PROGRESS')
    require(not git_read(host, root, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'),
            'TARGET_DIRTY')
    verify_controls(host, root, expected, {path: controls[path] for path in (CONFIG, POLICY, ENTRY)})
    upstream = git_text(host, root, 'for-each-ref', '--format=%(upstream)', f'refs/heads/{request.branch}')
    require(upstream == (f'refs/remotes/origin/{request.branch}' if request.mode == 'resume' else ''), 'TARGET_UPSTREAM')
    if request.mode == 'resume':
        base = git_text(host, root, 'merge-base', '--all', request.main, expected)
        require(re.fullmatch(SHA, base), 'BASE_AMBIGUOUS')
        changes = git_read(host, root, 'diff', '--name-only', '--no-renames', '-z', f'{base}..{expected}').decode().split('\0')
        require(all(not change or any(change == pattern or pattern.endswith('/**') and change.startswith(pattern[:-2])
                                      for pattern in paths) for change in changes), 'CANDIDATE_SCOPE_REFUSED')
    for pattern in paths:
        path = root / pattern.removesuffix('/**')
        require(path.resolve() == path, 'SCOPE_PATH_ALIAS')
    prior_base = pin_receipt(root, request.branch, identity, request.receipt, request.restart)
    if prior_base:
        git_read(host, root, 'merge-base', '--is-ancestor', prior_base, expected)


def evidence(output, request, preflight):
    expected = request.head or request.main
    stamps = [f'PR_WORKTREE_READY mode={request.mode} path={request.target} branch={request.branch} head={expected} origin_main={request.main}',
              f'PR_TASK_RECEIPT status={"absent" if request.receipt == "absent" else "closed"} path={request.target}',
              f'OPEN THIS EXACT WORKTREE IN CODEX: {request.target}']
    if preflight:
        stamps.append(f'PREFLIGHT_OK path={request.target} branch={request.branch}')
    lines = output.decode('ascii').splitlines()
    relevant = [line for line in lines if line.startswith(('PR_WORKTREE_READY', 'PR_TASK_RECEIPT',
                'OPEN THIS EXACT WORKTREE IN CODEX', 'PREFLIGHT_OK', 'PR_BOOTSTRAP_FAIL', 'PR_BOOTSTRAP_EXIT'))]
    require(relevant == stamps and (not preflight or lines[-1] == stamps[-1]), 'BOOTSTRAP_EVIDENCE_MISMATCH')
    return sha256(output)


def verify_source(request, host):
    source = request.source
    check_path(source)
    verify_config(host, source)
    require(git_text(host, source, 'rev-parse', '--show-toplevel') == str(source) and
            git_text(host, source, 'rev-parse', '--absolute-git-dir') == str(source / '.git') and
            git_text(host, source, 'rev-parse', 'HEAD') == request.main and
            not git_read(host, source, 'status', '--porcelain=v1', '--untracked-files=all'), 'MERGED_SOURCE_REQUIRED')
    pin_receipt(source, request.branch, None, 'absent')
    check_path(source / '.git')
    require(not exists(source / '.git/objects/info/alternates'), 'SOURCE_OBJECT_ALIAS')


def verify_origin(request, host):
    source = request.source
    origin = git_text(host, source, 'remote', 'get-url', '--all', 'origin')
    require(origin in ORIGINS and origin == git_text(host, source, 'remote', 'get-url', '--push', '--all', 'origin') and
            git_text(host, source, 'config', '--local', '--get-all', 'remote.origin.fetch') ==
            '+refs/heads/*:refs/remotes/origin/*', 'ORIGIN_REFUSED')


def verify_remote(request, host, ref):
    expected = [f'{request.main}\trefs/heads/main']
    if request.head:
        expected.append(f'{request.head}\t{ref}')
    remote = git_text(host, request.source, 'ls-remote', '--refs', '--sort=refname', 'origin', 'refs/heads/main', ref)
    require(remote.splitlines() == sorted(expected, key=lambda line: line.split('\t')[1]), 'REMOTE_REF_CHANGED')


def worktree_inventory(request, host, ref):
    check_refs = git_text(host, request.source, 'for-each-ref', '--format=%(refname)', ref, f'refs/tags/{request.branch}')
    worktrees = git_text(host, request.source, 'worktree', 'list', '--porcelain').split('\n\n')
    owners = [record.splitlines() for record in worktrees if f'branch {ref}' in record.splitlines() or
              f'worktree {request.target}' in record.splitlines()]
    return check_refs, worktrees, owners


def verify_owner(request, ref, check_refs, owners):
    require(len(owners) == 1 and owners[0][0] == f'worktree {request.target}' and f'branch {ref}' in owners[0] and
            check_refs == ref and not any(line.startswith(('locked', 'prunable')) for line in owners[0]),
            'WORKTREE_OWNER_REFUSED')


def verify_launch_state(request, host, controls, paths, identity):
    ref = f'refs/heads/{request.branch}'
    verify_source(request, host)
    verify_origin(request, host)
    verify_remote(request, host, ref)
    verify_controls(host, request.source, request.main, controls)
    check_refs, _, owners = worktree_inventory(request, host, ref)
    verify_owner(request, ref, check_refs, owners)
    tracking_main = 'refs/remotes/origin/main'
    tracking_feature = f'refs/remotes/origin/{request.branch}'
    require(git_text(host, request.source, 'rev-parse', '--verify', tracking_main) == request.main and
            git_text(host, request.source, 'for-each-ref', '--format=%(objectname)', tracking_feature) == (request.head or ''),
            'TRACKING_REF_CHANGED')
    verify_target(request, host, controls, paths, request.head or request.main, identity)


def read_controls_and_contract(request, host):
    require(request.issue > 0 and request.issue <= (2**53 - 1) and re.fullmatch(HASH, request.body_sha256) and
            re.fullmatch(HASH, request.cli_sha256) and request.prior_writer_stopped and
            re.fullmatch(SHA, request.main) and re.fullmatch(r'(?:codex|agent)/[a-zA-Z0-9_./-]{1,180}', request.branch) and
            (request.mode == 'resume' and request.head and re.fullmatch(SHA, request.head) or
             request.mode == 'new' and request.head is None and request.receipt == 'absent' and request.isolated_source) and
            (request.receipt == 'absent' or re.fullmatch(HASH, request.receipt)), 'REQUEST_PINS_OR_CONFIRMATION')
    for path in (request.source, request.cli, request.gh):
        check_path(path)
    for path in (request.cli, request.gh):
        require(path.is_file() and os.access(path, os.X_OK), 'EXECUTABLE_IDENTITY')
    verify_cli(request)
    check_path(request.target, present=False)
    require(request.target != request.source and request.source not in request.target.parents and
            request.target not in request.source.parents and request.source.is_dir(), 'SOURCE_TARGET_OVERLAP')
    verify_source(request, host)
    ref = f'refs/heads/{request.branch}'
    git_read(host, request.source, 'check-ref-format', ref)
    verify_origin(request, host)
    controls = {path: file_bytes(request.source / path, 512 * 1024) for path in CONTROL_FILES}
    verify_controls(host, request.source, request.main, controls)
    require(file_bytes(Path(__file__).resolve(), 512 * 1024) == controls[KICKOFF], 'KICKOFF_VERSION_MISMATCH')
    paths, inline_identity = hook_contract(controls[POLICY], issue_body(request, host), request.branch)
    if request.restart:
        require(request.restart['parser'] == {'id': 'parser-' + request.main, 'digest': sha256(controls[POLICY])} and
                request.restart['scopeDigest'] == sha256(canonical(paths)), 'RESTART_CONTROL_OR_SCOPE_CHANGED')
    identity = f'issue:{REPOSITORY}#{request.issue}' if request.transport == 'pointer' else inline_identity
    return controls, paths, identity


def verify_prepared(request, host):
    require(not request.launch and request.transport == 'pointer', 'VERIFY_PREPARED_PROFILE')
    controls, paths, identity = read_controls_and_contract(request, host)
    verify_restart_pull(request, host)
    verify_launch_state(request, host, controls, paths, identity)
    if request.restart:
        fresh_restart(request.restart)
    return {'status': 'VERIFIED_PREPARED', 'authority': 'MANUAL_V3_HOOK_REQUIRED',
            'issue': request.issue, 'body_sha256': request.body_sha256, 'branch': request.branch,
            'head': request.head or request.main, 'main': request.main, 'source': str(request.source),
            'worktree': str(request.target), 'receipt_sha256': request.receipt, 'task_identity': identity,
            'parser_sha256': sha256(controls[POLICY]), 'config_sha256': sha256(controls[CONFIG]),
            'cli_sha256': request.cli_sha256, 'restart_key': request.restart['key'] if request.restart else None,
            'restart_subject': ({key: request.restart[key] for key in ('goal', 'saved', 'lineage', 'run', 'attempt', 'amendment')}
                                if request.restart else None),
            'restart_sha256': request.restart_sha256, 'reasoning': request.reasoning}


def prepare(request, host, set_phase):
    controls, paths, identity = read_controls_and_contract(request, host)
    ref = f'refs/heads/{request.branch}'
    verify_remote(request, host, ref)
    check_refs, worktrees, owners = worktree_inventory(request, host, ref)
    local = 'absent'
    if owners:
        require(request.mode == 'resume', 'WORKTREE_OWNER_REFUSED')
        verify_owner(request, ref, check_refs, owners)
        local = request.head
        verify_target(request, host, controls, paths, local, identity)
    else:
        require(not exists(request.target) and not check_refs and request.receipt == 'absent', 'TARGET_OR_BRANCH_EXISTS')
        require(request.mode == 'resume' or len(worktrees) == 1, 'ISOLATED_SOURCE_REQUIRED')
    verify_restart_pull(request, host)
    set_phase('BOOTSTRAP')
    bootstrap = evidence(host.helper(request, controls[BOOTSTRAP], local, request.receipt, False), request, False)
    set_phase('POST_BOOTSTRAP_VALIDATION')
    expected = request.head or request.main
    verify_target(request, host, controls, paths, expected, identity)
    set_phase('READ_ONLY_PREFLIGHT')
    preflight = evidence(host.helper(request, controls[BOOTSTRAP], expected, request.receipt, True), request, True)
    set_phase('PREPARED_REPORT')
    report = {'status': 'PREPARED', 'authority': 'MANUAL_V3_HOOK_REQUIRED', 'issue': request.issue,
            'body_sha256': request.body_sha256, 'branch': request.branch, 'head': expected, 'main': request.main,
            'worktree': str(request.target), 'receipt': 'absent' if request.receipt == 'absent' else 'closed',
            'bootstrap_sha256': bootstrap, 'preflight_sha256': preflight, 'model': MODEL, 'reasoning': request.reasoning,
            'transport': request.transport, 'task_identity': identity, 'cli_sha256': request.cli_sha256}
    if request.restart:
        report['restart_key'] = request.restart['key']
    elif request.transport == 'pointer':
        report['manual_command'] = f'cd -- {shlex.quote(str(request.target))} && {shlex.join(launch_arguments(request))}'
    else:
        report['manual_next'] = 'Open the reported worktree in Codex and submit only the exact saved issue body matching body_sha256.'
    return report, controls, paths, identity


def verify_cli(request):
    path = request.cli
    check_path(path)
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and not (before.st_mode & 0o022) and before.st_nlink == 1 and
            before.st_uid in (0, os.getuid()) and 0 < before.st_size <= 512 * 1024 * 1024, 'CLI_IDENTITY')
    identity = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
    deadline = time.monotonic() + 15
    checksum = hashlib.sha256()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as file:
        total = 0
        require(identity(before) == identity(os.fstat(file.fileno())), 'CLI_CHANGED')
        while chunk := file.read(1024 * 1024):
            total += len(chunk)
            require(total <= before.st_size and time.monotonic() < deadline, 'CLI_BOUND')
            checksum.update(chunk)
        require(total == before.st_size and identity(before) == identity(os.fstat(file.fileno())) == identity(path.lstat()) and
                checksum.hexdigest() == request.cli_sha256, 'CLI_CHANGED')


def absolute_argument(value):
    path = Path(value)
    if not path.is_absolute() or str(path) != value:
        raise argparse.ArgumentTypeError('use a canonical absolute path')
    return path


def parse_request(argv):
    parser = KickoffArguments(description=__doc__, allow_abbrev=False)
    parser.add_argument('mode', choices=('new', 'resume'))
    parser.add_argument('--issue', type=int, required=True)
    for name in ('body-sha256', 'cli-sha256', 'branch', 'main'):
        parser.add_argument(f'--{name}', required=True)
    for name in ('source', 'target', 'cli', 'gh'):
        parser.add_argument(f'--{name}', type=absolute_argument, required=True)
    parser.add_argument('--head')
    parser.add_argument('--receipt', default='absent')
    parser.add_argument('--restart-descriptor', type=absolute_argument)
    parser.add_argument('--restart-sha256')
    parser.add_argument('--reasoning', choices=EFFORTS, default='medium')
    parser.add_argument('--transport', choices=TRANSPORTS, default='pointer')
    for name in ('isolated-source', 'prior-writer-stopped', 'launch', 'verify-prepared'):
        parser.add_argument(f'--{name}', action='store_true')
    return parser.parse_args(argv)


def main(argv=None, host=None):
    if sys.version_info < (3, 9):
        print('GF_KICKOFF_REFUSED UNSUPPORTED_PYTHON_RUNTIME. Select an already installed Python 3.9 or newer.',
              file=sys.stderr)
        return 1

    phase = 'REQUEST_VALIDATION'

    def set_phase(value):
        nonlocal phase
        phase = value

    try:
        request = parse_request(argv)
        host = host or Local()
        request.restart = read_restart(request)
        if request.verify_prepared:
            print(json.dumps(verify_prepared(request, host)))
            return 0
        report, controls, paths, identity = prepare(request, host, set_phase)
        if request.launch:
            set_phase('FINAL_RECHECK')
        if request.launch and host.can_launch():
            body = issue_body(request, host)
            final_paths, inline_identity = hook_contract(controls[POLICY], body, request.branch)
            require(final_paths == paths and (request.transport == 'pointer' or inline_identity == identity), 'FINAL_CONTRACT_CHANGED')
            args = launch_arguments(request, body)
            try:
                check_argument_bound(args)
            except Refused:
                set_phase('PREPARED_REPORT')
                print(json.dumps(dict(report, launch='PREPARE_ONLY', reason='ARGV_BOUND')))
                return 0
            verify_cli(request)
            verify_restart_pull(request, host)
            verify_launch_state(request, host, controls, paths, identity)
            if request.restart:
                fresh_restart(request.restart)
            set_phase('PREPARED_REPORT')
            print(json.dumps(report), flush=True)
            set_phase('FOREGROUND_EXEC')
            try:
                host.launch(request.target, args)
            except OSError as error:
                if error.errno != errno.E2BIG:
                    raise
                print('GF_KICKOFF_PREPARE_ONLY ARGV_BOUND. Follow the prepared worktree report.', file=sys.stderr)
        else:
            set_phase('PREPARED_REPORT')
            report['launch'] = 'MANUAL_COMMAND_REQUIRED' if request.launch and not request.restart else 'PREPARE_ONLY'
            if request.launch and request.restart:
                report['reason'] = 'FOREGROUND_REQUIRED'
            print(json.dumps(report))
    except (OSError, ValueError, TypeError, AttributeError, KeyError, SyntaxError, RecursionError, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, Refused) else 'LOCAL_INPUT_OR_PROCESS_UNAVAILABLE'
        print(f'GF_KICKOFF_REFUSED {reason}. Preserve existing work and receipts.', file=sys.stderr)
        if not isinstance(error, Refused):
            if isinstance(error, OSError):
                category = 'OS_ERROR'
            elif isinstance(error, subprocess.SubprocessError):
                category = 'SUBPROCESS_ERROR'
            else:
                category = 'DATA_OR_RUNTIME_ERROR'
            effect = ('Bootstrap was not attempted.' if phase == 'REQUEST_VALIDATION' else
                      'Bootstrap may already have created the target. Use read-only operator diagnosis.')
            print(f'GF_KICKOFF_DIAGNOSTIC phase={phase} category={category}. {effect}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    def interrupted(_number, _frame):
        raise Refused('KICKOFF_INTERRUPTED')

    signal.signal(signal.SIGTERM, interrupted)
    sys.exit(main())
