"""CI-only synthetic host transport. Never imported by the production hook."""
import importlib.util
import io
import json
import os
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
policy = Path(__file__).resolve().parents[3] / '.codex/hooks/pfm-policy.py'
spec = importlib.util.spec_from_file_location('native_ci_fixture_policy', policy)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

# Exercise the authenticated production issue path. Only this test harness
# substitutes the external transport; a production environment fixture is
# expressly forbidden from admitting a native CI task.
issue_file = Path(os.environ.pop('PFM_POLICY_TEST_ISSUE_BODY_FILE'))
origin = os.environ.pop('PFM_POLICY_TEST_ORIGIN')
actual_git = module.run_git


def fixture_git(args, cwd, bounded=False):
    if args[:2] == ['remote', 'get-url'] and args[-1] == 'origin':
        return module.subprocess.CompletedProcess(args, 0, origin + '\n', '')
    return actual_git(args, cwd, bounded)


module.run_git = fixture_git


class Response(io.BytesIO):
    def __init__(self, request, value):
        super().__init__(json.dumps(value).encode())
        self.url = request.full_url

    def geturl(self):
        return self.url


def fixture_response(request, timeout=None):
    route = request.full_url.split('/repos/' + module.APPROVED_REPOSITORY + '/', 1)[1]
    if route.startswith('issues/'):
        return Response(request, {'number': int(route.split('/')[1]), 'title': 'Synthetic original issue',
                                  'state': 'open', 'body': issue_file.read_text()})
    runtime = Path.cwd() / '.codex/runtime'
    pointer = json.loads((runtime / 'latest-task.json').read_text())
    state = json.loads((runtime / pointer['path']).read_text())
    ci = state['NATIVE_CI']
    # PostToolUse sees the independent live provider result before recording
    # the observation in its receipt. Subsequent rechecks use the recorded row.
    live = os.environ.get('PFM_NATIVE_FIXTURE_LIVE_REPORT')
    row = json.loads(live) if live else ci['history'][-1]
    repo = {'id': 18, 'full_name': module.APPROVED_REPOSITORY}
    head = {'sha': row['head'], 'ref': state['TARGET_BRANCH'], 'repo': repo}
    base = {'sha': row['base'], 'ref': 'main', 'repo': repo}
    run = {'id': row['run'], 'run_attempt': row['attempt'], 'status': 'completed',
           'workflow_id': row['workflow'], 'check_suite_id': row['check_suite'],
           'conclusion': 'success' if row['status'] == 'PASS' else 'failure',
           'event': 'pull_request', 'path': '.github/workflows/test.yml', 'head_sha': row['head'],
           'head_branch': state['TARGET_BRANCH'], 'repository': repo, 'head_repository': repo,
           'pull_requests': [{'number': ci['pr'], 'head': head, 'base': base}]}
    if route == f"pulls/{ci['pr']}":
        value = {'number': ci['pr'], 'state': 'open', 'draft': True, 'head': head, 'base': base,
                 'merge_commit_sha': row['integration']}
        if os.environ.get('PFM_NATIVE_FIXTURE_PR_CHANGED'):
            value['head'] = {**head, 'sha': 'f' * 40}
    elif route == f"actions/runs/{row['run']}":
        value = run
    elif route.startswith('actions/workflows/test.yml/runs?'):
        value = {'total_count': 1, 'workflow_runs': [run]}
    elif route.startswith(f"actions/runs/{row['run']}/attempts/{row['attempt']}/jobs?"):
        jobs = [{**job, 'run_id': row['run'], 'run_attempt': row['attempt'],
                 'head_sha': row['head'], 'status': 'completed'} for job in row['jobs']]
        if os.environ.get('PFM_NATIVE_FIXTURE_JOB_CHANGED'):
            jobs[0]['id'] += 1000
        value = {'total_count': len(jobs), 'jobs': jobs}
    else:
        raise AssertionError('Unexpected fixture request')
    return Response(request, value)


class FixtureOpener:
    open = staticmethod(fixture_response)


module.urllib.request.build_opener = lambda *handlers: FixtureOpener()
module.urllib.request.urlopen = fixture_response
if not os.environ.get('PFM_NATIVE_FIXTURE_NO_TOKEN'):
    os.environ['GH_TOKEN'] = 'synthetic-fixture-token'
else:
    os.environ.pop('GH_TOKEN', None)
    os.environ.pop('GITHUB_TOKEN', None)
if os.environ.get('PFM_NATIVE_FIXTURE_EXPIRE_WALL'):
    actual_time = time.time
    module.time.time = lambda: actual_time() + module.NATIVE_CI_SECONDS + 60
elif os.environ.get('PFM_NATIVE_FIXTURE_EXPIRE_PROBE'):
    actual_time = time.time
    module.time.time = lambda: actual_time() + module.NATIVE_CI_PROBE_SECONDS + 1
if len(sys.argv) == 4 and sys.argv[1] == '--pre-tool-entry':
    module.ADMISSION_DEADLINE = float(sys.argv[2])
    module.ADMISSION_ENTRY_ROOT = Path(sys.argv[3]).resolve()
module.main()
