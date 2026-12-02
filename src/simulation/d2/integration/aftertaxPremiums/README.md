# Optional C1 after-tax premium execution adapter

`attachAftertaxPremiums` consumes an existing immutable compiled household kernel,
an explicit run `asOf`, C1 request and exact confirmed C1 proposal occurrences.
The caller supplies stable expense and primitive UUIDs **per occurrence**, a
source-qualified owned BANK account, coverage-qualified existing payable and
authored VS2 settlement priority. Use the same identities for replay and split
requests; use distinct identities for different dates, quotes and payers. The
household run context must use the supplied `asOf`.

The adapter always regenerates proposals with unchanged `proposePremiums` and
compares confirmations exactly. It admits only verified sources known at `asOf`,
one exact cent currency, monthly schedules with full calendar-month coverage,
and the exclusive non-Medicare `aftertax_bank` route. Each occurrence becomes a
month-bounded VS2 `RecurringExpenseStream`, retaining its exact scheduled date,
zero inflation, stable source lineage and one all-or-nothing named-bank funding
policy. `applyHouseholdExecutionOverlay` installs those streams. Run the returned
kernel with `runHouseholdKernel`; the adapter itself performs no transactions,
claims, funding, priority resolution or state mutation. Net-cash coverage here
describes admission, not a promise that settlement will succeed.

Every overlapping existing income/expense stream requires a dated source-linked
representation declaration. A distinct obligation must carry its own source's
trace. An equivalent expense must carry the quote source trace and match all
bounded dates, amount, ownership, recurrence, bank, payable, inflation and funding
semantics; only then is that generic stream replaced. Income netting and broader
generic streams cannot be replaced. Renamed source quotes cannot bypass existing
premium plan/month identity or shared-member coordination. Missing proof blocks
the affected coverage. No automatic account discovery, generic insurance fallback,
new cash-pool priority or payroll/tax treatment is inferred.

Exact reattachment returns the same kernel. Changed facts or identity collisions
fail admission. Each coverage is admitted atomically; other valid coverages may
still attach. Source-linked S7 diagnostics explain incomplete obligations, while
unchanged C1 diagnostics remain separately available as `domainDiagnostics`
(including deferred tax characterization). Unsupported payroll, SSA deductions,
Medicare/IRMAA, partial months, annual/bespoke recurrence and future/unverified
sources append no expense for the affected coverage. Empty input preserves the
baseline kernel. This adapter does not wire canonical/editor input into defaults
or complete C1/D2. See the independent integration evidence under
`test/d2/integrated/aftertaxPremiums/README.md`.

## Recurring payroll exclusivity

Household execution groups contiguous native v1 premium guards when their
immutable event bindings match the associated month-bounded expense streams.
The groups use date lookups for due preparation and for overlap with each
independently qualified, actually posted elected wage. They retain the original
participant identities, fingerprint inputs and portable codec. Direct calls,
external callback runs and ambiguous bindings use individual guards.
A restored guard that disagrees with its uniquely identified stream retains its
empty prepared identity before the stream's due period, without calling its
preparation or observation callbacks. The stream's due period rejects the binding
before the guard can read an original.

Opening history uses a private persistent index of canonical payroll posting
references. Household, plan or coverage, payer or qualified member, and
half-open bounds narrow the query. Each candidate is independently requalified
and checked against the indexed scope and interval. Candidate forks share roots.
Queries verify the current canonical posting root, and cold archival validation
rebuilds the index. Selected BANK and original
checks and complete outward history observation still apply.

The recurring integration witness logs 1, 12 and 24 signed payroll and premium
occurrences. It reports prior dispatch work derived from the observed operation
count and canonical payroll inventory, current callback and interval visits,
publisher reads, and consumed envelope bytes. For the isolated monthly
installments, date lookups and structural index work grow with the number of
periods and actual postings times the logarithm of the inventory size, plus the
candidate visits. Long intervals are queried directly against half-open
bounds. Source counts at the performance release boundary measure internal
work and final committed-history observation independently. The witness also
exercises individual dispatch with external callbacks, a supported wage-only
reference path, and fresh-process replay of early, sparse and terminal windows.
