import type { HouseholdForecastPoint } from "./householdProjection.js";
import { issuerCardMinimumDto, restoreHouseholdForecastEvidence } from "./householdProjection.js";
import { householdEvidenceMonth, restoreHouseholdEvidenceSelection, type HouseholdEvidenceMeasurements,
  type HouseholdEvidenceObserver, type HouseholdEvidenceProof, type HouseholdEvidenceRequest } from "./mortgageChartData.js";
import type { ForecastCatalogTable } from "./forecastDiagnosticTransport.js";
import { observeHouseholdForecastSources } from "../simulation/householdExecution.js";
import { immutableConfiguration } from "../simulation/r3/compiledHousehold.js";
import { hasBoundRetirementCash } from "../simulation/r3/replayArtifact.js";
import { Currency, Money, decimal, RoundingPolicy, Unit } from "../values/index.js";
import type { PortableModelEnvelope } from "../model/modelVersion.js";
import { objects } from "./compiler/shared.js";
import { taxBalanceIds } from "../simulation/tax/contracts.js";
import { isMixedMedicareAuthorityParticipant } from "../state/index.js";
import { ownsIraCloseout, qualifyIraCloseout, type IraCloseoutSelection } from "../simulation/d2/integration/retirementLifecycle/iraCloseout.js";
import type { MixedMedicareRouteConfiguration } from "../simulation/d2/integration/medicareRoutes/execution.js";

export interface MonthlyMoneyLine {
  readonly id: string;
  readonly date: string;
  readonly amount: string;
  readonly accountIds: readonly string[];
  readonly holdingIds: readonly string[];
  readonly kind: "employee" | "transfer";
}
export type MonthlyUseKind = "workplace" | "mortgage" | "living" | "ira" | "brokerage" | "tax" | "other";
export interface MonthlyUse {
  readonly id: string;
  readonly kind: MonthlyUseKind;
  readonly label: string;
  readonly amount: string;
  readonly sourceIds: readonly string[];
  readonly accountIds: readonly string[];
  readonly holdingIds: readonly string[];
  readonly liabilityIds: readonly string[];
  readonly expenseIds: readonly string[];
  readonly policyIds: readonly string[];
  readonly incomeIds?: readonly string[];
}
interface SelectedMonthlyEvidence {
  readonly proof: HouseholdEvidenceProof;
  readonly request: HouseholdEvidenceRequest;
  readonly catalogs: ForecastCatalogTable | undefined;
  readonly observation: HouseholdEvidenceObserver;
  readonly model: PortableModelEnvelope | undefined;
  readonly onRestored: (measurements: HouseholdEvidenceMeasurements, reobserveConsumerDebt?: () => void) => void;
}
type MonthlyEvidencePoint = Pick<HouseholdForecastPoint, "periodStart" | "periodEnd" | "cash" | "traceRefs">;

/** Read-only budgeting comparison. Posted cash uses do not establish cash origin. */
export function inspectMonthlyMoney(selection: SelectedMonthlyEvidence): ReturnType<typeof projectMonthlyMoney>;
export function inspectMonthlyMoney(point: MonthlyEvidencePoint, model?: PortableModelEnvelope,
  observation?: HouseholdEvidenceObserver): ReturnType<typeof projectMonthlyMoney>;
export function inspectMonthlyMoney(point: MonthlyEvidencePoint | SelectedMonthlyEvidence, model?: PortableModelEnvelope,
  observation?: HouseholdEvidenceObserver) {
  return "proof" in point ? inspectSelectedMonthlyMoney(point) :
    projectMonthlyMoney(point, observation ? immutableConfiguration(model) : model, observation);
}

function inspectSelectedMonthlyMoney({ proof, request, catalogs, observation, model, onRestored }: SelectedMonthlyEvidence) {
  const { points, measurements, original, version, assertProof, reobserveConsumerDebt } = restoreHouseholdEvidenceSelection(proof, request, request.points,
    request.fingerprint, catalogs, observation, model);
  onRestored(measurements, reobserveConsumerDebt);
  reobserveConsumerDebt?.();
  assertProof();
  const detail = projectMonthlyMoney(points[0]!, model, { ...observation, record() {} },
    version === "household-replay/v4" || reobserveConsumerDebt !== undefined ? original : undefined);
  assertProof();
  reobserveConsumerDebt?.();
  return detail;
}

