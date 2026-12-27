# Retirement history and funded RMD readiness

Scope is the current native implementation of [#350](https://github.com/bensmullen/personal-finance-app/issues/350).
The authority boundary is PFA-DET-017/023, PFA-TAX-015, PFA-PERF-018/021 and
[ADR-023](../../architecture/adr/ADR-023-deterministic-forecast-observed-original-source-boundary.md).
[ADR-022](../../architecture/adr/ADR-022-retirement-publisher-live-history-and-atomicity.md)
remains Proposed.

| Capability | Status and evidence |
| --- | --- |
| Ordinary modeled future cash | Existing planning remains available without a future original. It confers no actual history, RMD credit or transaction authority. The new checks apply only to an explicitly selected recurring actual-history source set. |
| Isolated native pretax cash | Existing conditional source-observed writer and v2 journal. Independently rebuilds the custodian original and BANK route, checks confirmed liquid cash and remittance, and writes once. The literal $497.63 gross, $477.82 BANK and $19.81 withholding case remains in the optimized/reference, replay and fresh-worker suite. |
| Legacy person-funded account/year RMD | Existing conditional J1 exact-cent funding and derived annual reconciliation. The journal remains immutable with `rmdSatisfaction: "not_applied"`; derived annual credit needs a requalified posted transaction, independently sourced annual terms and complete usage. Existing v1/v2/v3 codecs and their point reads remain supported under their original interpretation. |
| Optional issuer history | Conditional source observation. A host-registered issuer provides the full account ledger since commencement and a cutoff-bound sequence of revisions/withdrawals. The consumer validates scoped originals with A4 and watches selected identities. Cold observation opens a new baseline. The synthetic publisher demonstrates the contract. |
| Legacy or unfenced recurring issuer | A point reader cannot detect an omitted January from an unchanged February. No enrolled history publisher yields `source_unavailable`. Complete history without a synchronous producer fence yields `publisher_guard_unsupported`. |
| Guarded recurring actual RMD | The ordinary selection reports `funded_rmd_route_unsupported` even after a fenced history observation. This phase performs no recurring posting, creates no portable journal format and grants no annual usage or tax credit for this route. |
| Institutional issuer, BANK and law | The distributed host registers no such publishers or signers. Group RMD, unresolved withholding/tax character, unsupported plan/family variants and unknown future rule years retain their existing limits. |
| [#149](https://github.com/bensmullen/personal-finance-app/issues/149) and [#120](https://github.com/bensmullen/personal-finance-app/issues/120) | D2 still needs independently accepted final S8-5B source-to-release reconciliation, real authority, applicable law and PM-owned normal-user UAT. R5 remains gated. |

## Source contract and release

`retirementCash/history.ts` provides a separate optional registration seam.
The ordinary saved selection stores the existing source-set directory address.
The host directory can select a recurring retirement account address. The
worker checks canonical account and household ownership before opening the
separately registered custodian. The run supplies scenario, as-of, cutoff and
half-open horizon. No request or archive enrolls a publisher.

The complete baseline carries active event-local A4 originals, revision
numbers and withdrawals. Deltas must be contiguous and preserve stable
operation, source and withdrawal identities. Changes to watched events or to
issuer authorization/usage invalidate the attempt. A cold baseline can report
a new current revision, but cannot grant continued credit to an old journal.
Any later posting design must independently compare the cold baseline with
the whole committed journal, including earlier accounts/years where relevant.
An empty baseline says only that the issuer reported no events in scope. It
supplies no legal election, zero obligation or permission to withdraw.

The owner must guarantee continuity from account commencement, immutable
occurrence identifiers, effective revision and withdrawal timing, complete
authorization and usage invalidation, and synchronous exclusion covering
both qualification and canonical selected state promotion. The consumer calls
the optional fence for source observation only. Proving that an arbitrary
registered provider actually implements exclusion requires independent
producer evidence. BANK has a different authority. Separately reobserving
BANK does not create a coordinated cross-publisher commit. An actual recurring
route needs a BANK signer for exact settlement, approved account/year required
and eligible use, and an independently verified journal/replay integration.
It must refuse missing BANK or legal authority, changed prefix and failed
candidate without using posted cash or annual credit. There is no immutable
protocol state in archive or worker payload for this unavailable route.

`history.test.ts` exercises mutable January withdrawal/amendment, failed
fences before and inside observation, late/missing originals, one-cent errors,
wrong scope/owner, duplicate identities, gap/revival and authority-only
changes. Its 1/12/24 cohort logs actual producer open/delta/guard work and
serialized returned and immutable original bytes. The ordinary worker test
checks the typed unsupported response without points or an evidence archive.
Existing retirementCash and jointHousehold suites retain the positive cash,
annual account/year, reference, rollback, source-observed final worker and
portable replay evidence. Their payload results describe those existing
routes. There is no recurring funded journal or archive growth claim.
