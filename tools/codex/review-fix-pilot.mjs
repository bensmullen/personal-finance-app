/** Native Codex review-to-fix MVP: only nonfinancial, explicitly opted-in docs PRs.
 * Does not write source or grant V3 authority; the only write is a native
 * "@codex address that feedback" comment, which may or may not be honored
 * when posted by github-actions[bot]. That behavior is under qualification. */
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

export const REPOSITORY = 'bensmullen/personal-finance-app';
export const REVIEW_BOT = 'chatgpt-codex-connector[bot]';
export const PILOT_LABEL = 'pfm-native-autofix-pilot';
export const PILOT_BRANCH = 'agent/native-autofix-pilot-';
export const PILOT_PREFIX = 'docs/development/native-autofix-pilot/';
export const MARKER = '<!-- pfm-native-autofix-pilot:v1';
const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const id = n => Number.isSafeInteger(n) && n > 0;

export function qualify({ event, reviewComment, pr, changedFiles, comments }) {
  if (!event || !reviewComment || !pr || !Array.isArray(changedFiles) || !Array.isArray(comments))
    return { eligible: false, reason: 'INPUT_MISSING' };
  if (event.repository?.full_name !== REPOSITORY || event.issue?.pull_request == null ||
      !id(event.issue.number) || !id(event.comment?.id) ||
      event.comment.id !== reviewComment.id || !['created', 'edited'].includes(event.action))
    return { eligible: false, reason: 'UNTRUSTED_EVENT' };
  if (reviewComment.user?.login !== REVIEW_BOT || reviewComment.user?.type !== 'Bot' ||
      typeof reviewComment.body !== 'string' || reviewComment.body.length > 24000 ||
      !reviewComment.body.startsWith('<!-- codex-pull-request-review-summary -->'))
    return { eligible: false, reason: 'NOT_CODEX_REVIEW' };
  if (pr.number !== event.issue.number || pr.state !== 'open' || pr.draft !== false ||
      pr.base?.ref !== 'main' || pr.base?.repo?.full_name !== REPOSITORY ||
      pr.head?.repo?.full_name !== REPOSITORY || !sha(pr.head?.sha) ||
      typeof pr.head?.ref !== 'string' || !pr.head.ref.startsWith(PILOT_BRANCH) ||
      !Array.isArray(pr.labels) || !pr.labels.some(l => l.name === PILOT_LABEL))
    return { eligible: false, reason: 'PR_NOT_OPTED_IN' };
  if (changedFiles.length === 0 || changedFiles.length > 12 ||
      changedFiles.some(f => typeof f.filename !== 'string' ||
        !f.filename.startsWith(PILOT_PREFIX) ||
        !/^docs\/development\/native-autofix-pilot\/[a-z0-9_-]+\.md$/i.test(f.filename) ||
        /\/AGENTS\.md$/i.test(f.filename) || f.status === 'removed' ||
        f.previous_filename !== undefined))
    return { eligible: false, reason: 'UNSAFE_CHANGED_PATH' };
  const found = [...reviewComment.body.matchAll(/<!-- codex-review-state:v1 (\{[^\n]*\}) -->/g)];
  if (found.length !== 1) return { eligible: false, reason: 'REVIEW_STATE_MISSING' };
  let state;
  try { state = JSON.parse(found[0][1]); }
  catch { return { eligible: false, reason: 'REVIEW_STATE_INVALID' }; }
  const review = state?.code_review;
  if (!review || review.status !== 'completed' ||
      review.has_any_findings !== true || review.has_unresolved_findings !== true ||
      review.commit_sha !== pr.head.sha)
    return { eligible: false, reason: 'REVIEW_NOT_ACTIONABLE_AT_HEAD' };
  if (comments.some(c => c.user?.login === 'github-actions[bot]' && c.user?.type === 'Bot' &&
      c.body === commentBody(pr.head.sha)))
    return { eligible: false, reason: 'ALREADY_REQUESTED' };
  return { eligible: true, reason: 'READY', pr: pr.number, head: pr.head.sha };
}

export function commentBody(head) {
  if (!sha(head)) throw new Error('Invalid pinned review HEAD');
  return '@codex address that feedback\n\n' + MARKER + ' head=' + head + ' -->\n\n' +
    'Opt-in native MVP: address only the Codex findings at the reviewed HEAD, ' +
    'edit only the existing reviewed flat Markdown files under ' +
    'docs/development/native-autofix-pilot/; never edit AGENTS.md, add, rename, ' +
    'move or delete files, modify application/financial/framework code, ' +
    'create branches/issues, or merge. ' +
    'If these constraints cannot be met, stop without modification. ' +
    'This comment is NOT PFM V3 writer authorization.';
}

function gh(endpoint, method = 'GET', body) {
  const args = ['api', '--method', method, 'repos/' + REPOSITORY + '/' + endpoint];
  if (body !== undefined) args.push('--input', '-');
  const answer = spawnSync('gh', args, { encoding: 'utf8',
    input: body === undefined ? undefined : JSON.stringify(body),
    timeout: 15000, maxBuffer: 1024 * 1024 });
  if (answer.status !== 0 || answer.error)
    throw new Error('GitHub API failed for: ' + method + ' ' + endpoint);
  return JSON.parse(answer.stdout || '{}');
}
function pages(path) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const rows = gh(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    if (!Array.isArray(rows)) throw new Error('GitHub returned unexpected pagination');
    all.push(...rows);
    if (rows.length < 100) return all;
  }
  throw new Error('Exceeded bounded pagination');
}
async function main() {
  if (!process.env.GITHUB_EVENT_PATH) throw new Error('GITHUB_EVENT_PATH missing');
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const result = { eligible: false, reason: 'UNTRUSTED_EVENT' };
  if (event.repository?.full_name === REPOSITORY && id(event.issue?.number) &&
      event.issue?.pull_request != null && id(event.comment?.id) &&
      event.comment?.user?.login === REVIEW_BOT) {
    const number = event.issue.number;
    const reviewComment = gh('issues/comments/' + event.comment.id);
    const pr = gh('pulls/' + number);
    const changedFiles = pages('pulls/' + number + '/files');
    const comments = pages('issues/' + number + '/comments');
    Object.assign(result, qualify({ event, reviewComment, pr, changedFiles, comments }));
    if (result.eligible && process.env.PFM_AUTOFIX_PILOT_POST === 'true') {
      const freshPr = gh('pulls/' + number);
      const latest = pages('issues/' + number + '/comments');
      const final = qualify({ event, reviewComment, pr: freshPr, changedFiles, comments: latest });
      if (!final.eligible || freshPr.head.sha !== pr.head.sha)
        throw new Error('Pilot eligibility changed before posting');
      gh('issues/' + number + '/comments', 'POST', { body: commentBody(pr.head.sha) });
      result.posted = true;
    }
  }
  const message = '### Native review-to-fix pilot\nDecision: ' + result.reason +
    '\nEligible: ' + result.eligible + '\nNative fix request posted: ' +
    (result.posted === true) + '\nNo direct source edits performed.\n';
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, message);
  process.stdout.write(message);
}
if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href)
  main().catch(e => { process.stderr.write(e.message + '\n'); process.exitCode = 1; });
