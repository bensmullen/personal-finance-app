import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { qualify, commentBody, REPOSITORY, REVIEW_BOT, PILOT_LABEL } from './review-fix-pilot.mjs';
const head = 'b'.repeat(40);
const receipt = (status='completed', commit=head, unresolved=true) =>
  '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ' +
  JSON.stringify({ code_review: { status, commit_sha: commit,
    has_any_findings: true, has_unresolved_findings: unresolved } }) + ' -->';
function caseData() {
  const reviewComment = { id: 123, user: { login: REVIEW_BOT, type: 'Bot' }, body: receipt() };
  return { event: { action: 'edited', repository: { full_name: REPOSITORY },
    issue: { number: 9, pull_request: {} }, comment: { id: 123 } },
    reviewComment, pr: { number: 9, state: 'open', draft: false,
      base: { ref: 'main', repo: { full_name: REPOSITORY } },
      head: { ref: 'agent/native-autofix-pilot-example', repo: { full_name: REPOSITORY }, sha: head },
      labels: [{ name: PILOT_LABEL }] },
    changedFiles: [{ filename: 'docs/development/native-autofix-pilot/example.md', status: 'modified' }],
    comments: [reviewComment] };
}
describe('native review-to-fix MVP', () => {
  it('admits only a genuine current-head review and produces the native request', () => {
    assert.deepEqual(qualify(caseData()), {eligible:true,reason:'READY',pr:9,head});
    assert.match(commentBody(head), /^@codex address that feedback/);
  });
  it('rejects non-final, stale, clear, duplicate requests', () => {
    let x=caseData(); x.reviewComment.body=receipt('running');
    assert.equal(qualify(x).reason,'REVIEW_NOT_ACTIONABLE_AT_HEAD');
    x=caseData(); x.reviewComment.body=receipt('completed','a'.repeat(40));
    assert.equal(qualify(x).reason,'REVIEW_NOT_ACTIONABLE_AT_HEAD');
    x=caseData(); x.reviewComment.body=receipt('completed',head,false);
    assert.equal(qualify(x).reason,'REVIEW_NOT_ACTIONABLE_AT_HEAD');
    x=caseData(); x.comments.push({user:{login:'attacker',type:'User'}, body:commentBody(head)});
    assert.equal(qualify(x).reason,'READY', 'spoofed duplicate must not suppress automation');
    x=caseData(); x.comments.push({user:{login:'github-actions[bot]',type:'Bot'},body:commentBody(head)});
    assert.equal(qualify(x).reason,'ALREADY_REQUESTED');
    x=caseData(); x.comments.push({user:{login:'github-actions[bot]',type:'Bot'},body:'<!-- pfm-native-autofix-pilot:v1 head='+head+' -->'});
    assert.equal(qualify(x).reason,'READY', 'only an exact request suppresses another request');
  });
  it('rejects wrong bot, spoofed repo, fork, broad scope and nonopted in PRs', () => {
    for (const mutate of [
      x => x.reviewComment.user.login='attacker',
      x => x.reviewComment.user.type='User',
      x => x.event.repository.full_name='attacker/fork',
      x => x.pr.head.repo.full_name='attacker/fork',
      x => x.pr.base.ref='feature',
      x => x.pr.head.ref='codex/financial-task',
      x => x.pr.draft=true,
      x => x.pr.state='closed',
      x => x.pr.labels=[],
      x => x.changedFiles.push({filename:'src/state/index.ts',status:'modified'}),
      x => x.changedFiles.push({filename:'docs/development/native-autofix-pilot/AGENTS.md',status:'added'}),
      x => x.changedFiles.push({filename:'docs/development/native-autofix-pilot/unsafe.mjs',status:'added'}),
      x => x.changedFiles.push({filename:'docs/development/native-autofix-pilot/subdir/readme.md',status:'added'}),
      x => x.changedFiles[0].previous_filename='src/state/index.ts',
      x => x.event.comment.id=222,
      x => x.reviewComment.body='<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {} -->'
    ]) {const x=caseData(); mutate(x);assert.equal(qualify(x).eligible,false);}
  });
});
