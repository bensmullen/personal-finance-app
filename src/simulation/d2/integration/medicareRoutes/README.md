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

## Conditional event selection

`qualifyMedicareRouteEventPlan(input, observation?)` reconstructs the same
independent household-month source once. The input supplies the historical
reference, run ID, full C2 request, SSA candidates with their full A1 award and
pin, and BANK candidates with their full confirmation. The request must match
the original, including raw deduction terms. Candidate contexts use the
historical as-of and cutoff, the selected event's exact UTC midnight, and its
actual event identity. A later observation re-reads the sources at the
forecast's later coordinates while preserving those historical event contexts.
The returned `verify()` repeats the retained publisher checks at the bound
observation. Fresh admission requires a new qualification call.

Every admitted A1 installment needs one SSA candidate, including months with
no elections or positive deductions. An SSA candidate selects the complete
positive deduction set for that installment and names the proposed credit
account. Every positive BANK Part needs one debit candidate with its own
expense and three primitive identities, exact BANK and payable scope, and
compact household expense source address. The dedicated B/D address must
commit the selected legal pin and every other elected B/D pin for the same
beneficiary, including a zero Part or a Part selected for SSA. The helper
checks address consistency. The expense and BANK publishers authenticate the
actual occurrence, payer, payable, and funding account during writer
qualification.

The immutable `medicare-route-event-plan/v1` carries one historical reference,
the run ID, household obligation total, SSA and BANK selections, zero rows,
exclusions, and a digest over these facts. SSA rows carry payment and award
identity, event date and account, gross, conditional deduction and net, and
compact Part evidence references. BANK rows carry the canonical Part claim,
actual VS2 claim and event identities, expense and primitive IDs, beneficiary,
payer, account, payable, priority, amount, expense address, and evidence
digests. Zero rows carry their canonical claim, route, date, beneficiary and
source evidence. Exclusions retain their sourced reason. Event ordering is
deterministic and conveys no execution priority.

The helper refuses partial or duplicate selections, route and identity
substitutions, physical events for zeros or exclusions, ambiguous BANK
priorities on an account and date, and same-account SSA credits and BANK
debits at the same instant, including a fully deducted SSA installment.
Distinct dates and noncontending accounts are supported. A consistent
replacement expense ID and address can describe a new candidate. A matching
digest or serialized plan supplies no independent expense admission.

## Native month observation

| Public type or function | Responsibility |
| --- | --- |
| `MedicareRouteNativeMonthInput` | The exact historical `reference`, canonical `RunContext["runId"]` and `RunContext["scenarioId"]`, and dense `ssa` and `bank` address arrays. |
| `NativeMixedSsaEventAddress` | `paymentClaimId`, `ssaPublisherId`, `medicarePublisherId`, and `bankAccountId`. Supply one address for each A1 installment, including installments without deductions. |
| `NativeMixedBankEventAddress` | Canonical Part `claimId`, VS2 `expenseId`, and `source: HouseholdExpenseSourceRef`. Supply one address for each positive BANK Part. |
| `prepareMedicareRouteMonthDescriptor(input, observation?)` | Reads the independent originals at the historical coordinates and any supplied monotone `{ asOf, dataCutoff }`. Returns the compact `descriptor`, conditional `plan`, ephemeral `expected` due census and `expenseLineage`, and a `verify` function. |
| `qualifyMedicareRouteMonthDescriptor(descriptor, observation?)` | Accepts a serialized-and-restored descriptor. Rebuilds every field from registered readers and checks exact equality. |
| `registerMedicareBankNonIrmaaExpensePublisher(publisher)` | Opts a trusted non-B/D expense owner into the existing Medicare family and the existing paid-expense binding requirement. Returns a `medicare-bank-non-irmaa-expense-original/v1` document with the expected occurrence and both journals, plus the full independently authored confirmation. |

The observer qualifies the household source once and binds the existing pure
event plan once. It derives event IDs, UTC dates, beneficiary and payer from
the reconstructed original and exact expense address. It requires the
registered native SSA/Medicare pair, independently coordinated A1 and verified
zero withholding, and the exact beneficiary projection of the complete
household Medicare document. The actual SSA instructions cover only positive
SSA deductions. The member projection retains BANK and zero elections and
their raw evidence. The whole household original retains the other payer
and BANK facts.
Native qualification requires canonical Person IDs for the full roster and
canonical account IDs for every selected BANK route, including zero rows.
Zeros and exclusions require no physical expense address.

