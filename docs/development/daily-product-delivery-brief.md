# Daily Product & Delivery Brief

**Format approved by the PM:** December 10, 2026.  
**Refinement:** December 10 trial feedback — shorter, more strategic and future-focused; not a GitHub status report.  
**Owner:** ChatGPT product architecture and independent review partner.  
**Status:** reporting guide; revised trial for PM feedback.  
**Authority:** non-normative. This guide creates no product requirements, task authorization, milestone gates, or merge permission.

## Purpose and editorial filter

Help the PM decide where the product should go next, what could prevent it getting there, and where attention or investment will have the greatest effect. The PM already checks GitHub for routine merges. GitHub is evidence for the brief, not its subject.

Normally use **250–350 words**, with roughly two-thirds devoted to the road ahead, upcoming decisions, tradeoffs and opportunities. These are editorial targets, not new validation gates. Retain the six sections below, normally one or two sentences each; give the roadmap more space than the retrospective. Quiet days should be shorter. Do not add a long explanation of the reporting method alongside the report.

Include an item only if it changes a PM decision, roadmap sequencing, expected user value, material delivery confidence, risk, or allocation of effort. Translate technical findings into that consequence. Omit routine PR/merge queues, CI colors, test counts, commit hashes, file paths, repair instructions and engineering-owned blockers unless their product consequence meets this filter. Use plain-language capability names rather than milestone codes or issue numbers in the narrative. Preserve inline evidence links without reproducing audit details.

Use a compact date/cutoff and comparison label in **America/Denver**. Compare with the last successfully delivered brief, not an assumed 24-hour window. Label the first baseline and any unavailable prior report. Separate event dates from record-update dates. Disclose material freshness or coverage limitations briefly. A revised example using the same baseline must not imply another day's progress.

## The six sections

### 1. Strategic outlook & your decisions

Lead with the most important judgment about the product's direction and the next meaningful user outcome. Identify only decisions the PM actually needs to make now, or a concrete approaching decision with its trigger and a recommendation. Distinguish immediate action from a watch item. Do not manufacture a decision, repeat settled approvals, or transfer ordinary engineering choices to the PM. State when no immediate product decision is needed.

### 2. What changed for the product

Use one or two material outcomes since the comparison point and explain what they enable next. Distinguish an accepted usable capability from foundational progress or an unaccepted candidate. Financial risk reduction and user feedback can matter without a feature launch. Do not turn this section into an implementation log. A revised same-day example can summarize the established baseline but must label it as such.

### 3. Road ahead

Explain the next two or three meaningful capability horizons, using Now / Next / Later where helpful. Show what each unlocks for users, the dependency that governs the transition, and the uncertainty most likely to change the sequence. Preserve the approved roadmap: parallel tracks are not automatically one serial chain, and advanced capabilities are not automatically alpha prerequisites. Keep unresolved usability and release commitments visible. Do not invent dates, percentages, a proven critical path, or an on-track schedule assessment without an agreed baseline. Say what evidence would improve confidence.

### 4. Scope & tradeoffs

Surface material expansion or cumulative drift and recommend continue, contain, defer, or reconsider. Distinguish required completion and rework from approved expansion and unapproved drift. State the product benefit, milestone/opportunity cost and consequence of deferral. Explain any genuine technical-debt mechanism; delayed convenience or functionality is not automatically debt. Distinguish recommendations from approved decisions. Do not silently change supported financial meaning or release obligations.

### 5. Delivery leverage & learning

Explain only the process issue or investment that materially changes future delivery capacity, quality, cost or PM attention. Prefer evidence of fewer interruptions, less rework and faster independently accepted capabilities over counts of tools or PRs. Savings not measured remain unmeasured. Surface a lesson-promotion recommendation only when its practical consequence warrants PM attention; routine candidate curation remains ChatGPT-owned and follows the existing evidence-change triggers. Do not list unchanged candidates, add duplicate rules, or infer promotion/codification from a recommendation. On unchanged days, keep this section to one line rather than repeat the queue.

### 6. Parallel opportunities

Recommend at most two useful preparations or independent outcomes that reduce a future bottleneck without diverting the current integration owner or overloading review. Explain their strategic payoff and the essential ownership boundary, not a file list. Distinguish a recommendation or read-only investigation from an authorized implementation. Do not assign new work, imply local readiness, or reopen paused efforts through the brief.

## Evidence, cost and delivery boundaries

Start with the prior brief, relevant roadmap/dependency commitments, current acceptance records and changed decisions. Refresh only the live GitHub facts needed to support material claims. Reuse unchanged policies/specifications when their observed revision or blob is unchanged, plus recorded independent audits and existing CI summaries. Follow necessary pagination and disclose incomplete evidence. Do not reread every issue, fetch every artifact, audit every diff, poll CI, run tests or dispatch workflows merely to produce the brief.

Facts, recorded reviews, inference and recommendations must remain distinguishable. A merge or green CI does not establish user acceptance; later verified decisions supersede stale issue prose. Mandatory commitments remain binding unless explicitly changed. Carry forward unresolved PM decisions and their consequences until completed, canceled or superseded, but do not repeat unchanged strategic advice as though it were a new finding. Material safety, privacy or financial-correctness risks are never hidden for brevity.

Use the delivered report as the lightweight comparison record. No daily GitHub issue, commit, dashboard, duplicate status database, instrumentation project or additional approval gate. A broader weekly pass may replace one daily brief, using the same six sections to review cumulative scope, aging commitments, user evidence and framework return on effort. Recurring delivery and timing remain separate from this format trial; do not activate a schedule merely because the guide changes.

The PM owns priorities, controlled product/financial commitments, material risk/spend approvals, user acceptance and merges. ChatGPT owns technical recommendations, dependency coordination, task preparation, independent review and learning curation. Codex owns approved implementation and ordinary in-grant technical decisions. Reporting grants none of these authorities to another party. Use only synthetic/sanitized project information.

Relevant authorities: [AGENTS](../../AGENTS.md), [handoff policy](handoff-authoring-policy.md), [verification policy](verification-policy.md), [milestone issue policy](milestone-issue-policy.md), [roadmap](../specs/roadmap/post-pr21-implementation-roadmap.md), [learning policy](agent-learning-policy.md), and [active lessons](agent-lessons.json). This guide references rather than replaces them.

Apply the learning policy's exact `Process learning:` closing line. Add **Next Actions** only for genuinely outstanding PM actions; do not duplicate the opening decision or turn format feedback into a recurring approval chore. The revised trial is evaluated by whether it helps the PM think about product direction and upcoming choices, not whether it inventories repository activity.
