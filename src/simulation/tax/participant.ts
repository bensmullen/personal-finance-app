import { accountingTransactionId, createAccountingLeg, createAccountingTransaction, type AccountingLegDraft, type AccountingTransaction } from "../../accounting/index.js";
import { ValidationError } from "../../diagnostics/index.js";
import { domainId } from "../../identity/index.js";
import { isAcceptedFundingResolution, resolveFunding, type ConstraintOutcome, type LiquidityShortfall } from "../../funding/index.js";
import { calculationTraceId, calculationTraceRef, mergeTraceRefs } from "../../lineage/index.js";
import { createFactProvenance } from "../../model/provenance.js";
import { resolveTaxCoreRule, taxCatalogFingerprint } from "../../rules/tax/catalog.js";
import { applyTaxCoreRule } from "../../rules/tax/calculator.js";
import { recognizeTaxLegalBases } from "../../rules/tax/recognition.js";
import type { TaxCoreRule, TaxIncomeFacts, TaxJurisdictionFacts } from "../../rules/tax/contracts.js";
import { completeProvisionalIncomeAdjustmentsKey } from "../../rules/tax/contracts.js";
import { applySettlement, claimId, createObligation, createSettlement, createSettlementProposal, recognitionId, settlementId, settlementProposalId } from "../../semantics/index.js";
import { applyAccountingTransactionAtomically, authoritativeClaimHistory, createIndexedRecognitionFact, registerAuthoritativeIdentity,
  fsaPayrollPostingEvidence, householdPayrollHealthPostingEvidence, payrollHealthPostingEvidence, registerHouseholdCallbackOwner, type AuthoritativeState,
  type D2SettlementSourceContext, type PayrollHealthDeductionEvidence } from "../../state/index.js";
import { instant, subtractMilliseconds, utcDateOnlyInstant, type Instant } from "../../time/index.js";
import { decimal, money, Money, Quantity, RoundingPolicy, Unit, USD } from "../../values/index.js";
import type { HouseholdKernelParticipant } from "../householdExecution.js";
import { canonicalSerialize } from "../run.js";
import { immutableConfiguration } from "../r3/compiledHousehold.js";
import { SummaryOperationSink } from "../r3/summarySink.js";
import { activeTaxFact, resolveTaxEligibility } from "./facts.js";
import { TaxEconomicLedger } from "./economics.js";
import { TaxDiagnosticLedger } from "./diagnostics.js";
import { createTaxDiagnosticKey, taxBalanceIds, taxDiagnostic, taxOutputCapabilities, type CompiledTaxIncome, type HouseholdTaxInput, type RecognizedTaxEconomics, type TaxCapabilityDiagnostic, type PayrollWithholdingEvidence } from "./contracts.js";
import type { QualifiedFixedIncomeEvent } from "../d2/fixedIncome/settlementQualification.js";
export { taxBalanceIds } from "./contracts.js";

const creditUnit = Unit.of("usd_tax_credit");
const zero = () => Money.zero(USD);
export const emptyTaxIncome = (): TaxIncomeFacts => Object.freeze({ wages: zero(), taxableInterest: zero(), ordinaryDividends: zero(), qualifiedDividends: zero(), shortTermGains: zero(), longTermGains: zero(), traditionalContributions: zero(), eligibleTraditionalDeduction: zero(), traditionalDistributions: zero(), traditionalDistributionBasisRecovered: zero(), rothContributions: zero(), rothDistributions: zero(), taxableRothDistributions: zero() });

/** Tax owns the conversion from independently qualified instrument character
 * to recognized annual economics. A redemption's BANK proceeds are never an
 * income base. Missing law or unsupported signed adjustments remain incomplete. */
export function recognizeFixedIncomeTaxEconomics(event: QualifiedFixedIncomeEvent): {
  readonly taxEconomics: readonly RecognizedTaxEconomics[];
  readonly taxDiagnostics: readonly TaxCapabilityDiagnostic[];
} {
  const taxEconomics: RecognizedTaxEconomics[] = [], taxDiagnostics: TaxCapabilityDiagnostic[] = [];
  const at = instant(`${event.effectiveAt}T00:00:00.000Z`);
  const residence = [event.stateJurisdiction, ...(event.localJurisdiction === undefined ? [] : [event.localJurisdiction])];
  for (const coverage of event.coverage) {
    if (coverage.affectedOutput.includes("tax") && coverage.coverage === "incomplete")
      taxDiagnostics.push(taxDiagnostic("fixed_income_tax_character", coverage.diagnosticCode ?? "Fixed-income tax character is incomplete.",
        undefined, event.occurrenceId));
  }
  if (event.taxBucket !== "taxable") {
    if (event.taxBucket === "unknown") taxDiagnostics.push(taxDiagnostic("fixed_income_tax_bucket",
      "The independently addressed holding has no established tax treatment.", undefined, event.occurrenceId));
    return { taxEconomics, taxDiagnostics };
  }
  for (const effect of event.effects) {
    const federal = effect.taxCharacter.find(fact => fact.jurisdiction === "US");
    if (federal === undefined) {
      if (effect.kind !== "maturity" && effect.recognitionFacts.some(fact => !fact.amount.isZero()))
        taxDiagnostics.push(taxDiagnostic("fixed_income_federal_character", "Recognized Treasury economics require independently sourced federal tax character.", "US:FEDERAL", effect.claimId));
      continue;
    }
    if (federal.taxable.isZero()) continue;
    if (federal.taxable.isNegative() && (event.family !== "tips" || federal.incomeCharacter !== "noncash_deflation_adjustment"))
      throw new Error("FIXED_INCOME_UNQUALIFIED_SIGNED_INTEREST");
    const localExempt = residence.every(jurisdiction => effect.taxCharacter.some(fact =>
      fact.jurisdiction === jurisdiction && fact.taxable.isZero()));
    if (!localExempt) taxDiagnostics.push(taxDiagnostic("fixed_income_state_local_character",
      "Independent state and local Treasury interest treatment is required.", undefined, effect.claimId));
    taxEconomics.push({ sourceId: effect.claimId, at, income: { ...emptyTaxIncome(), taxableInterest: federal.taxable },
      fixedIncome: { family: event.family, personId: event.identity.personId, lotId: event.identity.lotId,
        basisId: event.identity.basisId, character: federal.incomeCharacter },
      ...(localExempt ? { exemptStateLocalInterest: federal.taxable } : {}), allocation: "1", traceRefs: [],
      facts: { residenceJurisdictions: residence.map(jurisdictionKey), workJurisdictions: [], eligibility: {} } });
  }
  return { taxEconomics, taxDiagnostics };
}
const sumIncome = (inputs: readonly TaxIncomeFacts[]): TaxIncomeFacts => {
  const totals = Object.fromEntries(Object.keys(emptyTaxIncome()).map(key => [key, inputs.reduce((sum, input) => sum.plus(input[key as keyof TaxIncomeFacts] ?? zero()), zero())])) as unknown as TaxIncomeFacts;
  const education = inputs.reduce((sum, input) => sum.plus(input.taxableEducationEarnings ?? zero()), zero());
  return Object.freeze(education.isZero() ? totals : { ...totals, taxableEducationEarnings: education });
};

function niitBases(rule: TaxCoreRule, income: TaxIncomeFacts) {
  // Cross-character offsets preserve the signed total. Ordinary tax still
  // nets each character separately to determine the preferential base.
  let capital = income.shortTermGains.plus(income.longTermGains);
  if (capital.isNegative()) {
    if (rule.income?.basis !== "recognized_income") {
      throw new ValidationError({ severity: "error", code: "NIIT_CAPITAL_LOSS_BASE_UNSUPPORTED",
        message: "NIIT on a net capital loss requires a recognized-income rule with an annual capital-loss deduction limit.", entityType: "tax_execution" });
    }
    const floor = rule.income.capitalLossDeductionLimit.negated();
    if (capital.compare(floor) < 0) capital = floor;
  }
  const investment = income.taxableInterest.plus(income.ordinaryDividends).plus(income.qualifiedDividends).plus(capital);
  const magi = investment.plus(income.wages).plus(income.traditionalDistributions)
    .minus(income.traditionalDistributionBasisRecovered).plus(income.taxableRothDistributions)
    .plus(income.taxableEducationEarnings ?? zero()).minus(income.eligibleTraditionalDeduction);
  return { modifiedAdjustedGrossIncome: magi.isNegative() ? zero() : magi, netInvestmentIncome: investment.isNegative() ? zero() : investment };
}

interface TaxYearRuntime {
  readonly payrollEvidence?: readonly PayrollWithholdingEvidence[];
  readonly paymentTraceRefs?: Readonly<Record<string, RecognizedTaxEconomics["traceRefs"]>>;
  readonly economics: TaxEconomicLedger;
  readonly liabilities: Readonly<Record<string, Money>>;
  readonly diagnostics: TaxDiagnosticLedger;
}
interface TaxRuntime { readonly years: Readonly<Record<string, TaxYearRuntime>> }
const taxRuntime = (runtime: Readonly<Record<string, unknown>>): TaxRuntime => runtime.tax as TaxRuntime | undefined ?? { years: {} };
const yearRuntime = (runtime: TaxRuntime, year: string): TaxYearRuntime => runtime.years[year] ?? { economics: TaxEconomicLedger.empty(), liabilities: {}, diagnostics: TaxDiagnosticLedger.empty() };
const withYear = (runtime: Readonly<Record<string, unknown>>, year: string, value: Omit<TaxYearRuntime, "diagnostics"> & { readonly diagnostics: TaxDiagnosticLedger | readonly TaxCapabilityDiagnostic[] }): Readonly<Record<string, unknown>> => Object.freeze({ ...runtime, tax: Object.freeze({ years: Object.freeze({ ...taxRuntime(runtime).years, [year]: immutableConfiguration({ ...value, diagnostics: value.diagnostics instanceof TaxDiagnosticLedger ? value.diagnostics : TaxDiagnosticLedger.empty().with(value.diagnostics) }) }) }) });