Each elected B/D candidate is evaluated against independent original
inventories on its applicable premium and SSA collection dates. Qualification
compares the full consumed legal facts and selected source pointers across
dates. Each candidate digest binds its own query. A B/D expense original
must supply the exact selected pin and all same-beneficiary peers, including
zero or SSA siblings. A non-B/D original binds its confirmation through
`medicareBankNonIrmaaExpenseDigest(address, confirmation)`. A generic expense
reader alone cannot supply that confirmation.

The BANK publisher supplies the expected recognition and settlement journals
and occurrence. Both journals and every leg must carry the same normalized
lineage. Required traces include the canonical Part claim and BANK marker,
the binding digest of the ordered full confirmation with its source address,
the obligation and BANK/payable source traces, and the five VS2 expense traces
for base, inflation assumption, inflation index zero, inflation link, and
recurrence. Event-specific lineage may add traces. Conflicting BANK and VS2
expense identities invalidate the original. The actual VS2 writer still
requires exact journal equality at execution, including any runtime event
lineage. The occurrence key binds the canonical scenario ID, actual
instant, expense, and recurrence primitive. Both event types independently
check the named BANK permission and selected source pin. The `verify()`
closure repeats the captured source reads at the bound observation. The
public and state-owned qualification paths seal those originals before
using the due census. State-owned admission checks them again after
candidate or restore work. Use fresh qualification for new coordinates.

`medicare-route-month/v1` is keyed by
`JSON.stringify(["medicare-month", householdId, monthStart])`. It records
the historical reference, run and scenario, event plan digest, ordered event
addresses and identities, and one domain-separated descriptor digest. SSA
rows commit the full selected publications and their historical visible
revision sets. BANK rows commit the exact selected expense document,
including both expected journals, and the selected BANK pin. Expense
reobservation permits only the advancing observation clocks. The expense
port exposes the selected occurrence and carries no complete revision
history. The descriptor contains compact commitments and addresses. Source
documents remain with their publishers, and the plan carries the zero and
exclusion projections from the authenticated partition.

The result is conditional precommit evidence. Neither an expected journal
nor a descriptor establishes actual posting, funding, settlement, or durable
due coverage. Independent publisher reads lack a common atomic snapshot.
The scaling claim covers fixed-size independent months only.

## Isolated SSA writer

`stageMixedSsaMedicarePayment` takes an opening state, a native month
descriptor, and the actual run, scenario, observation clocks, event instant,
event ID and payment claim ID. State independently qualifies the descriptor
and resolves the selected installment, positive deductions and credit
account. The canonical SSA writer reads the account's opening cash and posts
the gross income, any same-event Medicare expense and any net BANK credit
to an isolated candidate. The native proof, settled claims and canonical SSA
due row enter a single immutable archive checkpoint. A first due row also
commits its descriptor. A second independently selected recipient in the
same month reuses that descriptor and adds its own receipt, proof, and due
row. The registered BANK owner may authorize credit to the recipient's own
checking or savings account.

The `ssa-medicare-payment/v4` source input is
`{ mode: "ssa-medicare-route-originals/v1", monthKey, monthDigest, paymentClaimId }`.
The existing source-binding commitment includes this reference and the exact
observed opening cash. Archive admission and outward observation resolve the
reference through the retained descriptor and due row and re-read their
independent sources. Disjoint private appends share the prior archive roots.
The fixed-size 1/12/24-month test checks that warm appends leave prior source
owners unread and share prior descriptors, rows, receipts, and proofs. A
later outward observation re-reads the route, SSA, Medicare, BANK, and
expense owners for the retained months, including expected BANK evidence.
The conditional plan and its expected events supply source evidence for these
checks, while the canonical writer supplies the actual journal and proof.

## Isolated BANK writer

`stageMixedBankMedicarePayment` takes an opening state, the same native
month descriptor, exact run, scenario and observation clocks, the event
instant and ID, and a canonical positive BANK Part claim ID. The registered
month authority reconstructs the independently owned event, including the
recurrence identity and the canonical single-account, all-or-none VS2
funding policy. The payer may differ from the beneficiary. Debit permission
requires the named household-owned checking or savings account.

