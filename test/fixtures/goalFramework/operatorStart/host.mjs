import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { disposableGit } from '../supervisor/disposable-git.mjs';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const quote = (value) => JSON.stringify(value);

// All transport substitutions live exclusively in the test fixture. Production
// has neither a test-environment switch nor an alternate repository/provider.
export function operatorHost(parent) {
  const f = disposableGit(parent);
  const node = realpathSync(process.execPath);
  mkdirSync(join(f.checkout, 'tools/codex'), { recursive: true });
  mkdirSync(join(f.checkout, '.codex/hooks'), { recursive: true });
  cpSync(join(repo, 'tools/codex/goal-framework'), join(f.checkout, 'tools/codex/goal-framework'), { recursive: true });
  cpSync(join(repo, 'tools/codex/bootstrap-pr.sh'), join(f.checkout, 'tools/codex/bootstrap-pr.sh'));
  cpSync(join(repo, '.codex/hooks/pfm-policy.py'), join(f.checkout, '.codex/hooks/pfm-policy.py'));
  f.run(f.checkout, 'add', '.');
  f.run(f.checkout, 'commit', '-m', 'reviewed operator fixture source');
  f.run(f.checkout, 'push', f.remote, 'HEAD:main');
  const main = f.run(f.checkout, 'rev-parse', 'HEAD');
  const bodyPath = join(parent, 'issue.json');
  const blockers = join(parent, 'blockers.json');
  const capture = join(parent, 'cli.json');
  const cli = join(parent, 'codex');
  const gh = join(parent, 'gh');
  const requestPath = join(parent, 'request.json');
  const branch = 'codex/operator-fixture';
  const body = `PFM_TASK_V3\nTASK_KIND: framework\nTARGET_BRANCH: ${branch}\nDEPENDENCY_POLICY: locked\n\nALLOWED_PATHS:\n- src/primary.ts\n\nOBJECTIVE:\nExact café 日本語 input.\n\nACCEPTANCE:\nKeep every UTF8 byte.\n`;
  const savedIssue = { number: 400, url: 'https://api.github.com/repos/bensmullen/personal-finance-app/issues/400',
    html_url: 'https://github.com/bensmullen/personal-finance-app/issues/400', state: 'open', locked: false, body };
  writeFileSync(bodyPath, JSON.stringify(savedIssue));
  writeFileSync(blockers, '[]');
  writeFileSync(gh, `#!${node}
const fs = require('node:fs');
const endpoint = process.argv.at(-1);
process.stdout.write(fs.readFileSync(endpoint.includes('/dependencies/') ? ${quote(blockers)} : ${quote(bodyPath)}));
`, { mode: 0o700 });
  function cliScript(tail = '') {
    writeFileSync(cli, `#!${node}
const fs = require('node:fs');
if (process.argv[2] === '--version') { process.stdout.write('codex-cli 1.2.3\\n'); process.exit(0); }
fs.writeFileSync(${quote(capture)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), body_hex: Buffer.from(process.argv.at(-1)).toString('hex') }));
${tail}
`, { mode: 0o700 });
  }
  cliScript();
  const request = { issue: 400, body_sha256: digest(body), branch, main, source: f.checkout, source_roots: [],
    target: join(parent, 'target'), mode: 'new', head: null, prior_base: null, prior_owner: null,
    cli, cli_version: '1.2.3', cli_sha256: digest(readFileSync(cli)), git: f.git, bash: f.bash, python: f.python, gh };
  const harness = join(parent, 'harness.mjs');
  writeFileSync(harness, `import { operatorTaskStart } from ${quote(join(f.checkout, 'tools/codex/goal-framework/adapters/operator-task-start.mjs'))};
import { readFileSync } from 'node:fs';
try {
 const r = JSON.parse(readFileSync(${quote(requestPath)}, 'utf8'));
 const result = operatorTaskStart(r, { launch: process.argv[2] === 'launch' });
 process.stdout.write(JSON.stringify(result) + '\\n');
} catch (error) { process.stderr.write(error.message); process.exitCode = 1; }
`);
  function invoke(changes = {}, launch = false, confirmed = false) {
    writeFileSync(requestPath, JSON.stringify({ ...request, ...changes }));
    // A real pseudo-terminal supplies synthetic human input only in this
    // disposable fixture. Production contains no confirmation callback/bypass.
    const terminal = `
import errno, os, pty, re, select, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:3] + ['launch'], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
data = b''
sent = False
deadline = time.monotonic() + 18
try:
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO: break
                raise
            if not chunk: break
            data += chunk
            if len(data) > 32768: raise ValueError('fixture output bound')
            match = re.search(rb'Type LAUNCH ([a-f0-9]{64})', data)
            if match and not sent:
                os.write(master, b'LAUNCH ' + match[1] + b'\\n' if sys.argv[3] == 'yes' else b'NO\\n')
                sent = True
        elif child.poll() is not None: break
    try:
        status = child.wait(timeout=max(0.1, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        child.kill()
        status = child.wait(timeout=1)
    sys.stdout.buffer.write(data)
    sys.stderr.buffer.write(data if status else b'')
    sys.exit(status)
finally:
    os.close(master)
    if child.poll() is None: child.kill()
`;
    return spawnSync(launch ? f.python : node, launch ? ['-I', '-B', '-c', terminal, node, harness, confirmed ? 'yes' : 'no'] : [harness, 'prepare'],
      { env: { ...f.env, PATH: '/usr/bin:/bin' }, timeout: 20000, maxBuffer: 32 * 1024, encoding: 'utf8' });
  }
  function issue(changes) { writeFileSync(bodyPath, JSON.stringify({ ...savedIssue, ...changes })); }
  function changeIssueOnRead(number) {
    const counter = join(parent, 'issue-reads');
    writeFileSync(counter, '0');
    writeFileSync(gh, `#!${node}
const fs = require('node:fs');
if (!process.argv.at(-1).includes('/dependencies/')) {
 const n = Number(fs.readFileSync(${quote(counter)}, 'utf8')) + 1;
 fs.writeFileSync(${quote(counter)}, String(n));
 if (n === ${number}) { const issue = JSON.parse(fs.readFileSync(${quote(bodyPath)})); issue.state = 'closed'; fs.writeFileSync(${quote(bodyPath)}, JSON.stringify(issue)); }
}
process.stdout.write(fs.readFileSync(process.argv.at(-1).includes('/dependencies/') ? ${quote(blockers)} : ${quote(bodyPath)}));
`, { mode: 0o700 });
  }
  function moveRemoteOnRead(number, head) {
    const counter = join(parent, 'ref-reads');
    writeFileSync(counter, '0');
    const original = readFileSync(f.git, 'utf8');
    const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    const prefix = `
for arg in "$@"; do
 if [ "$arg" = ls-remote ]; then
  n=$(cat ${shellQuote(counter)})
  n=$((n + 1))
  printf '%s' "$n" > ${shellQuote(counter)}
  if [ "$n" = ${number} ]; then
   ${shellQuote(f.realGit)} --git-dir ${shellQuote(f.remote)} update-ref ${shellQuote('refs/heads/' + branch)} ${shellQuote(head)} || exit $?
  fi
 fi
done
`;
    writeFileSync(f.git, original.replace('\n', '\n' + prefix), { mode: 0o700 });
  }
  function published() {
    f.run(request.target, 'push', f.remote, `HEAD:refs/heads/${branch}`);
    f.run(f.checkout, '-c', `url.${f.remote}.insteadOf=https://github.com/bensmullen/personal-finance-app.git`, 'fetch', 'origin');
    f.run(request.target, 'branch', `--set-upstream-to=origin/${branch}`, branch);
    const head = f.run(request.target, 'rev-parse', 'HEAD');
    return { mode: 'resume', head, prior_owner: { stopped: true, published_head: head, local_head: head,
      receipt_sha256: 'absent', owner: 'fixture-stopped-owner', authorization_id: 'fixture-prior',
      contract_identity: 'contract:' + digest(body.trim()) } };
  }
  const hook = (event, fields = {}) => JSON.parse(execFileSync(f.python, ['-I', '-B', join(f.checkout, '.codex/hooks/pfm-policy.py')],
    { cwd: request.target, env: f.hookEnv, encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ hook_event_name: event, session_id: 'operator-hook-fixture', turn_id: 'turn-1', cwd: request.target, ...fields }) }));
  return { ...f, main, request, invoke, issue, changeIssueOnRead, moveRemoteOnRead, body, bodyPath, blockers, capture, cliScript, published, hook, node };
}
