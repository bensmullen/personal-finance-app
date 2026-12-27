# D2-D pre-UAT readiness under #149

The distributed browser worker has an empty institutional registration list.
The Playwright development compiler resolves the worker host import to a
test-owned module that installs synthetic publications independently of each
request. Models, URLs and worker messages carry addresses only. The browser
checks that applying setup after Save/Load preserves the published model
fingerprint, scenario, run, as-of date, cutoff and simulation window.
A saved publisher and run address can find a source set only through a trusted
installation. A forecast with source observations records simulated household
activity. Independent observations at each outward boundary follow ADR-023.
They do not establish real settlement or a joint live issuer and BANK snapshot.

## Normal application and worker

| Route | Software and authority | Auditable evidence |
| --- | --- | --- |
| Current Plan selection, save, reload and retry | The browser saves the model and publisher/run address. Forecast basis remains a separate session input. Backup exports the portable model. A missing publisher blocks the published forecast. The synthetic development host supplies the two Medicare BANK payments and the separate SSA deduction. | `e2e/personal-mvp.spec.ts`, “a saved source selection survives reload and a worker without its publisher reports the gap”. `ordinaryHousehold/medicare.test.ts`, “uses saved household source selection for literal mixed BANK, SSA and zero/no-election economics”. |
| What If and Compare Plans | A published alternative uses the saved run, current model and basis, and the publisher's explicitly recognized scenario and exact compiled changes. The user supplies the published alternative scenario ID. Editing the authored opening model through the major asset/debt what-if is unsupported with a saved source set. Recalculation invalidates published comparison evidence. | `ordinaryHousehold/comparison.test.ts`, “compares separately published same-run originals after Save/Load and rejects unpublished changes”. The browser exercises both the separately published comparison after reload and refusal when the spending rate changes from 12% to 13%. |
| Selected month, archive and outward release | Selected evidence is independently restored using the model and readers. Terminal inventory is required even in months without postings. The browser checks January through the application and a fresh worker, then withdraws February’s no-election original at the last projected progress message and verifies the accessible error. | `ordinaryHousehold/medicare.test.ts`, “reobserves the terminal no-election inventory across the fresh worker's last outward messages”. `ordinaryHousehold/combined.test.ts`, “keeps the valid January prefix when a selected lender original changes by one cent in February”. |

The selected worker checks the directory again at comparison release and
before and after selected-month progress. It withholds detail if the directory
withdraws the address even when the individual publishers still serve the
originals. Publishers must match the scenario fingerprint against an
independent publication. An existing selector that only matches run ID cannot
authorize an alternative. Medicare run scope v1 selects one scenario per run and cutoff. The browser
exercises mixed Medicare and separately published retirement scenarios in
different saved households.

## Financial routes

The accepted components below are available in merged software. The positive
publisher fixtures are synthetic and installed independently of each worker
request. Test paths are relative to `test/d2/integrated/`.