Ordinary VS2 and the isolated BANK entry use the same state-owned
recognition, payable, funding and settlement transition. The writer
constructs the journals and compares them with the qualified originals.
Full funding debits the named BANK, clears the expense payable, and
retains the existing paid-v2 proof and a `bank_paid` row. Insufficient
cash retains the actual recognition journal and the full outstanding
payable in a `bank_unfunded` row. Both outcomes require the ordinary
paid-expense source qualification, even when there is no paid proof.
Final admission re-reads the source owners before the isolated state can
be returned. Cold imports, affected checkpoint deltas, and both outward
observers requalify both outcomes through the retained descriptor and the
separate paid-expense port. A paid row also independently qualifies its
actual journal and v2 binding at the original and current observation
clocks. These checks have distinct purposes even when their journal bytes
match. The ordinary VS2 entry rejects archive state before calling any
expense qualifier.

The first selected event commits the month descriptor. Later selected
SSA installments or distinct BANK Parts reuse it. Expected original
journals stay with the publishers and the paid row references the actual
transaction IDs. Private indexed appends share prior descriptors, rows and
proofs. The fixed-size BANK growth test covers paid and unfunded appends
after an SSA v4 checkpoint. It checks per-event publisher reads for both
funding outcomes and checks the exact retained route-month queries on later
observation.

## Authoritative Medicare route archive

An archive stores one `medicare-route-month/v1` descriptor per
`["medicare-month", householdId, monthStart]` and an append-only
`medicareRouteDueCoverage` map. Each `medicare-route-due/v1` record has a
month key and an exact due instant. The record keys and evidence are:

| Kind | Key | Evidence |
| --- | --- | --- |
| Inventory | `["medicare-inventory", householdId, personId, monthStart]` | Person ID, member inventory commitment, and exact ordered Part exclusions with their reasons and source IDs |
| Zero | Canonical Part claim ID | Commitment to the independently sourced zero obligation, including its collection route and date |
| SSA | Canonical payment claim ID | Existing payment key and posted transaction ID, plus the exact sorted positive Part claim IDs |
| BANK paid | Canonical Part claim ID | Expense, occurrence and physical claim IDs, and both posted transaction IDs. The existing paid-v2 proof binds both journals |
| BANK unfunded | Canonical Part claim ID | Expense, occurrence and physical claim IDs, and the actual recognition journal. The full claim remains outstanding |

Both `medicareRouteMonths` and `medicareRouteDueCoverage` are absent on legacy state. Otherwise both are nonempty,
each month has at least one due record, and every entry has its own state
idempotency commitment. The commitment includes the exact map key and value
and uses a distinct namespace for month and due records. Checkpoints share
immutable indexed roots and encode appended entries. The descriptor holds
source addresses once per month. Due records do not carry original
publications, legal tables, event plans, or a second SSA journal.

Archive admission reconstructs independent originals through the registered
Medicare route history owner and compares the expected events with committed
claims, identities, payment records and proofs. A monetary event without a
due record must have no corresponding actual evidence, even a single
source-bound identity or consumption marker. This applies when only
inventory or a partial prefix has been admitted. Zero and excluded Parts
must have no physical BANK claim or canonical SSA claim or consumption
identity. A BANK Part with due coverage must have exactly its source-bound
physical claim and no canonical SSA claim or identity.

Cold restore requires a caller-supplied prior archive to survive conversion
to private state with exact checkpoint values, including identity order.
It independently checks every retained month before applying even an empty
delta. Exact private checkpoint forks can retain the historical provenance
of completed source admissions. An append to a disjoint month leaves that
provenance intact. Compact dependency keys identify months to requalify
when actual evidence is added, changed or removed. Final source checks run
before release. Every outward observation independently requalifies all
retained months at the supplied as-of and cutoff.

The configured frontier checks retained descriptors for conflicts before
applying its time window. It verifies inherited coverage and requires the
exact source-selected due set before the exclusive boundary. Actual evidence
for a future event in a relevant month cannot appear early. A wholly future
unrelated descriptor requires no publisher reads.

