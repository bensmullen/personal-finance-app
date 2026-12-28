# UI guidance

These rules apply under `ui/`.

- Financial formulas and authoritative financial decisions belong in the
  engine/application layer, not presentation components.
- Preserve distinct current-input, deterministic-result, stochastic-result,
  running, stale, incomplete, unsupported, cancelled, and error states.
- Never make a cached, superseded, or historical forecast appear current after
  authoritative inputs or Forecast Basis change.
- Preserve the last successful result while a replacement is running; a failed
  or cancelled replacement must not silently evict it.
- Display-only chart sampling/aggregation must not change engine results.
- Deterministic and stochastic views must identify their basis and freshness;
  probability language must not imply guarantees.
- User-facing explanations come from engine diagnostics/lineage or explicitly
  regenerated representative paths, not reconstructed financial semantics.
- UI edits must not trigger heavy authoritative work on every keystroke; use the
  application commit/debounce/request-identity contract.
- Codex does not run local browser/E2E validation; GitHub CI and milestone UAT
  own verification.

## User-experience design and review

- For substantial journeys, financial forms, navigation or forecast comprehension, use `.agents/skills/pfm-ux-review/SKILL.md` to derive and implement a coherent task-first design from the approved product goals. Codex owns ordinary UX choices and necessary caller/test changes; require PM approval only for consequential new product scope, navigation ownership or financial meaning. Preserve the canonical single-writer financial ownership contract.
- For substantial UI work select and prove applicable checks in the [UX Quality and AI Audit Contract](../docs/development/ux-quality-ai-audit-contract.md). Independent actual-render/goal-based review distinguishes successful tasks, truthful blockage and unobserved behavior. Use compact actionable errors and complete linked Error Logs without forcing technical investigation for ordinary recovery.
- Apply short labels, contextual accessible help and task-first progressive disclosure; do not hide blocking errors or invent unmodeled financial results. A passing field metadata check is not a usability finding.
- Screen/interaction screenshots are captured outside Codex implementation turns in the bounded UX evidence workflow. Compare changed views to the approved target and require uncoached owner UAT when specified. No local browser/server exception is granted to Codex.
- Minor local copy/spacing corrections do not need a new prototype. Repeated cross-workflow failures require a single journey-level root-cause/design review, not a series of uncoordinated field patches.
