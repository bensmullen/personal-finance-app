"""Offline CLI fixture. Use real Git and bootstrap with a local substitute for origin."""

from contextlib import redirect_stderr, redirect_stdout
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[4]
KICKOFF = REPO / 'tools/codex/goal-framework/manual-kickoff.py'
spec = importlib.util.spec_from_file_location('manual_kickoff', KICKOFF)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
BRANCH = 'codex/manual-fixture'
ISSUE = 369
BODY = f'''PFM_TASK_V3
TASK_KIND: framework
TARGET_BRANCH: {BRANCH}
DEPENDENCY_POLICY: locked

ALLOWED_PATHS:
- src/fixture.txt
- test/fixtures/goalFramework/scheduler/**

OBJECTIVE:
Implement a coherent outcome.

ACCEPTANCE:
Exercise the source and replay routes.
'''


class Host(module.Local):
    def __init__(self, sandbox, remote):
        super().__init__()
        self.launches = []
        self.helpers = []
        self.body = BODY
        self.issue_reads = 0
        self.on_final_lookup = None
        self.foreground = False
        self.provider_data = {}
        self.pull_reads = 0
        self.job_reads = 0
        self.git = str(sandbox / 'git-proxy')
        self.env['GF_FIXTURE_REMOTE'] = str(remote)
        Path(self.git).write_text('''#!/bin/sh
remote=0
for arg do
    shift
    case "$arg" in
        ls-remote|fetch) remote=1 ;;
        origin) if [ "$remote" = 1 ]; then arg="$GF_FIXTURE_REMOTE"; remote=0; fi ;;
    esac
    set -- "$@" "$arg"
done
exec /usr/bin/git "$@"
''')
        Path(self.git).chmod(0o700)

    def issue(self, request):
        self.issue_reads += 1
        if self.on_final_lookup and self.issue_reads == 2:
            self.on_final_lookup()
        return {'number': request.issue, 'url': f'{module.API}/issues/{request.issue}',
                'html_url': f'{module.WEB}/issues/{request.issue}', 'state': 'open', 'locked': False,
                'body': self.body}

    def provider(self, request, route):
        if route.startswith('/pulls/'):
            self.pull_reads += 1
        if '/attempts/' in route and '/jobs?' in route:
            self.job_reads += 1
        return self.provider_data[route]

    def helper(self, request, script, local, receipt, preflight):
        self.helpers.append(preflight)
        return super().helper(request, script, local, receipt, preflight)

    def can_launch(self):
        return self.foreground

    def launch(self, target, args):
        self.launches.append((str(target), args))


def git(root, *args):
    env = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_AUTHOR_NAME': 'Fixture', 'GIT_COMMITTER_NAME': 'Fixture',
           'GIT_AUTHOR_EMAIL': 'fixture@example.invalid', 'GIT_COMMITTER_EMAIL': 'fixture@example.invalid'}
    return subprocess.check_output(['/usr/bin/git', '-C', str(root), *map(str, args)], env=env,
                                   stderr=subprocess.PIPE).decode().strip()


def setup(root):
    remote = root / 'remote.git'
    source = root / 'source'
    source.mkdir()
    git(root, 'init', '--bare', remote)
    git(source, 'init', '-b', 'main')
    for name in module.CONTROL_FILES:
        destination = source / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO / name, destination)
    (source / '.gitignore').write_text('.codex/runtime/\n')
    (source / 'src').mkdir()
    (source / 'src/fixture.txt').write_text('main\n')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'Merged controls')
    main = git(source, 'rev-parse', 'HEAD')
    git(source, 'push', remote, 'main')
    git(source, 'remote', 'add', 'origin', module.WEB + '.git')
    host = Host(root, remote)
    cli = root / 'codex'
    cli.write_text('#!/bin/sh\nexit 79\n')
    cli.chmod(0o700)
    return host, source, remote, main, cli


