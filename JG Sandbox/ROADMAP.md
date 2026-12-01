# Jacquelyn's contribution roadmap — research track

**Status:** draft, non-normative research plan; not a feature commitment or alternative implementation roadmap. **As of:** 2026-11-30. **Owner:** Jacquelyn. **PM approval:** required before changes become production requirements.

## Objective

Increase the chance that the Personal Finance App is understandable, financially credible, and useful to early users **without slowing parallel engineering**. Produce evidence and design recommendations rather than implementations.

The order below is a starting hypothesis, adjustable after the first work samples and PM feedback; no release dates or new implementation gates are implied.

## Priorities

| Priority | Stream | Core outcome | First practical deliverable |
| --- | --- | --- | --- |
| P0 | Financial-planning journeys | Identify valuable questions, inputs, and decisions for real users | Shortlist 8–12 journeys; document the top three end to end |
| P0 | UX and financial comprehension | Find screens/flows users misunderstand, especially Planning, Investments and Debt | Screenshot- or task-grounded review with severity and specific user outcomes |
| P0 | Financial-domain checks | Identify misleading economics, assumptions, or missing disclosures | Six synthetic scenario/check cases with expected directional results and unsupported-state flags |
| P1 | Alpha research preparation | Make tests repeatable and uncoached | Participant profiles, screener, 30-minute script, and scoring rubric |
| P1 | Competitor discovery | Learn which product approaches solve user problems well | Time-boxed comparison of ~4 relevant applications and 3 differentiation hypotheses |
| P2 | Onboarding and education | Reduce initial setup friction and prevent misreading forecasts | Critical-path input and explanation review |
| P2 | Business/advisor discovery | Test target audience, distribution and pricing hypotheses | Interview questions and evidence-based segment hypotheses |

## Four-stage starter sequence

### Stage 1 — Orientation and baseline review

- Read [existing user-journey hypotheses](../docs/alpha/user-journey-discovery.md), [synthetic household blueprints](../docs/alpha/household-blueprints.md) and selected live issues.
- Locate the available synthetic demonstration and document which journeys are **actually implemented today** versus proposed.
- Draft the top 5 user questions and 3–5 areas likely to cause confusion; if no live UI evidence is available, label them **hypotheses** rather than observed defects.
- Output: `JG Sandbox/research/orientation-and-ux-baseline.md` (when authorized).

### Stage 2 — Flagship financial journeys

- Expand three high-value journeys (e.g., early retirement, debt-versus-investing, or family/housing tradeoffs; validate which should come first).
- Each should describe persona, starting financial facts, goals, decisions, input difficulty, correct financial framing, material unsupported cases and uncoached success criterion.
- Use existing synthetic H01–H08 concepts as research lenses without claiming future fixtures or multiple saved plans are already implemented.
- Output: `JG Sandbox/research/financial-journeys.md`.

### Stage 3 — Competitive and experience patterns

- Examine an intentionally small set: ProjectionLab, Boldin, Monarch, and a relevant advisor-facing tool (subject to current fit).
- Record a current source/date for every material capability or price claim. Compare specific user tasks, not total feature counts.
- Output: `JG Sandbox/research/competitive-patterns.md`, including three tested or testable differentiation hypotheses.

### Stage 4 — Private-alpha research kit

- Define 3–4 early user segments, realistic synthetic tasks, recruiting criteria and a non-leading interview rubric.
- Pilot one or two sessions only if approved and the product environment is suitable; differentiate prototype defects from production defects.
- Record privacy/consent requirements and secure storage arrangement **before** collecting identifiable responses.
- Output: `JG Sandbox/research/alpha-study-kit.md` and summarized, non-identifying observations.

## Relationship to current engineering

Use the **live** state of relevant work, including [U1B UX parent #120](https://github.com/bensmullen/personal-finance-app/issues/120), [synthetic household backlog #108](https://github.com/bensmullen/personal-finance-app/issues/108), and the existing `docs/alpha/` research. These references are context, not permission to edit or a guarantee that the listed work remains open.

Do **not** create duplicate canonical UX guidance, financial formulas, feature commitments, milestones, or Codex tickets. A finding should either point to a related issue for PM consideration or identify the missing decision; the PM's engineering project performs reconciliation.

## PM handoff and progress measures

Submit a compact batch through [REVIEW_QUEUE.md](REVIEW_QUEUE.md) with links to supporting sandbox documents and a recommendation:

1. Evidence grounded in a user task, source or synthetic scenario; distinguish direct observation from hypothesis.
2. User impact, severity, confidence and key uncertainty.
3. Existing relevant GitHub issue/spec and whether work is already planned or implemented.
4. Smallest defensible improvement and what would confirm it worked.
5. Decision requested: investigate, accept, defer or reject.

Evaluate progress by **validated user insights, decisions informed, misunderstandings avoided, and research usefulness**. Do not reward document volume or issue creation. Batch routine proposals; promptly alert the PM to credible privacy or financial misinformation concerns.

## Safety and release boundaries

Repository is public. Publish only synthetic and sanitized findings; no real personal financial data or identifiable test-user content. Research does not itself authorize individualized financial advice, supported financial semantics, production UAT signoff, new feature scope, or private-alpha launch readiness.