/** Characterization follows authored Income; no sales, withdrawals, or RMDs are invented. */
const incomeFacts = (source: CompiledTaxIncome, amount: Money): TaxIncomeFacts | undefined => {
  if (source.grossOrNet === "net") return undefined;
  const facts = { ...emptyTaxIncome() };
  if (source.taxCharacter === "tax_free") return facts;
  if (["salary", "bonus", "commission", "overtime", "severance"].includes(source.incomeType) && source.taxCharacter === "ordinary") facts.wages = amount;
  else if (source.incomeType === "interest" && source.taxCharacter === "ordinary") facts.taxableInterest = amount;
  else if (source.incomeType === "dividend" && source.taxCharacter === "ordinary") facts.ordinaryDividends = amount;
  else if (source.incomeType === "dividend" && source.taxCharacter === "qualified_dividend") facts.qualifiedDividends = amount;
  else if (source.incomeType === "capital_gain" && source.taxCharacter === "short_term_capital_gain") facts.shortTermGains = amount;
  else if (source.incomeType === "capital_gain" && source.taxCharacter === "long_term_capital_gain") facts.longTermGains = amount;
  else return undefined;
  return Object.freeze(facts);
};
const jurisdictionKey = (value: string): string => /^US-[A-Z]{2}$/.test(value) ? value.replace("-", ":") : value;
/** Required jurisdictions follow effective authored residence/service facts. */
const payrollCovered = (input: HouseholdTaxInput, source: CompiledTaxIncome | undefined, economic: RecognizedTaxEconomics, receipts: readonly PayrollWithholdingEvidence[], state: AuthoritativeState, context: D2SettlementSourceContext): boolean => {
  if (!source || source.incomeType !== "salary" || source.grossOrNet !== "gross" || !source.employerId) return false;
  const date = economic.at.slice(0, 10), year = economic.at.slice(0, 4);
  const residence = source.residence.find(item => activeTaxFact(item, date));
  const work = source.work.filter(item => activeTaxFact(item, date));
  if (!residence || !work.length) return false;
  const locations = [residence, ...work];
  const required = new Set(["US:FEDERAL", ...locations.map(item => jurisdictionKey(item.state_jurisdiction)).filter(value => /^US:[A-Z]{2}$/.test(value))]);
  const local = locations.flatMap(item => item.local_jurisdiction === undefined ? [] : [item.local_jurisdiction]);
  if (local.some(jurisdiction => !["US:NY:NYC", "US:PA:PHILADELPHIA", "US:CO:DENVER"].includes(jurisdiction))) return false;
  if (residence.local_jurisdiction === "US:NY:NYC") required.add("US:NY:NYC");
  if (local.includes("US:PA:PHILADELPHIA")) required.add("US:PA:PHILADELPHIA:WAGE");
  if (work.some(item => item.local_jurisdiction === "US:CO:DENVER")) required.add("US:CO:DENVER:OPT");
  const eligibility = resolveTaxEligibility([...input.eligibility, ...source.eligibility], date);
  if (locations.some(item => jurisdictionKey(item.state_jurisdiction) === "US:PA")) {
    if (eligibility.pa_local_eit_applicable !== false) required.add("US:PA:LOCAL:EIT");
    if (eligibility.pa_local_lst_applicable !== false) required.add("US:PA:LOCAL:LST");
  }
  const matching = receipts.filter(receipt => receipt.incomeId === source.id && receipt.at === economic.at);
  if (matching.length !== 1) return false;
  const receipt = matching[0]!;
  if (receipt.ownerId !== source.ownerId || receipt.employerId !== source.employerId || receipt.transactionId !== `tx:recognition:income:${source.id}:${economic.at}` || !receipt.occurrenceId || !receipt.gross.equals(economic.income.wages) || receipt.takeHomeCash.isNegative() || receipt.employeeContributions.isNegative()) return false;
  const elections = (input.payrollWithholding ?? []).filter(item => item.incomeId === source.id && item.start <= economic.at && (item.end === undefined || economic.at < item.end));
  if (receipt.credits.length !== elections.length || new Set(receipt.credits.map(item => item.jurisdiction)).size !== receipt.credits.length) return false;
  for (const jurisdiction of required) if (!receipt.credits.some(credit => credit.jurisdiction === jurisdiction)) return false;
  const health = qualifiedPaycheckHealth(state, source, economic, receipts, context);
  if (health.required && !health.valid) return false;
  for (const credit of receipt.credits) {
    const election = elections.find(item => item.id === credit.electionId);
    if (!election || election.ownerId !== source.ownerId || election.employerId !== source.employerId || election.depositAccountId !== receipt.depositAccountId || election.userConfirmed !== true || !election.provenance || credit.taxYear !== year || credit.jurisdiction !== election.jurisdiction || !credit.traceRefs.length) return false;
    const expected = health.fsa ? health.fsa.withholding.find(row => row.election.id === election.id)?.amount
      : election.calculation.kind === "fixed" ? election.calculation.amount : receipt.gross.times(decimal(election.calculation.rate)).round(RoundingPolicy.currency(2, "half_even"));
    if (!expected) return false;
    if (!credit.amount.equals(expected)) return false;
  }
  return receipt.takeHomeCash.plus(receipt.employeeContributions).plus(health.deduction?.employeeAmount ?? zero())
    .plus(health.fsa?.amount ?? zero())
    .plus(receipt.credits.reduce((sum, credit) => sum.plus(credit.amount), zero())).equals(receipt.gross);
};
/** Tax evidence must cross-match the immutable original canonical wage journal,
 * then independently resolve its original plan/source again at this cutoff. */
const qualifiedPaycheckHealth = (state: AuthoritativeState, source: CompiledTaxIncome | undefined,
  economic: RecognizedTaxEconomics, receipts: readonly PayrollWithholdingEvidence[], context: D2SettlementSourceContext):
  { readonly required: boolean; readonly valid?: true; readonly deduction?: PayrollHealthDeductionEvidence; readonly composite?: true;
    readonly fsa?: NonNullable<ReturnType<typeof fsaPayrollPostingEvidence>>["payroll"] } => {
  const id = accountingTransactionId(`tx:recognition:income:${economic.sourceId}:${economic.at}`);
  const proof = state.d2PostedTransactions?.[id];
  const matching = receipts.filter(r => r.incomeId === economic.sourceId && r.at === economic.at);
  const composite = proof?.registration.kind === "household_domain" &&
    proof.registration.evidence.originals.some(witness => witness.original.family === "payroll_health");
  const fsaRequired = proof?.registration.kind === "household_domain" && proof.registration.evidence.version === "household-domain-posting/v3" ||
    matching.some(r => r.fsa !== undefined);
  const premiumRequired = composite || proof?.registration.kind === "payroll_health_deduction" ||
    matching.some(r => r.healthDeduction !== undefined);
  const required = fsaRequired || premiumRequired;
  if (!required) return { required: false };
  if (!source || matching.length !== 1 || !proof) return { required };
  try {
    const d = composite ? householdPayrollHealthPostingEvidence(proof, context)?.deduction
      : payrollHealthPostingEvidence(state, id, context);
    const r = matching[0]!;
    const fsa = fsaRequired ? fsaPayrollPostingEvidence(state, id, context) : undefined;
    if (fsaRequired && (!fsa || !r.fsa || canonicalSerialize(fsa.reference) !== canonicalSerialize(r.fsa) ||
        fsa.reference.scope.personId !== source.ownerId || fsa.payroll.employerId !== source.employerId ||
        fsa.payroll.incomeId !== source.id || fsa.payroll.occurrenceId !== r.occurrenceId || r.transactionId !== id ||
        fsa.payroll.bankAccountId !== r.depositAccountId || !r.gross.equals(economic.income.wages) ||
        !r.takeHomeCash.equals(proof.transaction.legs.find(leg => leg.type === "cash")?.amount ?? zero()) ||
        !fsa.payroll.contributions.reduce((sum, c) => sum.plus(c.amount), zero()).equals(r.employeeContributions) ||
        canonicalSerialize(fsa.payroll.withholding.map(({ election, amount }) => ({ electionId: election.id, jurisdiction: election.jurisdiction, amount }))) !==
          canonicalSerialize(r.credits.map(({ electionId, jurisdiction, amount }) => ({ electionId, jurisdiction, amount })))))
      return { required };
    if (premiumRequired && (d === undefined || canonicalSerialize(d) !== canonicalSerialize(r.healthDeduction) || d.source.ownerId !== source.ownerId ||
        d.source.employerId !== source.employerId || d.source.incomeId !== source.id || d.source.occurrenceId !== r.occurrenceId ||
        r.transactionId !== id || r.depositAccountId !== d.source.bankAccountId || !d.gross.equals(economic.income.wages) ||
        !d.contributions.reduce((sum, c) => sum.plus(c.amount), zero()).equals(r.employeeContributions) ||
        canonicalSerialize(d.withholding) !== canonicalSerialize(r.credits.map(({ electionId, jurisdiction, amount }) => ({ electionId, jurisdiction, amount }))))) return { required };
    if (composite && d) {
      const cash = proof.transaction.legs.find(leg => leg.type === "cash");
      if (r.ownerId !== d.source.ownerId || r.employerId !== d.source.employerId || !r.gross.equals(d.gross) ||
          state.accounts[d.source.bankAccountId]?.ownerId !== (fsa?.payroll.bankOwnerId ?? d.source.householdId) ||
          !r.takeHomeCash.equals(cash?.amount ?? zero()) || r.credits.some(credit => {
            if (credit.taxYear !== d.at.slice(0, 4)) return true;
            const { creditPositionId } = taxBalanceIds(credit.jurisdiction, credit.taxYear);
            const legs = proof.transaction.legs.filter(leg => leg.type === "asset" && leg.entityId === creditPositionId);
            return credit.amount.isZero() ? legs.length !== 0 : legs.length !== 1 || !legs[0]!.amount.equals(credit.amount);
          })) return { required };
    }
    return { required, valid: true, ...(d === undefined ? {} : { deduction: d }), ...(composite ? { composite: true } : {}),
      ...(fsa === undefined ? {} : { fsa: fsa.payroll }) };
  } catch { return { required }; }
};
/** Stable per-regime balance identities, independent of rule version/catalog ordering. */
const balanceIds = taxBalanceIds;
export const taxCreditPositionIds = (input: HouseholdTaxInput, simulationEnd?: string) => {
  const jurisdictions = [...new Set([...input.catalog.map(rule => rule.jurisdiction), ...input.payments.map(payment => payment.jurisdiction), ...(input.settlements ?? []).map(item => item.jurisdiction), ...(input.payrollWithholding ?? []).map(item => item.jurisdiction)])].sort();
  const years = [...new Set([...input.catalog.flatMap(rule => {
    const first = Number(rule.effectiveFrom.slice(0, 4)), last = Number(subtractMilliseconds(rule.effectiveUntil, 1).slice(0, 4));
    return Array.from({ length: last - first + 1 }, (_, offset) => String(first + offset));
  }), ...input.payments.map(payment => payment.at.slice(0, 4)), ...(input.settlements ?? []).map(item => item.taxYear),
    ...Object.keys(input.filingStatuses ?? {}),
    ...(input.payrollWithholding ?? []).flatMap(election => {
      const first = Number(election.start.slice(0, 4));
      const end = simulationEnd === undefined ? election.end : election.end === undefined || simulationEnd < election.end ? simulationEnd : election.end;
      const last = end === undefined ? first : Number(subtractMilliseconds(utcDateOnlyInstant(end) ?? end as Instant, 1).slice(0, 4));
      return Array.from({ length: Math.max(0, last - first + 1) }, (_, offset) => String(first + offset));
    })])].sort();
  return Object.freeze(jurisdictions.flatMap(jurisdiction => years.map(year => balanceIds(jurisdiction, year).creditPositionId)));
};