function projectMonthlyMoney(point: MonthlyEvidencePoint, model?: PortableModelEnvelope,
  observation?: HouseholdEvidenceObserver, admitted?: ReturnType<typeof restoreHouseholdForecastEvidence>) {
  const ref = point.traceRefs.find(value => value.replayArtifact !== undefined);
  if (!ref) throw new Error("Monthly evidence is unavailable");
  const { traceId } = ref;
  const address = { ...ref.replayArtifact as { basis: unknown; start: string; end: string } };
  if (address.start !== point.periodStart || address.end !== point.periodEnd) throw new Error("Monthly evidence does not match the selected period");
  const currency = Currency.of(point.cash.currency);
  const basis = admitted ?? restoreHouseholdForecastEvidence(address.basis, model, observation);
  if (`household:replay:${basis.runMetadata.inputFingerprint}:${address.start}:${address.end}` !== traceId) throw new Error("Monthly evidence identity does not match");
  const { periods, cashAtClose, healthRows, treasury, consumerDebtFor, fsaRoleFor, fsaPayrollFor, aftertaxPremiumFor, benefitFor, retirementFor, lifecycleFor } = householdEvidenceMonth(basis, address.start, address.end, observation, "with_journal");
  let income = Money.zero(currency), payroll = Money.zero(currency), otherIncome = Money.zero(currency);
  let employee = Money.zero(currency), deposited = Money.zero(currency), cashChange = Money.zero(currency), otherReceipts = Money.zero(currency);
  let withheld = Money.zero(currency), coveredPayroll = 0, uncoveredPayroll = 0;
  let medicalPaid = Money.zero(currency), medicalReimbursed = Money.zero(currency), payrollPremium = Money.zero(currency);
  let payrollFsa = Money.zero(currency);
  let aftertaxPremium = Money.zero(currency);
  let benefitWithholding = Money.zero(currency), medicareDeduction = Money.zero(currency);
  const holdingMoves: { id: string; label: string; date: string; legs: { holding: string; amount: string; direction: string }[] }[] = [];
  const cashMovements = new Map<string, Money>();
  const modeledPayments: { id: string; scheduleId: string; date: string; from: string; to?: string;
    amount: string; net?: string; withheld?: string }[] = [];
  const modeledPensions: { id: string; personId: string; incomeId: string; bank: string; amount: string }[] = [];
  const benefits: { readonly id: string; readonly family: "ssa" | "pension"; readonly personId: string; readonly gross: string;
    readonly net: string; readonly withholding: string; readonly medicare: string }[] = [];
  const retirementDistributions: { readonly id: string; readonly personId: string; readonly sourceAccountId: string;
    readonly destinationAccountId: string; readonly gross: string; readonly net: string; readonly withholding: string }[] = [];
  const educationMovements: { readonly id: string; readonly kind: "qualified_distribution" | "nonqualified_distribution" | "roth_trustee_transfer" | "institution_settlement";
    readonly sourceAccountId: string; readonly destinationAccountId: string; readonly gross: string; readonly basisRecovered: string;
    readonly planBasisBefore: string; readonly beneficiary: string; readonly annual?: { maximum: string; used: string; compensationMaximum: string };
    readonly federalTaxableEarnings?: string }[] = [];
  const iraConversions: { readonly id: string; readonly personId: string; readonly sourceAccountId: string;
    readonly destinationAccountId: string; readonly gross: string; readonly characterization: "annual_closeout_required" }[] = [];
  const iraRollovers: { readonly id: string; readonly personId: string; readonly sourceAccountId: string;
    readonly destinationAccountId: string; readonly gross: string; readonly characterization: "traditional_ira_basis_continuity" }[] = [];
  const iraContributions: { readonly id: string; readonly personId: string; readonly accountId: string; readonly amount: string;
    readonly characterization: "nondeductible_basis_addition"; readonly deductible?: string; readonly basisAdded: string; readonly annual?: { maximum: string; used: string; compensationMaximum: string } }[] = [];
  const workplaceDeposits: { readonly id: string; readonly personId: string; readonly accountId: string;
    readonly limits: readonly { scope: string; limit: string; prior: string }[];
    readonly family: string; readonly bucket: string; readonly amount: string; readonly payer: "employee" | "employer" }[] = [];
  const executable = basis.replay.kernel.executable;
  const mixed = executable.participants?.find(isMixedMedicareAuthorityParticipant)?.economicInputs as MixedMedicareRouteConfiguration | undefined;
  if (mixed && currency.code !== basis.runMetadata.baseCurrency) throw new Error("Monthly evidence has a mismatched currency");
  const mixedPayments = new Set(mixed?.descriptors.flatMap(month => month.ssa
    .filter(event => event.eventAt >= address.start && event.eventAt < address.end).map(event => event.eventId)));
  const loans = executable.liabilityInput?.loans ?? [];
  const uses = new Map<string, MonthlyUse>();
  const addUse = (kind: MonthlyUseKind, label: string, id: string, amount: Money,
    refs: { accountIds?: readonly string[]; holdingIds?: readonly string[]; liabilityIds?: readonly string[]; expenseIds?: readonly string[]; policyIds?: readonly string[]; incomeIds?: readonly string[] } = {}) => {
    if (!amount.isPositive()) return;
    const key = `${kind}:${label}:${(refs.holdingIds ?? []).join()}:${(refs.liabilityIds ?? []).join()}:${(refs.expenseIds ?? []).join()}:${(refs.policyIds ?? []).join()}`;
    const prior = uses.get(key);
    uses.set(key, { id: key, kind, label, amount: (prior ? Money.parse(prior.amount, currency).plus(amount) : amount).amount.toString(),
      sourceIds: [...(prior?.sourceIds ?? []), id],
      accountIds: [...new Set([...(prior?.accountIds ?? []), ...(refs.accountIds ?? [])])],
      holdingIds: [...new Set([...(prior?.holdingIds ?? []), ...(refs.holdingIds ?? [])])],
      liabilityIds: [...new Set([...(prior?.liabilityIds ?? []), ...(refs.liabilityIds ?? [])])],
      expenseIds: [...new Set([...(prior?.expenseIds ?? []), ...(refs.expenseIds ?? [])])],
      incomeIds: [...new Set([...(prior?.incomeIds ?? []), ...(refs.incomeIds ?? [])])],
      policyIds: [...new Set([...(prior?.policyIds ?? []), ...(refs.policyIds ?? [])])] });
  };
  const lines: MonthlyMoneyLine[] = [];
  const cashUses: { id: string; date: string; amount: string; accountId: string; label: string }[] = [];
  const seen = new Set<string>();
  const receipts: { id: string; label: string; amount: string; accountId: string }[] = [];
  const moves = new Map([
      ["conversion", "In-plan Roth conversion"], ["direct_rollover", "Direct rollover"],
      ["mixed_rollover", "Split rollover"], ["indirect_distribution", "Participant distribution"],
      ["indirect_deposit", "Rollover deposit"],
  ]);
  for (const period of periods) for (const tx of period.transactions) {
    if (seen.has(tx.id)) continue;
    seen.add(tx.id);
    const moveLabel = moves.get(tx.type);
    if (moveLabel && tx.id.startsWith("domain:")) {
      const legs = tx.legs.flatMap(leg => leg.type === "asset" && leg.entityId !== taxBalanceIds("US:FEDERAL", tx.date.slice(0, 4)).creditPositionId
        ? [{ holding: String(leg.entityId), amount: leg.amount.amount.toString(), direction: leg.posting === "credit" ? "From" : "To" }] : []);
      holdingMoves.push({ id: tx.id, label: moveLabel, date: tx.date.slice(0, 10), legs });
    }
    const scheduleId = tx.traceRefs?.find(ref => ref.traceId.startsWith("compiler:canonical:ForecastSchedule:"))?.traceId.split(":").at(-1);
    if (scheduleId) {
      const sent = tx.legs.find(leg => leg.type === "cash" && leg.posting === "credit");
      if (sent?.type !== "cash") throw new Error("Missing modeled cash source.");
      const payment = { id: tx.id, scheduleId, date: tx.date.slice(0, 10), from: String(sent.accountId), amount: sent.amount.amount.toString() };
      if (tx.type === "modeled_withdrawal") {
        const received = tx.legs.find(leg => leg.type === "cash" && leg.posting === "debit");
        const credit = tx.legs.find(leg => leg.type === "asset" && leg.posting === "debit" &&
          leg.entityId === taxBalanceIds("US:FEDERAL", tx.date.slice(0, 4)).creditPositionId)?.amount ?? Money.zero(currency);
        if (received?.type !== "cash" || !sent.amount.equals(received.amount.plus(credit)))
          throw new Error("Modeled withdrawal does not reconcile.");
        modeledPayments.push({ ...payment, to: String(received.accountId), net: received.amount.amount.toString(), withheld: credit.amount.toString() });
      } else if (tx.type === "insurance_premium") modeledPayments.push(payment);
    }
    const debt = consumerDebtFor(tx);
    const fsaRole = fsaRoleFor(tx);
    const fsaPayrollExpense = fsaPayrollFor(tx);
    const debtPaymentLabel = debt && (debt.role === "settlement" ? debt.query.binding.family === "credit_card" ? "Credit card payment" : "HELOC payment" : undefined);
    const benefit = benefitFor(tx);
    const retirement = retirementFor(tx);
    if (retirement !== undefined) retirementDistributions.push({ id: tx.id, personId: retirement.personId,
      sourceAccountId: retirement.sourceAccountId, destinationAccountId: retirement.destinationAccountId,
      gross: retirement.gross.amount.toString(), net: retirement.netBank.amount.toString(),
      withholding: retirement.withholding.amount.toString() });
    const lifecycle = lifecycleFor(tx);
    const education = lifecycle && "planBasisBefore" in lifecycle ? lifecycle : undefined;
    if (education !== undefined) {
      const { selection } = education;
      const identity = "binding" in selection ? selection.binding.identity : selection.identity;
      educationMovements.push({ id: tx.id, kind: "binding" in selection ? "roth_trustee_transfer" :
        tx.type === "education_529_institution_settlement" ? "institution_settlement" : selection.event.kind,
        sourceAccountId: identity.sourceAccountId, destinationAccountId: identity.destinationAccountId,
        beneficiary: identity.beneficiaryId, planBasisBefore: education.planBasisBefore.amount.toString(),
        ...("annual" in education ? { annual: { maximum: education.annual.maximum.amount.toString(),
          used: education.annual.used.amount.toString(), compensationMaximum: education.compensation.maximum.amount.toString() } } : {}),
        gross: education.gross.amount.toString(), basisRecovered: education.basisRecovered.amount.toString(),
        ...("federalTaxableEarnings" in education ? { federalTaxableEarnings: education.federalTaxableEarnings.amount.toString() } : {}) });
    }
    if (lifecycle && "characterization" in lifecycle) {
      const { selection, gross, characterization } = lifecycle;
      const movement = { id: tx.id, personId: selection.personId, sourceAccountId: selection.sourceAccountId,
        destinationAccountId: selection.destinationAccountId, gross: gross.amount.toString() };
      if (characterization === "annual_closeout_required") iraConversions.push({ ...movement, characterization });
      else if (characterization === "traditional_ira_basis_continuity") iraRollovers.push({ ...movement, characterization });
      else iraContributions.push({ id: tx.id, personId: selection.personId, accountId: selection.destinationAccountId,
        amount: gross.amount.toString(), characterization,
        basisAdded: gross.minus(lifecycle.regularCapacity?.deductibleAmount ?? Money.zero(currency)).amount.toString(),
        ...(lifecycle.regularCapacity?.deductibleAmount ? { deductible: lifecycle.regularCapacity.deductibleAmount.amount.toString() } : {}),
        ...(lifecycle.regularCapacity ? { annual: { maximum: lifecycle.regularCapacity.maximum.amount.toString(),
          used: lifecycle.regularCapacity.used.amount.toString(), compensationMaximum: lifecycle.regularCapacity.compensationMaximum.amount.toString() } } : {}) });
    }
    const workplace = lifecycle && "sponsorId" in lifecycle ? lifecycle : undefined;
    if (workplace !== undefined) {
      workplaceDeposits.push({ id: tx.id, personId: workplace.selection.personId, accountId: workplace.selection.destinationAccountId,
        limits: workplace.scopes.map(scope => {
          // A qualified capacityKey is [person, year, scope kind, aggregation, rule].
          const kind: unknown = JSON.parse(scope.sourceKey)[2];
          if (typeof kind !== "string") throw new Error("Missing workplace limit scope");
          return { scope: kind, limit: scope.limit.amount.toString(), prior: scope.prior.amount.toString() };
        }),
        family: workplace.selection.family, bucket: workplace.taxBucket, amount: workplace.amount.amount.toString(),
        payer: workplace.payroll === undefined ? "employer" : "employee" });
    }
    const ssaPayment = tx.type === "ssa_medicare_same_event" && (benefit?.family === "ssa" || mixedPayments.has(tx.id));
    const fixedIncomeCoupon = tx.type === "fixed_income_computed_coupon" || tx.type === "fixed_income_quoted_coupon";
    const incomeJournal = benefit !== undefined || ssaPayment || tx.type === "income" || tx.type === "payroll_income" || fixedIncomeCoupon;
    if (benefit !== undefined) {
      const gross = tx.legs.filter(leg => leg.type === "income" && leg.posting === "credit").reduce((sum, leg) => sum.plus(leg.amount), Money.zero(currency));
      const net = tx.legs.filter(leg => leg.type === "cash" && leg.posting === "debit").reduce((sum, leg) => sum.plus(leg.amount), Money.zero(currency));
      const medicare = ssaPayment ? tx.legs.filter(leg => leg.type === "expense" && leg.posting === "debit").reduce((sum, leg) => sum.plus(leg.amount), Money.zero(currency)) : Money.zero(currency);
      if (!gross.equals(net.plus(benefit.withholding).plus(medicare))) throw new Error("Benefit journal cannot be reconciled to net deposit and withholding");
      benefitWithholding = benefitWithholding.plus(benefit.withholding);
      medicareDeduction = medicareDeduction.plus(medicare);
      addUse("tax", benefit.family === "ssa" ? "Social Security withholding" : "Pension withholding", tx.id, benefit.withholding);
      benefits.push({ id: tx.id, family: benefit.family, personId: benefit.personId, gross: gross.amount.toString(), net: net.amount.toString(),
        withholding: benefit.withholding.amount.toString(), medicare: medicare.amount.toString() });
    }
    const payrollStream = executable.cashFlowInput?.incomes.find(stream => tx.type === "payroll_income"
      ? tx.traceRefs?.some(ref => ref.traceId === `payroll:${tx.id}:gross:${stream.id}`)
      : tx.id.includes(String(stream.id)) || tx.traceRefs?.some(ref => ref.traceId.includes(String(stream.id))));
    const allocations = payrollStream?.payrollContributions ?? [];
    const source = model && objects(model, "Income").find(item => item.income_id === payrollStream?.id);
    if (tx.type === "income" && source?.income_type === "pension" && payrollStream?.modeledPayroll &&
        tx.id === `tx:recognition:income:${payrollStream.id}:${tx.date}`) {
      const receipt = tx.legs.find(leg => leg.type === "cash" && leg.posting === "debit");
      const recognition = tx.legs.find(leg => leg.type === "income" && leg.posting === "credit");
      if (tx.legs.length !== 2 || receipt?.type !== "cash" || !recognition?.amount.equals(receipt.amount) ||
          receipt.accountId !== payrollStream.depositAccountId || source.owner_id !== payrollStream.ownerId)
        throw new Error("Modeled pension must match the committed income and cash legs.");
      modeledPensions.push({ id: tx.id, personId: payrollStream.ownerId, incomeId: payrollStream.id,
        bank: receipt.accountId, amount: receipt.amount.amount.toString() });
    }
    const isPay = tx.type === "payroll_income" || tx.type === "income" && source?.income_type === "salary" && source.gross_or_net !== "net";
    const premium = period.cashFlow?.payrollWithholding?.find(row => row.transactionId === tx.id)?.healthDeduction;
    // Committed traces bind elections to this occurrence. Tax-credit assets
    // are neither investment contributions nor independently bank-paid tax.
    const elections = (payrollStream?.payrollWithholding ?? []).filter(item => item.start <= tx.date && (item.end === undefined || tx.date < item.end));
    const creditLegs = new Set<number>();
    let provedElections = 0;
    if (tx.type === "payroll_income") for (const election of elections) {
      const prefix = `payroll:withholding:${election.id}:income:${payrollStream!.id}:owner:${election.ownerId}:employer:${election.employerId}:occurrence:`;
      const suffix = `:year:${tx.date.slice(0, 4)}:jurisdiction:${election.jurisdiction}:provenance:${election.provenance}`;
      if (!tx.traceRefs?.some(ref => ref.traceId.startsWith(prefix) && ref.traceId.endsWith(suffix))) continue;
      const positionId = taxBalanceIds(election.jurisdiction, tx.date.slice(0, 4)).creditPositionId;
      const matches = tx.legs.flatMap((leg, index) => leg.type === "asset" && leg.posting === "debit" && leg.entityId === positionId
        && leg.quantity?.unit.equals(Unit.of("usd_tax_credit")) && leg.quantity.amount.equals(leg.amount.amount) ? [index] : []);
      if (matches.length === 1) {
        const index = matches[0]!;
        creditLegs.add(index);
        withheld = withheld.plus(tx.legs[index]!.amount);
        provedElections++;
      } else if (!matches.length && (election.calculation.kind === "fixed" ? election.calculation.amount.isZero() : decimal(election.calculation.rate).isZero())) {
        provedElections++;
      }
    }
    if (workplace?.payroll !== undefined) {
      for (const credit of workplace.payroll.withholding) {
        const positionId = taxBalanceIds(credit.jurisdiction, tx.date.slice(0, 4)).creditPositionId;
        const index = tx.legs.findIndex(leg => leg.type === "asset" && leg.entityId === positionId && leg.posting === "debit" && leg.amount.equals(credit.amount));
        if (index < 0) throw new Error("Selected workplace withholding lacks its independently admitted credit leg");
        creditLegs.add(index);
        withheld = withheld.plus(credit.amount);
      }
      coveredPayroll++;
    } else if (isPay) {
      if (elections.length > 0 && provedElections === elections.length) coveredPayroll++; else uncoveredPayroll++;
    }
    for (const [index, leg] of tx.legs.entries()) {
      if (leg.type === "cash") {
        cashChange = leg.posting === "debit" ? cashChange.plus(leg.amount) : cashChange.minus(leg.amount);
        const change = cashMovements.get(leg.accountId) ?? Money.zero(currency);
        cashMovements.set(leg.accountId, leg.posting === "debit" ? change.plus(leg.amount) : change.minus(leg.amount));
        const internalTransfer = tx.type === "modeled_withdrawal" || retirement !== undefined || tx.legs.every(item => item.type === "cash") &&
          tx.legs.some(item => item.posting === "debit") && tx.legs.some(item => item.posting === "credit");
        if (leg.posting === "debit" && fsaRole === "settlement") {
          medicalReimbursed = medicalReimbursed.plus(leg.amount);
          receipts.push({ id: `${tx.id}:leg:${index}`, label: "Medical expense reimbursement",
            amount: leg.amount.amount.toString(), accountId: String(leg.accountId) });
        } else if (leg.posting === "debit" && !incomeJournal && !internalTransfer && tx.type !== "employer_retirement_cash_contribution") {
          otherReceipts = otherReceipts.plus(leg.amount);
          receipts.push({ id: `${tx.id}:leg:${index}`, label: debt && tx.type === "heloc_draw" ? "HELOC draw" : tx.type === "tax_refund" ? "Tax refund" : tx.type === "sale" ? "Investment sale proceeds" : tx.type === "death_benefit" ? "Insurance benefit" :
            tx.type === "fixed_income_maturity" ? "TIPS maturity proceeds" : tx.type === "fixed_income_redemption" ? "Series EE redemption proceeds" : "Other posted receipt",
            amount: leg.amount.amount.toString(), accountId: String(leg.accountId) });
        }
        if (leg.posting === "credit" && !internalTransfer) {
          const id = `${tx.id}:leg:${index}`, accountIds = [String(leg.accountId)];
          const loan = loans.find(item => tx.legs.some(value => value.type === "liability" &&
            (value.entityId === item.principalLiabilityId || value.entityId === item.interestPayableLiabilityId)));
          const holdings = tx.legs.flatMap(value => value.type === "asset" && value.posting === "debit" ? [String(value.entityId)] : []);
          const purchase = executable.investmentInput?.purchases.find(item => holdings.includes(String(item.targetPositionId)));
          const expenseStream = executable.cashFlowInput?.expenses.find(item => tx.legs.some(value => value.type === "liability" && value.entityId === item.payableLiabilityId));
          const expense = model && objects(model, "Expense").find(item => item.expense_id === expenseStream?.id);
          const policy = model && objects(model, "Insurance").find(item => tx.traceRefs?.some(ref => ref.traceId === `compiler:canonical:Insurance:${item.insurance_id}`));
          if (debt && debtPaymentLabel) addUse("other", debtPaymentLabel, id, leg.amount, { accountIds, liabilityIds: [debt.liabilityId] });
          else if (tx.type.startsWith("mortgage_") && loan) addUse("mortgage", "Mortgage payment", id, leg.amount, { accountIds, liabilityIds: [String(loan.principalLiabilityId)] });
          else if (fsaRole === "original") {
            medicalPaid = medicalPaid.plus(leg.amount);
            addUse("living", "Medical expenses paid", id, leg.amount, { accountIds });
          } else if (aftertaxPremiumFor(tx)) {
            aftertaxPremium = aftertaxPremium.plus(leg.amount);
            addUse("living", "Health insurance premiums paid", id, leg.amount, { accountIds });
          } else if (tx.type === "expense_settlement") addUse("living", String(expense?.category ?? "Living costs"), id, leg.amount, { accountIds, expenseIds: expense ? [String(expense.expense_id)] : [] });
          else if (tx.type === "insurance_premium") addUse("living", scheduleId ? "Modeled health premium" : typeof policy?.name === "string" ? policy.name : "Insurance premiums", id, leg.amount, { accountIds, policyIds: policy ? [String(policy.insurance_id)] : [] });
          else if (tx.type === "investment_purchase" || tx.type === "purchase" && holdings.length > 0) addUse(purchase?.contribution?.character.endsWith("_ira") ? "ira" : "brokerage",
            purchase?.contribution?.character.endsWith("_ira") ? "IRA contribution" : "Brokerage investment", id, leg.amount, { accountIds, holdingIds: holdings });
          else if (tx.type.includes("tax")) addUse("tax", "Tax cash payment", id, leg.amount, { accountIds });
          else addUse("other", "Other posted cash uses", id, leg.amount, { accountIds, holdingIds: holdings });
        }
      }
      if (incomeJournal && leg.type === "income" && leg.posting === "credit") {
        if (isPay) payroll = payroll.plus(leg.amount); else otherIncome = otherIncome.plus(leg.amount);
      }
      if (ssaPayment && leg.type === "expense" && leg.posting === "debit") {
        addUse("living", "Medicare premiums deducted from Social Security", `${tx.id}:leg:${index}`, leg.amount);
      }
      if (premium !== undefined && tx.type === "payroll_income" && leg.type === "expense" && leg.posting === "debit" &&
          leg.entityId === premium.expenseId && leg.amount.equals(premium.employeeAmount)) {
        payrollPremium = payrollPremium.plus(leg.amount);
        addUse("living", "Employee health premiums deducted from pay", `${tx.id}:leg:${index}`, leg.amount, { incomeIds: [premium.source.incomeId] });
      }
      if (fsaPayrollExpense !== undefined && leg.type === "expense" && leg.posting === "debit" && leg.entityId === fsaPayrollExpense) {
        payrollFsa = payrollFsa.plus(leg.amount);
        addUse("living", "Employee FSA funding deducted from pay", `${tx.id}:leg:${index}`, leg.amount,
          { incomeIds: payrollStream ? [String(payrollStream.id)] : [] });
      }
      if (tx.type === "payroll_income" && leg.type === "asset" && leg.posting === "debit") {
        const allocation = allocations.find(value => value.positionId === leg.entityId && !value.policy.character.startsWith("employer_"));
        if (allocation || workplace?.payroll?.positionId === leg.entityId) {
          addUse("workplace", allocation?.policy.character === "employee_hsa" ? "Employee HSA" : "Employee retirement",
            `${tx.id}:leg:${index}`, leg.amount, { holdingIds: [String(leg.entityId)] });
          employee = employee.plus(leg.amount);
          lines.push({ id: `${tx.id}:leg:${index}`, kind: "employee", date: tx.date, amount: leg.amount.amount.toString(), accountIds: [], holdingIds: [String(leg.entityId)] });
        } else if (creditLegs.has(index)) {
          addUse("tax", "Payroll withholding", `${tx.id}:leg:${index}`, leg.amount,
            { incomeIds: [String(payrollStream?.id ?? workplace?.selection.payroll?.incomeId)] });
        } else addUse("other", "Other payroll allocation", `${tx.id}:leg:${index}`, leg.amount);
      }
    }
    // Keep other posted money-out visible, without reclassifying it as an
    // income-funded allocation or adding it to consumption totals.
    if (tx.type !== "investment_purchase" && tx.type !== "insurance_premium" && !tx.type.startsWith("mortgage_")) for (const leg of tx.legs) {
      if (leg.type === "cash" && leg.posting === "credit") cashUses.push({ id: `${tx.id}:${leg.accountId}`, date: tx.date,
        amount: leg.amount.amount.toString(), accountId: String(leg.accountId),
        label: debtPaymentLabel ?? (fsaRole === "original" ? "Medical expenses paid"
          : scheduleId ? tx.type === "modeled_withdrawal" ? "Modeled retirement withdrawal" : "Modeled health premium"
          : retirement !== undefined ? "Retirement cash distribution" : tx.type === "education_529_institution_settlement" ? "529 tuition payment"
          : education !== undefined ? "529 cash movement"
          : tx.type === "ira_roth_conversion_direct" ? "Direct Roth conversion"
          : tx.type === "ira_traditional_rollover_direct" ? "Direct Traditional IRA rollover"
          : tx.type === "ira_nondeductible_cash_contribution" ? "Nondeductible IRA contribution"
          : tx.type === "expense_settlement" ? "Living costs paid" : "Other modeled cash movement") });
    }
    if (incomeJournal) {
      for (const leg of tx.legs) {
        if (leg.type === "income" && leg.posting === "credit") income = income.plus(leg.amount);
        if (leg.type === "cash" && leg.posting === "debit") deposited = deposited.plus(leg.amount);
      }
    }
    if (tx.type === "investment_purchase") {
      const holdings = tx.legs.flatMap(leg => leg.type === "asset" && leg.posting === "debit" ? [String(leg.entityId)] : []);
      for (const leg of tx.legs) if (leg.type === "cash" && leg.posting === "credit") lines.push({ id: `${tx.id}:${leg.accountId}`, kind: "transfer", date: tx.date, amount: leg.amount.amount.toString(), accountIds: [String(leg.accountId)], holdingIds: holdings });
    }
  }
  const loanService = periods.flatMap(period => (period.liability?.liabilities ?? []).map(item => {
    const loan = loans.find(value => value.id === item.loanId);
    const family = loan?.debtFamily ?? "mortgage";
    const prefix = family === "mortgage" ? "mortgage" : family + "_loan";
    const paid = loan ? period.transactions.filter(tx => [prefix + "_principal_payment", prefix + "_interest_settlement"].includes(tx.type) && tx.date === item.scheduledAt && tx.legs.some(leg => leg.type === "liability" && [loan.principalLiabilityId, loan.interestPayableLiabilityId].includes(leg.entityId)))
      .flatMap(tx => tx.legs).reduce((total, leg) => leg.type === "cash" && leg.posting === "credit" ? total.plus(leg.amount) : total, Money.zero(currency)) : undefined;
    return { family, liabilityId: String(loan?.principalLiabilityId ?? ""), date: String(item.scheduledAt),
      fundingAccountIds: loan?.fundingPolicy.orderedSources.map(value => String(value.accountId)) ?? [],
      contractual: item.contractualPayment.amount.toString(), payment: item.scheduledPayment.amount.toString(), paid: paid?.amount.toString(),
      principal: item.scheduledPrincipalPaid.amount.toString(), interest: item.currentInterest.amount.toString(),
      extra: item.extraPrincipalPaid.amount.toString(), status: item.scheduledFundingStatus === "fully_satisfied" ? "Paid" : "Not fully funded" };
  }));
  const mortgages = loanService.filter(row => row.family === "mortgage").map(({ family, ...row }) => row);
  const consumerLoans = loanService.filter(row => row.family !== "mortgage");
  const closeouts = (executable.participants ?? []).filter(ownsIraCloseout).flatMap(owner => {
    const selection = owner.economicInputs as IraCloseoutSelection;
    const at = selection.taxYear + "-12-31T23:59:59.999Z";
    // A successful detailed replay through the close has already reconciled
    // December balances and journal entries. Recheck the independent book.
    if (at < address.start || at >= address.end) return [];
    const { year, details } = qualifyIraCloseout(selection, basis.replay.runContext);
    const requests = new Map(year.requests.map(request => [request.operationId, request]));
    return [{ personId: selection.personId, year: selection.taxYear, gross: details.gross.amount.toString(),
      recovered: details.basisRecovered.amount.toString(), remaining: details.remainingBasis.amount.toString(),
      conversions: details.operations.flatMap(row => {
        const request = requests.get(row.operationId);
        return request ? [{ date: request.effectiveAt, destination: request.destinationAccountId,
          taxable: row.taxable.amount.toString(), recovered: row.basisRecovered.amount.toString() }] : [];
      }) }];
  });
  const inPeriod = (row: { date: string }) => row.date >= address.start && row.date < address.end;
  const bonds = treasury.filter(row => row.date >= address.start.slice(0, 10) && row.date < address.end.slice(0, 10));
  const premiums = healthRows.premiums.filter(inPeriod);
  const premiumParts = healthRows.parts.filter(inPeriod);
  const entitlements = healthRows.entitlements.filter(inPeriod);
  const order: MonthlyUseKind[] = ["workplace", "tax", "mortgage", "living", "ira", "brokerage", "other"];
  const categories = [...uses.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.id.localeCompare(b.id));
  const denominator = payroll.isPositive() ? payroll : income;
  const totalUses = categories.reduce((sum, item) => sum.plus(Money.parse(item.amount, currency)), Money.zero(currency));
  const netUses = totalUses.minus(medicalReimbursed);
  const comparison = denominator.minus(netUses);
  const issuerCardMinimums = periods.flatMap(period => period.issuerCardMinimums?.map(issuerCardMinimumDto) ?? []);
  const detail = { currency: currency.code,
    ...(closeouts.length ? { closeouts } : {}),
    ...(bonds.length ? { bonds } : {}),
    ...(consumerLoans.length ? { consumerLoans } : {}),
    ...(premiums.length ? { premiums } : {}),
    ...(premiumParts.length ? { premiumParts } : {}),
    ...(entitlements.length ? { entitlements } : {}), income: income.amount.toString(), payroll: payroll.amount.toString(), otherIncome: otherIncome.amount.toString(),
    basis: payroll.isPositive() ? "gross_payroll" as const : "household_income" as const,
    denominator: denominator.amount.toString(), categories, totalUses: totalUses.amount.toString(),
    unallocated: comparison.isNegative() ? "0" : comparison.amount.toString(),
    additionalFunding: comparison.isNegative() ? netUses.minus(denominator).amount.toString() : "0",
    cashChange: cashChange.amount.toString(), otherReceipts: otherReceipts.amount.toString(), receipts,
    ...(medicalPaid.isZero() && medicalReimbursed.isZero() && payrollPremium.isZero() && payrollFsa.isZero() && aftertaxPremium.isZero() ? {} : { health: {
      medicalPaid: medicalPaid.amount.toString(), medicalReimbursed: medicalReimbursed.amount.toString(),
      netMedicalCashUse: medicalPaid.minus(medicalReimbursed).amount.toString(), payrollPremium: payrollPremium.amount.toString(),
      payrollFsa: payrollFsa.amount.toString(),
      aftertaxPremium: aftertaxPremium.amount.toString(),
      netUses: netUses.amount.toString(),
    } }),
    employee: employee.amount.toString(), deposited: deposited.amount.toString(),
    // This is coverage of gross recognition, NOT leftover or spendable income.
    unreconciled: income.minus(employee).minus(withheld).minus(payrollPremium).minus(payrollFsa).amount.toString(), lines, mortgages, cashUses,
    ...(holdingMoves.length ? { holdingMoves } : {}),
    ...(modeledPayments.length ? { modeledPayments } : {}),
    accountChanges: [...cashMovements].flatMap(([id, change]) => {
      const close = cashAtClose(periods[0]!, id);
      return close ? [{ id, before: close.minus(change).amount.toString(), after: close.amount.toString() }] : [];
    }),
    ...(modeledPensions.length ? { modeledPensions } : {}),
    ...(benefits.length ? { benefits, benefitWithholding: benefitWithholding.amount.toString(), medicareDeduction: medicareDeduction.amount.toString() } : {}),
    ...(retirementDistributions.length || hasBoundRetirementCash(executable) ? { retirementDistributions } : {}),
    ...(educationMovements.length === 0 ? {} : { educationMovements }),
    ...(iraConversions.length === 0 ? {} : { iraConversions }),
    ...(iraRollovers.length === 0 ? {} : { iraRollovers }),
    ...(iraContributions.length === 0 ? {} : { iraContributions }),
    ...(workplaceDeposits.length === 0 ? {} : { workplaceDeposits }),
    ...(issuerCardMinimums.length === 0 ? {} : { issuerCardMinimums: Object.freeze(issuerCardMinimums) }),
    // Posted-election coverage never proves all legal taxes or disposable pay.
    withholding: coveredPayroll > 0 || withheld.isPositive() || benefitWithholding.isPositive() ? (!model || uncoveredPayroll > 0 || objects(model, "Income").some(item => item.income_type === "salary"
      && !executable.cashFlowInput?.incomes.some(stream => stream.id === item.income_id)) ? "partial" as const : "posted" as const) : "not_modeled" as const,
    withholdingAmount: coveredPayroll > 0 || withheld.isPositive() || benefitWithholding.isPositive() ? withheld.plus(benefitWithholding).amount.toString() : undefined,
    status: "incomplete" as const };
  // Selected v4 worker input has already been captured. Its replay (including
  // the cached path) reobserved the source after its last callback, and the
  // worker independently releases the proof after projection and telemetry.
  if (admitted === undefined) observeHouseholdForecastSources(basis);
  return detail;
}