def call(host, source, main, cli, target, mode='new', head=None, options=(), body=BODY):
    argv = [mode, '--issue', str(ISSUE), '--body-sha256', module.sha256(body.encode()), '--cli-sha256',
            module.sha256(cli.read_bytes()), '--branch', BRANCH, '--main', main, '--source', str(source),
            '--target', str(target), '--cli', str(cli), '--gh', str(cli), '--prior-writer-stopped']
    argv += ['--isolated-source'] if mode == 'new' else ['--head', head]
    stdout, stderr = io.StringIO(), io.StringIO()
    with redirect_stdout(stdout), redirect_stderr(stderr):
        code = module.main([*argv, *options], host)
    return code, json.loads(stdout.getvalue()) if stdout.getvalue() else None, stderr.getvalue()


def receipt(target, main, **updates):
    runtime = target / '.codex/runtime'
    runtime.mkdir(exist_ok=True)
    state = {'ACTIVE': False, 'PREPARED': False, 'WORKTREE': str(target), 'TARGET_BRANCH': BRANCH,
             'BASE_HEAD': main, 'SESSION_ID': 'old-session', 'AUTHORIZATION_ID': 'old-grant',
             'TASK_IDENTITY': f'issue:{module.REPOSITORY}#{ISSUE}'}
    state.update(updates)
    data = json.dumps(state).encode()
    pin = module.sha256(data)
    (runtime / 'state.json').write_bytes(data)
    (runtime / 'latest-task.json').write_text(json.dumps({'path': 'state.json', 'sha256': pin}))
    return pin


def publish(target, remote, path='src/fixture.txt'):
    (target / path).parent.mkdir(parents=True, exist_ok=True)
    (target / path).write_text('published work\n')
    git(target, 'add', path)
    git(target, 'commit', '-m', 'Reviewed candidate')
    git(target, 'push', remote, BRANCH)
    git(target, 'fetch', remote, f'+refs/heads/{BRANCH}:refs/remotes/origin/{BRANCH}')
    git(target, 'branch', '--set-upstream-to', f'origin/{BRANCH}', BRANCH)
    return git(target, 'rev-parse', 'HEAD')


def prepare_and_resume(root):
    host, source, remote, main, cli = setup(root)
    target = root / 'target with space'
    code, prepared, error = call(host, source, main, cli, target, options=['--launch'])
    assert code == 0, error
    assert prepared['head'] == main and prepared['receipt'] == 'absent'
    assert prepared['launch'] == 'MANUAL_COMMAND_REQUIRED' and 'PFM_TASK_ISSUE: 369' in prepared['manual_command']
    assert host.helpers == [False, True] and not host.launches
    head = publish(target, remote)
    pin = receipt(target, main)
    digest_before = (target / '.codex/runtime/state.json').read_bytes()
    host.foreground = True
    host.issue_reads = 0
    code, resumed, error = call(host, source, main, cli, target, 'resume', head, ['--receipt', pin, '--launch'])
    assert code == 0, error
    assert resumed['head'] == head and resumed['receipt'] == 'closed'
    assert host.helpers == [False, True, False, True]
    assert host.issue_reads == 2
    assert (target / '.codex/runtime/state.json').read_bytes() == digest_before
    assert git(target, 'rev-parse', 'HEAD') == head
    return host.launches


