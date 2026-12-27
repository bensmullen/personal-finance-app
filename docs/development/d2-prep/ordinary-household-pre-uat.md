# Ordinary household D2 pre-UAT readiness

Owner [#483](https://github.com/bensmullen/personal-finance-app/issues/483) under
[#149](https://github.com/bensmullen/personal-finance-app/issues/149). The
publisher fixtures in CI use synthetic data. Independent financial review and
uncoached [#120](https://github.com/bensmullen/personal-finance-app/issues/120)
remain open.

Current Plan accepts a publisher ID and the published run ID. Save stores those
addresses in the same browser record as the canonical JSON. Loading a saved
model restores the selection. Portable model JSON and backups carry the
canonical model. Review forecast dates, clocks, funding and current-law
assumptions after reload. A missing publisher blocks the selected forecast
and preserves the last successful result as stale.

The worker host installs its source-set readers and domain publisher adapters
before receiving requests. The selection reader locates event addresses by
household, roster, model identity and fingerprint, scenario, run and cutoff.
The selected writers qualify original evidence and BANK permission separately. Cold evidence restore
requires registered readers and the independent authored model. Observations
at release follow [ADR-023](../../architecture/adr/ADR-023-deterministic-forecast-observed-original-source-boundary.md).

| Family | Normal session with a registered host | Conditional or missing authority | Evidence |
| --- | --- | --- | --- |
| A1 SSA and pension | Established SSA payment/nonpayment and pension installment addresses. Mixed C2 uses the shared SSA installment writer. | Pension requires a separately authenticated BANK signer and complete revision-aware history. SSA requires published benefit and withholding facts. | #470 gross, net, withholding, BANK, annual tax, reference, replay and withdrawal tests. |
| A2 workplace plans | Merged dated workplace cash or payroll deposit port. | Employer and plan publications, eligible account and capacity law. | Normal-session workplace deposit and replay. #472 signed paycheck and other plan cases. |
| A3 IRA | Qualified nondeductible contribution, Roth conversion, traditional rollover and IRA closeout ports. | Custodian, complete basis/holdings and applicable Form 8606 and tax authority. Legacy inline input retains its existing capability limits. | Normal-session contribution and conversion replay. #472 rollover and year-closeout cases. |
| A4 retirement cash | Merged isolated funded distribution port. | [#350](https://github.com/bensmullen/personal-finance-app/issues/350) remains NO-GO for recurring funded RMD satisfaction without the real guarded original-history publisher. | Normal-session funded withdrawal and replay. #472 retirement and basis tests. |
| B1 consumer debt | Existing fixed and revolving loan and card writers. | Lender or issuer and BANK originals. Historical opening is debt-only. Legacy HELOC retains reference and cumulative-byte limits. | #470 debt and required-before-extra tests. |
| B2 Treasury | TIPS and EE selections. Treasury writer owns selected holdings. | Treasury terms/index and applicable settlement and tax sources. | #470 lot, maturity, accrual, redemption, annual tax and growth tests. |
| B3 529 | Merged qualified expense and plan-to-Roth ports. | Plan, trustee and custodian originals and applicable basis and tax characterization. Plan-to-plan transfer remains outside the normal posting path. | Normal-session paired 529 withdrawal and Roth transfer against one plan basis. #472 capacity and original revision tests. |
| C1 health premiums | Health inventory through the existing health/FSA port. | Employer payroll and after-tax BANK originals must match coverage and canonical salary or policy. | #470 premiums and #482 full-model composition. |
| C2 mixed Medicare | Native addresses reconstruct the monthly descriptors, matched to independently published run scope. SSA deduction and separate BANK premium retain exclusive obligation ownership. | Original SSA, Medicare, premium law and BANK permissions. No-election and elected zero require source-backed due records. | Ordinary worker test exercises saved selection, journal, cash, no-election/zero, reference, archive and issuer withdrawal. Browser test exercises missing publisher and Save/Load. |
| C3 FSA | Independently selected payroll, reimbursement or year-end events and no-election inventories. | Employer, plan, expense and applicable BANK authority with effective annual limits. | #470 FSA/Treasury and original revocation tests. |

The [ordinary household tests](../../../test/d2/integrated/ordinaryHousehold)
exercise the combined A1/B1/B2/C1/C2/C3 source selection and compare the actual
canonical records with the frozen reference and replay. A separate selected
loan case checks that a February one-cent original change preserves January
and stops the next candidate. The Medicare evidence checks both distinct
payment routes, an elected zero and a no-election month. In the fresh worker,
withdrawal during the projected callback withholds the final evidence.

## Efficiency and residual checks

The original #470 1/12/24-period publisher, transport, archive and retained
proof tests remain in place. The normal C2 worker test reports selector
reads and bytes, publisher reads, returned bytes, consumed immutable bytes,
baseline and selected-month graph sizes using Node serialization, and retained
archive encoding size. The 12→24 growth budget remains 2.5×.
Node measurements approximate browser structured
clone transport. Real institutional traffic has no production measurement.

The distributed browser build has no institutional publisher adapters.
Annual tax remains incomplete where employer, plan, federal, state or local
authority is absent. Independent #149 review and #120 UAT own the readiness
review and eventual release decision.
