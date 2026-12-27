import * as React from "react";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import type { HouseholdForecastPoint } from "../../src/application/householdProjection.js";
import type { MonthlyEvidenceDetail } from "./CashAllocation.js";
import { formatExactMoney, referenceLabel } from "../entityPresentation.js";

export function SourceActivity({ draft, point, detail: d, debt }: {
  draft: PersonalDraft; point: HouseholdForecastPoint; detail: MonthlyEvidenceDetail; debt: boolean;
}) {
  const money = (value: string) => formatExactMoney(value, d.currency);
  const annual = (capacity: { maximum: string; used: string; compensationMaximum: string } | undefined) =>
    capacity && <small>Shared IRA limit {money(capacity.maximum)} · already used {money(capacity.used)} · eligible compensation limit {money(capacity.compensationMaximum)}</small>;
  const person = (id: string) => referenceLabel(draft, "Person", id);
  const account = (id: string) => referenceLabel(draft, "Account", id);
  const loan = (id: string) => referenceLabel(draft, "Liability", id);
  if (debt) return <div className="source-month">
    {d.consumerLoans?.map(row => <article key={row.liabilityId + row.date}><h3>{loan(row.liabilityId)} · {row.date.slice(0, 10)}</h3>
      <p>Due {money(row.payment)} · scheduled service paid {row.paid === undefined ? "unknown" : money(row.paid)} · {row.status}</p>
      <p>Principal {money(row.principal)} · interest recognized {money(row.interest)} · extra principal {money(row.extra)}</p>
      <small>Payment source · {row.fundingAccountIds.map(account).join(", ")}</small></article>)}
    {point.revolvingDebtBalances?.map(row => <p key={row.liabilityId}>{loan(row.liabilityId)} · balance {money(row.balance.amount)}
      {row.chargeBalance && " · charges " + money(row.chargeBalance.amount)}</p>)}
    {d.issuerCardMinimums?.map((row, index) => <p key={index}>{loan(row.liabilityId)} · {row.stage} · due {row.dueDate.slice(0, 10)} · minimum {money(row.required.amount)} · credited {money(row.credited.amount)} · unpaid {money(row.unpaid.amount)}</p>)}
    {d.cashUses.filter(row => /credit card|HELOC/i.test(row.label)).map(row => <p key={row.id}>{row.label} · {money(row.amount)} from {account(row.accountId)}</p>)}
    {d.receipts.filter(row => row.label === "HELOC draw").map(row => <p key={row.id}>HELOC draw · {money(row.amount)} to {account(row.accountId)} · borrowed money</p>)}
  </div>;
  return <div className="source-month">
    {d.holdingMoves?.map(row => <article key={row.id}>
      <h3>{row.label} · {row.date}</h3>
      {row.legs.map((leg, i) => <p key={i}>{leg.direction} {referenceLabel(draft, "Investment", leg.holding)} · carrying value {money(leg.amount)}</p>)}
      <small>Modeled movement of owned assets. Carrying value does not establish taxable income.</small>
    </article>)}
    {d.modeledPayments?.map(row => <article key={row.id}>
      <h3>{row.to ? "Modeled retirement withdrawal" : "Modeled health premium"} · {row.date}</h3>
      <p>{money(row.amount)} from {account(row.from)}{row.to && <> · {account(row.to)} receives {money(row.net!)} · estimated federal withholding {money(row.withheld!)}</>}</p>
      <small>{row.to ? "This moves existing cash. Tax treatment is incomplete. No RMD credit." : "After-tax budget only. Coverage is unverified."}</small>
    </article>)}
    {d.accountChanges?.length > 0 && <details><summary>Cash by account · start to end of month</summary>
      <p>Includes all movements this month. Retirement cash remains restricted until withdrawn.</p>
      {d.accountChanges.map(row => <p key={row.id}>{account(row.id)} · {money(row.before)} → {money(row.after)}</p>)}
    </details>}
    {d.modeledPensions?.map(row => <p key={row.id}>Modeled pension · {referenceLabel(draft, "Person|Household", row.personId)} · {referenceLabel(draft, "Income", row.incomeId)} · {money(row.amount)} to {account(row.bank)}. No verified award or withholding.</p>)}
    {d.benefits?.map(row => <p key={row.id}>{person(row.personId)} · {row.family === "ssa" ? "Social Security" : "Pension"} · gross {money(row.gross)} · withheld {money(row.withholding)}{row.family === "ssa" && " · Medicare " + money(row.medicare)} · deposited {money(row.net)}</p>)}
    {d.retirementDistributions?.map(row => <p key={row.id}>{person(row.personId)} · {account(row.sourceAccountId)} withdrawal {money(row.gross)} · tax withheld {money(row.withholding)} · {account(row.destinationAccountId)} received {money(row.net)}. No RMD credit.</p>)}
    {d.workplaceDeposits?.map(row => <article key={row.id}><p>{person(row.personId)} · {row.payer} deposit {money(row.amount)} to {account(row.accountId)} · {row.family.replaceAll("_", " ")} · {row.bucket.replaceAll("_", " ")}</p>
      <details><summary>Annual limits at this deposit</summary>
        {row.limits.map((limit, index) => <p key={index}>{limit.scope.replaceAll("_", " ")} · {money(limit.prior)} used before this deposit · limit {money(limit.limit)}</p>)}
        <small>Each limit applies separately. A deposit can count toward several limits.</small>
      </details></article>)}
    {d.iraContributions?.map(row => <p key={row.id}>{person(row.personId)} · {account(row.accountId)} · contribution {money(row.amount)}{row.deductible && " · eligible deduction " + money(row.deductible)} · after-tax basis added {money(row.basisAdded)}. {annual(row.annual)}</p>)}
    {d.closeouts?.map(row => <article key={row.personId + row.year}>
      <h3>{person(row.personId)} · {row.year} IRA year-end review</h3>
      <p>Gross {money(row.gross)} · after-tax basis recovered {money(row.recovered)} · basis carried forward {money(row.remaining)}</p>
      {row.conversions.map((item, index) => <p key={index}>{item.date} · conversion to {account(item.destination)} · federally taxable {money(item.taxable)} · basis recovered {money(item.recovered)}</p>)}
      <small>Federal ordinary income only. State, local and additional taxes need their own rules.</small>
    </article>)}
    {d.iraConversions?.map(row => <p key={row.id}>{person(row.personId)} · Roth conversion {money(row.gross)} from {account(row.sourceAccountId)} to {account(row.destinationAccountId)} · tax treatment requires annual reconciliation.</p>)}
    {d.iraRollovers?.map(row => <p key={row.id}>{person(row.personId)} · rollover {money(row.gross)} to {account(row.destinationAccountId)} · Traditional IRA basis continues.</p>)}
    {d.educationMovements?.map(row => <p key={row.id}>{person(row.beneficiary)} · {account(row.sourceAccountId)} · {row.kind.replaceAll("_", " ")} · {money(row.gross)}{row.kind !== "institution_settlement" && " to " + account(row.destinationAccountId)} · starting basis {money(row.planBasisBefore)} · basis recovered {money(row.basisRecovered)}
      {row.federalTaxableEarnings !== undefined && " · federally taxable earnings " + money(row.federalTaxableEarnings)}. Check annual coverage for state and additional taxes. {annual(row.annual)}</p>)}
    {d.bonds?.map(row => <article key={row.id}><h3>{row.family === "tips" ? "TIPS" : "Series EE"} · {row.kind.replaceAll("_", " ")}</h3>
      <p>{referenceLabel(draft, "Investment", row.holding)} · {row.date} · cash {money(row.cash)} · value change {money(row.assetChange)} · basis change {money(row.basisChange)}</p>
      <small>{row.federal ? row.federal.character.replaceAll("_", " ") + " · federal taxable amount " + money(row.federal.taxable) : "Federal treatment unavailable"}. Annual and state tax coverage may be incomplete.</small>
    </article>)}
    {d.health && <p>Payroll premiums {money(d.health.payrollPremium)} · bank premiums {money(d.health.aftertaxPremium)} · flexible spending deductions {money(d.health.payrollFsa)} · medical payments {money(d.health.medicalPaid)} · reimbursed {money(d.health.medicalReimbursed)}</p>}
    {d.entitlements?.map((row, index) => <p key={index}>{person(row.personId)} · flexible spending · {row.date.slice(0, 10)} · {row.kind} {row.amount && money(row.amount)}
      {row.forfeited && " · forfeited " + money(row.forfeited)}{row.carry && " · carried forward " + money(row.carry)} · remaining benefit {money(row.remaining)} · prior year {money(row.prior)}. Excluded from cash.</p>)}
    {d.premiums?.map((row, index) => <p key={index}>Medicare · {row.date.slice(0, 10)} · {person(row.personId)}
      {row.excluded.length ? " · excluded " + row.excluded.map(part => part.replace("_", " ")).join(", ") : " · coverage reviewed"}</p>)}
    {d.premiumParts?.map((row, index) => <p key={index}>{person(row.personId)} · Medicare {row.part.replace("part_", "Part ").toUpperCase()} · {money(row.amount)} including {money(row.surcharge)} income adjustment · {
      ({ zero: "Elected zero premium", bank_paid: "Paid by bank", bank_unfunded: "Bank payment unfunded", ssa: "Deducted from Social Security" })[row.kind]}
      {row.bank && " · " + account(row.bank)}</p>)}
  </div>;
}