def refusals(root):
    host, source, remote, main, cli = setup(root)
    target = root / 'target'
    found = []

    def refuses(reason, *args, **kwargs):
        code, report, error = call(host, source, main, cli, *args, **kwargs)
        assert code == 1 and report is None and reason in error, (reason, error)
        assert BODY not in error
        found.append(reason)

    refuses('ISSUE_BODY_PIN', target, body=BODY + 'changed')
    host.body = BODY.replace('TASK_KIND: framework', 'TASK_KIND: undisclosed')
    refuses('ISSUE_CONTRACT_REFUSED', target, body=host.body)
    host.body = BODY.replace(BRANCH, 'codex/different')
    refuses('ISSUE_CONTRACT_REFUSED', target, body=host.body)
    host.body = BODY.replace('src/fixture.txt', 'src/../secret.txt')
    refuses('ISSUE_SCOPE_REFUSED', target, body=host.body)
    host.body = BODY
    refuses('REMOTE_REF_CHANGED', target, 'resume', main)
    git(source, 'remote', 'set-url', 'origin', 'https://github.com/foreign/repo.git')
    refuses('ORIGIN_REFUSED', target)
    git(source, 'remote', 'set-url', 'origin', module.WEB + '.git')
    assert not target.exists() and not host.helpers
    code, _, error = call(host, source, main, cli, target)
    assert code == 0, error
    refuses('WORKTREE_OWNER_REFUSED', target)
    head = publish(target, remote)
    refuses('WORKTREE_OWNER_REFUSED', root / 'wrong-target', 'resume', head)
    (target / 'dirty').touch()
    refuses('TARGET_DIRTY', target, 'resume', head)
    (target / 'dirty').unlink()
    pin = receipt(target, main, ACTIVE=True)
    refuses('RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS', target, 'resume', head, ['--receipt', pin])
    pin = receipt(target, main, PREPARED=True)
    refuses('RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS', target, 'resume', head, ['--receipt', pin])
    pin = receipt(target, main, TASK_IDENTITY='issue:foreign/repo#369')
    refuses('RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS', target, 'resume', head, ['--receipt', pin])
    pin = receipt(target, main)
    refuses('RECEIPT_PIN_MISMATCH', target, 'resume', head, ['--receipt', 'a' * 64])
    with (target / '.codex/runtime/policy.lock').open('wb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        refuses('POLICY_LOCK_ACTIVE', target, 'resume', head, ['--receipt', pin])
    assert host.helpers == [False, True] and not host.launches
    return found


def final_lookup_refusal(root, scenario):
    host, source, remote, main, cli = setup(root)
    target = root / 'target'
    code, _, error = call(host, source, main, cli, target)
    assert code == 0, error
    head = publish(target, remote)
    pin = receipt(target, main)
    runtime = target / '.codex/runtime'
    prior_receipt = (runtime / 'state.json').read_bytes()
    prior_pointer = (runtime / 'latest-task.json').read_bytes()
    held_lock = None

    def change():
        nonlocal held_lock
        if scenario == 'dirty':
            (target / 'changed').touch()
        elif scenario in ('prepared', 'active'):
            state = dict(json.loads(prior_receipt), **{scenario.upper(): True})
            (runtime / 'another.json').write_text(json.dumps(state))
        elif scenario == 'lock':
            held_lock = (runtime / 'policy.lock').open('wb')
            fcntl.flock(held_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        elif scenario == 'tracking':
            git(source, 'update-ref', f'refs/remotes/origin/{BRANCH}', main)
        elif scenario == 'remote-feature':
            git(remote, 'update-ref', f'refs/heads/{BRANCH}', main)
        elif scenario == 'remote-main':
            git(remote, 'update-ref', 'refs/heads/main', head)
        elif scenario == 'source':
            (source / 'changed').touch()
        elif scenario == 'cli':
            cli.write_text('#!/bin/sh\nexit 80\n')
        elif scenario == 'control':
            (target / module.POLICY).write_text('# moved target control\n')
        elif scenario == 'source-control':
            (source / module.POLICY).write_text('# moved source control\n')
        elif scenario in ('target-entry-missing', 'source-entry-missing'):
            ((target if scenario.startswith('target') else source) / module.ENTRY).unlink()
        elif scenario in ('target-entry-substituted', 'source-entry-substituted'):
            ((target if scenario.startswith('target') else source) / module.ENTRY).write_text('# substitute entry\n')
        elif scenario in ('body', 'inline-body'):
            host.body += 'Changed during final issue lookup.\n'
        else:
            raise AssertionError(scenario)

    host.issue_reads = 0
    host.on_final_lookup = change
    host.foreground = True
    options = ['--receipt', pin, '--launch']
    if scenario == 'inline-body':
        _, identity = module.hook_contract((source / module.POLICY).read_bytes(), BODY, BRANCH)
        pin = receipt(target, main, TASK_IDENTITY=identity)
        prior_receipt = (runtime / 'state.json').read_bytes()
        prior_pointer = (runtime / 'latest-task.json').read_bytes()
        options = ['--receipt', pin, '--launch', '--transport', 'inline']
    try:
        code, report, error = call(host, source, main, cli, target, 'resume', head, options)
    finally:
        if held_lock:
            held_lock.close()
    assert code == 1 and report is None and not host.launches, (code, report, error)
    assert host.issue_reads == 2 and host.helpers == [False, True, False, True]
    assert git(target, 'rev-parse', 'HEAD') == head and (runtime / 'state.json').read_bytes() == prior_receipt
    assert (runtime / 'latest-task.json').read_bytes() == prior_pointer
    return error.split()[1].removesuffix('.')


def diagnostic_refusal(root, scenario):
    host, source, remote, main, cli = setup(root)
    target = root / 'target'
    runtime = target / '.codex/runtime'
    options = ['--launch']
    mode, head = 'new', None
    if scenario in ('final', 'exec'):
        code, _, error = call(host, source, main, cli, target)
        assert code == 0, error
        mode, head = 'resume', publish(target, remote)
        options += ['--receipt', receipt(target, main)]
        host.helpers.clear()
        host.issue_reads = 0

    def refs(repo):
        return set(git(repo, 'for-each-ref', '--format=%(refname) %(objectname)').splitlines())

    def receipts():
        return {file.name: file.read_bytes() for file in runtime.glob('*.json')}

    local_refs, remote_refs = refs(source), refs(remote)
    inventory = git(source, 'worktree', 'list', '--porcelain')
    prior_receipts = receipts()
    host.foreground = True
    secret = 'sentinel-secret\nforged phase and exception message'
    if scenario == 'unsupported':
        with patch.object(module.sys, 'version_info', (3, 8, 5)), \
                patch.object(module, 'Local', side_effect=AssertionError('host preparation attempted')):
            code, report, error = call(None, source, main, cli, target, options=options)
    else:
        helper = host.helper

        def lose_result(*args):
            # Run the pinned helper and then simulate a lost response to kickoff.
            output = helper(*args)
            if scenario == 'bootstrap' or args[-1]:
                raise subprocess.TimeoutExpired(['helper', secret], 1, output=secret, stderr=secret)
            return output

        faults = {
            'request': (host, 'issue', ValueError(secret)),
            'bootstrap': (host, 'helper', lose_result),
            'post-bootstrap': (module, 'verify_target', AttributeError(secret)),
            'preflight': (host, 'helper', lose_result),
            'final': (module, 'verify_launch_state', OSError(secret)),
            'exec': (host, 'launch', FileNotFoundError(secret)),
        }
        owner, method, fault = faults[scenario]
        with patch.object(owner, method, side_effect=fault) as injected:
            code, report, error = call(host, source, main, cli, target, mode, head, options)
            assert injected.call_count == (2 if scenario == 'preflight' else 1)

    assert code == 1 and not host.launches
    assert not any(value in error + json.dumps(report) for value in secret.splitlines())
    assert host.helpers == {
        'unsupported': [], 'request': [], 'bootstrap': [False], 'post-bootstrap': [False],
        'preflight': [False, True], 'final': [False, True], 'exec': [False, True],
    }[scenario]
    assert refs(remote) == remote_refs and receipts() == prior_receipts
    assert git(source, 'rev-parse', 'HEAD') == main and not git(source, 'status', '--porcelain')
    if mode == 'resume' or not host.helpers:
        assert refs(source) == local_refs and git(source, 'worktree', 'list', '--porcelain') == inventory
    else:
        assert refs(source) == local_refs | {f'refs/heads/{BRANCH} {main}', f'refs/remotes/origin/main {main}'}
        assert f'worktree {target}\nHEAD {main}\nbranch refs/heads/{BRANCH}' in git(source, 'worktree', 'list', '--porcelain')
    if host.helpers:
        assert git(target, 'rev-parse', 'HEAD') == (head or main) and not git(target, 'status', '--porcelain')
    else:
        assert not target.exists()
    if scenario == 'exec':
        assert report['status'] == 'PREPARED' and report['authority'] == 'MANUAL_V3_HOOK_REQUIRED'
    else:
        assert report is None
    return error


def inline_round_trip(root, effort):
    host, source, remote, main, cli = setup(root)
    target = root / 'target'
    body = BODY + 'Exact \"quotes\", apostrophe\'s and café.\nAnother line.\n'
    host.body = body
    host.foreground = True
    options = ['--launch', '--transport', 'inline', '--reasoning', effort]
    code, report, error = call(host, source, main, cli, target, options=options, body=body)
    assert code == 0 and not error and host.helpers == [False, True] and host.issue_reads == 2
    assert report['body_sha256'] == module.sha256(body.encode()) and report['transport'] == 'inline'
    assert report['model'] == module.MODEL and report['reasoning'] == effort
    assert 'manual_command' not in report and 'Exact' not in json.dumps(report)
    paths, identity = module.hook_contract((source / module.POLICY).read_bytes(), body, BRANCH)
    assert paths == ['src/fixture.txt', 'test/fixtures/goalFramework/scheduler/**'] and report['task_identity'] == identity
    assert len(host.launches) == 1 and host.launches[0][1][-1] == body
    assert all('PFM_TASK_ISSUE:' not in arg for arg in host.launches[0][1])
    assert f'model_reasoning_effort="{effort}"' in host.launches[0][1]
    head = publish(target, remote)
    pin = receipt(target, main)
    code, report, error = call(host, source, main, cli, target, 'resume', head, [*options, '--receipt', pin], body)
    assert code == 1 and not report and 'RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS' in error
    assert host.helpers == [False, True] and len(host.launches) == 1
    _, old_identity = module.hook_contract((source / module.POLICY).read_bytes(), BODY, BRANCH)
    pin = receipt(target, main, TASK_IDENTITY=old_identity)
    code, report, error = call(host, source, main, cli, target, 'resume', head, [*options, '--receipt', pin], body)
    assert code == 1 and not report and 'RECEIPT_FOREIGN_LIVE_OR_AMBIGUOUS' in error
    assert host.helpers == [False, True] and len(host.launches) == 1
    pin = receipt(target, main, TASK_IDENTITY=identity)
    code, report, error = call(host, source, main, cli, target, 'resume', head, [*options, '--receipt', pin], body)
    assert code == 0 and not error and len(host.launches) == 2 and host.launches[1][1][-1] == body
    return {'effort': effort, 'sha256': module.sha256(body.encode()), 'exact_arguments': len(host.launches[0][1])}


def argument_refusals(root):
    host, source, _, main, cli = setup(root)
    target = root / 'target'
    host.foreground = True
    for option in ('--transport', '--reasoning'):
        output = io.StringIO()
        with redirect_stderr(output):
            try:
                call(host, source, main, cli, target, options=[option, 'non-allowlisted'])
            except SystemExit as error:
                assert error.code == 2
            else:
                raise AssertionError('accepted invalid option')
    assert not target.exists() and not host.helpers
    host.body = BODY + 'x' * (96 * 1024)
    result, report, error = call(host, source, main, cli, target, options=['--launch', '--transport', 'inline'], body=host.body)
    assert result == 1 and report is None and 'ISSUE_BODY_PIN' in error and not host.helpers
    host.body = BODY + 'x' * (24 * 1024)
    original = module.os.sysconf
    try:
        module.os.sysconf = lambda name: 32 * 1024 if name == 'SC_ARG_MAX' else original(name)
        result, report, error = call(host, source, main, cli, target, options=['--launch', '--transport', 'inline'], body=host.body)
    finally:
        module.os.sysconf = original
    assert result == 0 and not error and report['launch'] == 'PREPARE_ONLY' and report['reason'] == 'ARGV_BOUND'
    assert not host.launches and host.helpers == [False, True]
    return report['reason']


def restart_host(root, data):
    host = Host(root, root / 'remote.git')
    host.body = data['saved']
    main, head = data['base'], data['head']
    scenario = data['scenario']
    attempt = data.get('attempt', 1)
    source_conclusion = 'success' if scenario.startswith('sibling-') else 'failure'
    repo = {'id': 1, 'full_name': module.REPOSITORY}
    pull = {'number': 202, 'state': 'open', 'head': {'ref': BRANCH, 'sha': head, 'repo': repo},
            'base': {'ref': 'main', 'sha': main, 'repo': repo}}
    association = {'number': 202, 'head': dict(pull['head'], repo={'id': 1}),
                   'base': dict(pull['base'], repo={'id': 1})}
    workflow = {'id': 203, 'path': module.WORKFLOW, 'name': 'test-and-deploy'}
    run = {'id': 204, 'run_number': 1, 'run_attempt': attempt, 'workflow_id': 203, 'path': module.WORKFLOW,
           'event': 'pull_request', 'repository': repo, 'head_repository': repo, 'head_sha': head,
           'head_branch': BRANCH, 'status': 'completed', 'conclusion': source_conclusion, 'pull_requests': [association]}
    runs = f'/actions/workflows/203/runs?event=pull_request&head_sha={head}&per_page=100'
    host.provider_data = {'/pulls/202': pull, '/actions/workflows/test.yml': workflow,
                          '/actions/runs/204': run, runs: {'total_count': 1, 'workflow_runs': [run]}}
    if source_conclusion == 'success':
        jobs = [{'id': 205, 'run_id': 204, 'run_attempt': attempt, 'name': 'test', 'status': 'completed', 'conclusion': 'success'},
                {'id': 206, 'run_id': 204, 'run_attempt': attempt, 'name': 'unit', 'status': 'completed', 'conclusion': 'failure'}]
        host.provider_data[f'/actions/runs/204/attempts/{attempt}/jobs?per_page=100'] = {'total_count': len(jobs), 'jobs': jobs}
        if scenario == 'sibling-green-at-final':
            def clear_sibling_failure():
                jobs[1]['conclusion'] = 'success'
            host.on_final_lookup = clear_sibling_failure
    host.foreground = scenario != 'no-foreground'
    if scenario in ('newer-at-final', 'pending-at-final', 'rerun-at-final'):
        def change():
            if scenario == 'rerun-at-final':
                run['run_attempt'] = attempt + 1
            else:
                newer = dict(run, id=206, run_number=2, status='queued' if scenario == 'pending-at-final' else 'completed',
                             conclusion=None if scenario == 'pending-at-final' else 'success')
                host.provider_data[runs] = {'total_count': 2, 'workflow_runs': [run, newer]}
        host.on_final_lookup = change
    return host, source_conclusion


def restart_fixture(mode, root, data):
    global BRANCH, ISSUE
    BRANCH, ISSUE = data['branch'], data['issue']
    target = root / 'target'
    if mode == 'restart-setup':
        host, source, remote, main, cli = setup(root)
        host.body = data['original']
        code, _, error = call(host, source, main, cli, target, body=host.body)
        assert code == 0, error
        head = publish(target, remote, data['path'])
        pin = receipt(target, main, TASK_ISSUE={'number': ISSUE, 'sha256': module.sha256(host.body.encode())})
        return {'head': head, 'base': main, 'receiptBytesDigest': pin}

    source, cli = root / 'source', root / 'codex'
    host, source_conclusion = restart_host(root, data)
    main, head = data['base'], data['head']
    pin = data['receiptBytesDigest']
    scenario = data['scenario']
    path = root / 'restart.json'
    raw = data['descriptorBytes'].encode('utf-8')
    file_pin = data['descriptorSha256']
    if scenario == 'tamper':
        raw += b'\n'
    elif scenario in ('oversized', 'malformed'):
        raw = b'x' * (17 * 1024 if scenario == 'oversized' else 1)
        file_pin = module.sha256(raw)
    elif scenario in ('control', 'original-body', 'stale'):
        record = json.loads(raw)
        if scenario == 'control':
            record['parser']['digest'] = 'f' * 64
        elif scenario == 'original-body':
            record['original']['body'] = 'f' * 64
        else:
            for key in ('issuedAt', 'expiresAt', 'reviewedAt', 'capacityAt'):
                record[key] -= 2 * module.RESTART_AGE
        reseal(record)
        raw = module.canonical(record)
        file_pin = module.sha256(raw)
    elif scenario == 'changed-receipt':
        receipt(target, main)
    path.write_bytes(raw)
    options = ['--receipt', pin, '--restart-descriptor', str(path), '--restart-sha256', file_pin]
    if scenario == 'verify-prepared':
        options.append('--verify-prepared')
    elif scenario != 'prepare':
        options.append('--launch')
    code, report, error = call(host, source, main, cli, target, 'resume', head, options, body=host.body)
    if source_conclusion == 'success':
        assert host.job_reads == 2, (host.job_reads, error)
    return {'code': code, 'launches': len(host.launches), 'report': report, 'error': error, 'reads': host.pull_reads,
            'helpers': host.helpers}


def reseal(record):
    subject = {key: record[key] for key in module.RESTART_KEY_FIELDS}
    record['key'] = module.sha256(module.canonical(subject))
    record['digest'] = module.sha256(module.canonical({key: value for key, value in record.items() if key != 'digest'}))
    return record


def exec_fixture(root):
    host, source, remote, main, cli = setup(root)
    target = root / 'target'
    code, prepared, error = call(host, source, main, cli, target)
    assert code == 0, error
    code, report, error = call(host, source, main, cli, target, options=['--verify-prepared'])
    assert code == 0, error
    assert host.helpers == [False, True] and not host.launches
    return {'prepared': prepared, 'report': report, 'remote': str(remote), 'body': BODY,
            'configDigest': module.sha256((source / module.CONFIG).read_bytes())}


if sys.argv[1] == 'exec-setup':
    print(json.dumps(exec_fixture(Path(sys.argv[2]))))
    sys.exit(0)

if sys.argv[1] == 'pilot-setup':
    pilot_root = Path(sys.argv[2])
    _, source, remote, main, _ = setup(pilot_root)
    print(json.dumps({'source': str(source), 'remote': str(remote), 'base': main,
                      'target': str(pilot_root / 'target'),
                      'configDigest': module.sha256((source / module.CONFIG).read_bytes()),
                      'parserDigest': module.sha256((source / module.POLICY).read_bytes())}))
    sys.exit(0)

if sys.argv[1] == 'exec-read':
    exec_root = Path(sys.argv[2])
    restart_input = exec_root / 'restart-provider.json'
    pilot_input = exec_root / 'pilot-provider.json'
    if pilot_input.exists():
        data = json.loads(pilot_input.read_bytes())
        BRANCH, ISSUE = data['branch'], data['issue']
        host = Host(exec_root, exec_root / 'remote.git')
        host.body = data['body']
        host.provider_data = data['routes']
    elif restart_input.exists():
        data = json.loads(restart_input.read_bytes())
        BRANCH, ISSUE = data['branch'], data['issue']
        host, _ = restart_host(exec_root, data)
    else:
        host = Host(exec_root, exec_root / 'remote.git')
    sys.exit(module.main(sys.argv[3:], host))


if sys.argv[1] in ('restart-setup', 'restart-consume'):
    print(json.dumps(restart_fixture(sys.argv[1], Path(sys.argv[2]), json.load(sys.stdin))))
    sys.exit(0)


with TemporaryDirectory(prefix='pfm-manual-') as directory:
    root = Path(directory).resolve()
    mode = sys.argv[1]
    if mode == 'round-trip':
        result = prepare_and_resume(root)
    elif mode == 'verify-prepared':
        result = exec_fixture(root)['report']
    elif mode == 'refusals':
        result = refusals(root)
    elif mode in ('high', 'low'):
        result = inline_round_trip(root, mode)
    elif mode == 'arguments':
        result = argument_refusals(root)
    elif mode == 'process-drainage':
        env = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}
        signals = {}
        for name, code, seconds in (('nonzero', 'raise SystemExit(7)', 2),
                                    ('timeout', 'import time; time.sleep(30)', 0.1)):
            with patch.object(module.os, 'killpg', wraps=os.killpg) as observed:
                try:
                    module.run_bounded([sys.executable, '-c', code], root, env, 'FIXTURE_PROCESS', seconds=seconds)
                except (module.Refused, subprocess.TimeoutExpired):
                    pass
                else:
                    raise AssertionError('Failed process was accepted')
                signals[name] = [entry.args[1] for entry in observed.call_args_list]
            assert signals[name][-1] == 0
            assert signals[name].count(signal.SIGKILL) == (name == 'timeout')
        result = signals
    elif mode.startswith('diagnostic-'):
        result = diagnostic_refusal(root, mode.removeprefix('diagnostic-'))
    else:
        result = final_lookup_refusal(root, mode)
    print(json.dumps(result))
