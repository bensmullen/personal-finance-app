import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arch, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { disposableGit } from '../supervisor/disposable-git.mjs';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const quote = (value) => JSON.stringify(value);
const profile = {
  model: 'gpt-6.2-sol', model_reasoning_effort: 'medium', approvals_reviewer: 'auto_review',
  sandbox: 'workspace-write', approval_policy: 'on-request', no_daemon: true,
  config_blob: '089bb7bc0ed83861d4e59d46df9a1edc737d53df',
};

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
  cpSync(join(repo, '.codex/hooks/pfm-hook-entry.py'), join(f.checkout, '.codex/hooks/pfm-hook-entry.py'));
  // The dormant adapter pins the reviewed V3 profile. Keep that profile in
  // the disposable checkout only, independent of the live native config.
  cpSync(fileURLToPath(new URL('./legacy-config.toml', import.meta.url)), join(f.checkout, '.codex/config.toml'));
  f.run(f.checkout, 'add', '.');
  f.run(f.checkout, 'commit', '-m', 'reviewed operator fixture source');
  f.run(f.checkout, 'push', f.remote, 'HEAD:main');
  const main = f.run(f.checkout, 'rev-parse', 'HEAD');
  const bodyPath = join(parent, 'issue.json');
  const blockers = join(parent, 'blockers.json');
  const capture = join(parent, 'cli.json');
  const deliveries = join(parent, 'cli-deliveries');
  const packageRoot = join(parent, 'package');
  mkdirSync(packageRoot, { mode: 0o700 });
  for (const name of ['bin', 'codex-path', 'codex-resources']) mkdirSync(join(packageRoot, name));
  const cli = join(packageRoot, 'bin/codex');
  const target = `${arch() === 'arm64' ? 'aarch64' : 'x86_64'}-${platform() === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu'}`;
  const manifest = join(packageRoot, 'codex-package.json');
  writeFileSync(manifest, JSON.stringify({ layoutVersion: 1, version: '0.172.0', target, variant: 'codex',
    entrypoint: 'bin/codex', execServer: 'bin/codex-exec-server', resourcesDir: 'codex-resources', pathDir: 'codex-path' }));
  const companions = ['bin/codex-code-mode-host', 'bin/codex-exec-server', 'codex-path/rg',
    ...(platform() === 'linux' ? ['codex-resources/bwrap'] : [])];
  for (const name of companions) writeFileSync(join(packageRoot, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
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
  function cliScript(tail = '', hooks = true, stage = 'closed') {
    writeFileSync(cli, `#!${node}
const fs = require('node:fs');
const {execFileSync, spawnSync} = require('node:child_process');
if (process.argv[2] === '--version') { process.stdout.write('codex-cli 0.172.0\\n'); process.exit(0); }
fs.appendFileSync(${quote(deliveries)}, 'delivered\\n');
const foreground = spawnSync(${quote(f.python)}, ['-I', '-B', '-c', 'import os; assert all(os.isatty(fd) and os.tcgetpgrp(fd) == os.getpgrp() for fd in (0,1,2))'], {stdio:'inherit'}).status === 0;
if (!foreground) throw Error('fixture foreground');
fs.writeFileSync(${quote(capture)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), body_hex: Buffer.from(process.argv.at(-1)).toString('hex'), foreground }));
${hooks ? `
const assert = require('node:assert/strict');
let toolSequence = 0;
const hook = (event, fields = {}) => JSON.parse(execFileSync(${quote(f.python)}, ['-I', '-B', event === 'PreToolUse'
 ? '.codex/hooks/pfm-hook-entry.py' : ${quote(join(f.checkout, '.codex/hooks/pfm-policy.py'))}], {
 cwd: process.cwd(), env: ${quote(f.hookEnv)}, encoding:'utf8', timeout:5000,
 input: JSON.stringify({hook_event_name:event,session_id:'cli-witness',turn_id:'one',cwd:process.cwd(),...fields})}));
const preTool = (fields) => {
 const id = 'cli-tool-' + ++toolSequence;
 return { id, response: hook('PreToolUse', {...fields, tool_use_id:id}) };
};
const stage = ${quote(stage)};
const read = path => fs.readFileSync(path, 'utf8');
const latest = () => {
 const directory = '.codex/runtime/';
 const pointer = read(directory + 'latest-task.json');
 const ref = JSON.parse(pointer);
 const bytes = read(directory + ref.path);
 assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'), ref.sha256);
 return {pointer, bytes, state: JSON.parse(bytes)};
};
const git = (...args) => execFileSync(${quote(f.realGit)}, ['-c', ${quote(`url.${f.remote}.insteadOf=https://github.com/bensmullen/personal-finance-app.git`)}, ...args],
 {env:${quote(f.env)},encoding:'utf8',timeout:5000}).trim();
const base = git('rev-parse', 'HEAD');
assert.match(hook('SessionStart').hookSpecificOutput.additionalContext, /linked_worktree=yes/);
assert.match(hook('UserPromptSubmit', {prompt:process.argv.at(-1)}).hookSpecificOutput.additionalContext, /authorization accepted/);
const prepared = latest();
assert.equal(prepared.state.PREPARED, true);
assert.equal(prepared.state.ACTIVE, false);
if (stage === 'prepared') process.exit(0);
if (stage === 'no-write') {
 assert.deepEqual(hook('Stop', {last_assistant_message:'TASK_STATUS: BLOCKED\\nBLOCKER: fixture no-write stop'}), {continue:true});
 assert.equal(git('rev-parse', 'HEAD'), base);
} else {
 const path = 'src/primary.ts';
 const before = 'original\\n';
 const after = 'fixture\\n';
 const patch = (path) => ({tool_name:'apply_patch',
  tool_input:{command:'*** Begin Patch\\n*** Update File: '+path+'\\n@@\\n-'+before+'+'+after+'*** End Patch'}});
 const deny = (state) => {
  assert.deepEqual(preTool(patch('outside.ts')).response, {hookSpecificOutput:{
   hookEventName:'PreToolUse', permissionDecision:'deny', permissionDecisionReason:'Out-of-scope edit blocked: outside.ts'}});
  assert.deepEqual(latest(), state);
  assert.equal(read(path), before);
  assert.equal(fs.existsSync('outside.ts'), false);
 };
 deny(prepared);
 const mutation = patch(path);
 const admission = preTool(mutation);
 assert.deepEqual(admission.response, {});
 const active = latest();
 assert.notEqual(active.pointer, prepared.pointer);
 assert.equal(active.state.ACTIVE, true);
 assert.equal(active.state.PREPARED, false);
 assert.equal(active.state.AUTHORIZATION_ID, prepared.state.AUTHORIZATION_ID);
 assert.equal(active.state.ADMISSION_TOOL_USE_ID, admission.id);
 deny(active);
 if (stage === 'active') process.exit(0);
 fs.writeFileSync(path, after);
 assert.equal(read(path), after);
 assert.deepEqual(hook('PostToolUse', {...mutation, tool_use_id:admission.id}), {});
 assert.deepEqual(latest(), active);
 const branch = ${quote(branch)};
 const push = {tool_name:'Bash',tool_input:{command:'git push -u origin '+branch}};
 for (const [command, ...args] of [
  ['git add -- '+path, 'add', '--', path],
  ["git commit -m 'fixture admitted mutation'", 'commit', '-m', 'fixture admitted mutation'],
 ]) {
  const operation = {tool_name:'Bash',tool_input:{command}};
  const admitted = preTool(operation);
  assert.deepEqual(admitted.response, {});
  git(...args);
  assert.deepEqual(hook('PostToolUse', {...operation, tool_use_id:admitted.id}), {});
 }
 assert.deepEqual(hook('PermissionRequest', {tool_name:'Bash',tool_input:{command:'git push -u origin codex/other'}}), {
  hookSpecificOutput:{hookEventName:'PermissionRequest',decision:{
   behavior:'deny',message:'Unsafe push blocked: push may target only the current task branch'}}});
 const admittedPush = preTool(push);
 assert.deepEqual(admittedPush.response, {});
 const pushEvent = {...push, tool_use_id:admittedPush.id};
 assert.deepEqual(hook('PermissionRequest', pushEvent), {
  hookSpecificOutput:{hookEventName:'PermissionRequest',decision:{behavior:'allow'}}});
 git('push', '-u', 'origin', branch);
 assert.deepEqual(hook('PostToolUse', pushEvent), {});
 const head = git('rev-parse', 'HEAD');
 assert.notEqual(head, base);
 assert.equal(git('symbolic-ref', '--short', 'HEAD'), branch);
 assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), '');
 assert.equal(git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'), 'origin/'+branch);
 assert.equal(git('rev-parse', '@{u}'), head);
 assert.equal(git('ls-remote', '--refs', 'origin', 'refs/heads/'+branch), head+'\\trefs/heads/'+branch);
 assert.deepEqual(hook('Stop',{last_assistant_message:'TASK_STATUS: COMPLETE\\nACCEPTANCE_STATUS: SATISFIED'}), {continue:true});
}
const closed = latest();
assert.notEqual(closed.pointer, prepared.pointer);
assert.equal(closed.state.ACTIVE, false);
assert.equal(closed.state.PREPARED, false);
assert.equal(closed.state.AUTHORIZATION_ID, prepared.state.AUTHORIZATION_ID);
assert.equal(closed.state.BASE_HEAD, base);
assert.match(closed.state.TASK_IDENTITY, /^contract:[a-f0-9]{64}$/);
assert.equal(closed.state.TASK_IDENTITY, prepared.state.TASK_IDENTITY);
assert.equal(Object.hasOwn(closed.state, 'TASK_ISSUE'), false);
assert.equal(Object.hasOwn(closed.state, 'TASK_ATTACHMENT'), false);
` : ''}
${tail}
`, { mode: 0o700 });
  }
  cliScript();
  const request = { issue: 400, body_sha256: digest(body), branch, main, source: f.checkout, source_roots: [],
    target: join(parent, 'target'), mode: 'new', head: null, prior_base: null, prior_owner: null,
    cli, cli_version: '0.172.0', cli_sha256: digest(readFileSync(cli)),
    profile: { ...profile }, runtime: { root: packageRoot, target, manifest_sha256: digest(readFileSync(manifest)),
      members: Object.fromEntries(['bin/codex', ...companions].map((name) => [name, digest(readFileSync(join(packageRoot, name)))])) },
    git: f.git, bash: f.bash, python: f.python, gh };
  const harness = join(parent, 'harness.mjs');
  writeFileSync(harness, `import { operatorTaskStart } from ${quote(join(f.checkout, 'tools/codex/goal-framework/adapters/operator-task-start.mjs'))};
import { readFileSync } from 'node:fs';
try {
 const r = JSON.parse(readFileSync(${quote(requestPath)}, 'utf8'));
 const result = operatorTaskStart(r, { launch: process.argv[2] === 'launch' });
 process.stdout.write(JSON.stringify(result) + '\\n');
} catch (error) { process.stderr.write(error.message); process.exitCode = 1; }
`);
  function invoke(changes = {}, launch = false, confirmed = false, injectedEnv = {}, terminalKind = 'controlling') {
    const saved = { ...request, ...changes };
    // Explicit test reapproval after a test edits the pinned main member.
    if (Object.hasOwn(changes, 'cli_sha256') && !Object.hasOwn(changes, 'runtime'))
      saved.runtime = { ...saved.runtime, members: { ...saved.runtime.members, 'bin/codex': saved.cli_sha256 } };
    writeFileSync(requestPath, JSON.stringify(saved));
    // A real pseudo-terminal supplies synthetic human input only in this
    // disposable fixture. Production contains no confirmation callback/bypass.
    const terminal = `
import errno, os, pty, re, select, signal, subprocess, sys, time
outer_error = os.dup(2)
if sys.argv[4] == 'noncontrolling':
    master, slave = pty.openpty()
    child = subprocess.Popen(sys.argv[1:3] + ['launch'], stdin=slave, stdout=slave, stderr=slave)
    pid = child.pid
    os.close(slave)
else:
    pid, master = pty.fork()
    if pid == 0:
        if sys.argv[4] == 'stderr-pipe': os.dup2(outer_error, 2)
        if sys.argv[4] == 'background':
            other = os.fork()
            if other:
                _, code = os.waitpid(other, 0)
                os._exit(os.waitstatus_to_exitcode(code))
            os.setpgid(0, 0)
        os.execv(sys.argv[1], sys.argv[1:3] + ['launch'])
data = b''
sent = False
status = None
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
                approved = match[1]
                wrong = approved[:-1] + (b'1' if approved[-1:] == b'0' else b'0')
                os.write(master, b'LAUNCH ' + (approved if sys.argv[3] == 'yes' else wrong) + b'\\n')
                sent = True
        else:
            waited, code = os.waitpid(pid, os.WNOHANG)
            if waited:
                status = os.waitstatus_to_exitcode(code)
                break
    if status is None:
        waited, code = os.waitpid(pid, os.WNOHANG)
        while not waited and time.monotonic() < deadline:
            time.sleep(0.01)
            waited, code = os.waitpid(pid, os.WNOHANG)
        if not waited:
            os.killpg(pid, signal.SIGKILL)
            _, code = os.waitpid(pid, 0)
        status = os.waitstatus_to_exitcode(code)
    sys.stdout.buffer.write(data)
    sys.stderr.buffer.write(data if status else b'')
    sys.exit(status)
finally:
    os.close(master)
    os.close(outer_error)
`;
    // disposableGit's controls belong to its Git transport, not the outer
    // operator process, which must exercise the production injection refusal.
    const outerEnv = { ...f.env, PATH: '/usr/bin:/bin' };
    delete outerEnv.GIT_CONFIG_NOSYSTEM;
    delete outerEnv.GIT_CONFIG_GLOBAL;
    const usePty = launch && terminalKind !== 'pipe';
    return spawnSync(usePty ? f.python : node, usePty ? ['-I', '-B', '-c', terminal, node, harness, confirmed ? 'yes' : 'no', terminalKind] : [harness, launch ? 'launch' : 'prepare'],
      { env: { ...outerEnv, ...injectedEnv }, timeout: 20000, maxBuffer: 32 * 1024, encoding: 'utf8' });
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
  function changeHistoryOnFetch(path) {
    const original = readFileSync(f.git, 'utf8');
    const quotedPath = "'" + path.replaceAll("'", "'\\''") + "'";
    const prefix = `for arg in "$@"; do
if [ "$arg" = fetch ]; then printf ' ' >> ${quotedPath}; fi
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
      receipt_sha256: 'absent', owner: null, authorization_id: null, contract_identity: null } };
  }
  const hook = (event, fields = {}) => JSON.parse(execFileSync(f.python, ['-I', '-B', join(f.checkout, '.codex/hooks/pfm-policy.py')],
    { cwd: request.target, env: f.hookEnv, encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ hook_event_name: event, session_id: 'operator-hook-fixture', turn_id: 'turn-1', cwd: request.target, ...fields }) }));
  return { ...f, main, request, invoke, issue, changeIssueOnRead, moveRemoteOnRead, changeHistoryOnFetch, body, bodyPath, blockers, capture, deliveries, cliScript, published, hook, node };
}
