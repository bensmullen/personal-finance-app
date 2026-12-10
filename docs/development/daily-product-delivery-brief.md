# Daily Product & Delivery Brief

**Format approved by the PM:** December 10, 2026.  
**Owner:** ChatGPT product architecture and independent review partner.  
**Status:** reporting guide; initial trial for PM feedback.  
**Authority:** non-normative. This guide summarizes existing decisions and evidence; it does not create product requirements, task authorization, milestone gates, or merge permission.

## Purpose and presentation

Help the PM answer: What became useful? Are we closer to the next meaningful product milestone? What needs my attention?

Normally use 400–600 words for the report, excluding citations and any brief delivery/setup note. A quiet-day report should be shorter. Keep the six sections below in order, use product language before issue numbers, and link evidence inline instead of reproducing technical audit logs. Highlight only material changes, persistent critical constraints, and genuine decisions. Do not manufacture activity to fill the template.

Header: report date, observation cutoff with America/New_York timezone, comparison period, and material evidence limitations. Compare with the last successfully delivered brief, not an assumed 24-hour window. The first brief establishes a labeled baseline and names its lookback window. A missing prior brief is a missing baseline, not proof of no changes. Separate the date an event happened from the date its record was updated or reviewed.

## The six sections

### 1. Bottom line & your decisions

Give a two-sentence product/delivery assessment. Separate a blocked task from a task requiring PM action. For each genuine PM decision, state the choice, recommended option, affected milestone, decision timing or trigger, and consequence of waiting. Say explicitly when no new product decision is needed. Do not send ordinary technical choices, missing reviewer evidence, or already settled approvals back to the PM.

### 2. Product outcomes since the last update

Report at most three meaningful outcomes: what the intended user can do or understand, or what material financial/product risk was reduced. Label foundations that are not yet user-facing. Distinguish implementation, automated verification, independent review, merge, deployment where relevant, and human acceptance where required. A draft, green CI, merged helper, or closed administrative issue is not automatically an accepted product capability. Include material user feedback or a newly available UAT opportunity.

### 3. Milestone outlook & critical path

Name the next meaningful acceptance gate, the current constraint and owner, and the remaining outcomes that materially affect delivery. State whether the outlook improved, worsened, or is unchanged against the previous baseline. Use **On track**, **At risk**, **Blocked**, or **Not assessable**, with a reason. An on-track schedule judgment needs an agreed schedule and supporting evidence. Do not invent completion percentages, dates, or a mathematically proven critical path from issue counts. Describe a dependency-constrained sequence when durations are unknown. Keep integrated financial and user acceptance visible even when their issues have little recent activity.

### 4. Scope & deferral decisions

Report material changes or cumulative drift, not every extra file or repair. Classify each as **Required completion**, **Rework / missed discovery**, **Approved expansion**, or **Unapproved drift**. For each material item: change -> user benefit -> milestone/displaced-work impact -> cost of deferral -> recommendation. Approval does not eliminate opportunity cost. Distinguish delayed functionality, delivery risk, maintenance burden, and genuine technical debt. Explain any debt mechanism, such as incompatible persisted formats or duplicated financial logic; do not assume postponement inherently creates substantial debt. Unknown effort or impact remains unknown.

### 5. Delivery efficiency & learning

Surface the largest actionable friction and whether an existing remedy has demonstrated benefit. Distinguish tooling delivered from measured improvement. Reuse available evidence for accepted capability throughput, time to independent acceptance, avoidable PM interventions/restarts, reviewer effort, and compute/token/CI costs. Keep capability boundaries comparable and product/framework delivery separate. Mark absent measurements as unmeasured; do not infer token savings from PR counts or create instrumentation solely to populate this brief.

Review learning candidates only on the evidence-change triggers in the existing learning policy. Prefer promotion, codification, retirement, rejection, or continued observation as appropriate; do not assume every recurrence needs another rule. Suppress unchanged candidate history and duplicate recommendations while an existing resolution is in progress. A reporting recommendation is not promotion or a durable issue update. Routine curation stays with ChatGPT; escalate only material PM decisions or failed persistence.

### 6. Next focus & safe parallel work

State the primary next outcome and at most two useful parallel opportunities. Give their benefit, dependency/ownership boundary, execution status, and any approval actually needed. Account for shared integration and reviewer capacity, not only distinct filenames. Distinguish read-only research, preparation candidates, GitHub-ready tasks, and actual worktree-ready execution. Do not imply local readiness without operator evidence or launch work through this report. Prefer meaningful independent outcomes over extra branches that increase coordination cost.

## Evidence and low-cost production

1. Refresh live main and relevant active PR/head/status metadata, changed task decisions, current milestone owners and applicable acceptance records. Reuse unchanged policy/specification content when the observed revision or blob is unchanged. Inspect the roadmap and stage register narrowly; they define allocation, not copied live status.
2. Read the last delivered brief when accessible, then retrieve changed evidence and any unresolved critical-path item needed for this report. Follow pagination when necessary; disclose incomplete coverage rather than claim completeness. Check older mandatory gates without rereading their full histories every day.
3. Reuse recorded independent audits and existing CI summaries. Cite them as recorded reviews, not work performed by the report author. Tie CI claims to the current exact head and distinguish selected CI from financial, heavy-validation, deployment, and UAT evidence. Do not re-audit every diff, download every artifact, poll CI, run tests, or dispatch workflows to create a status brief.
4. Resolve contradictions using the existing authority hierarchy and dated acceptance evidence. Later verified merges supersede old pending-merge prose; a merge does not waive a distinct UAT gate. Mark unknown or stale evidence explicitly. A changed product guarantee still requires the normal decision process.
5. Carry forward unresolved PM actions with age, impact, and completion/cancellation/supersession evidence. Do not invent deadlines. Keep reviewer/Codex-owned work out of the PM action list. On a quiet day, report no material change plus the current constraint. If access fails, identify the unavailable facts rather than silently recycling an old report as current.
6. Use the delivered report as the lightweight comparison record. Do not add a daily GitHub issue, commit, dashboard, parallel status database, or extra CI gate. If scheduled execution cannot access the previous delivery, disclose the gap and re-establish the baseline. Delivery time and notification activation are separate from this document.

A broader weekly pass may replace one daily brief, retaining the same six sections and emphasizing cumulative scope, aging mandatory work, user validation, and framework return on effort. It should not create an additional report or repetitive learning review.

## Ownership, safety, and source references

The PM owns priorities, controlled product/financial commitments, material risk/spend approvals, user acceptance, and merges. ChatGPT owns technical recommendations, task preparation, dependency coordination, independent review, and learning curation. Codex implements approved scope and resolves ordinary in-grant technical choices. Reporting does not grant any new mutation, dispatch, native-execution, or financial authority. Use only synthetic/sanitized project information; never expose personal financial data or secrets.

Read the relevant portions of [AGENTS](../../AGENTS.md), [handoff policy](handoff-authoring-policy.md), [verification policy](verification-policy.md), [milestone issue policy](milestone-issue-policy.md), [roadmap](../specs/roadmap/post-pr21-implementation-roadmap.md), [learning policy](agent-learning-policy.md), and [active lessons](agent-lessons.json). These remain the authorities; this guide does not duplicate or replace their procedures.

Apply the learning policy's exact `Process learning:` closing line. Add **Next Actions** only for outstanding PM actions, with Immediate/Subsequent groups when useful; avoid duplicating the decision section. The first trial solicits feedback on usefulness, missing information, and detail level before the delivery arrangement is finalized.