/** Exact, read-only cash comparison; application owns Money operations, UI owns rendering. */
/** Presentation only: exact source values/order, disposable bounded coordinates. */
export function cashComparison(detail: ReturnType<typeof inspectMonthlyMoney>) {
  try {
    Currency.of(detail.currency);
    const income = decimal(detail.denominator), uses = decimal(detail.totalUses);
    const reimbursement = decimal(detail.health?.medicalReimbursed ?? "0");
    const remainder = decimal(detail.unallocated), excess = decimal(detail.additionalFunding);
    const categories = detail.categories.filter(item => !decimal(item.amount).isZero()).slice().sort((a, b) =>
      decimal(b.amount).compare(decimal(a.amount)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const sum = categories.reduce((value, item) => value.plus(decimal(item.amount)), decimal("0"));
    const sourceIds = categories.flatMap(item => item.sourceIds);
    const coherent = new Set(sourceIds).size === sourceIds.length && !uses.isNegative() && !remainder.isNegative() && !excess.isNegative()
      && categories.every(item => decimal(item.amount).isPositive() && item.sourceIds.length > 0)
      && !reimbursement.isNegative() && sum.equals(uses) && income.minus(uses).plus(reimbursement).equals(remainder.minus(excess))
      && !(remainder.isPositive() && excess.isPositive());
    const available = income.plus(reimbursement);
    const scale = uses.compare(available) > 0 ? uses : available;
    const percent = (value: string) => scale.isPositive()
      ? Number(decimal(value).dividedBy(scale, new RoundingPolicy(8, "half_even")).times(decimal("100")).toString()) : 0;
    const knownUsesOnly = income.isZero() && uses.isPositive();
    return { categories, coherent, knownUsesOnly, drawable: coherent && !income.isNegative() && scale.isPositive() && categories.length > 0,
      overflow: excess.isPositive(), remainder: remainder.isPositive(), scale: scale.toString(), percent };
  } catch { return undefined; }
}


/** UI asks the application for exact sign, never imports engine values directly. */
export function isPositiveMonthlyMoney(value: string): boolean {
  return decimal(value).isPositive();
}