| Route | Supported software and conditional source path | Evidence and remaining boundary |
| --- | --- | --- |
| A1 SSA, pension and BANK | SSA benefit and pension gross, withholding and net deposit with scoped originals. Combined with debt, Treasury and health on the ordinary route. | `ordinaryHousehold/combined.test.ts`, `mixedCombined.test.ts`, `jointHousehold/s8FiveBExisting/replayWorker.test.ts`, `pensionFrontier.test.ts`. Real SSA and pension publisher and independent BANK permission remain external. |
| A2 Workplace | Dated workplace and supported payroll deposits preserve restricted accounts and plan-specific annual use. | `ordinaryHousehold/lifecycle.test.ts` checks $151.28 restricted cash and $171.10 net worth. `retirementLifecycle/workplace.test.ts` covers plan families, payroll and limits. Employer, administrator and annual capacity authority are required for actual histories. |
| A3 IRA | Scoped nondeductible contribution, conversion, rollover and basis closeout. | `ordinaryHousehold/lifecycle.test.ts` checks $23.18 contributed, zero conversion income and $950.34 net worth. See `retirementLifecycle/conversion.test.ts` and `iraCloseout.test.ts` for additional elections and exact basis. Inline legacy inputs lack independently qualified posting; complete custodian, IRA aggregation and Form 8606 authority are external. |
| A4 Retirement cash | The admitted ordinary single distribution uses independently selected retirement and BANK originals. Its named member can differ from the configured investor. The cash opening conveys no authority to model holdings outside that investor’s selection. | `ordinaryHousehold/lifecycle.test.ts` checks $502.37 in the IRA and $677.82 in BANK, with RMD satisfaction unapplied. `retirementCash/compactReference.test.ts` covers cents, withholding, reference and replay. |
| A4 recurring actual funded RMD | **NO-GO** under #350. The host can observe a qualified retirement history frontier. | `ordinaryHousehold/retirementHistory.test.ts` and `retirementCash/history.test.ts` cover typed failures, revisions, guard and bounded synthetic reads. Still required are genuine complete publisher history, a guard over the canonical financial commit, independent BANK authority and approved account/year and tax law. ADR-022 remains Proposed. |
| B1 Fixed, card and HELOC | Conditional lender and BANK service; separate issuer purchase/refund/interest and authorized payment. | `ordinaryHousehold/combined.test.ts`, `jointHousehold/s8FiveBExisting/debt.test.ts`, `requiredExtra.test.ts` and `legacyHeloc.test.ts`. The historical opt-in HELOC codec retains cumulative issuer history and has no admitted ordinary source route. The frozen reference leaves that opt-in attachment unapplied. |
| B2 Treasury | Source-backed TIPS index, lot, coupon and redemption and Series EE accrual and redemption with tax character. | `jointHousehold/s8FiveBExisting/benefitsTreasury.test.ts` covers contention rollback and $243.40 EE proceeds with $2.41 previously recognized income excluded. `maturity.test.ts` covers floor and coupon. Issuer originals and applicable tax treatment remain external. |
| B3 529 | Scoped withdrawals plus trustee transfer into Roth, preserving source balance and shared capacity. | `ordinaryHousehold/lifecycle.test.ts` checks $448.96 in 529, $151.04 in BANK and $450.03 in Roth. `retirementLifecycle/education.test.ts` covers capacity and revisions. Normal plan-to-plan posting remains unsupported. Authentic plan, trustee and applicable state and federal authority remain external. |
| C1 Premiums and payroll | Effective coverage, independently observed pretax payroll and after-tax premiums, exact withholding and BANK movements. | `ordinaryHousehold/mixedCombined.test.ts`, `jointHousehold/s8FiveBExisting/combinedPremium.test.ts` and `payroll.test.ts`. The latter checks a balanced but one-cent-altered payroll candidate and incomplete wage law. |
| C2 Medicare | Separate SSA deduction and BANK-paid premium routes. Complete elected-zero and no-election inventory participates in replay. | `ordinaryHousehold/medicare.test.ts` checks $1,000.01 gross, $77.29 SSA deduction, $922.72 net deposit, $1,420.75 total cash and a one-cent BANK shortfall. Real SSA, Medicare, BANK and effective premium and IRMAA authority are still needed. |
| C3 FSA | Restricted payroll and employer grants, eligible reimbursement and bounded carryover or forfeiture along with separate BANK payment. | `jointHousehold/s8FiveBExisting/health.test.ts`, `combined.test.ts` and `combinedPremium.test.ts` cover chronology, no-election, invalid law and replay. Employer, plan, expense, BANK and annual FSA authority remain external. |
| Annual tax and household state | Canonical claims and transactions preserve observed cash, original withholding, tax character and valid committed state. Affected tax outputs stay incomplete when annual federal, state, local or plan authority is missing. | `ordinaryHousehold/mixedCombined.test.ts` and `jointHousehold/s8FiveBExisting/combined.test.ts` compare literal economics and independent reference/replay. `payroll.test.ts` and `health.test.ts` cover incomplete wage or plan law. |