The isolated checkpoints hold actual SSA and BANK evidence. Household
execution with this history requires the registered mixed participant and an
independently published run selection. The configured frontier checks every
required due row against the committed prefix.

### Original run selection

A registered route provider can opt into the designated `readRunScope` and
`readRunScopeFreshness` ports as a pair. Both query the original run ID, as-of
and cutoff. The full port returns the complete visible revision inventory for
`medicare-route-run-scope/v1`. The `medicare-route-run-scope-freshness/v1` port
returns fixed-size status, identity and commitment fields at the same exact
observation clocks. It commits the selected revision and the complete ordered
visible inventory, including earlier revisions and the complete month set.
Publishers maintain those commitments when original records change. The
compact read selects an indexed visible prefix without copying or hashing the
month set. Both ports use the same publisher-owned immutable inventory.
Complete absence applies to genuinely ordinary runs. An unavailable reader,
an incomplete inventory and a withdrawn scope each cause admission to fail.
The publisher supplies the exact run, scenario, household, currency and
exclusive horizon, and commits the complete selected month set, including
months without elections. The selected months can be noncontiguous.

The `d2-medicare-routes/v1` configuration carries one run-scope reference and
the compact month descriptors. Each descriptor must match a commitment in
the independent scope and reconstruct exactly from its monthly owners. Run
scope checks also reject same-run relabeling as an ordinary replay when the
designated publisher knows the run. A configuration commitment is only a
portable address for those checks.

### Execution and evidence

The optimized and independent reference schedulers sequence the same
source-selected events and use the actual state writers. A same-instant cash
conflict involving a mixed event requires authenticated ordering. The current
sources supply no such precedence. Source-owned inventory and zero events
commit only coverage and its identity. SSA deductions and BANK payments use
the actual posting and funding outcomes, including full-deduction SSA and
unfunded BANK claims. Tax capability diagnostics remain incomplete.

The state frontier indexes due instants and compares new rows and affected
dependencies against the committed prefix. At commit it independently checks
affected month owners and reads compact scope freshness, including in periods
with no monetary work. Inherited archives retain their original run and
historical clocks. The run fingerprint binds one independently observed
history reference per inherited run. A rejected candidate leaves earlier
committed periods intact. Ordinary writers use scoped scheduler forks with
the archive retained.
Returned state roots retain their run scope observations through cloning and
materialization. Either outward state observer reobserves the complete
configured selection, including selected months beyond an incomplete prefix.

`household-replay/v4` carries the explicit mixed configuration, the original
run horizon, the committed boundary, sparse state deltas, and terminal
primitive and operation runtime. An inherited month outside the actual due
window can retain its compact descriptor once in the opening replay evidence.
Cold restore reconstructs its original due census before accepting the
absence of an archive row. It looks up the original scope independently, validates the due frontier across
checkpoint and terminal deltas, and compares committed evidence with actual
re-execution. Warm and selected-window reads reobserve original sources before
return, including after measurement callbacks. Full historical and current
source checks at actual release boundaries supplement the compact checks.
Separate publisher observations provide no cross-publisher atomicity.

State validation shares a private month census within each candidate, cold
archive admission, or outward observation. Its clocks are fixed for the
duration of the check. The census keeps the expected expense and actual paid
proof qualifications distinct and rereads their owners before release.
Within one census, exact immutable receipt and journal matches can reuse
structural work. A scheduler-owned fork keeps its admitted archive ancestry
when ordinary work leaves every bound dependency intact. Both evaluators
independently observe the actual committed indexed journal at release.
An absent reply on any route publisher read receives the missing complete
inventory diagnostic. Present replies are checked against the inventory
contract and the captured values.
Terminal-only imports check their exact committed prefix directly. Cold
replay independently executes that prefix and compares the actual journal,
identities, summaries and runtime, then reobserves the full configured scope
and sources at release. Resumed execution prepares the opening period and
checks the exact forecast fingerprint before its fresh archive admission.
Warm evidence workers calculate selection counters from the admitted points
and reobserve the exact original sources after their final reporting callback.

This is an opt-in backend and evidence inspection capability. C1 and C3 under
#148 and the #149, #120 and #350 acceptance gates remain required.