const ownedParticipants = new WeakSet<object>();
registerHouseholdCallbackOwner("tax", participant => ownedParticipants.has(participant));

export const createHouseholdTaxParticipant = (configuration: HouseholdTaxInput): HouseholdKernelParticipant => {
  const input = immutableConfiguration(configuration);
  const sources = new Map(input.incomes.map(income => [income.id, income]));
  const fingerprint = taxCatalogFingerprint(input.catalog);
  const selection = input.projectedCurrentLawAssumption;
  if (selection !== undefined && (selection === null || selection.version !== "projected-current-law/v1" ||
    selection.selection !== "projectedCurrentLawThrough" || typeof selection.modelId !== "string" || !selection.modelId.trim() ||
    selection.householdId !== String(input.ownerId) || selection.catalogFingerprint !== fingerprint ||
    typeof selection.through !== "string" || utcDateOnlyInstant(selection.through) === undefined)) {
    throw new ValidationError({ severity: "error", code: "TAX_PROJECTED_LAW_BASIS_INVALID", message: "Projected law requires an explicit versioned household/model selection bound to this catalog and exclusive date boundary.", entityType: "tax_capability" });
  }
  const bindings = new Map<string, ReturnType<typeof resolveTaxCoreRule> | ValidationError>();
  const diagnosticKey = createTaxDiagnosticKey();
  const annualStatus = (year: string) => {
    if (input.filingStatuses === undefined) return input.filingStatus;
    const fact = input.filingStatuses[year];
    return fact?.status === "known" && fact.householdId === String(input.ownerId) && fact.taxYear === year ? fact.value : undefined;
  };
  const binding = (jurisdiction: string, at: Instant, facts: TaxJurisdictionFacts) => {
    const status = annualStatus(at.slice(0, 4));
    const key = canonicalSerialize({ jurisdiction, at, facts, status });
    const cached = bindings.get(key);
    if (cached instanceof ValidationError) throw cached;
    if (cached !== undefined) return cached;
    try {
      const selected = resolveTaxCoreRule(input.catalog, jurisdiction, status!, at, facts);
      bindings.set(key, selected); return selected;
    } catch (error) {
      if (error instanceof ValidationError) bindings.set(key, error);
      throw error;
    }
  };
  const participant = Object.freeze({
    id: "tax", version: input.benefitPeople !== undefined ? "t1a-household-v3" : input.filingStatuses === undefined ? "t1a-household-v1" : "t1a-household-v2",
    portableCodec: input.benefitPeople !== undefined ? "household-tax/v3" : input.filingStatuses === undefined ? "household-tax/v1" : "household-tax/v2", economicInputs: Object.freeze({ ...input, catalogFingerprint: fingerprint }),
    observe: (descriptor, facts, runtime, observation) => {
      if (descriptor.operationClass === "retirement:ira_conversion") {
        const proof = observation?.postingProofs?.[accountingTransactionId(descriptor.id)];
        if (proof?.registration.kind !== "ira_conversion_original" || proof.registration.conversion.characterization !== "annual_closeout_required") return runtime;
        const year = proof.transaction.date.slice(0, 4), prior = yearRuntime(taxRuntime(runtime), year);
        return withYear(runtime, year, { ...prior, diagnostics: prior.diagnostics.with([taxDiagnostic("ira_conversion_annual_closeout",
          "Effective Form 8606 law, prior basis and the full year-end Traditional, SEP and SIMPLE inventory are required to characterize this conversion and its Roth vintage.",
          "US:FEDERAL", descriptor.id)]) });
      }
      if (descriptor.operationClass === "retirement:workplace_cash_deposit" || descriptor.operationClass === "education:529_roth_transfer") {
        const proof = observation?.postingProofs?.[accountingTransactionId(descriptor.id)];
        if (proof?.registration.kind !== "workplace_cash_original" && proof?.registration.kind !== "education_529_roth") return runtime;
        const year = proof.transaction.date.slice(0, 4), prior = yearRuntime(taxRuntime(runtime), year);
        const diagnostic = proof.registration.kind === "workplace_cash_original"
          ? taxDiagnostic("workplace_contribution_legal_base", "Workplace contributions require applicable income and wage-base law before tax liability can be finalized.", undefined, descriptor.id)
          : taxDiagnostic("education_roth_state_local", "529 direct trustee transfers require applicable state and local tax and recapture law.", undefined, descriptor.id);
        return withYear(runtime, year, { ...prior, diagnostics: prior.diagnostics.with([diagnostic]) });
      }
      if (descriptor.operationClass === "education:529_cash_distribution") {
        const proof = observation?.postingProofs?.[accountingTransactionId(descriptor.id)];
        if (proof?.registration.kind !== "education_529_cash") return runtime;
        const { education, personId } = proof.registration, at = proof.transaction.date;
        const date = at.slice(0, 10), year = date.slice(0, 4), prior = yearRuntime(taxRuntime(runtime), year);
        const person = input.benefitPeople?.find(row => row.personId === personId);
        const residence = person?.residence.find(row => activeTaxFact(row, date));
        const sourceId = education.selection.event.operationId;
        const diagnostics = [taxDiagnostic("education_state_local_character", "529 earnings, deductions and recapture require applicable state and local law.", undefined, sourceId)];
        if (education.federalTaxableEarnings.isPositive()) diagnostics.push(taxDiagnostic("education_additional_tax",
          "Nonqualified 529 earnings require applicable additional-tax and exception law.", "US:FEDERAL", sourceId));
        const economics = education.federalTaxableEarnings.isZero() ? prior.economics : prior.economics.with([{
          sourceId, at, allocation: "1", traceRefs: [], income: { ...emptyTaxIncome(), taxableEducationEarnings: education.federalTaxableEarnings },
          facts: { residenceJurisdictions: residence === undefined ? [] : [jurisdictionKey(residence.state_jurisdiction)], workJurisdictions: [],
            eligibility: resolveTaxEligibility([...input.eligibility, ...(person?.eligibility ?? [])], date) },
        }]);
        return withYear(runtime, year, { ...prior, economics, diagnostics: prior.diagnostics.with(diagnostics) });
      }
      if (descriptor.operationClass === "retirement:ordinary_distribution") {
        const proof = observation?.postingProofs?.[accountingTransactionId(descriptor.id)];
        if (proof?.registration.kind !== "retirement_cash_distribution") return runtime;
        const { distribution } = proof.registration;
        const year = String(distribution.taxYear), prior = yearRuntime(taxRuntime(runtime), year);
        // The custodial gross and remittance establish physical cash and tax
        // credits. They do not establish year-closeout basis or penalty law.
        return withYear(runtime, year, { ...prior, diagnostics: prior.diagnostics.with([
          taxDiagnostic("retirement_distribution_character", "Complete original annual retirement basis and effective law are required to recognize taxable distribution income.", undefined, distribution.operationId),
          taxDiagnostic("retirement_distribution_penalty", "Effective early-distribution law and eligibility evidence are required to calculate any additional tax.", undefined, distribution.operationId),
        ]) });
      }
      if (input.benefitPeople !== undefined && observation && ["pension:payment", "cash_flow:ssa_medicare", "medicare_routes:ssa"].includes(descriptor.operationClass ?? "")) {
        const proof = observation.postingProofs?.[accountingTransactionId(descriptor.id)];
        const r = proof?.registration;
        const pension = r?.kind === "household_domain" ? r.evidence.pension : undefined;
        const ssa = r?.kind === "ssa_medicare_payment";
        if (proof && (pension !== undefined || ssa)) {
          const personId = r!.personId, at = descriptor.sequencingInstant, date = at.slice(0, 10), year = at.slice(0, 4);
          const person = input.benefitPeople.find(row => row.personId === personId);
          const residence = person?.residence.find(row => activeTaxFact(row, date));
          const gross = proof.transaction.legs.filter(leg => leg.type === "income" && leg.posting === "credit").reduce((sum, leg) => sum.plus(leg.amount), zero());
          const withholdingJurisdictions = pension?.withholding.map(row => row.jurisdiction) ?? (proof.transaction.legs.some(leg =>
            leg.type === "asset" && leg.entityId === taxBalanceIds("US:FEDERAL", year).creditPositionId) ? ["US:FEDERAL"] : []);
          const economic: RecognizedTaxEconomics = { sourceId: descriptor.id, at, income: emptyTaxIncome(), allocation: "1",
            retirementBenefit: { kind: pension === undefined ? "ssa" : "pension", personId, gross,
              ...(pension?.basisRecovered === undefined ? {} : { basisRecovered: pension.basisRecovered }),
              ...(pension?.basisLaw === undefined ? {} : { basisLaw: pension.basisLaw }), withholdingJurisdictions },
            facts: { residenceJurisdictions: residence === undefined ? [] : [jurisdictionKey(residence.state_jurisdiction), ...(residence.local_jurisdiction === undefined ? [] : [residence.local_jurisdiction])], workJurisdictions: [],
              eligibility: resolveTaxEligibility([...input.eligibility, ...(person?.eligibility ?? [])], date) }, traceRefs: proof.transaction.traceRefs ?? [] };
          const prior = yearRuntime(taxRuntime(runtime), year);
          return withYear(runtime, year, { ...prior, economics: prior.economics.with([economic]), diagnostics: residence === undefined
            ? prior.diagnostics.with([taxDiagnostic("residence_jurisdiction_periods", "Effective residence tax facts are required for benefit income.", undefined, descriptor.id)]) : prior.diagnostics });
        }
      }
      if (facts.taxEconomics !== undefined || facts.taxDiagnostics !== undefined) {
        const year = descriptor.sequencingInstant.slice(0, 4), prior = yearRuntime(taxRuntime(runtime), year);
        const diagnostics = [...(facts.taxDiagnostics ?? [])];
        const economics = (facts.taxEconomics ?? []).map(economic => {
          if (!economic.fixedIncome || input.benefitPeople === undefined) return economic;
          const person = input.benefitPeople.find(row => row.personId === economic.fixedIncome!.personId);
          const date = economic.at.slice(0, 10);
          const residence = person?.residence.find(row => activeTaxFact(row, date));
          const jurisdictions = residence === undefined ? [] : [jurisdictionKey(residence.state_jurisdiction),
            ...(residence.local_jurisdiction === undefined ? [] : [residence.local_jurisdiction])];
          const residenceMatches = jurisdictions.length > 0 && canonicalSerialize(jurisdictions) === canonicalSerialize(economic.facts.residenceJurisdictions);
          if (!residenceMatches)
            diagnostics.push(taxDiagnostic("fixed_income_residence_mismatch", "Effective canonical residence must reconcile to the issuer's tax characterization.", undefined, economic.sourceId));
          return { ...economic, facts: { ...economic.facts, residenceJurisdictions: residenceMatches ? jurisdictions : [],
            eligibility: resolveTaxEligibility([...input.eligibility, ...(person?.eligibility ?? [])], date),
            ...(residence?.municipality === undefined ? {} : { residenceMunicipality: residence.municipality }),
            ...(residence?.psd_code === undefined ? {} : { residencePsdCode: residence.psd_code }) } };
        });
        for (const economic of economics) if (!economic.federalOnly && economic.facts.residenceJurisdictions.length === 0 &&
          Object.values(economic.income).some(value => !value.isZero())) diagnostics.push(taxDiagnostic("residence_jurisdiction_periods", "Supply effective residence tax facts for this operation.", undefined, economic.sourceId));
        runtime = withYear(runtime, year, { ...prior, economics: prior.economics.with(economics), diagnostics: prior.diagnostics.withoutSources(facts.resolvedTaxDiagnosticSourceIds ?? []).with(diagnostics) });
      }
      if (descriptor.operationClass !== "cash_income_settlement") return runtime;
      const id = descriptor.id.split(":")[1]!;
      const source = sources.get(id);
      const amount = facts.cash?.recurringIncomeRecognized ?? facts.summary?.cash?.recurringIncomeRecognized;
      if (amount === undefined || !amount.isPositive()) return runtime;
      const at = descriptor.sequencingInstant, date = at.slice(0, 10), year = at.slice(0, 4);
      const prior = yearRuntime(taxRuntime(runtime), year);
      const diagnostics: TaxCapabilityDiagnostic[] = [];
      const income = source === undefined ? undefined : incomeFacts(source, amount);
      if (source === undefined || income === undefined) return withYear(runtime, year, { ...prior, diagnostics: prior.diagnostics.with([taxDiagnostic("income_character", `Unsupported recognized Income ${id}; business, rental, equity compensation and uncharacterized distributions require separate semantics.`, undefined, id)]) });
      const exemptInterest = input.benefitPeople !== undefined && source.incomeType === "interest" && source.taxCharacter === "tax_free" ? amount : undefined;
      if (exemptInterest === undefined && Object.values(income).every(value => value.isZero())) return runtime;
      const residence = source.residence.find(period => activeTaxFact(period, date));
      if (residence === undefined) diagnostics.push(taxDiagnostic("residence_jurisdiction_periods", "Effective residence tax facts are missing; coarse jurisdiction is not substituted.", undefined, id));
      const work = source.work.filter(period => activeTaxFact(period, date));
      const monthStart = `${date.slice(0, 7)}-01`;
      if (source.work.some(period => [period.effective_date, period.expiration_date].some(boundary => boundary !== undefined && boundary > monthStart && boundary.slice(0, 7) === date.slice(0, 7)))) diagnostics.push(taxDiagnostic("earned_service_interval", "Intra-month service-location changes require an authoritative wage-to-service interval allocation; pay date alone cannot establish that base.", undefined, id));
      if (income.wages.isPositive() && !work.length) diagnostics.push(taxDiagnostic("work_service_jurisdiction_allocations", "Employment service location is unknown; employer or residence is not substituted.", undefined, id));
      const eligibility = resolveTaxEligibility([...input.eligibility, ...source.eligibility], date);
      const sourceEvidence = new SummaryOperationSink(USD);
      sourceEvidence.traces(facts.cash?.traceRefs ?? facts.summary?.evidence.sources ?? []);
      const traces = mergeTraceRefs(sourceEvidence.snapshot().sources,
        [calculationTraceRef(calculationTraceId(`compiler:canonical:Income:${id}:tax`)), calculationTraceRef(calculationTraceId(`tax:recognized:${descriptor.id}`))]) ?? [];
      // Federal/state residence economics are recorded once; work allocations remain separate facts.
      const base: RecognizedTaxEconomics = { sourceId: id, at, income, allocation: "1",
        ...(exemptInterest === undefined ? {} : { exemptInterestForProvisionalIncome: exemptInterest }), facts: {
        residenceJurisdictions: residence === undefined ? [] : [jurisdictionKey(residence.state_jurisdiction), ...(residence.local_jurisdiction === undefined ? [] : [residence.local_jurisdiction])], workJurisdictions: [],
        ...(residence?.municipality === undefined ? {} : { residenceMunicipality: residence.municipality }), ...(residence?.psd_code === undefined ? {} : { residencePsdCode: residence.psd_code }), eligibility,
      }, traceRefs: traces };
      const allocated = work.map(period => ({ ...base, allocation: period.allocation, facts: { ...base.facts, workJurisdictions: [jurisdictionKey(period.state_jurisdiction), ...(period.local_jurisdiction === undefined ? [] : [period.local_jurisdiction])],
        ...(period.municipality === undefined ? {} : { workMunicipality: period.municipality }), ...(period.psd_code === undefined ? {} : { workPsdCode: period.psd_code }) } }));
      const slices = new Map<string, RecognizedTaxEconomics>();
      for (const entry of allocated.length ? allocated : [base]) {
        const key = canonicalSerialize(entry.facts), existing = slices.get(key);
        slices.set(key, existing === undefined ? entry : { ...entry, allocation: decimal(existing.allocation).plus(decimal(entry.allocation)).toString() });
      }
      const payroll = facts.cash?.payrollWithholding ?? facts.summary?.cash?.payrollWithholding ?? [];
      return withYear(runtime, year, { ...prior, ...(payroll.length ? { payrollEvidence: [...prior.payrollEvidence ?? [], ...payroll].sort((a, b) => a.at.localeCompare(b.at) || a.incomeId.localeCompare(b.incomeId) || a.occurrenceId.localeCompare(b.occurrenceId)) } : {}), economics: prior.economics.with([...slices.values()]), diagnostics: prior.diagnostics.with(diagnostics) });
    },
    prepare: (context, period, _opening, work = [], tier = "detail") => {
      const instructions = input.payments.filter(item => period.start <= item.at && item.at < period.end);
      const operations = [ { at: subtractMilliseconds(period.end, 1), id: `tax:close:${period.start}`, instruction: undefined, settlement: undefined },
        ...instructions.map(instruction => ({ at: instruction.at, id: `tax:payment:${instruction.id}:${instruction.at}`, instruction, settlement: undefined })),
        ...(input.settlements ?? []).filter(item => period.start <= item.at && item.at < period.end).map(settlement => ({ at: settlement.at, id: `tax:final:${settlement.id}:${settlement.at}`, instruction: undefined, settlement })) ];
      return { id: "tax", operations: operations.map(operation => {
      const { at, id, instruction, settlement: finalSettlement } = operation;
      const sameInstantBefore = operations.filter(other => other.id !== id && other.at === at && (
        finalSettlement !== undefined && other.instruction === undefined && other.settlement === undefined ||
        instruction === undefined && finalSettlement === undefined && other.instruction !== undefined ||
        instruction !== undefined && other.instruction !== undefined && (other.instruction.priority ?? 0) < (instruction.priority ?? 0) ||
        finalSettlement !== undefined && other.settlement !== undefined && (other.settlement.priority ?? 0) < (finalSettlement.priority ?? 0)
      )).map(other => other.id);
      return { descriptor: { id, domain: "tax", operationClass: instruction === undefined ? "tax:close" : "tax:payment", sequencingInstant: at,
        dependsOn: [...work.filter(item => item.sequencingInstant <= at && (item.operationClass === "cash_income_settlement" || item.operationClass === "investment_purchase" || item.operationClass === "pension:payment" || item.operationClass === "cash_flow:ssa_medicare" || item.operationClass === "medicare_routes:ssa" || item.operationClass === "fixed_income:occurrence" || item.operationClass === "retirement:ordinary_distribution" || item.operationClass === "education:529_cash_distribution" || item.operationClass === "education:529_roth_transfer" || item.operationClass === "retirement:workplace_cash_deposit" || item.operationClass === "retirement:ira_conversion" || item.operationClass === "retirement:ira_regular_contribution" || item.operationClass === "retirement:ira_annual_closeout")).map(item => item.id),
          ...(input.domainOperations ?? []).filter(item => period.start <= item.at && item.at <= at).map(item => "domain:" + item.id), ...sameInstantBefore],
        resourceAccesses: instruction === undefined && finalSettlement === undefined ? [] : [
          ...(input.fundingPolicy?.orderedSources ?? []).map(source => ({ kind: "account_cash" as const, accountId: source.accountId, mode: "consume" as const })),
          ...(finalSettlement === undefined || input.refundAccountId === undefined ? [] : [{ kind: "account_cash" as const, accountId: input.refundAccountId, mode: "produce" as const }]),
        ], traceRefs: [] },
        execute: opening => {
          const state = opening.state;
          const runtime = opening.runtime ?? {};
          const year = finalSettlement?.taxYear ?? at.slice(0, 4), prior = yearRuntime(taxRuntime(runtime), year);
          const contributions = Object.values(state.contributions ?? {}).filter(entry => entry.source !== "opening" && entry.at.slice(0, 4) === year && entry.at <= at);
          // A valid but unsupported salary must taint only periods where that
          // source could contribute. Before its start (or in other tax years),
          // independently modeled income remains usable and complete.
          const authoredDiagnostics = input.diagnostics.filter(diagnostic => {
            if (diagnostic.category !== "payroll_source_unsupported" || diagnostic.entityId === undefined) return true;
            const source = sources.get(diagnostic.entityId);
            if (source === undefined) return true; // Unknown source identity must fail closed.
            const start = source.start.slice(0, 10), end = source.end?.slice(0, 10);
            const yearStart = `${year}-01-01`, yearEnd = `${Number(year) + 1}-01-01`;
            return start < yearEnd && (end === undefined || end >= yearStart) &&
              (finalSettlement !== undefined || start <= at.slice(0, 10));
          });
          const material = authoredDiagnostics.length > 0 || contributions.length > 0 || prior.economics.some(economic => economic.retirementBenefit?.gross.isPositive() || Object.values(economic.income).some(amount => !amount.isZero())) || prior.diagnostics.size > 0 || instruction !== undefined || finalSettlement !== undefined;
          if (!material) return { ...opening, facts: { outputCapabilities: taxOutputCapabilities([]) } };
          const diagnostics: TaxCapabilityDiagnostic[] = [...authoredDiagnostics, ...prior.diagnostics];
          const filing = input.filingStatuses?.[year];
          if (input.filingStatuses !== undefined && !annualStatus(year)) diagnostics.push({ ...taxDiagnostic(
            filing?.status === "true_conflict" ? "filing_status_conflict" : "filing_status_year_unknown",
            filing?.status === "true_conflict"
              ? `Filing status sources disagree for ${year}: ${filing.sources.map(source => `${source.label} (${source.value.replaceAll("_", " ")})`).join("; ")}. Confirm the annual status in Household & People.`
              : `Filing status is not established for ${year}. Confirm that year's status in Household & People.`,
            undefined, filing?.repairPersonId), taxYear: year,
            ...(filing ? { relatedIds: [...new Set([filing.householdId, ...filing.sources.map(source => source.id)])] } : {}) });
          for (const entry of contributions) if (entry.character === "traditional_ira" && entry.eligibleDeduction === undefined) diagnostics.push(taxDiagnostic("ira_deduction_eligibility", "Traditional IRA deductibility requires explicit MAGI and workplace/spouse coverage facts.", "US:FEDERAL", entry.id));
          if (context.baseCurrency.code !== "USD") diagnostics.push(taxDiagnostic("currency", "The T1A law catalog requires USD bases and payments."));
          if (input.simulationStart !== undefined && input.simulationStart.slice(0, 4) === year && !input.simulationStart.startsWith(`${year}-01-01T00:00:00.000Z`)) diagnostics.push(taxDiagnostic("opening_tax_year", "A partial-year opening lacks prior recognized economics and payment credits."));
          const transactions: AccountingTransaction[] = [];
          const outcomes: ConstraintOutcome[] = [], shortfalls: LiquidityShortfall[] = [];
          const sink = new SummaryOperationSink(context.baseCurrency);
          const post = (suffix: string, type: string, legs: readonly AccountingLegDraft[], traceRefs: RecognizedTaxEconomics["traceRefs"]) => {
            const tx = createAccountingTransaction({ id: accountingTransactionId(`tx:${id}:${suffix}`), type, date: at, legs: legs.map(leg => createAccountingLeg(leg.type === "asset" ? { ...leg, quantity: Quantity.parse(leg.amount.amount.toString(), creditUnit) } : leg)), traceRefs });
            applyAccountingTransactionAtomically(state, tx); transactions.push(tx); sink.transaction(tx);
          };
          const totals = new Map<string, Money>();
          const appliedTraces = new Map<string, RecognizedTaxEconomics["traceRefs"]>();
          const ruleTraces: RecognizedTaxEconomics["traceRefs"][number][] = [];
          const groups = new Map<string, { jurisdiction: string; at: Instant; facts: TaxJurisdictionFacts; entries: RecognizedTaxEconomics[]; local: boolean }>();
          for (const economic of prior.economics) {
            const residence = economic.facts.residenceJurisdictions;
            for (const reference of input.taxRuleReferences ?? []) if (activeTaxFact(reference, economic.at.slice(0, 10)) && ["federal_income", "state_income", "local_income", "payroll", "capital_gains"].includes(reference.taxType) &&
              (reference.jurisdiction === "US" || residence.includes(jurisdictionKey(reference.jurisdiction)) || economic.facts.workJurisdictions.includes(jurisdictionKey(reference.jurisdiction))) &&
              (reference.embeddedDefinition || !input.catalog.some(rule => rule.id === reference.id))) diagnostics.push(taxDiagnostic("canonical_rule_reference", "An authored TaxRule cannot be silently substituted with an unrelated shared definition; its reference/embedded semantics need an authoritative catalog binding.", reference.jurisdiction, reference.id));
            const syntheticFederal = input.catalog.some(rule => rule.jurisdiction === "US:FEDERAL" && rule.provenance.type === "synthetic_test_only");
            const targets = new Set([...(economic.federalOnly || residence.some(value => /^US:[A-Z]{2}$/.test(value)) || syntheticFederal ? ["US:FEDERAL"] : []), ...residence.filter(value => /^US:[A-Z]{2}$/.test(value))]);
            if (!targets.has("US:FEDERAL")) diagnostics.push(taxDiagnostic("federal_filer_scope", "Common US federal household applicability is unknown or unsupported; foreign/nonresident status is not inferred."));
            for (const workState of economic.facts.workJurisdictions.filter(value => /^US:[A-Z]{2}$/.test(value))) if (!residence.includes(workState)) diagnostics.push(taxDiagnostic("nonresident_state_source", "Cross-state employment requires nonresident sourcing/credit semantics absent from the full-year-resident catalog.", workState));
            const wages = economic.income.wages.isPositive();
            if (residence.includes("US:NY:NYC")) targets.add("US:NY:NYC");
            if (wages && (residence.includes("US:PA:PHILADELPHIA") || economic.facts.workJurisdictions.includes("US:PA:PHILADELPHIA"))) targets.add("US:PA:PHILADELPHIA:WAGE");
            if (wages && economic.facts.workJurisdictions.includes("US:CO:DENVER")) targets.add("US:CO:DENVER:OPT");
            if (wages && (residence.includes("US:PA") || economic.facts.workJurisdictions.includes("US:PA"))) {
              if ((economic.facts.eligibility?.pa_local_eit_applicable !== false && (!economic.facts.residenceMunicipality || !economic.facts.residencePsdCode || !economic.facts.workMunicipality || !economic.facts.workPsdCode)) ||
                (economic.facts.eligibility?.pa_local_lst_applicable !== false && (!economic.facts.workMunicipality || !economic.facts.workPsdCode))) diagnostics.push(taxDiagnostic("municipality_psd", "Applicable PA EIT/LST requires exact residence/work municipality and PSD facts.", "US:PA:LOCAL"));
              if (economic.facts.eligibility?.pa_local_eit_applicable !== false) targets.add("US:PA:LOCAL:EIT");
              if (economic.facts.eligibility?.pa_local_lst_applicable !== false) targets.add("US:PA:LOCAL:LST");
            }
            // Unknown local identity never implies non-NYC/non-Philadelphia/non-Denver.
            if (wages && economic.facts.workJurisdictions.some(value => ["US:PA", "US:CO"].includes(value)) && economic.facts.workJurisdictions.length === 1) diagnostics.push(taxDiagnostic("local_work_jurisdiction", "Local service-tax applicability is unknown.", economic.facts.workJurisdictions[0]));
            if (residence.some(value => ["US:PA", "US:NY"].includes(value)) && residence.length === 1) diagnostics.push(taxDiagnostic("local_residence_jurisdiction", "Local residence-tax applicability is unknown.", residence[0]));
            for (const jurisdiction of targets) {
              if (economic.income.taxableEducationEarnings !== undefined && jurisdiction !== "US:FEDERAL") continue;
              if (!annualStatus(year)) continue;
              try {
                const resolved = binding(jurisdiction, economic.at, economic.facts);
                const rule = resolved.rule;
                if (rule.provenance.type === "projected_current_law") {
                  const provenance = rule.provenance;
                  const base = input.catalog.find(candidate => candidate.id === provenance.baseRuleId);
                  diagnostics.push(Object.freeze({ ...taxDiagnostic("projected_current_law", `Projected current law: nominal carry-forward of ${provenance.baseYear} rule ${provenance.baseRuleId}; tax outputs are projected, not verified.`, jurisdiction),
                    ...(selection === undefined ? {} : { projectedLaw: Object.freeze({ ...(base?.provenance.type !== "verified_law" ? {} : { assumption: selection }),
                      catalogFingerprint: fingerprint, ruleId: String(rule.id), ruleVersion: rule.version,
                      baseRuleId: String(provenance.baseRuleId), baseRuleVersion: base?.version ?? "unavailable", baseYear: provenance.baseYear,
                      effectiveFrom: rule.effectiveFrom, effectiveUntil: rule.effectiveUntil }) }) }));
                }
                const local = jurisdiction.split(":").length > 2 && jurisdiction !== "US:NY:NYC";
                // Annual income deductions are applied once; employment-local rules keep their actual legal slices.
                const key = canonicalSerialize({ jurisdiction, ruleId: rule.id, ...(local ? { facts: economic.facts, month: rule.periodicEmployeeTax ? economic.at.slice(0, 7) : undefined, employee: rule.periodicEmployeeTax ? sources.get(economic.sourceId)?.ownerId : undefined } : {}) });
                const group = groups.get(key) ?? { jurisdiction, at: economic.at, facts: economic.facts, entries: [], local };
                group.entries.push(economic); groups.set(key, group);
              } catch (error) {
                if (!(error instanceof ValidationError)) throw error;
                for (const issue of error.issues) diagnostics.push({
                  ...taxDiagnostic("rule_selection", issue.message, jurisdiction, economic.sourceId),
                  taxYear: year, operation: "Tax rule selection", requirement: issue.code,
                  ...(economic.operationScope ? { operation: economic.operationScope.operation, operationId: economic.sourceId, at: economic.at } : {}),
                  ...(sources.has(economic.sourceId) ? { incomeId: economic.sourceId } : {}),
                  ...(issue.fieldPath ? {fieldPath: issue.fieldPath} : {}),
                  ...(issue.ruleId ? {ruleId: issue.ruleId} : {}),
                  relatedIds: [...new Set([...(economic.operationScope?.relatedIds ?? []),
                    ...[economic.retirementBenefit?.personId, economic.fixedIncome?.personId, economic.iraCloseout?.personId, sources.get(economic.sourceId)?.ownerId].filter((id): id is string => !!id),
                    ...(issue.entityId ? [issue.entityId] : []), ...(issue.relatedIds ?? [])])],
                });
              }
            }
          }
          const seenAnnual = new Set<string>();
          // Preserve the existing canonical ordering exactly; serialize each
          // calculation group once rather than on every comparison.
          const orderedGroups = [...groups.values()].map(group => ({ group, key: canonicalSerialize(group) }))
            .sort((a, b) => a.key.localeCompare(b.key));
          for (const { group } of orderedGroups) {
            try {
              const resolved = binding(group.jurisdiction, group.at, group.facts);
              if (!group.local && seenAnnual.has(group.jurisdiction)) { diagnostics.push(taxDiagnostic("annual_rule_transition", "Multiple annual law versions require explicit year-transition semantics.", group.jurisdiction)); continue; }
              seenAnnual.add(group.jurisdiction);
              const health = group.entries.map(entry => qualifiedPaycheckHealth(state, sources.get(entry.sourceId), entry, prior.payrollEvidence ?? [], context));
              const healthBase = (index: number, regime: "income" | "payroll" | "periodic"): Money | undefined => {
                const admitted = health[index]!;
                if (!admitted.required) return undefined;
                const entry = group.entries[index]!;
                const validate = (bases: NonNullable<typeof admitted.deduction>["appliedJurisdictionWageBases"], amount: Money) => {
                  const rows = bases.filter(b => b.jurisdiction === group.jurisdiction && b.regime === regime);
                  const b = rows[0];
                  if (rows.length !== 1 || !b || b.ruleId !== String(resolved.rule.id) || b.ruleVersion !== resolved.rule.version ||
                    !b.legalPlanSourceId.trim() || !b.legalPlanSourceVersion.trim() || b.publishedAt > b.knownAt ||
                    b.publishedAt > context.asOf || b.knownAt > context.dataCutoff || b.knownAt > entry.at ||
                    b.effectiveFrom > entry.at || entry.at >= b.effectiveUntil || b.effectiveFrom >= b.effectiveUntil ||
                    [b.before, b.exclusion, b.after].some(m => !(m instanceof Money) || m.isNegative() || !m.currency.equals(entry.income.wages.currency) || !m.amount.fitsScale(2)) ||
                    b.before.compare(entry.income.wages) > 0 || b.exclusion.compare(amount) > 0 || !b.before.minus(b.exclusion).equals(b.after))
                    throw new ValidationError({ severity: "error", code: "PAYROLL_HEALTH_LEGAL_BASE_INCOMPLETE", message: `Original source-qualified ${regime} health wage base is missing or mismatched.`, entityType: "tax_execution" });
                  for (const value of [b.publishedAt, b.knownAt, b.effectiveFrom, b.effectiveUntil]) instant(value);
                  return b;
                };
                const premium = admitted.deduction && validate(admitted.deduction.appliedJurisdictionWageBases, admitted.deduction.employeeAmount);
                const fsa = admitted.fsa && validate(admitted.fsa.wageBases, admitted.fsa.amount);
                if (!admitted.valid || premium && fsa && !premium.after.equals(fsa.before))
                  throw new ValidationError({ severity: "error", code: "PAYROLL_HEALTH_LEGAL_BASE_INCOMPLETE", message: "Incomplete or inconsistent ordered premium and FSA exclusions.", entityType: "tax_execution" });
                if (fsa && admitted.fsa) {
                  const paycheck = admitted.fsa;
                  const first = premium ?? fsa;
                  const fact = paycheck.wageBaseFacts.find(row => row.jurisdiction === first.jurisdiction && row.regime === regime);
                  const treatment = fact?.existingContributionTreatment;
                  const rows = treatment?.rows ?? [];
                  const byId = new Map(rows.map(row => [row.contributionId, row]));
                  const reconciles = (treatment === undefined || treatment.ruleVersion === resolved.rule.version) &&
                    rows.length === paycheck.contributions.length && byId.size === rows.length &&
                    paycheck.contributions.every(contribution => {
                      const row = byId.get(contribution.id);
                      return row !== undefined && contribution.amount.equals(row.amount) &&
                        row.exclusion instanceof Money && row.exclusion.currency.equals(contribution.amount.currency) &&
                        row.exclusion.amount.fitsScale(2) && !row.exclusion.isNegative() && row.exclusion.compare(row.amount) <= 0;
                    });
                  if (!reconciles || !entry.income.wages.minus(rows.reduce((sum, row) => sum.plus(row.exclusion), zero())).equals(first.before))
                    throw new ValidationError({ severity: "error", code: "PAYROLL_HEALTH_LEGAL_BASE_INCOMPLETE",
                      message: `Original source-qualified ${regime} health wage base is missing exact existing contribution treatment.`,
                      entityType: "tax_execution" });
                }
                return fsa?.after ?? premium?.after;
              };
              const incomes = group.entries.map((entry, index) => {
                const wageBase = resolved.rule.income === undefined ? undefined : healthBase(index, "income");
                return Object.freeze(Object.fromEntries(Object.entries(entry.income).map(([key, value]) => [key,
                  (key === "wages" ? wageBase ?? value : key === "taxableInterest" && group.jurisdiction !== "US:FEDERAL" ? value.minus(entry.exemptStateLocalInterest ?? zero()) : value).times(decimal(entry.allocation))]))) as unknown as TaxIncomeFacts;
              });
              // A missing income component still cannot waive health source admission.
              if (health.some(h => h.required && !h.valid)) throw new ValidationError({ severity: "error", code: "PAYROLL_HEALTH_SOURCE_INCOMPLETE", message: "Original payroll health source or posted evidence is unavailable.", entityType: "tax_execution" });
              const healthContributionIds = new Set(health.flatMap(h => (h.fsa?.contributions ?? h.deduction?.contributions ?? []).map(c => c.id)));
              const compositeContributionIds = new Set(health.flatMap(h =>
                (h.fsa?.contributions ?? (h.composite ? h.deduction?.contributions : undefined) ?? []).map(c => c.id)));
              let income = sumIncome(incomes);
              const tipsInterest = new Map<string, Money>();
              for (const [index, entry] of group.entries.entries()) {
                if (entry.fixedIncome?.family !== "tips") continue;
                const lot = entry.fixedIncome;
                const key = canonicalSerialize([lot.personId, lot.lotId, lot.basisId]);
                tipsInterest.set(key, (tipsInterest.get(key) ?? zero()).plus(incomes[index]!.taxableInterest));
              }
              if ([...tipsInterest.values()].some(amount => amount.isNegative())) {
                diagnostics.push(taxDiagnostic("fixed_income_signed_interest", "Net negative annual TIPS interest requires independently sourced excess-deflation treatment.", group.jurisdiction));
                continue;
              }
              if (group.jurisdiction === "US:FEDERAL") {
                const people = new Set(group.entries.map(entry => sources.get(entry.sourceId)?.ownerId));
                const applicable = contributions.filter(entry => {
                  if (people.has(entry.personId)) return true;
                  if (entry.character !== "traditional_ira") return false;
                  const registration = state.d2PostedTransactions?.[accountingTransactionId(entry.id)]?.registration;
                  // A separately certified IRA deduction belongs to its filing
                  // household even if federal income today is only a closeout.
                  return registration?.kind === "ira_conversion_original" && registration.householdId === input.ownerId &&
                    registration.conversion.characterization === "nondeductible_basis_addition";
                });
                const hsa = applicable.filter(entry => entry.character === "employee_hsa" && !healthContributionIds.has(entry.id)).reduce((sum, entry) => sum.plus(entry.amount), zero());
                if (hsa.compare(income.wages) > 0) throw new ValidationError({ severity: "error", code: "PAYROLL_HSA_WAGE_BASE_INVALID", message: "Employee HSA exclusions exceed recognized wages.", entityType: "tax_execution" });
                income = Object.freeze({ ...income, wages: income.wages.minus(hsa),
                  traditionalContributions: applicable.filter(entry => entry.character === "traditional_ira" || entry.character === "traditional_401k").reduce((sum, entry) => sum.plus(entry.amount), income.traditionalContributions),
                  eligibleTraditionalDeduction: applicable.filter(entry => entry.character === "traditional_ira" ||
                    entry.character === "traditional_401k" && !compositeContributionIds.has(entry.id))
                    .reduce((sum, entry) => sum.plus(entry.character === "traditional_401k" ? entry.amount : entry.eligibleDeduction ?? zero()), income.eligibleTraditionalDeduction),
                  rothContributions: applicable.filter(entry => entry.character === "roth_ira" || entry.character === "roth_401k").reduce((sum, entry) => sum.plus(entry.amount), income.rothContributions),
                });
              } else if (contributions.some(entry => !healthContributionIds.has(entry.id) && (entry.character === "traditional_401k" || entry.character.endsWith("_hsa") || entry.character === "traditional_ira" && entry.eligibleDeduction?.isPositive()))) {
                diagnostics.push(taxDiagnostic("contribution_jurisdiction_base", "This jurisdiction lacks an authoritative contribution-to-legal-base binding.", group.jurisdiction));
              }
              for (let index = 0; index < group.entries.length; index++) recognizeTaxLegalBases(resolved.rule, incomes[index]!, group.entries[index]!.facts);
              const legalBases = recognizeTaxLegalBases(resolved.rule, income, group.facts);
              const wages = new Map<string, Money>();
              group.entries.forEach((entry, index) => {
                const employee = sources.get(entry.sourceId)?.ownerId ?? entry.sourceId;
                const base = resolved.rule.payroll === undefined ? undefined : healthBase(index, "payroll");
                wages.set(employee, (wages.get(employee) ?? zero()).plus(base === undefined ? incomes[index]!.wages : base.times(decimal(entry.allocation))));
              });
              if (group.jurisdiction === "US:FEDERAL") for (const [employee, wagesBefore] of wages) {
                const hsa = contributions.filter(entry => entry.personId === employee && entry.character === "employee_hsa" && !healthContributionIds.has(entry.id)).reduce((sum, entry) => sum.plus(entry.amount), zero());
                if (hsa.compare(wagesBefore) > 0) throw new ValidationError({ severity: "error", code: "PAYROLL_HSA_EMPLOYEE_BASE_INVALID", message: "Employee HSA exclusions exceed this employee's wages.", entityType: "tax_execution" });
                wages.set(employee, wagesBefore.minus(hsa));
              }
              const benefits = group.entries.flatMap(entry => entry.retirementBenefit === undefined ? [] : [entry.retirementBenefit]);
              const ssa = benefits.filter(row => row.kind === "ssa"), pension = benefits.filter(row => row.kind === "pension");
              const socialSecurityGross = ssa.reduce((sum, row) => sum.plus(row.gross), zero());
              const pensionGross = pension.reduce((sum, row) => sum.plus(row.gross), zero());
              const annualKey = completeProvisionalIncomeAdjustmentsKey(year);
              const annualStart = `${year}-01-01`, annualEnd = `${Number(year) + 1}-01-01`;
              const adjustmentFacts = input.eligibility.filter(row => row.key === annualKey && row.effective_date < annualEnd && (row.expiration_date === undefined || row.expiration_date > annualStart));
              const completeAdjustments = adjustmentFacts.length > 0 && adjustmentFacts.every(row => row.value === true) &&
                adjustmentFacts.some(row => row.effective_date <= annualStart && (row.expiration_date === undefined || row.expiration_date >= annualEnd));
              const retirementBenefits = benefits.length === 0 ? undefined : { socialSecurityGross, pensionGross,
                ...(completeAdjustments ? { provisionalIncomeAdjustments: group.entries.reduce((sum, entry) =>
                  sum.plus((entry.exemptInterestForProvisionalIncome ?? zero()).times(decimal(entry.allocation))), zero()) } : {}),
                ...(pension.every(row => row.basisRecovered !== undefined && (row.basisLaw === undefined ? row.basisRecovered.isZero() :
                  row.basisLaw.ruleSnapshotId === String(resolved.rule.id) && row.basisLaw.ruleVersion === resolved.rule.version))
                  ? { pensionBasisRecovered: pension.reduce((sum, row) => sum.plus(row.basisRecovered!), zero()) } : {}) };
              if (retirementBenefits !== undefined && resolved.rule.niit !== undefined && (socialSecurityGross.isPositive() || pensionGross.isPositive()) && niitBases(resolved.rule, income).netInvestmentIncome.isPositive())
                throw new ValidationError({ severity: "error", code: "RETIREMENT_MAGI_INCOMPLETE", message: "Complete benefit-adjusted NIIT MAGI requires supported annual legal characterization.", entityType: "tax_execution" });
              if (income.taxableEducationEarnings?.isPositive() && resolved.rule.niit !== undefined)
                throw new ValidationError({ severity: "error", code: "EDUCATION_NIIT_INCOMPLETE", message: "Applicable 529 earnings treatment for net investment income tax is required.", entityType: "tax_execution" });
              const application = applyTaxCoreRule(resolved, { income, ...legalBases, ...(retirementBenefits === undefined ? {} : { retirementBenefits }), withholding: zero(), estimatedPayments: zero(), priorPaymentCredit: zero(),
                ...(resolved.rule.payroll === undefined ? {} : { employeeWages: [...wages].map(([employeeKey, amount]) => ({ employeeKey, wages: amount })) }),
                ...(resolved.rule.niit === undefined ? {} : niitBases(resolved.rule, income)),
                ...(resolved.rule.periodicEmployeeTax === undefined ? {} : { periodicWages: { unit: resolved.rule.periodicEmployeeTax.unit,
                  wages: health.some(h => h.required)
                    ? group.entries.reduce((sum, entry, index) => sum.plus((healthBase(index, "periodic") ?? entry.income.wages).times(decimal(entry.allocation))), zero())
                    : income.wages } }) });
              totals.set(group.jurisdiction, (totals.get(group.jurisdiction) ?? zero()).plus(application.result.totalLiability));
              const contributionTraces = contributions.map(entry => {
                const proof = state.d2PostedTransactions?.[accountingTransactionId(entry.id)];
                const usesOriginalRule = entry.character === "education_529_roth_transfer" || entry.character.startsWith("workplace_original_") ||
                  proof?.registration.kind === "ira_conversion_original" && proof.registration.conversion.characterization === "nondeductible_basis_addition";
                return calculationTraceRef(calculationTraceId(`tax:contribution:${entry.id}`), usesOriginalRule ? [] :
                  entry.buckets.flatMap(bucket => bucket.ruleIds.map(ruleId => domainId("tax-rule", ruleId))));
              });
              const filingTraces = filing?.sources.map(source => calculationTraceRef(calculationTraceId(`tax:filing:${filing.householdId}:${year}:${source.id}:${source.ruleVersion}:${source.value}`))) ?? [];
              appliedTraces.set(group.jurisdiction, mergeTraceRefs(appliedTraces.get(group.jurisdiction), application.traceRefs, group.entries.flatMap(entry => entry.traceRefs), contributionTraces, filingTraces) ?? []);
              ruleTraces.push(...application.traceRefs, ...group.entries.flatMap(entry => entry.traceRefs), ...filingTraces);
            } catch (error) {
              if (!(error instanceof ValidationError)) throw error;
              for (const issue of error.issues) diagnostics.push({
                ...taxDiagnostic("legal_base_or_component", issue.message, group.jurisdiction, issue.entityId),
                taxYear: year, operation: issue.operation ?? "Tax calculation", requirement: issue.requirement ?? issue.code,
                ...(issue.fieldPath ? { fieldPath: issue.fieldPath } : {}),
                ...(issue.ruleId ? { ruleId: issue.ruleId } : {}),
                ...(issue.effectiveFrom ? { effectiveFrom: issue.effectiveFrom } : {}),
                ...(issue.effectiveUntil ? { effectiveUntil: issue.effectiveUntil } : {}),
                relatedIds: [...new Set([...group.entries.map(entry => entry.sourceId), ...(issue.relatedIds ?? [])])].sort(),
              });
            }
          }
          for (const receipt of prior.payrollEvidence ?? []) for (const credit of receipt.credits) {
            if (!totals.has(credit.jurisdiction)) diagnostics.push(taxDiagnostic("withholding_jurisdiction", "Paid payroll credit has no applicable computed jurisdiction liability; its legal coverage cannot be inferred from an election.", credit.jurisdiction, receipt.incomeId));
          }
          const benefitCredits = [...prior.economics].filter(entry => (entry.retirementBenefit?.withholdingJurisdictions.length ?? 0) > 0);
          for (const entry of benefitCredits) for (const jurisdiction of entry.retirementBenefit!.withholdingJurisdictions) {
            if (!totals.has(jurisdiction)) diagnostics.push(taxDiagnostic("withholding_jurisdiction", "Paid retirement benefit credit has no applicable computed jurisdiction liability.", jurisdiction, entry.sourceId));
          }
          const account = input.refundAccountId ?? input.fundingPolicy?.orderedSources[0]?.accountId;
          if (!account || !input.fundingPolicy) diagnostics.push(taxDiagnostic("payment_funding", "Explicit tax funding and refund account are required."));
          const uniqueDiagnostics = [...new Map(diagnostics.map(value => {
            const dated = value.taxYear ? value : { ...value, taxYear: year };
            return [diagnosticKey(dated), dated] as const;
          })).values()];
          for (const jurisdiction of totals.keys()) if (!(input.settlements ?? []).some(item => item.taxYear === year && item.jurisdiction === jurisdiction)) uniqueDiagnostics.push({ ...taxDiagnostic("settlement_timing", "An explicit tax-year final settlement/refund date is required; no filing/payment date is inferred.", jurisdiction), taxYear: year });
          // Standalone tax payments never prove a gross-to-net paycheck. Each
          // wage occurrence needs its own executed, source-bound receipt under
          // both verified and explicitly projected law.
          const wageSources = [...new Set([...prior.economics].filter(economic => economic.income.wages.isPositive() &&
            !payrollCovered(input, sources.get(economic.sourceId), economic, prior.payrollEvidence ?? [], state, context))
            .map(economic => economic.sourceId))].sort();
          const capabilityDiagnostics = [...uniqueDiagnostics, ...wageSources.map(sourceId => Object.freeze({
            ...taxDiagnostic("wage_gross_to_net_withholding", "Recognized wages lack complete source-bound employer withholding and executed net-pay coverage for every pay occurrence and required jurisdiction.", undefined, sourceId), taxYear: year,
          }))];
          // Partial supported liabilities are never presented as the full tax amount.
          // Missing law/input semantics leave economic state intact, while complete sources remain observable.
          if (!account || !input.fundingPolicy || context.baseCurrency.code !== "USD") return { ...opening, runtime: withYear(runtime, year, { ...prior, diagnostics: uniqueDiagnostics }), facts: { diagnostics: capabilityDiagnostics, outputCapabilities: taxOutputCapabilities(capabilityDiagnostics, selection) } };
          if (!state.accounts[account!]) throw new ValidationError({ severity: "error", code: "TAX_ACCOUNT_MISSING", message: "Tax account does not resolve in the current realization.", entityType: "tax_execution", entityId: account, taxYear: year, at });
          const nextLiabilities = { ...prior.liabilities };
          const nextPaymentRefs = { ...prior.paymentTraceRefs };
          const jurisdictions = [...new Set([...totals.keys(), ...Object.keys(prior.liabilities), ...(prior.payrollEvidence ?? []).flatMap(item => item.credits.map(credit => credit.jurisdiction)), ...benefitCredits.flatMap(entry => entry.retirementBenefit!.withholdingJurisdictions), ...(instruction === undefined ? [] : [instruction.jurisdiction]), ...(finalSettlement === undefined ? [] : [finalSettlement.jurisdiction])])].sort();
          for (const jurisdiction of jurisdictions) {
          const { liabilityId, creditPositionId } = balanceIds(jurisdiction, year);
          const refs = mergeTraceRefs(appliedTraces.get(jurisdiction), ...(prior.payrollEvidence ?? []).flatMap(receipt => receipt.credits.filter(credit => credit.jurisdiction === jurisdiction && credit.taxYear === year).map(credit => credit.traceRefs)), ...benefitCredits.filter(entry => entry.retirementBenefit!.withholdingJurisdictions.includes(jurisdiction)).map(entry => entry.traceRefs)) ?? [];
          const total = totals.get(jurisdiction) ?? prior.liabilities[jurisdiction] ?? zero();
          const priorLiability = prior.liabilities[jurisdiction] ?? zero();
          state.liabilities[liabilityId] ??= { id: liabilityId, balance: zero() };
          state.positions[creditPositionId] ??= { id: creditPositionId, accountId: account!, quantity: Quantity.parse("0", creditUnit), price: money("1"), carryingValue: zero() };
          const delta = total.minus(priorLiability);
          const provenance = createFactProvenance({ factKind: "model_generated", sourceType: "model", sourceId: id, effectiveAt: at });
          if (delta.isPositive()) {
            const recognition = createIndexedRecognitionFact({ id: recognitionId(`${id}:${jurisdiction}:liability`), category: "tax_liability", amount: delta, recognizedAt: at, provenance, traceRefs: refs }, state.identities.recognitionIds);
            registerAuthoritativeIdentity(state.identities, "recognitionIds", recognition.id);
            post(`${jurisdiction}:recognition`, "tax_liability", [{ type: "tax", posting: "debit", amount: delta }, { type: "liability", posting: "credit", amount: delta, entityId: liabilityId }], refs);
          } else if (delta.isNegative()) {
            const reversal = zero().minus(delta);
            const payable = state.liabilities[liabilityId]!.balance;
            const released = reversal.compare(payable) < 0 ? reversal : payable;
            const prepaid = reversal.minus(released);
            post(`${jurisdiction}:reversal`, "tax_liability_reversal", [
              ...(released.isPositive() ? [{ type: "liability" as const, posting: "debit" as const, amount: released, entityId: liabilityId }] : []),
              ...(prepaid.isPositive() ? [{ type: "asset" as const, posting: "debit" as const, amount: prepaid, entityId: creditPositionId }] : []),
              { type: "tax", posting: "credit", amount: reversal },
            ], refs);
          }
          // Previously paid credits reduce newly accrued liabilities without another cash payment.
          const creditBalance = state.positions[creditPositionId]!.carryingValue, payable = state.liabilities[liabilityId]!.balance;
          const offset = creditBalance.compare(payable) < 0 ? creditBalance : payable;
          if (offset.isPositive()) post(`${jurisdiction}:credit`, "tax_credit_application", [{ type: "liability", posting: "debit", amount: offset, entityId: liabilityId }, { type: "asset", posting: "credit", amount: offset, entityId: creditPositionId }], refs);
          const payment = (suffix: string, requested: Money, kind: string) => {
            if (!requested.isPositive()) return;
            suffix = `${jurisdiction}:${suffix}`;
            const recognition = createIndexedRecognitionFact({ id: recognitionId(`${id}:${suffix}`), category: kind, amount: requested, recognizedAt: at, provenance, traceRefs: refs }, state.identities.recognitionIds);
            registerAuthoritativeIdentity(state.identities, "recognitionIds", recognition.id);
            const obligation = createObligation({ id: claimId(`${id}:${suffix}:claim`), category: kind, originatingRecognitionId: recognition.id, economicOwnerId: input.ownerId, originalAmount: requested, recognizedAt: at, traceRefs: refs }, authoritativeClaimHistory(state));
            state.obligations[obligation.id] = obligation;
            const proposal = createSettlementProposal({ id: settlementProposalId(`${id}:${suffix}:proposal`), claimId: obligation.id, requestedAmount: requested, requestedAt: at, fundingPolicyId: input.fundingPolicy!.id, provenance, traceRefs: refs }, obligation);
            const funding = resolveFunding(proposal, obligation, input.fundingPolicy!, Object.fromEntries(Object.entries(state.accounts).map(([key, value]) => [key, value.cash])), at);
            outcomes.push(funding.outcome); if (funding.liquidityShortfall) shortfalls.push(funding.liquidityShortfall);
            if (!isAcceptedFundingResolution(funding)) return;
            const settlement = createSettlement({ id: settlementId(`${id}:${suffix}:settlement`), settledAt: at, provenance, traceRefs: refs }, funding, obligation, state.identities.settlementIds);
            registerAuthoritativeIdentity(state.identities, "settlementIds", settlement.id);
            state.obligations[obligation.id] = applySettlement(obligation, settlement);
            const settlementRefs = mergeTraceRefs(refs, [calculationTraceRef(calculationTraceId(`tax:claim:${obligation.id}`)), calculationTraceRef(calculationTraceId(`tax:settlement:${settlement.id}`))]) ?? [];
            nextPaymentRefs[jurisdiction] = mergeTraceRefs(nextPaymentRefs[jurisdiction], settlementRefs) ?? [];
            const balance = state.liabilities[liabilityId]!.balance;
            const applied = balance.compare(settlement.amount) < 0 ? balance : settlement.amount;
            const prepaid = settlement.amount.minus(applied);
            post(suffix, kind, [...(applied.isPositive() ? [{ type: "liability" as const, posting: "debit" as const, amount: applied, entityId: liabilityId }] : []), ...(prepaid.isPositive() ? [{ type: "asset" as const, posting: "debit" as const, amount: prepaid, entityId: creditPositionId }] : []), ...settlement.fundingAllocations.map(allocation => ({ type: "cash" as const, posting: "credit" as const, amount: allocation.amount, accountId: allocation.accountId, cashFlowClass: "operating" as const }))], settlementRefs);
          };
          if (instruction !== undefined && instruction.jurisdiction === jurisdiction) payment(instruction.id, instruction.amount, `tax_${instruction.kind}`);
          if (finalSettlement?.jurisdiction === jurisdiction && !uniqueDiagnostics.some(diagnostic => diagnostic.category !== "projected_current_law" && (diagnostic.jurisdiction === undefined || diagnostic.jurisdiction === jurisdiction))) {
            payment("final", state.liabilities[liabilityId]!.balance, "tax_final_settlement");
            const refund = state.positions[creditPositionId]!.carryingValue;
            if (refund.isPositive()) post(`${jurisdiction}:refund`, "tax_refund", [{ type: "cash", posting: "debit", amount: refund, accountId: account!, cashFlowClass: "operating" }, { type: "asset", posting: "credit", amount: refund, entityId: creditPositionId }], mergeTraceRefs(refs, nextPaymentRefs[jurisdiction]) ?? []);
          }
          nextLiabilities[jurisdiction] = total;
          }
          sink.traces(ruleTraces);
          return { state, primitiveState: opening.primitiveState, runtime: withYear(runtime, year, { ...prior, liabilities: nextLiabilities, paymentTraceRefs: nextPaymentRefs, diagnostics: uniqueDiagnostics }), facts: { ...(tier === "summary" ? { summary: { evidence: sink.snapshot() } } : { transactions, traceRefs: mergeTraceRefs(ruleTraces, ...transactions.map(transaction => transaction.traceRefs)) ?? [] }), instrumentation: { taxRecognizedEconomicsVisited: prior.economics.size, taxRuleGroupsEvaluated: groups.size, taxJurisdictionsCalculated: totals.size }, diagnostics: capabilityDiagnostics, constraintOutcomes: outcomes, liquidityShortfalls: shortfalls, outputCapabilities: taxOutputCapabilities(capabilityDiagnostics, selection) } };
        } }; }) };
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  return participant;
};
