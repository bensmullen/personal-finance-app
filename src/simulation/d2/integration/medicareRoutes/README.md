# Medicare route originals

`medicare-route-original/v1` qualifies a complete conditional Medicare
collection partition for a household calendar month. PFA-DET-020 §5.9 and
PFA-INS-013 govern the Medicare obligations. ADR-023 governs source observation.

## Contract

| Public type or function | Responsibility |
| --- | --- |
| `MedicareRouteQuery` | Household ID, exact half-open calendar month, and actual forecast `asOf` and `dataCutoff` instants. The cutoff must be at or before as-of. |
| `MedicareRouteOriginalProvider` | A registered publisher ID and `readOriginals(query)`. The query carries only household, month, and observation times. |
| `MedicareRouteOriginalInventory` | Complete scoped history with an echoed query, exact checked-at and complete-through times, and explicit active revision selection. The inventory must contain one source identity and issuer with unique, strictly chronological revisions. |
| `MedicareRouteOriginalPublication` | Version, source and revision IDs, issuer, publication and knowledge instants, status, and the complete `MedicareRouteOriginalDocument`. The document contains the coordination request, A1 pins, and B/D IRMAA pins. |
| `MedicareRouteOriginalReference` | Exact fields `version`, `publisherId`, `sourceId`, `revisionId`, `digest`, `historyDigest`, and `query`. Both digests are SHA-256 commitments with the `sha256:` prefix. The query is the historical household-month address. |
| `medicareRouteOriginalDigest(publication)` | A domain-separated SHA-256 commitment to the full canonical publication. Enumeration order of evidence sets has no authority. Authentication comes from the registered readers. |
| `medicareRouteHistoryDigest(publisherId, historicalQuery, originals)` | A separate domain commits the exact historical publisher and query to the complete original revision set, including every document and its status and chronology. Enumeration order has no authority. |
| `medicareRouteObligationEvidenceDigest(obligation)` | A domain-separated commitment to the complete recomposed `MedicareObligation`, including base premium, legal candidate, route evidence, and source lineage. |
| `medicareRouteQuotedAwardDigest(quotedAward)` | A domain-separated commitment to the full independently regenerated A1 quote. |
| `registerMedicareRouteOriginalProvider(provider, ssaProviders?)` | The trusted composition root binds each reader once and supplies the separate A1 publisher readers. Install independent legal readers through the existing Medicare BANK IRMAA original registry. |
| `qualifyMedicareRouteOriginal(reference, observation?)` | Reconstructs the historical partition from fresh independent reads and checks any later `{ asOf, dataCutoff }` supplied by the actual forecast. Returns `QualifiedMedicareRouteOriginal` or throws a finite `ValidationError`. |
| `QualifiedMedicareRouteOriginal` | Immutable `inventory` and an ephemeral `verify()` for fresh re-reads within that observation. The partition is conditional, with `committed: false`, `postable: false`, and incomplete cash and tax coverage. |

The route publisher owns the complete election and exclusion inventory,
premium quotes, Part collection instructions, and SSA deduction terms. The
composition root supplies independent SSA award and CMS, IRS, and SSA legal
originals. The route document's copies must reconcile to those originals.
There is no default publisher. References serialize without registered readers
or an embedded source snapshot. A no-election month is an active publication
with explicit exclusions for every Part of every listed member.

Each `MedicareRouteObligation` carries the canonical Medicare claim ID for the
household, beneficiary, Part, and month. The row retains beneficiary, payer,
provider, plan, coverage and quote, exact gross/member/employer base and IRMAA
amounts, effective and collection dates, zero status, and `evidenceDigest`.
Its `originalRef`
resolves to the digest of the single partition reference. A BANK route names
the exact account. An SSA route names the award, entitlement, worker, and
payment claim. Exclusions retain the member, Part, reason, and source ID.

`ssaInstallments` contains one row per independently admitted A1 award,
including awards with no elected Part, no deduction terms, or zero deductions.
Each row carries `recipientPersonId`, `awardId`, `entitlementId`,
`workerRecordPersonId`, `paymentClaimId`, `collectionAt`, `grossAmount`,
`ssaOriginalDigest`, `quotedAwardDigest`, and `originalRef`. Rows sort by
collection date, beneficiary, and payment claim. Both projections reference
the same compact partition address. Source documents and quotes stay with
their owners. Digests witness consistency. Registered independent reads
supply authenticity.

Qualification requires the independent historical inventory to match
`historyDigest` and the selected publication to match `digest`. At a later
observation the route reader must report the same complete revision contents
under the pinned historical scope. B/D legal changes and same-dollar source
changes can invalidate admission. The unchanged A1 binder admits the complete
recipient inventory at each observation and refuses known amendments, even
outside the selected month. Across observations the route qualifier compares
the exact overlapping publication, coordinated installment, and visible
overlapping originals. A new disjoint original month can coexist with the
same admitted installment.

Successful qualification includes a final re-read of each consumed inventory.
`verify()` repeats those checks at the bound observation coordinates,
including the full A1 history. For a new observation, qualify the reference
again. ADR-023 provides separate bounded observations at each publisher's
read instant. The ports provide neither a common atomic snapshot nor a
freshness guarantee at delivery. The 1/12/24-month fixture bounds reads and
bytes for fixed-size inventories. A long-lived A1 publisher can return
cumulative history across months.

## Supported partition

| Admitted conditional evidence | Outside this contract |
| --- | --- |
| One complete calendar month with all six Part and two surcharge decisions per roster member | Partial-month, prorated, and unresolved or contradictory death and eligibility evidence |
| Distinct claims per member and Part, even when several share a month or collector | Splits, fallback routes, overlapping duplicate Parts, and incompatible coverage |
| BANK premiums for compatible elected Parts and a named payer in the complete roster | Payroll routes and inferred account or funding authority |
| SSA collection for positive B/D and composer-supported explicit zeros, with independently sourced gross sufficient for the sum of deductions per award | Positive SSA deductions on other Parts, aggregate award deduction instructions, and pension awards |
| B/D original pins for every elected Part, including zero surcharge and zero total | Missing legal evidence interpreted as zero |
| No-election and no-deduction inventories, including independently sourced awards with no deduction terms | Inference about other SSA benefits outside the publication |

## Subsequent writer integration

The partition supplies conditional source evidence only. It grants no
physical collection, funding, tax, posting, or archival authority.
Physical integration must reconcile the applicable legal event dates
individually. Historical candidate digests from different events can differ.

The next #148 grant must bind the same household-month reference to both SSA
and BANK writers and their precommit guards. Each writer must enforce its exact
selected subset and authenticate direct and archived duplicate keys. Preserve
the legacy whole-month locks and requalify zero and unfunded due history at
every applicable ADR-023 release. The reviewer owns that design and any
necessary specification or ADR clarification. #149 retains shared posting
authority and final D2 acceptance.