## Adverse cases

| Condition | Existing regression evidence |
| --- | --- |
| Zero and no election are complete source results | `ordinaryHousehold/medicare.test.ts` checks elected zero, no-election and terminal inventory. `jointHousehold/s8FiveBExisting/replayWorker.test.ts` checks withdrawal of a no-election inventory before baseline and at selected release. |
| Original is missing, changed, withdrawn or belongs to another model or cutoff | `ordinaryHousehold/comparison.test.ts` covers alternate intent, model and cutoff mismatches and missing signer or law. `jointHousehold/s8FiveBExisting/pensionFrontier.test.ts` checks history and BANK revisions. `ordinaryHousehold/retirementHistory.test.ts` covers owner scope and unsupported recurring cash. |
| Scarce or contended BANK cash | `ordinaryHousehold/medicare.test.ts` tests a $44.13 payable against $44.12 in BANK. `jointHousehold/s8FiveBExisting/debt.test.ts`, `requiredExtra.test.ts` and `benefitsTreasury.test.ts` cover partial and unfunded debt, required-before-extra and same-instant order. |
| Failed candidate leaves the valid prefix intact | `jointHousehold/s8FiveBExisting/payroll.test.ts` rejects an otherwise balanced one-cent alteration before commit. `ordinaryHousehold/combined.test.ts` keeps January when February’s lender original changes by one cent. |

## Growth and acceptance

- `ordinaryHousehold/medicare.test.ts` measures 1/12/24 worker request and
  result sizes, selector reads and bytes, publisher reads and returned and
  immutable bytes, terminal journal and claim bytes, and retained proof size. `jointHousehold/s8FiveBExisting/growth.test.ts`
  checks journals, claims, publisher histories and archive and worker costs.
  The protected 12→24 limit is 2.5×. Legacy HELOC measures intrinsic cumulative
  issuer bytes separately from avoidable work. These limits describe synthetic
  publisher calls and serialized graphs. Production institutional traffic and
  structured-clone browser timing still need measurement.
- Accepted component runs are [#473 selected CI](https://github.com/bensmullen/personal-finance-app/actions/runs/52016387929),
  [#485 selected CI](https://github.com/bensmullen/personal-finance-app/actions/runs/52034786600)
  and [#486 selected CI](https://github.com/bensmullen/personal-finance-app/actions/runs/52065022481).
  Review the candidate PR's exact-head verification plan and every selected
  shard separately from those runs.
- The two-person `ordinaryHousehold/mixedLifecycle.test.ts` composes A1,
  B1–B3, C1–C3 and A2–A4 through a single saved-source request. It uses distinct
  custody for the worker’s regular IRA contribution and conversion and the
  retiree’s 529-to-Roth transfer. The 529 original also authorizes a
  nonqualified withdrawal with $80.83 principal recovery and $20.20 in
  federal taxable earnings. The retiree’s separate IRA distribution carries
  $19.81 in federal withholding and no RMD credit. The worker’s converted
  basis still needs annual closeout. See the separate lifecycle suites for
  historical annual basis and plan-year continuation proofs.
- The legacy HELOC service attachment, inline IRA cash fixture and 529
  plan-to-plan route return typed unsupported results when the ordinary
  publisher offers them. The separate historical codec tests retain their
  existing exact optimized and frozen expectations. Independent QA still
  owns review of the joint state, growth, browser behavior and source proofs.
- [#120](https://github.com/bensmullen/personal-finance-app/issues/120) owns
  uncoached PM desktop and mobile UAT for authoring, Save/Load, forecast basis,
  comparison, selected-month and accessible incomplete/unsupported states.
  Human and source-owner QA must resolve the institutional and legal gaps
  above before final [#149](https://github.com/bensmullen/personal-finance-app/issues/149)
  financial acceptance or any D2/R5 closeout.
