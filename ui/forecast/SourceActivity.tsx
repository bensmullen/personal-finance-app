import * as React from "react";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import type { HouseholdForecastPoint } from "../../src/application/householdProjection.js";
import type { MonthlyEvidenceDetail } from "./CashAllocation.js";
import { formatExactMoney, referenceLabel } from "../entityPresentation.js";

export function SourceActivity({ draft, point, detail: d, debt }: {
  draft: PersonalDraft; point: HouseholdForecastPoint; detail: MonthlyEvidenceDetail; debt: boolean;
}) {
  const money = (value: string) => formatExactMoney(value, d.currency);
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
    {d.modeledPensions?.map(row => <p key={row.id}>Modeled pension · {referenceLabel(draft, "Person|Household", row.personId)} · {referenceLabel(draft, "Income", row.incomeId)} · {money(row.amount)} to {account(row.bank)}. No verified award or withholding.</p>)}
    {d.benefits?.map(row => <p key={row.id}>{person(row.personId)} · {row.family === "ssa" ? "Social Security" : "Pension"} · gross {money(row.gross)} · withheld {money(row.withholding)}{row.family === "ssa" && " · Medicare " + money(row.medicare)} · deposited {money(row.net)}</p>)}
    {d.retirementDistributions?.map(row => <p key={row.id}>{person(row.personId)} · {account(row.sourceAccountId)} withdrawal {money(row.gross)} · tax withheld {money(row.withholding)} · {account(row.destinationAccountId)} received {money(row.net)}. No RMD credit.</p>)}
    {d.workplaceDeposits?.map(row => <p key={row.id}>{person(row.personId)} · {row.payer} deposit {money(row.amount)} to {account(row.accountId)} · {row.family.replaceAll("_", " ")} · {row.bucket.replaceAll("_", " ")}</p>)}
    {d.iraContributions?.map(row => <p key={row.id}>{person(row.personId)} · {account(row.accountId)} · nondeductible contribution {money(row.amount)}</p>)}
    {d.iraConversions?.map(row => <p key={row.id}>{person(row.personId)} · Roth conversion {money(row.gross)} from {account(row.sourceAccountId)} to {account(row.destinationAccountId)} · tax treatment requires annual reconciliation.</p>)}
    {d.iraRollovers?.map(row => <p key={row.id}>{person(row.personId)} · rollover {money(row.gross)} to {account(row.destinationAccountId)} · Traditional IRA basis continues.</p>)}
    {d.educationMovements?.map(row => <p key={row.id}>{account(row.sourceAccountId)} · {row.kind.replaceAll("_", " ")} · {money(row.gross)} · basis recovered {money(row.basisRecovered)}
      {row.federalTaxableEarnings !== undefined && " · federally taxable earnings " + money(row.federalTaxableEarnings)}. Check annual coverage for state and additional taxes.</p>)}
    {d.bonds?.map(row => <article key={row.id}><h3>{row.family === "tips" ? "TIPS" : "Series EE"} · {row.kind.replaceAll("_", " ")}</h3>
      <p>{referenceLabel(draft, "Investment", row.holding)} · {row.date} · cash {money(row.cash)} · value change {money(row.assetChange)} · basis change {money(row.basisChange)}</p>
      <small>{row.federal ? row.federal.character.replaceAll("_", " ") + " · federal taxable amount " + money(row.federal.taxable) : "Federal treatment unavailable"}. Annual and state tax coverage may be incomplete.</small>
    </article>)}
    {d.health && <p>Payroll premiums {money(d.health.payrollPremium)} · bank premiums {money(d.health.aftertaxPremium)} · flexible spending deductions {money(d.health.payrollFsa)} · medical payments {money(d.health.medicalPaid)} · reimbursed {money(d.health.medicalReimbursed)}</p>}
    {d.entitlements?.map((row, index) => <p key={index}>{person(row.personId)} · flexible spending · {row.date.slice(0, 10)} · {row.kind} {row.amount && money(row.amount)}
      {row.forfeited && " · forfeited " + money(row.forfeited)}{row.carry && " · carried forward " + money(row.carry)} · remaining benefit {money(row.remaining)} · prior year {money(row.prior)}. Excluded from cash.</p>)}
    {d.premiums?.map((row, index) => <p key={index}>Medicare · {row.date.slice(0, 10)} · {row.kind === "inventory"
      ? person(row.personId!) + (row.excluded?.length ? " · excluded " + row.excluded.map(part => part.replace("_", " ")).join(", ") : " · coverage reviewed")
      : ({ zero: "Elected zero premium", bank_paid: "Paid by bank", bank_unfunded: "Bank payment unfunded", ssa: "Social Security payment" })[row.kind]}</p>)}
  </div>;
}
